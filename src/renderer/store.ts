import { useRef, useSyncExternalStore } from 'react';
import { computeTasks, isHandoffOnly } from './threads';
import { newQTag, tagQuestion } from '../shared/qtag';
import { isWarmPing } from '../shared/types';
import type { AgentId, AgentInfo, Task } from '../shared/types';
import type {
  CloudStatus,
  ServerTestReport,
  AppState,
  AuthStatus,
  CacheReport,
  ChatMeta,
  ChatSnapshot,
  ColumnId,
  DeployEvent,
  Layout,
  MainBlock,
  SendOptions,
  Turn,
  KeyScanResult,
  MainEvent,
  PanelId,
  Problem,
  SessionInfo,
  SetupItem,
  PingResult,
  ProjectGroup,
  TestResult,
  UsageInfo,
} from '../shared/types';
import { bridge, call } from './api';
import { isImage } from './clipboard';
import { playDone, soundFor } from './sounds';

export interface OpenFile {
  path: string;
  text: string;
  savedText: string;
  mtime: number;
  binary: boolean;
  /** 'image' files are shown in the image viewer instead of the code editor. */
  kind?: 'text' | 'image';
  /** Changed on disk (by Claude or another program) and not looked at since. */
  unseen?: boolean;
  /** When the file last changed on disk while open (for «recently edited first»). */
  changedAt?: number;
  size?: number;
  changedOnDisk?: boolean;
  /** Bumped when the content is replaced from disk so the editor reloads its document. */
  version: number;
}

export interface ReplyQuote {
  turnId: string;
  startedAt: number;
  question: string;
  text: string;
  at: number;
  /** A part selected in the answer, not the whole answer. */
  selected?: boolean;
}

export interface Draft {
  text: string;
  attachments: string[];
}

export interface LightboxItem {
  /** URL to show (efile:// or data:). */
  src: string;
  /** File on disk, if any (needed for Paint / reveal). */
  path?: string;
}

export interface Store {
  app: AppState | null;
  /** MPI Remote / Insider «ИИ-чат»: the PC is not reachable — why (the composer is locked, nothing is queued). */
  pcOffline?: string;
  /** Coding agents besides Claude Code (installed, logged in, models). */
  agents: AgentInfo[];
  showAgents?: boolean;
  /** ⚙ OpenRouter window (key, models in the list). */
  showOpenRouter?: boolean;
  /** A model of another agent was picked in a chat: the confirmation dialog. */
  agentSwitch?: { sessionId: string; cwd: string; agent: AgentId; model: string };
  /** Задачи: the task shown on the right; the «new task» dialog (from a chat answer). */
  taskSelected?: string;
  taskDraft?: Partial<Task>;
  auth: AuthStatus | null;
  files: OpenFile[];
  activeFile?: string;
  reveal?: { path: string; line?: number; nonce: number };
  chats: Record<string, ChatSnapshot>;
  sessions: Record<string, SessionInfo[]>;
  problems: Problem[];
  deploys: DeployEvent[];
  tests: TestResult[];
  keys: KeyScanResult | null;
  cache: CacheReport | null;
  setup: SetupItem[];
  ping: PingResult[];
  /** Project whose settings dialog is open. */
  projectSettings?: string;
  /** The «Новый проект» dialog is open. */
  newProject?: boolean;
  /** 📊 window: spending / cron jobs. */
  statsOpen?: 'spend' | 'cron';
  /** Economy 'ask': the pending confirmation before an expensive model. */
  economyAsk?: { model?: string; resolve: (r: 'sonnet' | 'keep' | 'cancel') => void };
  /** Git status of the projects' files (lower-case path → code) and each project's branch, for the tree. */
  gitFiles: Record<string, import('./components/Git').GitCode>;
  gitBranches: Record<string, string>;
  gitDialog?: import('./components/Git').GitDialog;
  /** Turn to scroll to inside a chat (from the Files tab or a problem link). */
  focusTurn?: { sessionId: string; turnId: string; nonce: number };
  /** Bumped when an answer is marked read (unread counts recompute). */
  readsV?: number;
  /** «📥 Очередь»: questions waiting to be sent one by one (chat id → items). */
  queues: Record<string, QueuedPrompt[]>;
  queuePaused?: Record<string, boolean>;
  help?: string;
  toast?: { text: string; kind: 'info' | 'error'; nonce: number };
  lightbox?: { items: LightboxItem[]; index: number };
  usage: UsageInfo | null;
  /** Cloud settings storage status; showCloud opens its window. */
  cloud?: CloudStatus;
  showCloud?: boolean;
  /** The servers' own test runs after deploys, by repo. */
  serverTests: Record<string, ServerTestReport>;
  /** Chat whose MCP servers are shown (/mcp). */
  mcpFor?: string;
  /** Selected tree node (target folder for Ctrl+V). */
  treeSelected?: string;
  /** Unsent text and attachments per chat. */
  drafts: Record<string, Draft>;
  /** A newer build is installed (path of its exe): offer a restart. */
  update?: string;
  /** Chat whose /status (or /context) card is shown. */
  statusFor?: { sessionId: string; section?: 'context' };
  /** ↩ Reply: the answer (or a selected part of it) the next question in this chat refers to. */
  quotes?: Record<string, ReplyQuote>;
}

let state: Store = {
  queues: loadQueues(),
  queuePaused: Object.fromEntries(Object.keys(localStorage).filter((k) => k.startsWith('mpi.queuePaused.')).map((k) => [k.slice('mpi.queuePaused.'.length), true])),
  agents: [],
  gitFiles: {},
  gitBranches: {},
  app: null,
  auth: null,
  files: [],
  chats: {},
  sessions: {},
  problems: [],
  deploys: [],
  tests: [],
  keys: null,
  cache: null,
  setup: [],
  ping: [],
  usage: null,
  serverTests: {},
  drafts: {},
};

const listeners = new Set<() => void>();
export function set(patch: Partial<Store> | ((s: Store) => Partial<Store>)) {
  state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) };
  for (const l of listeners) l();
}
export const get = () => state;
// smoke tests (Playwright) read / patch the store from the page
(window as any).__mpiStore = { get, set };
function shallowEqual(a: unknown, b: unknown) {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => Object.is(x, b[i]));
  return false;
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

/** Selector hook. Results are cached per store version, and equal arrays keep their identity, so selectors may filter/map. */
export function useStore<T>(sel: (s: Store) => T): T {
  const cache = useRef<{ s: Store; v: T } | null>(null);
  return useSyncExternalStore(subscribe, () => {
    const c = cache.current;
    if (c && c.s === state) return c.v;
    const v = sel(state);
    cache.current = { s: state, v: c && shallowEqual(c.v, v) ? c.v : v };
    return cache.current.v;
  });
}

export function toast(text: string, kind: 'info' | 'error' = 'info') {
  set({ toast: { text, kind, nonce: Date.now() } });
  // MPI Remote sends the error messages it shows to Insider (src/mobile/log.ts)
  if (kind === 'error') (window as any).__mpiLog?.(text);
}

