import type { MainEvent } from '../shared/types';
import { decoder, encode, packArgs, type Codec, type PcMsg, type PhoneMsg } from '../shared/remote-wire';
import { api, setWho } from './auth';
import { log } from './log';
import { pasteImage, saveBlob } from './media';
import { PUBLIC } from './public-mode';

/** Public mode (Insider «ИИ-чат»): the owner's public channel; frames go through /api/editor/public/*. */
let owner = 0;
/** Chats of that owner with «Поделиться» links (hosts → shared): this client sends their feed too. */
let sharedIds = new Set<string>();
export const publicHost = () => ({ owner, shared: sharedIds });
export function setShared(ids: string[]) {
  sharedIds = new Set(ids);
}
const AUTH_ROUTE = PUBLIC ? '/api/editor/public/auth' : '/api/editor/remote/auth';
const sendFrame = (d: string) => api(PUBLIC ? '/api/editor/public/send' : '/api/editor/remote/send', PUBLIC ? { owner, d, socket_id: socketId } : { d, socket_id: socketId });

/**
 * window.bridge of the phone app: the editor's renderer (store, chats, tree, editor) runs unchanged, its calls go to
 * the editor on the PC through Insider (socket.mrkt.ru + POST /api/editor/remote/send). Layout state (open tabs…) stays
 * on the phone; what the PC doesn't allow from a phone gets a harmless local answer or an error.
 */

const WS_URL = localStorage.getItem('mpi.ws') || 'wss://socket.mrkt.ru/app/AvhruqKvgjpo6yhc2KHy';
const PHONE_ID = (() => {
  let id = localStorage.getItem('mpi.phoneId');
  if (!id) localStorage.setItem('mpi.phoneId', (id = crypto.randomUUID()));
  return id;
})();
let PHONE_NAME = localStorage.getItem('mpi.phoneName') || (navigator.userAgent.match(/Android[^;)]*;\s*([^;)]+)/)?.[1] ?? 'Телефон').trim();

async function stream(data: Uint8Array, kind: 'compress' | 'decompress') {
  const s = new Blob([data as BlobPart]).stream().pipeThrough(kind === 'compress' ? new CompressionStream('deflate-raw') : new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(s).arrayBuffer());
}
const codec: Codec = {
  deflate: async (t) => {
    const b = await stream(new TextEncoder().encode(t), 'compress');
    let s = '';
    for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
    return btoa(s);
  },
  inflate: async (b64) => new TextDecoder().decode(await stream(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)), 'decompress')),
};
const decode = decoder(codec);

export type LinkState = { state: 'connecting' | 'online' | 'error'; pc?: { name: string; version: string; at: number }; error?: string; lastSeen?: number };
/** When the PC was heard from last (any frame from it, or its announce to Insider). */
let lastSeen = 0;
const hhmm = (t: number) => new Date(t).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
/** «Компьютер не в сети (последний раз 14:05)» — the line shown in the header and next to the locked composer. */
export const offlineText = (s: LinkState) => `Компьютер не в сети${s.lastSeen ? ` (последний раз ${hhmm(s.lastSeen)})` : ''}`;
const stateListeners = new Set<(s: LinkState) => void>();
let link: LinkState = { state: 'connecting' };
function setLink(patch: Partial<LinkState>) {
  if (patch.state === 'error' && patch.error && patch.error !== link.error) log('warn', 'Связь: ' + patch.error);
  link = { ...link, ...patch, lastSeen: lastSeen || link.lastSeen };
  for (const l of stateListeners) l(link);
  // the editor UI (composer) is locked while the PC is away — nothing is sent, nothing waits «for later»
  (window as any).__mpiSetOffline?.(link.state === 'online' ? undefined : offlineText(link));
}
export const onLink = (fn: (s: LinkState) => void) => {
  stateListeners.add(fn);
  fn(link);
  return () => void stateListeners.delete(fn);
};

const listeners = new Set<(e: MainEvent) => void>();
let ws: WebSocket | null = null;
let socketId = '';
let channel = '';
let seq = 0;
const waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: number; acked?: boolean }>();
const subs = new Set<string>();
let pcTimer: number | undefined;

/** Layout keys of AppState kept on the phone (the PC's tabs stay as they are). */
const LOCAL_STATE = 'mpi.layout';
/**
 * Only the phone's own view is kept here (tabs, active chat / file, expanded answers, drafts). Projects, groups,
 * favorites and settings always come from the PC — a stale copy of them hid chats and groups.
 */
