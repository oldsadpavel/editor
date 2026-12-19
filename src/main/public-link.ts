import { app } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import type { ChatSnapshot, MainEvent, PublicLinkStatus } from '../shared/types';
import { decoder, encode, unpackArgs, type Codec, type PcMsg, type PhoneMsg } from '../shared/remote-wire';
import { shareFeed } from '../shared/share-feed';
import { emit, listen } from './bus';
import * as claude from './claude';
import * as cloud from './cloud';
import { saveNamedAttachment } from './files';
import { handlers } from './rpc';
import { dataDir, stateFile } from './store';

/**
 * Public chats: a chat marked «👥» is open to every Insider super-admin (Insider → «ИИ-чат»). It still runs here,
 * on this PC, with its tools and accesses.
 *
 * The same road as the phone link (socket.mrkt.ru, frames by POST), but its own channel private-editor-public.{me},
 * which the server lets super-admins join; every frame comes with who sent it (u — stamped by the server, the only
 * thing trusted). Web clients may only touch the public chats, and only through PUBLIC_ALLOWED. The link is up while
 * at least one chat is public; the list of public chats is announced to Insider every minute.
 */

const WS_URL = process.env.MPI_REMOTE_WS || 'wss://socket.mrkt.ru/app/AvhruqKvgjpo6yhc2KHy';

/** What a web client may call — and for chat:* only on a public chat (its id is the first argument). */
const PUBLIC_ALLOWED = new Set([
  'state:get',
  'agents:list',
  'chat:exists',
  'chat:open',
  'chat:send',
  'chat:interrupt',
  'chat:restart',
  'chat:autoApprove',
  'chat:keepWarm',
  'chat:stopTask',
  'chat:mode',
  'chat:options',
  'chat:status',
  'chat:commands',
  'chat:permission',
  'chat:seen',
  'chat:image',
  'chat:busyCount',
  'chat:mcpList',
  'chat:stripImages',
  'attach:saveDataUrl',
  'attach:fetch',
  'fs:image',
  'usage:get',
]);
/** Calls that are not about one chat. */
const NOT_CHAT = new Set(['state:get', 'agents:list', 'chat:busyCount', 'attach:saveDataUrl', 'attach:fetch', 'fs:image', 'usage:get']);
const READ_ONLY = /^(state:get|agents:list|chat:(exists|open|status|commands|busyCount|mcpList|image|seen)|fs:image|usage:get)$/;

const codec: Codec = {
  deflate: async (t) => deflateRawSync(Buffer.from(t, 'utf8')).toString('base64'),
  inflate: async (b) => inflateRawSync(Buffer.from(b, 'base64')).toString('utf8'),
};
const decode = decoder(codec);

interface WebUser {
  id: number;
  name: string;
  email?: string;
}
interface Client {
  user: WebUser;
  seen: number;
  subs: Set<string>;
}

let ws: WebSocket | null = null;
let socketId = '';
let channel = '';
let owner = 0;
let online = false;
let retry: NodeJS.Timeout | null = null;
let backoff = 2000;
let pinger: NodeJS.Timeout | null = null;
const clients = new Map<string, Client>();

/** The «👥 Инсайдер» switch in the top bar (on unless turned off). */
const enabled = () => stateFile.data.publicAccess !== false;
const publicIds = () => (enabled() ? claude.publicChats().map((c) => c.id) : []);
const isPublic = (id: unknown) => typeof id === 'string' && publicIds().includes(id);

/** Who is in the public chats now (for the editor UI). */
export function viewers() {
  const now = Date.now();
  for (const [id, c] of clients) if (now - c.seen > 3 * 60_000) clients.delete(id);
  return [...clients.values()].map((c) => ({ name: c.user.name, seen: c.seen, chats: [...c.subs] }));
}

/** Called when a chat becomes public or private: the link goes up / down, Insider learns the new list. */
export function update() {
  const any = publicIds().length > 0;
  if (any && !ws && !retry) void connect();
  else if (!any && (ws || retry)) {
    void announce().finally(() => disconnect());
  } else void announce();
}

export function init() {
  // chats marked public are opened at start, so Insider sees them without the tab being clicked
  setTimeout(async () => {
    for (const id of claude.savedPublicIds()) await claude.ensureSession(id).catch(() => {});
    update();
  }, 5000);
  setInterval(() => publicIds().length && void announce(), 60_000).unref();
}