async function guard<T>(p: Promise<T>): Promise<T | undefined> {
  try {
    return await p;
  } catch (e: any) {
    toast(e.message ?? String(e), 'error');
    return undefined;
  }
}

// --- app state ----------------------------------------------------------------------------

export async function saveApp(patch: Partial<AppState>) {
  const app = { ...state.app!, ...patch };
  set({ app });
  await guard(call('state:set', patch));
  if (!('ui' in patch && Object.keys(patch).length === 1)) refreshSetup();
}

let setupTimer: ReturnType<typeof setTimeout> | null = null;
/** Recomputes the setup checklist (debounced): called after settings change and on relevant events. */
export function refreshSetup() {
  if (setupTimer) clearTimeout(setupTimer);
  setupTimer = setTimeout(async () => {
    const setup = await call<SetupItem[]>('setup:status').catch(() => null);
    if (setup) set({ setup });
  }, 400);
}

export function setUi(patch: Partial<AppState['ui']>) {
  void saveApp({ ui: { ...state.app!.ui, ...patch } });
}

/** Tool blocks that live at the bottom or in the right dock. */
export const TOOL_PANELS: PanelId[] = ['setup', 'problems', 'ping', 'deploys', 'tests', 'keys', 'cache'];

export function togglePanel(id: PanelId, value?: boolean) {
  const ui = state.app!.ui;
  const on = value ?? !ui.visible[id];
  const visible = { ...ui.visible, [id]: on };
  // The right dock is narrow: opening a tool block there closes the others.
  if (on && ui.toolDock === 'right' && TOOL_PANELS.includes(id)) for (const t of TOOL_PANELS) if (t !== id) visible[t] = false;
  setUi({ visible });
}

/** Moves all tool blocks to the bottom of the center column or to a narrow column on the right. */
export function setToolDock(dock: 'bottom' | 'right') {
  const ui = state.app!.ui;
  const visible = { ...ui.visible };
  if (dock === 'right') {
    // Keep just one open (the first visible), the dock shows one at a time.
    const first = TOOL_PANELS.find((t) => visible[t]);
    for (const t of TOOL_PANELS) visible[t] = t === first;
  }
  setUi({ toolDock: dock, visible, bottomMax: false });
}

export async function addProjects() {
  const dirs: string[] = (await guard(call('dialog:folder'))) ?? [];
  const projects = [...state.app!.projects];
  for (const d of dirs) {
    if (!projects.some((p) => p.path.toLowerCase() === d.toLowerCase())) projects.push({ path: d, name: d.split(/[\\/]/).pop() || d });
  }
  await saveApp({ projects, chatProject: state.app!.chatProject ?? projects[0]?.path });
}

export function toggleFavorite(path: string) {
  const fav = state.app!.favorites;
  void saveApp({ favorites: fav.includes(path) ? fav.filter((f) => f !== path) : [...fav, path] });
}

// --- project groups -----------------------------------------------------------------------

/** The active group's record, refreshed from the live top-level fields. */
function snapshotGroup(): ProjectGroup[] {
  const a = state.app!;
  return (a.groups ?? []).map((g) =>
    g.id === a.activeGroup
      ? { ...g, projects: a.projects, favorites: a.favorites, openChats: a.openChats, activeChat: a.activeChat, chatPanes: a.chatPanes, chatProject: a.chatProject, openFiles: state.files.map((f) => f.path), activeFile: state.activeFile, treeOpen: a.ui.treeOpen }
      : g,
  );
}

/** Activates a group: its projects, favorites, chats and files replace the current ones (which are saved into their group). */
export async function switchGroup(id: string) {
  const a = state.app!;
  if (id === a.activeGroup) return;
  const groups = snapshotGroup();
  const g = groups.find((x) => x.id === id);
  if (!g) return;
  for (const c of a.openChats) if (!g.openChats.includes(c)) void call('chat:close', c);
  for (const f of state.files) if (!(g.openFiles ?? []).includes(f.path)) void call('fs:unwatch', f.path);
  set({ files: [], activeFile: undefined, treeSelected: undefined });
  await saveApp({
    groups,
    activeGroup: id,
    projects: g.projects,
    favorites: g.favorites,
    openChats: g.openChats,
    activeChat: g.activeChat,
    chatPanes: g.chatPanes ?? [],
    chatProject: g.chatProject ?? g.projects[0]?.path,
    openFiles: g.openFiles ?? [],
    activeFile: g.activeFile,
    ui: { ...a.ui, treeOpen: g.treeOpen ?? [] },
  });
  // Always reopen: chats of the group we left were closed in the main process (see above), even if the UI still
  // has their old snapshot.
  for (const c of g.openChats) {
    const snap = await call<ChatSnapshot>('chat:open', c, state.chats[c]?.cwd).catch(() => null);
    if (snap) set((s) => ({ chats: { ...s.chats, [c]: snap } }));
  }
  for (const p of g.openFiles ?? []) if (await call<boolean>('fs:exists', p).catch(() => false)) await openFile(p);
  if (g.activeFile && state.files.some((f) => f.path === g.activeFile)) set({ activeFile: g.activeFile });
  for (const p of g.projects) void loadSessions(p.path);
  toast(`Группа «${g.name}»`);
}

export async function createGroup(name: string) {
  name = name.trim();
  if (!name) return;
  const id = crypto.randomUUID();
  const groups = [...snapshotGroup(), { id, name, projects: [], favorites: [], openChats: [] }];
  await saveApp({ groups });
  await switchGroup(id);
}

export async function renameGroup(id: string, name: string) {
  name = name.trim();
  if (!name) return;
  await saveApp({ groups: snapshotGroup().map((g) => (g.id === id ? { ...g, name } : g)) });
}

export async function deleteGroup(id: string) {
  const groups = snapshotGroup();
  if (groups.length <= 1) return toast('Последнюю группу удалить нельзя', 'error');
  const rest = groups.filter((g) => g.id !== id);
  if (id === state.app!.activeGroup) {
    await saveApp({ groups });
    await switchGroup(rest[0].id);
  }
  await saveApp({ groups: rest });
}

// --- files --------------------------------------------------------------------------------

/** Formats that are never text: opened straight in the system program. */
const SYSTEM_EXT = /\.(pdf|docx?|xlsx?|pptx?|odt|ods|rtf|zip|rar|7z|gz|tar|exe|msi|dll|mp4|mov|avi|mkv|webm|mp3|wav|ogg|flac|psd|ai|ttf|otf|woff2?)$/i;

export async function openInSystem(path: string) {
  if (await guard(call('shell:openPath', path)) !== undefined) toast(`Открыто в системной программе: ${path.split(/[\\/]/).pop()}`);
}

/**
 * Opens a file: text → code editor tab, image → image viewer tab, anything else binary → the system program
 * (no tab, the editor can't show it anyway).
 */