const LOCAL_KEYS = new Set(['openChats', 'pcOpenChats', 'activeChat', 'openFiles', 'activeFile', 'chatExpanded', 'drafts', 'chatProject']);
const localLayout = (): Record<string, unknown> => {
  const all = JSON.parse(localStorage.getItem(LOCAL_STATE) || '{}');
  return Object.fromEntries(Object.entries(all).filter(([k]) => LOCAL_KEYS.has(k)));
};

/** One reconnect at a time, growing pause (3 s … 60 s) — no storm of sign-ins when the server says 429. */
let retryTimer: number | undefined;
let backoff = 3000;
function retry(ms?: number) {
  clearTimeout(retryTimer);
  retryTimer = window.setTimeout(connect, ms ?? backoff);
  backoff = Math.min(backoff * 2, 60_000);
}

/**
 * The phone misses updates while it sleeps in the background or the link is down (and the PC forgets a silent phone
 * after 3 min): every (re)connection, return to the app and every 90 s the open chats are fetched anew.
 */
let resyncing = false;
/** The socket dropped since the last look: fetch the open chats again once the PC answers. */
let needResync = false;
/** The PC state the phone shows (as JSON) — undefined until the app loaded it. */
let lastState: string | undefined;
/** A group switched on the phone (kept while the app is open, so a refresh from the PC doesn't switch it back). */
let phoneGroup: string | undefined;
export async function resync() {
  if (resyncing || link.state !== 'online') return;
  resyncing = true;
  try {
    // projects, groups, chat tabs and titles: the PC saves them without telling anyone — fetch and compare
    const prev = lastState;
    const st = await wsBridge.invoke<any>('state:get').catch(() => null);
    if (st && prev !== undefined && lastState !== prev) {
      for (const l of listeners) l({ type: 'appState', state: st });
      // the chat lists of the projects too (a chat started on the PC while the phone wasn't looking)
      for (const p of (st.projects ?? []) as { path: string }[]) for (const l of listeners) l({ type: 'sessionsChanged', cwd: p.path });
    }
    for (const id of subs) {
      const snap = shift(await rpc('chat:open', [id]).catch(() => null));
      if (snap) for (const l of listeners) l({ type: 'chat', snapshot: snap });
    }
  } finally {
    resyncing = false;
  }
}

export function start() {
  connect();
  setInterval(() => document.visibilityState === 'visible' && void resync(), 45_000);
  (window as any).__mpiPasteImage = () => pasteImage(rpc);
  setInterval(() => void sendMsg({ k: 'hello', from: PHONE_ID, name: PHONE_NAME }).catch(() => {}), 60_000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (!ws || ws.readyState !== WebSocket.OPEN) retry(0);
    else void hello().then(() => resync());
  });
}

async function connect() {
  clearTimeout(retryTimer);
  const old = ws;
  ws = null;
  try {
    old?.close();
  } catch {
    /* closed */
  }
  setLink({ state: 'connecting' });
  try {
    if (PUBLIC) {
      const r = await api('/api/editor/public/hosts');
      setWho(r.me?.email, r.me?.name);
      PHONE_NAME = r.me?.name || 'Insider';
      const want = Number(localStorage.getItem('mpi.publicOwner') || 0);
      const host = (r.hosts ?? []).find((h: any) => h.owner === want) ?? (r.hosts ?? [])[0];
      if (host?.at) lastSeen = Math.max(lastSeen, host.at * 1000);
      if (!host) {
        // the PC stopped announcing (> 3 min): when it was last seen, if Insider still remembers
        const gone = (r.offline ?? []).find((h: any) => h.owner === want) ?? (r.offline ?? [])[0];
        if (gone?.at) lastSeen = Math.max(lastSeen, gone.at * 1000);
        throw new Error(gone ? 'Редактор владельца закрыт или компьютер выключен' : 'Сейчас нет открытых чатов: владелец редактора должен отметить чат «👥 публичный», и редактор должен быть запущен');
      }
      owner = host.owner;
      channel = host.channel;
      sharedIds = new Set((host.shared ?? []).map(String));
    } else {
      const me = await api('/api/editor/remote/me');
      channel = me.channel;
      setWho(me.email, me.name);
    }
  } catch (e: any) {
    setLink({ state: 'error', error: e.message });
    log('error', 'Insider /me: ' + e.message);
    retry();
    return;
  }
  const sock = new WebSocket(`${WS_URL}?protocol=7&client=mpi-remote&version=1.0`);
  ws = sock;
  let ping: number | undefined;
  sock.onmessage = async (m) => {
    if (ws !== sock) return;
    const e = JSON.parse(String(m.data));
    if (e.event === 'pusher:connection_established') {
      socketId = JSON.parse(e.data).socket_id;
      try {
        const a = await api(AUTH_ROUTE, { socket_id: socketId, channel_name: channel });
        sock.send(JSON.stringify({ event: 'pusher:subscribe', data: { auth: a.auth, channel } }));
      } catch (err: any) {
        setLink({ state: 'error', error: err.message });
        log('error', 'Подпись канала: ' + err.message);
        ws = null;
        sock.close();
        retry();
      }
    } else if (e.event === 'pusher:error') {
      log('error', 'socket.mrkt.ru: ' + JSON.stringify(e.data));
    } else if (e.event === 'pusher_internal:subscription_succeeded') {
      backoff = 3000;
      ping = window.setInterval(() => sock.readyState === WebSocket.OPEN && sock.send(JSON.stringify({ event: 'pusher:ping', data: {} })), 25_000);
      void hello();
    } else if (e.event === 'pusher:ping') {
      sock.send(JSON.stringify({ event: 'pusher:pong', data: {} }));
    } else if (e.event === 'f' && e.channel === channel) {
      const d = (typeof e.data === 'string' ? JSON.parse(e.data) : e.data)?.d;
      if (typeof d !== 'string') return;
      const msg = (await decode(d).catch((err) => void log('error', 'Кадр не разобран: ' + err?.message, { head: d.slice(0, 80) }))) as PcMsg | PhoneMsg | undefined;
      if (msg) onPc(msg as PcMsg);
    }
  };
  sock.onclose = () => {
    clearInterval(ping);
    needResync = true;
    if (ws !== sock) return;
    setLink({ state: 'error', error: 'Нет связи с сервером — переподключаюсь' });
    retry();
  };
}