async function announce() {
  if (!cloud.signedServer()) return;
  const chats = (enabled() ? claude.publicChats() : []).map((c) => ({ id: c.id, title: c.title, cwd: c.cwd, status: c.status }));
  const r = await cloud.authorizedJson('/api/editor/public/announce', { method: 'POST', body: { pc: os.hostname(), version: app.getVersion(), chats } }).catch(() => null);
  // «Поделиться»: chats with read-only links — their feed goes to Insider (a fresh link gets it within a minute)
  shared = new Set(Array.isArray(r?.shared) ? r.shared.map(String) : []);
  for (const id of shared) if (isPublic(id)) queueFeed(id);
}

// --- «Поделиться»: a trimmed feed of shared chats for read-only viewers (no paths, tools, settings) -------------------

let shared = new Set<string>();
const feedTimers = new Map<string, NodeJS.Timeout>();
/** At most one feed per chat every 5 s. */
function queueFeed(id: string) {
  if (feedTimers.has(id)) return;
  feedTimers.set(
    id,
    setTimeout(async () => {
      feedTimers.delete(id);
      if (!shared.has(id) || !isPublic(id) || !enabled()) return;
      const snap = await claude.openChat(id).catch(() => null);
      if (!snap) return;
      await cloud.authorizedJson('/api/editor/public/feed', { method: 'POST', body: { chat: id, feed: shareFeed(snap) } }).catch(() => {});
    }, 5000),
  );
}

function disconnect() {
  if (retry) clearTimeout(retry);
  retry = null;
  if (pinger) clearInterval(pinger);
  pinger = null;
  const old = ws;
  ws = null;
  online = false;
  try {
    old?.close();
  } catch {
    /* closed */
  }
  clients.clear();
}

function scheduleRetry(err: string) {
  console.warn('[public] ' + err);
  disconnect();
  if (!publicIds().length) return;
  retry = setTimeout(() => {
    retry = null;
    void connect();
  }, backoff);
  backoff = Math.min(backoff * 2, 60_000);
}

async function connect() {
  disconnect();
  try {
    if (!cloud.signedServer()) throw new Error('Войдите в Insider: ☁ Облако → Войти');
    const me = await cloud.authorizedJson('/api/editor/remote/me');
    owner = Number(String(me.channel ?? '').match(/(\d+)$/)?.[1] ?? 0);
    if (!owner) throw new Error('Insider не вернул пользователя');
    channel = `private-editor-public.${owner}`;
    await announce();
  } catch (e: any) {
    return scheduleRetry(e?.message ?? String(e));
  }
  const sock = new WebSocket(`${WS_URL}?protocol=7&client=mpi-public&version=1.0`);
  ws = sock;
  sock.onmessage = (m) => void onSocket(sock, String(m.data));
  sock.onclose = () => ws === sock && scheduleRetry('соединение закрыто');
  sock.onerror = () => {
    /* onclose follows */
  };
}

async function onSocket(sock: WebSocket, raw: string) {
  if (ws !== sock) return;
  let m: any;
  try {
    m = JSON.parse(raw);
  } catch {
    return;
  }
  if (m.event === 'pusher:connection_established') {
    socketId = JSON.parse(m.data).socket_id;
    try {
      const a = await cloud.authorizedJson('/api/editor/public/auth', { method: 'POST', body: { socket_id: socketId, channel_name: channel } });
      sock.send(JSON.stringify({ event: 'pusher:subscribe', data: { auth: a.auth, channel } }));
    } catch (e: any) {
      scheduleRetry(e?.message ?? String(e));
    }
  } else if (m.event === 'pusher_internal:subscription_succeeded') {
    online = true;
    setTimeout(publishStatus, 0);
    backoff = 2000;
    if (pinger) clearInterval(pinger);
    pinger = setInterval(() => sock.readyState === WebSocket.OPEN && sock.send(JSON.stringify({ event: 'pusher:ping', data: {} })), 25_000);
    void send(hello()).catch(() => {});
  } else if (m.event === 'pusher:ping') {
    sock.send(JSON.stringify({ event: 'pusher:pong', data: {} }));
  } else if (m.event === 'pusher:error') {
    const d = typeof m.data === 'string' ? JSON.parse(m.data) : m.data;
    scheduleRetry(`socket.mrkt.ru: ${d?.message ?? 'ошибка'}`);
  } else if (m.event === 'f' && m.channel === channel) {
    const data = typeof m.data === 'string' ? JSON.parse(m.data) : m.data;
    const u = data?.u;
    if (typeof data?.d !== 'string' || !u || typeof u.id !== 'number') return;
    const msg = (await decode(data.d).catch(() => undefined)) as PhoneMsg | undefined;
    if (msg && typeof msg === 'object' && 'k' in msg) void onClient(msg, { id: u.id, name: String(u.name ?? 'Insider'), email: u.email });
  }
}