export async function openFile(path: string, line?: number) {
  if (state.app?.ui.editorHidden) setUi({ editorHidden: false });
  const existing = state.files.find((f) => f.path.toLowerCase() === path.toLowerCase());
  if (!existing) {
    if (isImage(path)) {
      const st = await guard(call<{ size: number; mtime: number }>('fs:stat', path));
      if (!st) return;
      void call('fs:watch', path);
      set((s) => ({ files: [...s.files, { path, text: '', savedText: '', mtime: st.mtime, size: st.size, binary: true, kind: 'image', version: 1 }] }));
    } else {
      if (SYSTEM_EXT.test(path)) return openInSystem(path);
      const r = await call<{ text: string; binary: boolean; mtime: number; size: number }>('fs:read', path).catch(() => null);
      if (!r || r.binary) return openInSystem(path);
      void call('fs:watch', path);
      set((s) => ({ files: [...s.files, { path, text: r.text, savedText: r.text, mtime: r.mtime, size: r.size, binary: false, kind: 'text', version: 1 }] }));
    }
  }
  const p = existing?.path ?? path;
  set({ activeFile: p, reveal: line ? { path: p, line, nonce: Date.now() } : state.reveal });
}

export function closeFile(path: string) {
  const f = state.files.find((x) => x.path === path);
  if (f && f.text !== f.savedText && !confirm(`Закрыть «${path.split(/[\\/]/).pop()}» без сохранения?`)) return;
  void call('fs:unwatch', path);
  set((s) => {
    const idx = s.files.findIndex((x) => x.path === path);
    const files = s.files.filter((x) => x.path !== path);
    const activeFile = s.activeFile === path ? files[Math.min(idx, files.length - 1)]?.path : s.activeFile;
    return { files, activeFile };
  });
}

export function editFile(path: string, text: string) {
  set((s) => ({ files: s.files.map((f) => (f.path === path ? { ...f, text } : f)) }));
}

export async function saveFile(path: string) {
  const f = state.files.find((x) => x.path === path);
  if (!f) return;
  const mtime = await guard(call<number>('fs:write', path, f.text));
  if (mtime === undefined) return;
  set((s) => ({ files: s.files.map((x) => (x.path === path ? { ...x, savedText: f.text, mtime, changedOnDisk: false } : x)) }));
}

export async function reloadFile(path: string) {
  const r = await guard(call<{ text: string; mtime: number; binary: boolean }>('fs:read', path));
  if (!r) return;
  set((s) => ({
    files: s.files.map((x) =>
      x.path === path ? { ...x, text: r.text, savedText: r.text, mtime: r.mtime, binary: r.binary, changedOnDisk: false, version: x.version + 1 } : x,
    ),
  }));
}

async function onFileChanged(path: string) {
  const f = state.files.find((x) => x.path.toLowerCase() === path.toLowerCase());
  if (!f) return;
  if (f.kind === 'image') {
    // Saved in Paint (or by Claude): bump the version so the viewer reloads the picture.
    const st = await call<{ size: number; mtime: number }>('fs:stat', f.path).catch(() => null);
    set((s) => ({ files: s.files.map((x) => (x === f ? { ...x, version: x.version + 1, size: st?.size ?? x.size, mtime: st?.mtime ?? x.mtime } : x)) }));
    markChanged(f.path);
    return;
  }
  const r = await call<{ text: string; mtime: number }>('fs:read', f.path).catch(() => null);
  if (!r || r.text === f.savedText) return;
  if (f.text === f.savedText) await reloadFile(f.path);
  else set((s) => ({ files: s.files.map((x) => (x.path === f.path ? { ...x, changedOnDisk: true } : x)) }));
  markChanged(f.path);
}

/** A change nobody looked at yet: highlighted until the tab is shown (the active tab in a focused window counts as seen). */
function markChanged(path: string) {
  const seen = state.activeFile === path && document.hasFocus();
  set((s) => ({ files: s.files.map((x) => (x.path === path ? { ...x, changedAt: Date.now(), unseen: !seen } : x)) }));
}

/** Showing a file clears its «changed, not seen» mark. */
listeners.add(() => {
  const f = state.activeFile && state.files.find((x) => x.path === state.activeFile && x.unseen);
  if (f && document.hasFocus()) set((s) => ({ files: s.files.map((x) => (x === f ? { ...x, unseen: false } : x)) }));
});
window.addEventListener('focus', () => {
  const f = state.activeFile && state.files.find((x) => x.path === state.activeFile && x.unseen);
  if (f) set((s) => ({ files: s.files.map((x) => (x === f ? { ...x, unseen: false } : x)) }));
});

// --- chats --------------------------------------------------------------------------------

export const chatMeta = (id: string): ChatMeta => state.app?.chatMeta[id] ?? {};

export function isUnread(id: string, s: Store = state) {
  const m = s.app?.chatMeta[id];
  return !!m?.completedAt && (!m.seenAt || m.completedAt > m.seenAt);
}

export async function loadSessions(cwd: string) {
  const list = await guard(call<SessionInfo[]>('chat:list', cwd));
  if (list) set((s) => ({ sessions: { ...s.sessions, [cwd]: list } }));
}

export async function openChat(id: string, cwd?: string) {
  // Always re-read: the title or history may have changed while the tab was closed.
  const wasOpen = state.app!.openChats.includes(id);
  if (!wasOpen || !state.chats[id]) {
    const snap = await guard(call<ChatSnapshot>('chat:open', id, cwd));
    if (!snap) return;
    set((s) => ({ chats: { ...s.chats, [id]: snap } }));
  }
  const openChats = state.app!.openChats.includes(id) ? state.app!.openChats : [...state.app!.openChats, id];
  await saveApp({ openChats, activeChat: id, chatPanes: panesWith(id) });
  if (!state.app!.ui.visible.chat) togglePanel('chat', true);
  markSeen(id);
}

// --- expanded questions are remembered ------------------------------------------------------

const EXPANDED_CHATS = 20;
const EXPANDED_TURNS = 60;
export const savedExpanded = (id: string) => state.app?.chatExpanded?.find((x) => x.id === id)?.turns;
let expandTimer: ReturnType<typeof setTimeout> | null = null;
/** Which questions of a chat are open; this chat moves to the front, the oldest beyond 20 chats are forgotten. */
export function saveExpanded(id: string, turns: string[]) {
  const rest = (state.app!.chatExpanded ?? []).filter((x) => x.id !== id);
  const chatExpanded = [{ id, turns: turns.slice(-EXPANDED_TURNS) }, ...rest].slice(0, EXPANDED_CHATS);
  set((s) => ({ app: s.app && { ...s.app, chatExpanded } }));
  if (expandTimer) clearTimeout(expandTimer);
  expandTimer = setTimeout(() => void call('state:set', { chatExpanded: state.app!.chatExpanded }), 600);
}

// --- several chats side by side ------------------------------------------------------------