/** Says hello; the PC answers with «pc». No answer — the editor is closed or the 📱 switch is off. */
async function hello() {
  await sendMsg({ k: 'hello', from: PHONE_ID, name: PHONE_NAME }).catch(() => {});
  if (subs.size) void sendMsg({ k: 'sub', from: PHONE_ID, ids: [...subs] }).catch(() => {});
  clearTimeout(pcTimer);
  pcTimer = window.setTimeout(
    () => !link.pc && setLink({ state: 'error', error: PUBLIC ? 'Компьютер владельца не отвечает: редактор закрыт или публичных чатов больше нет' : 'Компьютер не отвечает: редактор закрыт или на нём снята галочка «📱 Телефон»' }),
    12_000,
  );
}

function onPc(m: PcMsg) {
  // other Insider users' frames come on the same channel — only the PC's own count
  if ((m.k === 'pc' || m.k === 'ack' || m.k === 'res' || m.k === 'ev') && (!('to' in m) || !m.to || m.to === PHONE_ID)) lastSeen = Date.now();
  if (m.k === 'pc') {
    if (m.to && m.to !== PHONE_ID) return;
    clearTimeout(pcTimer);
    const first = !link.pc;
    // back after a gap (no network, sleep, the PC restarted): whatever happened meanwhile never reached the phone
    const afterGap = first || link.state !== 'online' || needResync;
    needResync = false;
    setLink({ state: 'online', pc: { name: m.name, version: m.version, at: Date.now() }, error: undefined });
    if (afterGap && started) void resync();
    if (!m.to) void hello(); // the PC (re)connected: tell it who we are
    else if (first && subs.size) void sendMsg({ k: 'sub', from: PHONE_ID, ids: [...subs] }).catch(() => {});
  } else if (m.k === 'off') {
    setLink({ state: 'error', pc: undefined, error: PUBLIC ? 'Владелец редактора выключил доступ из Insider («👥 Инсайдер»)' : 'На компьютере выключен доступ с телефона' });
  } else if (m.k === 'ack') {
    const w = m.to === PHONE_ID ? waiting.get(m.id) : undefined;
    if (w) w.acked = true;
  } else if (m.k === 'res') {
    if (m.to !== PHONE_ID) return;
    const w = waiting.get(m.id);
    if (!w) return;
    waiting.delete(m.id);
    clearTimeout(w.timer);
    if (m.ok) w.resolve(m.value);
    else {
      log('warn', 'Компьютер вернул ошибку: ' + (m.error || '?'), { id: m.id });
      w.reject(new Error(m.error || 'Ошибка'));
    }
  } else if (m.k === 'ev') {
    for (const e of m.list as MainEvent[]) {
      const ev = e.type === 'chat' ? { type: 'chat' as const, snapshot: shift(e.snapshot) } : e;
      for (const l of listeners) l(ev);
    }
  }
}