const hello = (to?: string): PcMsg => ({ k: 'pc', to, name: os.hostname(), version: app.getVersion(), at: Date.now() });

async function onClient(m: PhoneMsg, user: WebUser) {
  if (typeof m.from !== 'string' || !enabled()) return;
  const known = clients.has(m.from);
  const c = clients.get(m.from) ?? { user, seen: 0, subs: new Set<string>() };
  c.user = user;
  c.seen = Date.now();
  clients.set(m.from, c);
  if (m.k === 'hello') await send(hello(m.from));
  else if (m.k === 'bye') clients.delete(m.from);
  else if (m.k === 'sub') c.subs = new Set((m.ids ?? []).filter(isPublic).slice(0, 20));
  if (!known) publishStatus();
  else if (m.k === 'rpc') {
    void send({ k: 'ack', to: m.from, id: m.id }).catch(() => {});
    let res: PcMsg;
    try {
      res = { k: 'res', to: m.from, id: m.id, ok: true, value: await call(user, m.ch, Array.isArray(m.args) ? unpackArgs(m.args) : []) };
    } catch (e: any) {
      res = { k: 'res', to: m.from, id: m.id, ok: false, error: e?.message ?? String(e) };
    }
    await send(res).catch(() => {});
  }
}

function inAttachments(p: unknown) {
  if (typeof p !== 'string') return false;
  const root = path.join(dataDir(), 'attachments').toLowerCase();
  return path.resolve(p).toLowerCase().startsWith(root + path.sep);
}

async function call(user: WebUser, ch: string, args: unknown[]) {
  if (!PUBLIC_ALLOWED.has(ch)) throw new Error(`Из Insider недоступно: ${ch}`);
  if (!NOT_CHAT.has(ch) && !isPublic(args[0])) throw new Error('Этот чат не публичный');
  if (ch === 'fs:image' && !inAttachments(args[0])) throw new Error('Картинка вне вложений');
  if (ch === 'attach:fetch') {
    audit(user, ch, args);
    return fetchAttachment(String(args[0] ?? ''), String(args[1] ?? ''));
  }
  const fn = handlers.get(ch);
  if (!fn) throw new Error(`Нет обработчика ${ch}`);
  if (ch === 'chat:send') {
    // who wrote it: Claude sees it, and so does everyone reading the chat
    args = [args[0], `[${user.name} · Insider]\n${String(args[1] ?? '')}`, ...args.slice(2)];
  }
  if (!READ_ONLY.test(ch)) audit(user, ch, args);
  const value = await fn(...args);
  if (ch === 'state:get') return publicState(value);
  if (isSnapshot(value)) return trimSnapshot(value);
  return value;
}

/** Attachment limit of Insider «ИИ-чат» (the same on the server). */
const FETCH_MAX = 25 * 1024 * 1024;
/**
 * A file too big for socket frames: the web client put it into Insider's temporary storage (POST /api/editor/public/upload,
 * 30 min); it is fetched here with this editor's own sign-in and saved into attachments under its name.
 */
async function fetchAttachment(id: string, name: string): Promise<string> {
  if (!/^[A-Za-z0-9]{32}$/.test(id)) throw new Error('Неверная ссылка на вложение');
  const server = cloud.signedServer();
  if (!server) throw new Error('Редактор не вошёл в Insider');
  const res = await cloud.authorizedFetch(`${server}/api/editor/public/file/${id}`);
  if (!res || !res.ok) throw new Error(`Вложение не скачалось (HTTP ${res?.status ?? '—'})`);
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.length > FETCH_MAX) throw new Error('Вложение больше 25 МБ');
  return saveNamedAttachment(buf, res.headers.get('content-type') || 'application/octet-stream', name || 'file');
}