export const MAX_CHAT_PANES = 6;
/** Panes after showing `id`: a chat already shown just gets focus; otherwise it takes the focused pane's place. */
function panesWith(id: string) {
  const p = state.app!.chatPanes ?? [];
  if (p.length < 2 || p.includes(id)) return p;
  const i = p.indexOf(state.app!.activeChat ?? '');
  const next = [...p];
  next[i >= 0 ? i : next.length - 1] = id;
  return next;
}

/** Opens a chat in a new pane next to the focused one (Ctrl+click on a tab, «Открыть рядом»). */
export async function openChatBeside(id: string, cwd?: string) {
  const a = state.app!;
  const panes = (a.chatPanes ?? []).length >= 2 ? [...a.chatPanes!] : a.activeChat && a.activeChat !== id ? [a.activeChat] : [];
  if (panes.includes(id)) return openChat(id, cwd);
  if (panes.length >= MAX_CHAT_PANES) return toast(`Рядом можно показать до ${MAX_CHAT_PANES} чатов — закройте одну из панелей`, 'error');
  if (!a.openChats.includes(id) || !state.chats[id]) {
    const snap = await guard(call<ChatSnapshot>('chat:open', id, cwd));
    if (!snap) return;
    set((s) => ({ chats: { ...s.chats, [id]: snap } }));
  }
  const at = panes.indexOf(a.activeChat ?? '');
  panes.splice(at >= 0 ? at + 1 : panes.length, 0, id);
  const openChats = state.app!.openChats.includes(id) ? state.app!.openChats : [...state.app!.openChats, id];
  await saveApp({ openChats, activeChat: id, chatPanes: panes.length >= 2 ? panes : [] });
  if (!state.app!.ui.visible.chat) togglePanel('chat', true);
  markSeen(id);
}

/** A new chat in a pane of its own next to the focused one. */
export async function newChatBeside(cwd: string) {
  const snap = await guard(call<ChatSnapshot>('chat:new', cwd));
  if (!snap) return;
  set((s) => ({ chats: { ...s.chats, [snap.sessionId]: snap } }));
  return openChatBeside(snap.sessionId, cwd);
}

/** Removes a pane (the chat stays open as a tab); one pane left = back to a single chat. */
export async function closePane(id: string) {
  const a = state.app!;
  const panes = (a.chatPanes ?? []).filter((x) => x !== id);
  const i = (a.chatPanes ?? []).indexOf(id);
  const activeChat = a.activeChat === id ? panes[Math.min(Math.max(i, 0), panes.length - 1)] : a.activeChat;
  await saveApp({ chatPanes: panes.length >= 2 ? panes : [], activeChat });
}

/** Clicking into a pane makes it the one the keyboard, Tab offers and «Пишете в» belong to. */
export function focusPane(id: string) {
  if (state.app!.activeChat === id) return;
  void saveApp({ activeChat: id });
  markSeen(id);
}

/** Scrolls a chat to the answer that started at `startedAt` (a task's link back to its answer). */
export function focusChatTurn(sessionId: string, startedAt: number) {
  const turn = state.chats[sessionId]?.turns.find((t) => t.startedAt === startedAt);
  if (turn) set({ focusTurn: { sessionId, turnId: turn.id, nonce: Date.now() } });
}

let agentsLoad: Promise<void> | null = null;
/** The other coding agents (cached in the main process; `refresh` re-checks installs and logins). */
export function loadAgents(refresh = false) {
  if (agentsLoad && !refresh) return agentsLoad;
  agentsLoad = call<AgentInfo[]>('agents:list', refresh).then((agents) => set({ agents }), () => {});
  return agentsLoad;
}

export async function newChat(cwd: string, agent?: AgentId, model?: string) {
  const snap = await guard(call<ChatSnapshot>('chat:new', cwd, agent, model));
  if (!snap) return;
  set((s) => ({ chats: { ...s.chats, [snap.sessionId]: snap } }));
  await saveApp({ openChats: [...state.app!.openChats, snap.sessionId], activeChat: snap.sessionId, chatPanes: panesWith(snap.sessionId) });
  return snap.sessionId;
}

/** The task Claude gets for wiring up an automatic deploy check (version marker on the site). */
function autoDeployPrompt(site: string) {
  const base = site.replace(/\/+$/, '');
  return [
    `Настрой автоматическую проверку деплоя этого проекта. Продакшен-сайт: ${base}`,
    '',
    'Цель: после каждого git push редактор должен сам понять, что на сайте уже работает новый коммит.',
    'Для этого сайт должен отдавать хэш коммита, из которого он собран (маркер версии).',
    '',
    '1. Разберись, на чём проект и как он деплоится (CI, Coolify, Docker, nginx, хостинг…).',
    `2. Сделай так, чтобы по адресу ${base}/version.json отдавался JSON {"commit":"<полный sha>","builtAt":"<ISO-время>"}.`,
    '   Хэш должен попадать на этапе сборки или деплоя (git rev-parse HEAD в CI, build-arg Docker, файл, который пишет скрипт деплоя),',
    '   а не вычисляться на сервере из папки, где может не быть .git. Если /version.json невозможен (например, роутинг SPA) — выбери',
    '   другой адрес или метатег на главной и объясни почему.',
    '3. Привяжи адрес: mcp__editor__set_deploy_target(url=<адрес маркера>, mode="sha").',
    `4. Добавь smoke-тест главной страницы: mcp__editor__add_smoke_test(name="Главная", url="${base}/", expectStatus=200).`,
    '5. Закоммить и запушь. Затем проверяй mcp__editor__check_deploy_target, пока адрес не отдаст новый хэш (деплой виден и во вкладке',
    '   «Деплои» редактора), и коротко сообщи результат.',
    '6. Если нужно моё действие (секреты, доступ к серверу, переменные в панели хостинга) — сообщи через mcp__editor__report_problem и опиши шаги.',
  ].join('\n');
}

/** The task Claude gets for publishing the server's test results after a deploy. */
function testsReportPrompt(site?: string) {
  return [
    'Настрой отчёт о тестах, которые сервер прогоняет при деплое этого проекта, чтобы редактор показывал результат сразу после деплоя.',
    '',
    '1. Разберись, где и как деплой запускает тесты (deploy-скрипт, CI, Coolify, Docker…). Если тестов при деплое нет — скажи и предложи, стоит ли добавить.',
    '2. Сделай, чтобы итог последнего прогона отдавался по URL в виде JSON:',
    '   {"commit":"<sha>","status":"running|passed|failed|error","startedAt":"<ISO>","finishedAt":"<ISO>","durationMs":0,',
    '    "tests":0,"failures":0,"errors":0,"skipped":0,"failed":[{"name":"Class::test","message":"…"}]}',
    `   Например файлом ${site ? site.replace(/\/+$/, '') + '/' : ''}tests.json, который пишет деплой после прогона (через tmp + mv). Сообщения упавших тестов могут содержать данные —`,
    '   если сайт публичный, отдавай только имена тестов без сообщений или закрой адрес авторизацией.',
    '3. Привяжи: mcp__editor__set_tests_report(url=<адрес>).',
    '4. Закоммить и запушь, дождись деплоя и проверь, что отчёт показывает прогон нового коммита. Коротко сообщи результат.',
  ].join('\n');
}