let chain: Promise<void> = Promise.resolve();
function sendMsg(msg: PhoneMsg): Promise<void> {
  const p = chain.then(async () => {
    for (const d of await encode(msg, codec)) await sendFrame(d);
  });
  chain = p.catch(() => {});
  return p;
}

/** Calls to the PC still waiting for an answer — the loader next to the PC name. */
let pendingCalls = 0;
const pendingListeners = new Set<(n: number) => void>();
export const onPending = (fn: (n: number) => void) => {
  pendingListeners.add(fn);
  fn(pendingCalls);
  return () => void pendingListeners.delete(fn);
};
function rpc(ch: string, args: unknown[]): Promise<any> {
  pendingCalls++;
  for (const l of pendingListeners) l(pendingCalls);
  return rpcRaw(ch, args).finally(() => {
    pendingCalls--;
    for (const l of pendingListeners) l(pendingCalls);
  });
}

function rpcRaw(ch: string, args: unknown[]): Promise<any> {
  if (link.state !== 'online') return Promise.reject(new Error(PUBLIC ? offlineText(link) : link.error || 'Нет связи с компьютером'));
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      waiting.delete(id);
      reject(new Error('Компьютер не ответил за 2 минуты'));
    }, 120_000);
    // Insider «ИИ-чат»: N s without the PC's ack — the message is not shown as sent, its text goes back to the field
    const ackWait = PUBLIC ? ACK_PUBLIC_MS : 20_000;
    waiting.set(id, { resolve, reject, timer });
    // the PC acknowledges every call at once: no ack in 10 s — it is gone (closed, switched off, asleep)
    window.setTimeout(() => {
      const w = waiting.get(id);
      if (!w || w.acked) return;
      waiting.delete(id);
      clearTimeout(w.timer);
      setLink({ state: 'error', pc: undefined, error: PUBLIC ? 'Компьютер владельца не ответил' : 'Компьютер не отвечает: редактор закрыт или на нём снята галочка «📱 Телефон»' });
      void hello();
      reject(new Error(PUBLIC ? 'Компьютер не ответил — сообщение не отправлено, текст остался в поле' : 'Компьютер не отвечает'));
    }, ackWait);
    sendMsg({ k: 'rpc', from: PHONE_ID, id, ch, args: packArgs(args) }).catch((e) => {
      log('error', `Отправка ${ch}: ${e.message}`);
      waiting.delete(id);
      clearTimeout(timer);
      reject(e);
    });
  });
}

function subscribe(id: string, on: boolean) {
  const had = subs.has(id);
  if (on) subs.add(id);
  else subs.delete(id);
  if (had !== on) void sendMsg({ k: 'sub', from: PHONE_ID, ids: [...subs] }).catch(() => {});
}

/** Channels answered on the phone: layout, desktop-only features, things the PC doesn't give to a phone. */
const LOCAL: Record<string, (...a: any[]) => unknown> = {
  'state:set': (patch: Record<string, unknown>) => {
    // a group switched on the phone lasts while the app is open; after a restart the PC's active group is shown
    if ('activeGroup' in patch) return void (phoneGroup = patch.activeGroup as string);
    const keep = Object.fromEntries(Object.entries(patch).filter(([k]) => LOCAL_KEYS.has(k)));
    localStorage.setItem(LOCAL_STATE, JSON.stringify({ ...localLayout(), ...keep }));
  },
  'chat:close': (id: string) => subscribe(id, false),
  // a picked / pasted file: bytes don't travel as JSON — a data URL (photos shrunk) saved on the PC
  'attach:saveBlob': (bytes: Uint8Array, type: string, name?: string) => saveBlob(rpc, bytes, type, name),
  'fs:watch': () => undefined,
  'fs:unwatch': () => undefined,
  'notify:done': () => undefined,
  'notify:task': () => undefined,
  'sounds:system': () => [],
  'tests:list': () => [],
  'keys:last': () => null,
  'cache:last': () => null,
  'ping:list': () => [],
  'serverTests:list': () => ({}),
  'cloud:status': () => ({ server: '', signedIn: false, auto: false }),
  'auth:status': () => ({ loggedIn: true }),
  'setup:status': () => [],
  'app:pendingUpdate': () => null,
  'editor:context': () => undefined,
  'clipboard:text': () => navigator.clipboard?.readText?.() ?? '',
  'clipboard:files': () => [],
  'shell:open': (url: string) => window.open(url, '_blank'),
};

const gitCache = new Map<string, { at: number; value: unknown }>();

/**
 * The PC sends only the last turns of a chat (phoneOffset = index of the first one): the store here holds them from 0,
 * so live updates (turnsFrom — absolute) are shifted by the chat's offset.
 */