/** Only what the public chats need: they are the open tabs, projects are theirs, nothing else of the owner's. */
function publicState(s: any) {
  const ids = publicIds();
  const cwds = new Set(claude.publicChats().map((c) => c.cwd.toLowerCase()));
  const { cloud: _c, remoteAccess: _r, favorites: _f, chatMeta, ...rest } = s ?? {};
  return {
    ...rest,
    projects: (rest.projects ?? []).filter((p: any) => cwds.has(String(p.path).toLowerCase())),
    openChats: ids,
    chatPanes: [],
    activeChat: ids.includes(rest.activeChat) ? rest.activeChat : ids[0],
    chatMeta: Object.fromEntries(Object.entries(chatMeta ?? {}).filter(([k]) => ids.includes(k))),
    groups: [],
  };
}

const WEB_TURNS = 30;
const isSnapshot = (v: any): v is ChatSnapshot => !!v && typeof v === 'object' && typeof v.sessionId === 'string' && Array.isArray(v.turns);
function trimSnapshot(s: ChatSnapshot): ChatSnapshot & { phoneOffset: number } {
  const offset = Math.max(0, s.turns.length - WEB_TURNS);
  return { ...s, turns: s.turns.slice(offset), phoneOffset: offset };
}

function audit(user: WebUser, ch: string, args: unknown[]) {
  const short = JSON.stringify(args, (_k, v) => (typeof v === 'string' && v.length > 200 ? v.slice(0, 200) + '…' : v));
  const line = JSON.stringify({ at: new Date().toISOString(), user: user.name, email: user.email, ch, args: short.slice(0, 1000) });
  fs.appendFile(path.join(dataDir(), 'public-audit.jsonl'), line + '\n', () => {});
}

// --- sending: in order; chat events of the public chats only ------------------------------------------------------

let chain: Promise<void> = Promise.resolve();
function send(msg: PcMsg): Promise<void> {
  const p = chain.then(async () => {
    if (!ws || !online) return;
    for (const d of await encode(msg, codec)) await cloud.authorizedJson('/api/editor/public/send', { method: 'POST', body: { owner, d, socket_id: socketId } });
  });
  chain = p.catch(() => {});
  return p;
}

const pending = new Map<string, MainEvent>();
let flushTimer: NodeJS.Timeout | null = null;
listen((e) => {
  if (e.type === 'chat' && shared.has(e.snapshot.sessionId)) queueFeed(e.snapshot.sessionId);
  if (!online || !clients.size) return;
  let key: string | undefined;
  if (e.type === 'chat') {
    const id = e.snapshot.sessionId;
    if (!isPublic(id) || ![...clients.values()].some((c) => c.subs.has(id))) return;
    key = 'chat:' + id;
    pending.set(key, e.snapshot.turnsFrom === undefined ? { type: 'chat', snapshot: trimSnapshot(e.snapshot) } : e);
  } else if (e.type === 'chatMeta') {
    if (!isPublic(e.sessionId)) return;
    pending.set('meta:' + e.sessionId, e);
  } else if (e.type === 'usage') pending.set('usage', e);
  else return;
  if (!flushTimer) flushTimer = setTimeout(flush, 300);
});

async function flush() {
  flushTimer = null;
  const list = [...pending.values()];
  pending.clear();
  if (list.length) await send({ k: 'ev', list }).catch(() => {});
}

export const status = (): PublicLinkStatus => ({ enabled: enabled(), online, chats: claude.publicChats().length, viewers: viewers() });
const publishStatus = () => emit({ type: 'publicLink', status: status() });
setInterval(publishStatus, 30_000).unref();

/** The switch: off — web clients are told, the socket is closed, Insider gets an empty list; nothing is accepted. */
export async function setEnabled(on: boolean) {
  if (!on && online) await Promise.race([send({ k: 'off' }).catch(() => {}), new Promise((r) => setTimeout(r, 2000))]);
  stateFile.data.publicAccess = on;
  stateFile.save();
  if (!on) {
    disconnect();
    await announce();
  } else update();
  publishStatus();
}