export async function startTestsReportSetup(project: string, site?: string) {
  if (!state.app!.ui.visible.chat) togglePanel('chat', true);
  await saveApp({ chatProject: project });
  const id = await newChat(project);
  if (!id) return;
  await renameChat(id, 'Автонастройка тестов после деплоя');
  await sendPrompt(id, testsReportPrompt(site), {});
  toast('Claude настраивает отчёт тестов — смотрите новый чат');
}

/** Opens a new chat in the project and hands Claude the deploy-check setup task. */
export async function startAutoDeploySetup(project: string, site: string) {
  if (!state.app!.ui.visible.chat) togglePanel('chat', true);
  await saveApp({ chatProject: project });
  const id = await newChat(project);
  if (!id) return;
  await renameChat(id, 'Автонастройка проверки деплоя');
  await sendPrompt(id, autoDeployPrompt(site), {});
  toast('Claude настраивает проверку деплоя — смотрите новый чат');
}

export async function closeChat(id: string) {
  const openChats = state.app!.openChats.filter((x) => x !== id);
  const panes = (state.app!.chatPanes ?? []).filter((x) => x !== id);
  const activeChat = state.app!.activeChat === id ? (panes.length >= 2 ? panes[0] : openChats[openChats.length - 1]) : state.app!.activeChat;
  await saveApp({ openChats, activeChat, chatPanes: panes.length >= 2 ? panes : [] });
  // the closed chat's history leaves memory too (reopening loads it again)
  if (!openChats.includes(id) && !panes.includes(id)) set((s) => {
    const { [id]: _gone, ...chats } = s.chats;
    return { chats };
  });
  void call('chat:close', id);
}

// --- «📥 Очередь»: separate questions (text + pictures each) sent one at a time -------------------------------
/**
 * Out of tokens (the usage limit), Enter puts a question into the chat's queue instead of sending it; «📥» does it
 * any time. A queued question goes when the chat is free and the limit is over (the «продолжай» of a cut-off answer
 * goes first), the next one only after its answer — separate questions, separate answers. Kept across restarts.
 */
export interface QueuedPrompt {
  id: string;
  text: string;
  attachments: string[];
  at: number;
}
const queueSentAt = new Map<string, number>();
function loadQueues(): Record<string, QueuedPrompt[]> {
  const out: Record<string, QueuedPrompt[]> = {};
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)!;
      if (!k.startsWith('mpi.queue.')) continue;
      const list = JSON.parse(localStorage.getItem(k) || '[]');
      if (Array.isArray(list) && list.length) out[k.slice('mpi.queue.'.length)] = list;
    }
  } catch {
    /* no storage */
  }
  return out;
}
function saveQueue(id: string, list: QueuedPrompt[]) {
  if (list.length) localStorage.setItem(`mpi.queue.${id}`, JSON.stringify(list));
  else localStorage.removeItem(`mpi.queue.${id}`);
  set((s) => ({ queues: { ...s.queues, [id]: list } }));
}
export const queueOf = (id: string, s: Store = state) => s.queues[id] ?? [];
export function enqueue(id: string, text: string, attachments: string[] = []) {
  // started by hand while there is no limit: hold it — a list of tasks to send when you say
  // (a new queue under the limit goes by itself after the reset)
  if (!queueOf(id).length) setQueuePaused(id, !limitedUntil());
  saveQueue(id, [...queueOf(id), { id: Math.random().toString(36).slice(2, 10), text, attachments, at: Date.now() }]);
}
/** A paused queue keeps its questions until «▶ отправлять» (or «отправить следующий»). */
export const isQueuePaused = (id: string, s: Store = state) => !!s.queuePaused?.[id];
export function setQueuePaused(id: string, on: boolean) {
  if (on) localStorage.setItem(`mpi.queuePaused.${id}`, '1');
  else localStorage.removeItem(`mpi.queuePaused.${id}`);
  set((s) => ({ queuePaused: { ...s.queuePaused, [id]: on } }));
}
/** «Отправить следующий»: the first question now (if the chat is answering, Claude Code queues it behind). */
export function sendQueuedNow(id: string) {
  const next = queueOf(id)[0];
  if (!next) return;
  unqueue(id, next.id);
  queueSentAt.set(id, Date.now());
  void sendPrompt(id, next.text, { attachments: next.attachments }).then((ok) => {
    if (!ok) saveQueue(id, [next, ...queueOf(id)]);
  });
}
export function unqueue(id: string, qid: string) {
  saveQueue(id, queueOf(id).filter((q) => q.id !== qid));
}
export function raiseQueued(id: string, qid: string) {
  const list = [...queueOf(id)];
  const i = list.findIndex((q) => q.id === qid);
  if (i > 0) [list[i - 1], list[i]] = [list[i], list[i - 1]];
  saveQueue(id, list);
}
/** Until when the usage limit holds (a chat cut off by it knows the reset time); undefined — not limited. */
export function limitedUntil(s: Store = state): number | undefined {
  const at = Math.max(0, ...Object.values(s.chats).map((c) => c?.limitResumeAt ?? 0));
  return at > Date.now() ? at : undefined;
}
setInterval(() => {
  if (limitedUntil()) return;
  for (const [id, list] of Object.entries(state.queues)) {
    const c = state.chats[id];
    const next = list[0];
    if (!c || !next || isQueuePaused(id)) continue;
    // free: not answering, not waiting for you, no «продолжай» of a cut-off answer still to go first
    if (c.status === 'running' || c.status === 'waiting' || c.limitResumeAt || c.compacting) continue;
    if (Date.now() - (queueSentAt.get(id) ?? 0) < 8000) continue;
    queueSentAt.set(id, Date.now());
    unqueue(id, next.id);
    void sendPrompt(id, next.text, { attachments: next.attachments }).then((ok) => {
      if (!ok) saveQueue(id, [next, ...queueOf(id)]); // not sent — back to the head of the queue
      else toast(`📥 Из очереди: «${next.text.replace(/\s+/g, ' ').slice(0, 50)}»`);
    });
  }
}, 3000);