const offsets = new Map<string, number>();
function shift(s: any) {
  if (!s || typeof s !== 'object' || !Array.isArray(s.turns)) return s;
  if (typeof s.phoneOffset === 'number') {
    offsets.set(s.sessionId, s.phoneOffset);
    const { phoneOffset: _o, ...rest } = s;
    return { ...rest, olderOnPc: s.phoneOffset };
  }
  const off = offsets.get(s.sessionId) ?? 0;
  if (s.turnsFrom === undefined || !off) return s;
  const from = s.turnsFrom - off;
  return from >= 0 ? { ...s, turnsFrom: from } : { ...s, turns: s.turns.slice(-from), turnsFrom: 0 };
}

/** How long the Insider «ИИ-чат» waits for the PC to confirm it got a call. */
const ACK_PUBLIC_MS = 15_000;
/** What the owner's PC answers for Insider (main/public-link.ts PUBLIC_ALLOWED) — the rest is answered here. */
const PUBLIC_ALLOWED = new Set(['state:get', 'agents:list', 'chat:exists', 'chat:open', 'chat:send', 'chat:interrupt', 'chat:restart', 'chat:autoApprove', 'chat:keepWarm', 'chat:stopTask', 'chat:mode', 'chat:options', 'chat:status', 'chat:commands', 'chat:permission', 'chat:seen', 'chat:image', 'chat:busyCount', 'chat:mcpList', 'chat:stripImages', 'attach:saveDataUrl', 'fs:image', 'usage:get']);
/** The editor's start-up asks for these too: harmless empty answers instead of «Из Insider недоступно». */
const PUBLIC_EMPTY: Record<string, unknown> = { 'problems:list': [], 'deploys:list': [], 'chat:list': [], 'fs:exists': false, 'files:search': [] };

let started = false;
export const wsBridge = {
  async invoke<T = any>(channel: string, ...args: unknown[]): Promise<T> {
    started = true;
    if (LOCAL[channel]) return (await LOCAL[channel](...args)) as T;
    if (PUBLIC && !PUBLIC_ALLOWED.has(channel)) {
      if (channel in PUBLIC_EMPTY) return PUBLIC_EMPTY[channel] as T;
      throw new Error(`Из Insider недоступно: ${channel}`);
    }
    if (channel === 'state:get') {
      const s = await rpc('state:get', []);
      const local = localLayout();
      // the phone's tabs follow the PC's: chats opened there since the last look are added, closed there — removed;
      // what was opened / closed on the phone stays as is. The very first time — exactly the PC's tabs.
      const pc: string[] = s.openChats ?? [];
      const seen = (local.pcOpenChats as string[] | undefined) ?? [];
      let open = (local.openChats as string[] | undefined) ?? pc;
      open = [...open.filter((id) => pc.includes(id) || !seen.includes(id)), ...pc.filter((id) => !seen.includes(id) && !open.includes(id))];
      const patch = { openChats: open, pcOpenChats: pc, activeChat: (local.activeChat as string | undefined) && open.includes(local.activeChat as string) ? local.activeChat : (s.activeChat && open.includes(s.activeChat) ? s.activeChat : open[0]) };
      localStorage.setItem(LOCAL_STATE, JSON.stringify({ ...local, ...patch }));
      // Insider gets a trimmed state (no favorites, groups…): the renderer still expects the lists
      const out = { favorites: [], groups: [], projects: [], ...s, ...local, ...patch, chatPanes: [], ...(phoneGroup !== undefined ? { activeGroup: phoneGroup } : {}) };
      lastState = JSON.stringify(out);
      return out as T;
    }
    // the tree asks git status of every project every 10 s: over the phone link once a minute per repo is plenty
    if (channel === 'git' && args[0] === 'status') {
      const key = String(args[1]);
      const hit = gitCache.get(key);
      if (hit && Date.now() - hit.at < 60_000) return hit.value as T;
      const value = await rpc(channel, args);
      gitCache.set(key, { at: Date.now(), value });
      return value as T;
    }
    if (channel === 'git') gitCache.clear(); // a commit / checkout / pull: fresh status next time
    const v = shift(await rpc(channel, args));
    if (channel === 'chat:open') subscribe(String(args[0]), true);
    if (channel === 'chat:new' && v && typeof v === 'object' && 'sessionId' in v) subscribe(String((v as any).sessionId), true);
    return v as T;
  },
  on(fn: (e: MainEvent) => void) {
    listeners.add(fn);
    return () => void listeners.delete(fn);
  },
  pathForFile: () => '',
};