// --- unread answers: an answer counts as read once you scrolled to it ----------------------------------------
interface ReadMarks {
  /** Answers before this moment count as read (the first look at a chat doesn't light up its whole history). */
  base: number;
  /** Answers read before read times were kept (counted as read for good). */
  ids: string[];
  /** turn id → how far it was read (its answeredAt then): more written into it later makes it unread again. */
  at?: Record<string, number>;
}
const reads = new Map<string, ReadMarks>();
function readMarks(id: string): ReadMarks {
  let r = reads.get(id);
  if (r) return r;
  try {
    r = JSON.parse(localStorage.getItem(`mpi.read.${id}`) || 'null') as ReadMarks | undefined;
  } catch {
    r = undefined;
  }
  if (!r) {
    r = { base: Date.now(), ids: [] };
    localStorage.setItem(`mpi.read.${id}`, JSON.stringify(r));
  }
  reads.set(id, r);
  return r;
}
/** A finished answer you haven't scrolled to yet. */
export function isTurnUnread(id: string, turn: Turn) {
  if (turn.live || !turn.answeredAt || !turn.items.some((i) => i.kind === 'text')) return false;
  // «передал агенту, пришлю отчёт» isn't an answer to read — the agent's report will be
  if (isHandoffOnly(turn) || isWarmPing(turn)) return false;
  const r = readMarks(id);
  if (turn.answeredAt <= r.base) return false;
  const readTo = r.at?.[turn.id];
  if (readTo !== undefined) return turn.answeredAt > readTo + 1000;
  return !r.ids.includes(turn.id);
}
export function unreadTurns(id: string, s: Store = state): Turn[] {
  return (s.chats[id]?.turns ?? []).filter((t) => isTurnUnread(id, t));
}
/**
 * «✓ прочесть все»: every answer of the chat counts as read — the given turns and everything still unread (the
 * «↓ N новых ответов» button goes too). One write; a full localStorage is reported instead of failing silently.
 */
export function markAllRead(id: string, turnIds: string[] = []) {
  const r = readMarks(id);
  const turns = state.chats[id]?.turns ?? [];
  const ids = new Set([...turnIds, ...unreadTurns(id).map((t) => t.id)]);
  const at = { ...(r.at ?? {}) };
  for (const t of turns) if (ids.has(t.id)) at[t.id] = Math.max(at[t.id] ?? 0, t.answeredAt ?? Date.now());
  r.at = Object.fromEntries(Object.entries(at).slice(-600));
  // by time too: whatever was answered until now stays read even if the turns are rebuilt (other ids after a reload)
  r.base = Math.max(r.base ?? 0, Date.now());
  try {
    localStorage.setItem(`mpi.read.${id}`, JSON.stringify(r));
  } catch (e: any) {
    toast('Не удалось сохранить отметки «прочитано»: ' + (e?.message ?? e), 'error');
  }
  set((s) => ({ readsV: (s.readsV ?? 0) + 1 }));
  markSeen(id);
}

export function markTurnRead(id: string, turnId: string) {
  const r = readMarks(id);
  const turn = state.chats[id]?.turns.find((t) => t.id === turnId);
  const to = turn?.answeredAt ?? Date.now();
  if ((r.at?.[turnId] ?? -1) >= to) return;
  // the latest 400 turns are remembered
  r.at = Object.fromEntries([...Object.entries(r.at ?? {}).filter(([k]) => k !== turnId), [turnId, to]].slice(-400));
  localStorage.setItem(`mpi.read.${id}`, JSON.stringify(r));
  set((s) => ({ readsV: (s.readsV ?? 0) + 1 }));
}

export function markSeen(id: string) {
  if (!isUnread(id)) return;
  const meta = { ...chatMeta(id), seenAt: Date.now() };
  set((s) => ({ app: { ...s.app!, chatMeta: { ...s.app!.chatMeta, [id]: meta } } }));
  void call('chat:seen', id);
}

export async function renameChat(id: string, title: string) {
  title = title.trim();
  if (!title) return;
  set((s) => ({
    chats: s.chats[id] ? { ...s.chats, [id]: { ...s.chats[id], title } } : s.chats,
    sessions: Object.fromEntries(Object.entries(s.sessions).map(([k, v]) => [k, v.map((x) => (x.sessionId === id ? { ...x, title } : x))])),
  }));
  await guard(call('chat:rename', id, title));
}

/** Sends a prompt; false (with an error toast) when it could not be sent, so the composer can keep the text. */
export async function sendPrompt(id: string, text: string, opts: SendOptions) {
  // economy «ask»: confirm before Opus / Fable (the chat's model when none is picked for this question)
  const { economyCheck } = await import('./components/Stats');
  const model = await economyCheck(opts.model ?? state.chats[id]?.model);
  if (model === null) return false;
  if (model !== (opts.model ?? state.chats[id]?.model)) opts = { ...opts, model };
  // «🧵 Задачи»: the question gets its tag, Claude marks its answers with it (Claude Code chats)
  if (!state.chats[id]?.agent || state.chats[id]?.agent === 'claude') text = text.trim() ? tagQuestion(text) : opts.attachments?.length ? newQTag() : text; // only files: a tag of its own too
  try {
    await call('chat:send', id, text, opts);
    return true;
  } catch (e: any) {
    toast(e.message ?? String(e), 'error');
    return false;
  }
}

export function setAutoApprove(id: string, on: boolean) {
  set((s) => (s.chats[id] ? { chats: { ...s.chats, [id]: { ...s.chats[id], autoApprove: on } } } : {}));
  void guard(call('chat:autoApprove', id, on));
}

export function setPublic(id: string, on: boolean) {
  set((s) => (s.chats[id] ? { chats: { ...s.chats, [id]: { ...s.chats[id], isPublic: on } } } : {}));
  void guard(call('chat:public', id, on));
}

export function setKeepWarm(id: string, on: boolean) {
  set((s) => (s.chats[id] ? { chats: { ...s.chats, [id]: { ...s.chats[id], keepWarm: on } } } : {}));
  void guard(call('chat:keepWarm', id, on));
}

export async function setRemote(id: string, on: boolean) {
  const ok = (await guard(call('chat:remote', id, on))) !== undefined;
  if (ok && on) toast('/RC: подключаюсь к claude.ai — через несколько секунд чат появится на claude.ai/code и в приложении Claude');
}

// --- drafts -------------------------------------------------------------------------------

const EMPTY_DRAFT: Draft = { text: '', attachments: [] };

/** Draft saved by a previous run (kept in the editor's state file, so it survives restarts). */
export function loadDraft(id: string): Draft {
  return state.app?.drafts?.[id] ?? EMPTY_DRAFT;
}

let draftTimer: ReturnType<typeof setTimeout> | null = null;
export function updateDraft(id: string, fn: (d: Draft) => Draft) {
  const next = fn(state.drafts[id] ?? loadDraft(id));
  set((s) => ({ drafts: { ...s.drafts, [id]: next } }));
  if (draftTimer) clearTimeout(draftTimer);
  draftTimer = setTimeout(() => {
    const drafts = { ...state.app?.drafts, ...state.drafts };
    for (const [k, d] of Object.entries(drafts)) if (!d.text && !d.attachments.length) delete drafts[k];
    set((s) => ({ app: s.app && { ...s.app, drafts } }));
    void call('state:set', { drafts }).catch(() => {});
  }, 400);
}

// --- session restore ----------------------------------------------------------------------

let persistTimer: ReturnType<typeof setTimeout> | null = null;
/** Open files and the active tab are saved (debounced) so they come back after a restart. */
function persistOpenFiles() {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    const patch = { openFiles: state.files.map((f) => f.path), activeFile: state.activeFile };
    set((s) => ({ app: s.app && { ...s.app, ...patch } }));
    void call('state:set', patch).catch(() => {});
  }, 500);
}

let lastFiles: string | undefined;
listeners.add(() => {
  const key = state.files.map((f) => f.path).join('|') + '#' + (state.activeFile ?? '');
  if (state.app && key !== lastFiles) {
    if (lastFiles !== undefined) persistOpenFiles();
    lastFiles = key;
  }
});

/** Expanded/collapsed folder in the project tree, remembered across restarts. */
export function setTreeOpen(path: string, open: boolean) {
  const key = path.toLowerCase();
  const list = state.app!.ui.treeOpen ?? [];
  if (open === list.includes(key)) return;
  setUi({ treeOpen: open ? [...list, key] : list.filter((p) => p !== key) });
}

// --- layout -------------------------------------------------------------------------------

export const LAYOUT_PRESETS: { id: string; label: string; layout: Layout }[] = [
  { id: 'code', label: 'Код в центре', layout: { left: 'tree', center: 'editor', right: 'chat' } },
  { id: 'chat', label: 'Чат в центре', layout: { left: 'tree', center: 'chat', right: 'editor' } },
  { id: 'chat-left', label: 'Чат слева', layout: { left: 'chat', center: 'editor', right: 'tree' } },
];

/** Puts `block` into `column`; whatever stood there takes the block's old place. */
export function moveBlock(block: MainBlock, column: ColumnId) {
  const layout = { ...state.app!.ui.layout };
  const from = (Object.keys(layout) as ColumnId[]).find((c) => layout[c] === block)!;
  if (from === column) return;
  [layout[from], layout[column]] = [layout[column], block];
  setUi({ layout });
}

// --- image viewer -------------------------------------------------------------------------

export function openLightbox(items: LightboxItem[], index = 0) {
  if (items.length) set({ lightbox: { items, index } });
}

/** A chat counts as "being read" only when its tab is active, the panel is open and the window has focus. */
export function chatIsVisible(id: string) {
  const shown = state.app?.activeChat === id || !!state.app?.chatPanes?.includes(id);
  return shown && !!state.app?.ui.visible.chat && document.hasFocus() && document.visibilityState === 'visible';
}

/** A live update came for a chat whose earlier turns we don't have: take the whole list once. */
const refetching = new Set<string>();
async function refetchChat(id: string) {
  if (refetching.has(id)) return;
  refetching.add(id);
  try {
    const snap = await call<ChatSnapshot>('chat:open', id, state.chats[id]?.cwd).catch(() => null);
    if (snap) set((s) => ({ chats: { ...s.chats, [id]: snap } }));
  } finally {
    refetching.delete(id);
  }
}

// --- events -------------------------------------------------------------------------------

function onEvent(e: MainEvent) {
  switch (e.type) {
    case 'chat': {
      const snap = e.snapshot;
      const prev = state.chats[snap.sessionId];
      if (snap.turnsFrom === undefined) set((s) => ({ chats: { ...s.chats, [snap.sessionId]: snap } }));
      else if (prev && prev.turns.length >= snap.turnsFrom) {
        const turns = prev.turns.slice(0, snap.turnsFrom).concat(snap.turns);
        set((s) => ({ chats: { ...s.chats, [snap.sessionId]: { ...snap, turns } } }));
      } else void refetchChat(snap.sessionId);
      return;
    }
    case 'chatMeta':
      // a fresh completion (not an old one re-sent): the chat's «answer ready» sound
      if (e.meta.completedAt && e.meta.completedAt > Date.now() - 15_000 && e.meta.completedAt !== state.app?.chatMeta[e.sessionId]?.completedAt) playDone(e.sessionId);
      set((s) => ({ app: s.app && { ...s.app, chatMeta: { ...s.app.chatMeta, [e.sessionId]: e.meta } } }));
      if (chatIsVisible(e.sessionId)) markSeen(e.sessionId);
      else notifyDone(e.sessionId);
      return;
    case 'openChat':
      void openChat(e.sessionId);
      return;
    case 'toast':
      toast(e.text, e.kind);
      return;
    case 'openTask':
      set({ taskSelected: e.id });
      setUi({ tasksOpen: true, editorHidden: false });
      return;
    case 'sessionsChanged':
      void loadSessions(e.cwd);
      return;
    case 'problems':
      set({ problems: e.problems });
      return;
    case 'deploys':
      set({ deploys: e.deploys });
      refreshSetup();
      return;
    case 'tests':
      set({ tests: e.results });
      return;
    case 'keys':
      set({ keys: e.result });
      refreshSetup();
      return;
    case 'ping':
      set({ ping: e.results });
      return;
    case 'usage':
      set({ usage: e.usage });
      return;
    case 'serverTests':
      set({ serverTests: e.reports });
      return;
    case 'cloud':
      set({ cloud: e.status, ...(e.status.needsChoice ? { showCloud: true } : {}) });
      return;
    case 'update':
      set({ update: e.exe });
      return;
    case 'appState':
      set((s) => ({ app: { ...e.state, ui: s.app?.ui ?? e.state.ui } }));
      refreshSetup();
      return;
    case 'cache':
      set({ cache: e.report });
      refreshSetup();
      return;
    case 'fileChanged':
      void onFileChanged(e.path);
      return;
    case 'openFile':
      void openFile(e.path, e.line);
      return;
  }
}

function notifyDone(id: string) {
  const chat = state.chats[id];
  // «без звука» on a chat means quiet altogether: no pop-up either
  if (!chat || state.app?.notifications === false || soundFor(id) === 'none') return;
  void call('notify:done', id, chat.status === 'error' ? 'Чат завершился с ошибкой' : 'Ответ готов', chat.title).catch(() => {});
}

export async function init() {
  bridge.on(onEvent);
  const app = await call<AppState>('state:get');
  set({ app });
  const [problems, deploys, tests, keys, cache] = await Promise.all([
    call<Problem[]>('problems:list'),
    call<DeployEvent[]>('deploys:list'),
    call<TestResult[]>('tests:list'),
    call<KeyScanResult | null>('keys:last'),
    call<CacheReport | null>('cache:last'),
  ]);
  set({ problems, deploys, tests, keys, cache, ping: await call<PingResult[]>('ping:list'), usage: await call<UsageInfo | null>('usage:get'), cloud: await call<CloudStatus>('cloud:status'), serverTests: await call<Record<string, ServerTestReport>>('serverTests:list') });
  if (state.cloud?.needsChoice) set({ showCloud: true });
  for (const id of app.openChats) {
    const snap = await call<ChatSnapshot>('chat:open', id).catch(() => null);
    if (snap) set((s) => ({ chats: { ...s.chats, [id]: snap } }));
  }
  // Editor tabs from the last run (files that no longer exist are skipped silently).
  for (const p of app.openFiles ?? []) {
    if (await call<boolean>('fs:exists', p).catch(() => false)) await openFile(p);
  }
  if (app.activeFile && state.files.some((f) => f.path === app.activeFile)) set({ activeFile: app.activeFile });
  for (const p of app.projects) void loadSessions(p.path);
  call<AuthStatus>('auth:status').then((auth) => set({ auth }));
  refreshSetup();
  call<string | null>('app:pendingUpdate').then((u) => u && set({ update: u }));
  window.addEventListener('focus', () => {
    for (const id of [state.app?.activeChat, ...(state.app?.chatPanes ?? [])]) if (id && chatIsVisible(id)) markSeen(id);
  });
}

/** The status shown for a chat: an idle one with background tasks still running (subagents, background commands)
 * shows as working — the spinner stays everywhere until they finish. */
export function shownStatus(c: ChatSnapshot | undefined): ChatSnapshot['status'] | undefined {
  if (!c) return undefined;
  if (c.status !== 'running' && c.status !== 'waiting' && c.tasks?.some((t) => t.status === 'running')) return 'running';
  return c.status;
}

// --- «🆕 в новый чат»: the cache of a long chat expired — go on in a fresh chat instead of rewriting the history ---

const HANDOFF_RULES_KEY = 'mpi.handoffRules';
export const DEFAULT_HANDOFF_RULES = [
  'Это продолжение прежнего чата с тем же названием: он закрыт, чтобы не платить за перезапись длинной истории в кэш.',
  'Не перечитывай его транскрипт целиком — открывай (Grep по ключевым словам, Read кусками) только если без прежнего контекста вопрос не решить.',
  'Сначала посмотри память проекта (CLAUDE.md, memory) — там решения и договорённости из прежних чатов.',
  'Незаконченные задачи из списка ниже не делай сам по себе — только если о них спрашивают.',
].join('\n');
export const handoffRules = () => localStorage.getItem(HANDOFF_RULES_KEY) ?? DEFAULT_HANDOFF_RULES;
export const saveHandoffRules = (text: string) =>
  text.trim() && text.trim() !== DEFAULT_HANDOFF_RULES ? localStorage.setItem(HANDOFF_RULES_KEY, text.trim()) : localStorage.removeItem(HANDOFF_RULES_KEY);

/** Claude Code keeps a chat's transcript at ~/.claude/projects/<cwd with : \\ / . turned into ->/<session>.jsonl. */
const transcriptHint = (cwd: string, id: string) => `~/.claude/projects/${cwd.replace(/[:\\/.]/g, '-')}/${id}.jsonl`;
const oneLine = (s: string, n: number) => {
  const x = s.replace(/\s+/g, ' ').trim();
  return x.length > n ? x.slice(0, n - 1) + '…' : x;
};

/** The note the new chat starts with: rules, where the old chat is, what was going on there. */
function handoffNote(old: ChatSnapshot): string {
  const turns = old.turns.filter((t) => !t.prompt.startsWith('[MPI: подогрев кэша]'));
  const open = computeTasks(turns).filter((t) => t.status === 'work' || t.status === 'wait' || t.status === 'ask');
  const recent = turns.slice(-5).map((t) => `- ${new Date(t.startedAt).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}: ${oneLine(t.prompt, 220)}`);
  const last = [...turns].reverse().find((t) => t.items.some((i) => i.kind === 'text'));
  const lastText = last ? last.items.filter((i) => i.kind === 'text').map((i) => (i as { text: string }).text).join('\n') : '';
  return [
    `[Продолжение чата «${old.title}»]`,
    handoffRules(),
    '',
    `Прежний чат: сессия ${old.sessionId}, транскрипт ${transcriptHint(old.cwd, old.sessionId)}`,
    recent.length ? `Последние вопросы там:\n${recent.join('\n')}` : '',
    open.length ? `Незаконченные задачи там:\n${open.map((t) => `- (${t.status === 'ask' ? 'ждала ответа пользователя' : 'в работе'}): ${oneLine(t.question, 200)}`).join('\n')}` : '',
    lastText ? `Конец последнего ответа там:\n> ${oneLine(lastText.slice(-700), 700)}` : '',
    '',
    '--- Вопрос ---',
  ]
    .filter((x, i, a) => x !== '' || a[i - 1] !== '')
    .join('\n')
    // no #q tags inside: the new question must get a tag of its own (tagQuestion skips text that already has one)
    .replace(/#q[0-9a-z]{4}\b/g, '');
}

/** A new chat with the same title, model and project replaces this one (which stays in «История»); the question goes there. */
export async function handoffToNewChat(oldId: string, text: string, opts: SendOptions): Promise<boolean> {
  const old = state.chats[oldId];
  if (!old) return false;
  const id = await newChat(old.cwd, old.agent, opts.model ?? old.model);
  if (!id) return false;
  await renameChat(id, old.title);
  const ok = await sendPrompt(id, `${handoffNote(old)}\n${text}`, { ...opts, model: opts.model ?? old.model, effort: opts.effort ?? old.effort });
  if (!ok) return false;
  void closeChat(oldId);
  // Claude Code names a new session by its first prompt: put the title back once the transcript exists
  setTimeout(() => void renameChat(id, old.title), 8000);
  toast(`🆕 Новый чат «${old.title}» — прежний закрыт (он в «Истории»)`);
  return true;
}

// --- «↪ Перенести в «…»»: a question asked in the wrong chat goes to the right one, with its files ------------------

/** The tab to make noticeable (the chat a question was just moved to). */
export function flashTab(id: string) {
  set({ flashTabId: id } as any);
  setTimeout(() => (get() as any).flashTabId === id && set({ flashTabId: undefined } as any), 8000);
}

export async function moveQuestion(fromId: string): Promise<boolean> {
  const from = state.chats[fromId];
  const sug = from?.moveSuggestion;
  if (!from || !sug) return false;
  const turn = from.turns.find((t) => t.id === sug.turnId) ?? from.turns[from.turns.length - 1];
  if (!turn) return false;
  const strip = (p: string) => p.replace(/\s*#q[0-9a-z]{4}\b\s*$/, '').replace(/^\[[^\]]+ · Insider\]\n/, '').trim();
  const text = [turn.prompt, ...(turn.more ?? []).map((m) => m.prompt)].map(strip).filter(Boolean).join('\n\n');
  const attachments = (turn.attachments ?? []).map((a) => a.path).filter((p): p is string => !!p);
  if (from.status === 'running') await call('chat:interrupt', fromId).catch(() => {});
  const ok = await sendPrompt(sug.targetId, `${text}\n\n(перенесено из чата «${from.title}»)`, { attachments });
  if (!ok) return false;
  await call('chat:moveState', fromId, 'done').catch(() => {});
  // the chat it went to: a tab of its own (not switched to), noticeable for a while
  const a = state.app!;
  if (!a.openChats.includes(sug.targetId)) await saveApp({ openChats: [...a.openChats, sug.targetId] });
  flashTab(sug.targetId);
  toast(`↪ Вопрос перенесён в «${sug.targetTitle}»`);
  return true;
}
