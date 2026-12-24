// Types shared between the Electron main process and the renderer.

export type ChatStatus = 'idle' | 'running' | 'waiting' | 'error';

export interface FileEdit {
  path: string;
  /** Number of individual replacements (MultiEdit counts every edit). */
  count: number;
  /** Whole-file writes (Write tool). */
  writes: number;
  firstAt: number;
  lastAt: number;
}

export interface TurnItemText { kind: 'text'; text: string }
/** The model's visible reasoning (extended thinking). */
export interface TurnItemThinking { kind: 'thinking'; text: string }
export interface TurnItemTool {
  kind: 'tool';
  id: string;
  name: string;
  summary: string;
  path?: string;
  error?: boolean;
  /** What the tool answered when it failed (e.g. why a file couldn't be written). */
  errorText?: string;
  done?: boolean;
  /** Full call details (command, pattern, url, prompt…) for the expanded view. */
  detail?: string;
  /** What the tool returned (trimmed). */
  output?: string;
  /** Live activity of a subagent (Agent/Task): its texts and tool calls. */
  sub?: string[];
  /** AskUserQuestion: what Claude asked and what the user answered. */
  qa?: AskedQuestion[];
}

/** One question of AskUserQuestion with its options and the user's answer (once given). */
export interface AskedQuestion {
  question: string;
  header?: string;
  options: { label: string; description?: string }[];
  multi?: boolean;
  answer?: string;
  note?: string;
}

/** One change Claude made to a file: replacements (Edit/MultiEdit) or the whole new content (Write). */
export interface FileChange {
  tool: string;
  at: number;
  edits?: { old: string; new: string; all?: boolean }[];
  content?: string;
}

/** An answer saved to favorites; its text is kept, so it stays readable when the chat is closed. */
export interface FavoriteAnswer {
  id: string;
  sessionId: string;
  cwd: string;
  chatTitle: string;
  /** Identifies the turn: question time + text (turn ids change between a live run and a transcript reload). */
  startedAt: number;
  prompt: string;
  answer: string;
  savedAt: number;
}
export type TurnItem = TurnItemText | TurnItemThinking | TurnItemTool;

/** A task (Задачи): title, description with pictures (Markdown), subtasks, a due date with a reminder. */
export interface Task {
  id: string;
  title: string;
  body: string;
  subtasks: { id: string; text: string; done: boolean }[];
  /** When to remind (ms). */
  due?: number;
  done: boolean;
  createdAt: number;
  /** Last edit (merging with the cloud copy: the newer edit wins). */
  updatedAt?: number;
  doneAt?: number;
  /** The reminder for this due date was shown. */
  notifiedAt?: number;
  /** A message to send to the source chat («▶ Выполнить в чате и закрыть»); `!…` is a bash-mode command. */
  command?: string;
  /** The chat answer it was made from. */
  source?: { sessionId: string; cwd: string; chatTitle: string; turnStartedAt: number; prompt: string };
}

/** The coding agent a chat runs with: Claude Code (the SDK) or another CLI agent run headless. */
export type AgentId = 'claude' | 'codex' | 'gemini' | 'opencode' | 'aider';
export interface AgentModel { id: string; name: string }
export interface AgentInfo {
  id: AgentId;
  name: string;
  installed: boolean;
  version?: string;
  /** Logged in / has a key. */
  ready: boolean;
  status: string;
  models: AgentModel[];
  install?: string;
  login?: string;
  /** Where its API keys go (Aider). */
  keysFile?: string;
}

/** Claude's own task checklist (TodoWrite). */
export interface TodoItem {
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
  activeForm?: string;
}

/** A command run in bash mode (`!command`): run here, its output goes to Claude with the next question. */
export interface ShellRun {
  command: string;
  output: string;
  code?: number | null;
  running?: boolean;
}

/** A background task of the Claude process (Bash run_in_background, subagent…). */
export interface BgTask {
  id: string;
  description: string;
  status: 'running' | 'completed' | 'failed' | 'stopped';
  startedAt: number;
  kind?: string;
  summary?: string;
  outputFile?: string;
  progress?: string;
  /** The Agent/Task call that started it (subagents). */
  toolUseId?: string;
  /** Model the subagent runs on: from its replies, or asked for in the Agent call / inherited from the chat until it answers. */
  model?: string;
  /** The model is only expected (not seen in a reply yet). */
  modelGuess?: boolean;
  /** A command, not an agent: `model` is the chat model that started it. */
  launcher?: boolean;
}

export interface TurnAttachment {
  kind: 'image' | 'file';
  /** File on disk (pasted/attached in this editor). */
  path?: string;
  /** Image stored only inside the transcript (e.g. pasted in the terminal): entry uuid + content block index. */
  ref?: { uuid: string; index: number };
  mediaType?: string;
}

export interface Turn {
  id: string;
  prompt: string;
  images: number;
  attachments?: TurnAttachment[];
  /** Further questions sent before Claude answered: Claude Code answers them together, so they share this turn. */
  more?: { prompt: string; at: number; attachments?: TurnAttachment[]; pending?: boolean }[];
  startedAt: number;
  /** Time of the last assistant output in this turn. */
  answeredAt?: number;
  items: TurnItem[];
  /** History compactions that happened during this answer. */
  compacts?: CompactMark[];
  /** The model's safeguards stopped the answer and Claude Code switched models (the new model re-reads the whole context). */
  fallbacks?: { from?: string; to?: string; category?: string; at: number }[];
  /** Final reports of subagents (hand-back messages) that arrived during this answer. */
  handbacks?: { from: string; text: string; at: number }[];
  /** Claude's latest task checklist in this answer. */
  todos?: TodoItem[];
  /** Bash-mode command (`!…`) — this turn is a local command, not a question. */
  shell?: ShellRun;
  /** Bash-mode commands whose output was passed to Claude together with this question. */
  shellContext?: string[];
  edits: FileEdit[];
  /** Files the assistant only read (shown as secondary links). */
  reads: string[];
  /** Turn is still being produced by a running query. */
  live?: boolean;
  error?: string;
  costUsd?: number;
  /** Tokens spent on this answer (all API calls of the turn). */
  tokens?: TurnTokens;
  /** Every API call of this answer: when it came and what it cost (the token badge shows how the total grew). */
  tokenLog?: TokenLogEntry[];
  /** Models that produced this answer (e.g. claude-fable-5-1), in order of first use. */
  models?: string[];
}

export interface TokenLogEntry extends TurnTokens {
  at: number;
  model?: string;
  /** Part of cacheWrite written with the 1-hour TTL (billed 2x input instead of 1.25x). */
  cacheWrite1h?: number;
}

export interface TurnTokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** Claude Code is compacting (summarizing) the chat history because the context is full. */
export interface CompactState {
  since: number;
  /** Context size before compaction, when known — drives the time estimate. */
  preTokens?: number;
  trigger?: 'auto' | 'manual';
}

/** A compaction that happened: shown as a mark in the answer where it occurred. */
export interface CompactMark {
  at: number;
  trigger?: 'auto' | 'manual';
  preTokens?: number;
  postTokens?: number;
  durationMs?: number;
  failed?: string;
}

export interface ChatSnapshot {
  sessionId: string;
  /** Compaction in progress (big progress bar in the chat). */
  compacting?: CompactState;
  /** Background tasks of the Claude process. */
  tasks?: BgTask[];
  /** Claude Code's guess of the next question (Tab puts it into the field). */
  suggestion?: string;
  /** Context size of the last request, to estimate how long a compaction takes. */
  contextTokens?: number;
  /** «🔥 держать кэш»: a ping after 58 min of quiet while the cache (1 h) is still alive. */
  keepWarm?: boolean;
  /** «👥 Публичный»: open to every Insider super-admin (written from Insider → «ИИ-чат»), runs on this PC. */
  isPublic?: boolean;
  /** Claude found the latest question belongs to another chat (suggest_move_to_chat): the card offers to move it. */
  moveSuggestion?: MoveSuggestion;
  /** When the prompt cache was last touched (the last request to the model), and the last warming ping. */
  cacheAt?: number;
  warmedAt?: number;
  /** Outputs of `!` commands not sent to Claude yet (they go with the next message). */
  shellPending?: number;
  cwd: string;
  title: string;
  status: ChatStatus;
  turns: Turn[];
  /** The coding agent the chat runs with (Claude Code unless set). */
  agent?: AgentId;
  /**
   * Live updates carry only the last few turns: `turns` then starts at index turnsFrom of the whole list
   * (turnsTotal long); the renderer keeps the earlier ones it already has. Absent = the full list.
   */
  turnsFrom?: number;
  turnsTotal?: number;
  /** Reasoning being streamed right now (shown open until the answer or the next block comes). */
  partialThinking?: string;
  /** Streaming text not yet committed into a turn item. */
  partial?: string;
  permissionMode?: string;
  /** Model alias for this chat (fable/opus/sonnet/haiku); undefined = Claude Code default. */
  model?: string;
  /** Reasoning effort for this chat; undefined = Claude Code default. */
  effort?: string;
  /** Every permission request is approved automatically (and logged). */
  autoApprove?: boolean;
  /** Remote Control on: the session is reachable from claude.ai/code and the Claude app. */
  remote?: boolean;
  /** Claude in Chrome: the browser extension's tools (open pages, click, read, fill forms) — `claude --chrome`. */
  chrome?: boolean;
  /** The answer stopped at a usage limit: when the chat goes on by itself (ms). */
  limitResumeAt?: number;
  /** MCP connectors of this chat that need a sign-in (or failed); `waiting` — signing in now, checked every 10 s. */
  mcpAuth?: { name: string; status: string; waiting?: boolean; asked?: boolean }[];
  /** Permission decisions in this chat, oldest first. */
  approvals: ApprovalEntry[];
  pending: PermissionRequest[];
}

export interface ApprovalEntry {
  at: number;
  sessionId: string;
  /** Turn (question) during which the permission was requested. */
  turnId?: string;
  tool: string;
  summary: string;
  /** auto — approved by the chat's auto-approve switch; allow/always/deny — the user's click. */
  decision: 'auto' | 'allow' | 'always' | 'deny';
}

/** Per-message options sent with a prompt. */
export interface SendOptions {
  permissionMode?: string;
  model?: string;
  effort?: string;
  attachments?: string[];
}

export type ColumnId = 'left' | 'center' | 'right';
export type MainBlock = 'tree' | 'chat' | 'editor';
export type Layout = Record<ColumnId, MainBlock>;

export interface PermissionRequest {
  id: string;
  sessionId: string;
  toolName: string;
  input: Record<string, unknown>;
  title?: string;
  hasSuggestions: boolean;
}

export interface PermissionAnswer {
  behavior: 'allow' | 'deny';
  always?: boolean;
  updatedInput?: Record<string, unknown>;
  message?: string;
}

export interface SessionInfo {
  sessionId: string;
  /** The agent of a chat that isn't Claude Code's. */
  agent?: AgentId;
  cwd: string;
  title: string;
  lastModified: number;
  createdAt?: number;
  gitBranch?: string;
}

export interface ChatMeta {
  seenAt?: number;
  completedAt?: number;
  lastError?: string;
}

export interface ProjectRef {
  path: string;
  name: string;
  /** Production domains/servers pinged by the Ping panel. */
  domains?: ProdTarget[];
  /** Ping interval in minutes (default 5). */
  pingMinutes?: number;
  /** Git origin recorded with saved settings: lets a restored setup clone a project that isn't on this machine. */
  git?: { remote: string; branch?: string; root: string };
}

export interface ProdTarget {
  id: string;
  /** https://site.ru (HTTP check + SSL expiry), host:port (TCP) or bare host/IP (ICMP ping). */
  target: string;
  name?: string;
}

export interface PingResult {
  targetId: string;
  project: string;
  target: string;
  name?: string;
  kind: 'http' | 'tcp' | 'icmp';
  ok: boolean;
  ms?: number;
  status?: number;
  detail?: string;
  at: number;
  /** Days until the HTTPS certificate expires. */
  certDays?: number;
  /** Recent results, oldest first (true = ok). */
  history: { ok: boolean; at: number; ms?: number }[];
  failStreak: number;
}

export interface DeployTarget {
  /** Site URL that should change after a push. */
  url: string;
  /** 'sha' — page must contain the pushed commit hash; 'change' — any content change counts. */
  mode: 'sha' | 'change';
  /** Smoke tests that run after the deploy is live. */
  tests: SmokeTest[];
  /** URL of the server's own test report (its suite, run by the deploy); polled after every deploy. */
  testsReport?: string;
}

/** Latest test run reported by the server (see server-tests.ts for the JSON protocol). */
export interface ServerTestReport {
  repo: string;
  url: string;
  commit?: string;
  status: 'running' | 'passed' | 'failed' | 'error';
  startedAt?: number;
  finishedAt?: number;
  durationMs?: number;
  tests: number;
  failures: number;
  errors: number;
  skipped: number;
  summary?: string;
  failed: { name: string; kind?: string; message?: string }[];
  detailsUrl?: string;
  fetchedAt?: number;
  /** The deploy (commit) this report is awaited for. */
  forSha?: string;
  /** The report couldn't be fetched (shown instead of the last known run). */
  fetchError?: string;
}

export interface SmokeTest {
  id: string;
  name: string;
  url: string;
  expectStatus: number;
  /** Text the response body must contain (optional). */
  contains?: string;
  /** Max response time in ms (optional). */
  maxMs?: number;
}

export interface TestResult {
  testId: string;
  repo: string;
  name: string;
  url: string;
  ok: boolean;
  status?: number;
  ms?: number;
  detail?: string;
  at: number;
  deployId?: string;
}

export type DeployState = 'pushed' | 'building' | 'deploying' | 'live' | 'failed' | 'stuck';

export interface DeployEvent {
  id: string;
  repo: string;
  branch: string;
  sha: string;
  pushedAt: number;
  sessionId?: string;
  state: DeployState;
  ci?: { state: 'pending' | 'success' | 'failure' | 'none'; url?: string; detail?: string };
  site?: { state: 'waiting' | 'updated' | 'unreachable' | 'none'; url?: string; checkedAt?: number; detail?: string };
  /** CI check runs (GitHub Actions jobs, including test jobs). */
  checks?: { name: string; state: 'pending' | 'success' | 'failure'; url?: string }[];
  tests?: { passed: number; failed: number; at: number };
  updatedAt: number;
}

export type ProblemSource = 'chat' | 'deploy' | 'keys' | 'auth' | 'fs' | 'app' | 'tests' | 'cache' | 'ping';

export interface Problem {
  id: string;
  source: ProblemSource;
  severity: 'error' | 'warning';
  title: string;
  detail?: string;
  at: number;
  sessionId?: string;
  path?: string;
  acknowledged?: boolean;
}

export type KeyStatus = 'expired' | 'expiring' | 'valid' | 'invalid' | 'unknown';

export interface FoundKey {
  id: string;
  file: string;
  line: number;
  name: string;
  kind: string;
  masked: string;
  status: KeyStatus;
  expiresAt?: number;
  note?: string;
}

export interface KeyScanResult {
  scannedAt: number;
  patterns: string[];
  roots: string[];
  filesScanned: string[];
  keys: FoundKey[];
}

export interface AuthStatus {
  loggedIn: boolean;
  email?: string;
  method?: string;
  orgName?: string;
  error?: string;
  cliPath?: string;
  /** Claude Code itself is missing: the editor offers to install it. */
  notInstalled?: boolean;
}

/** A saved workspace: a set of related projects with the chats and files that were open in it. */
export interface ProjectGroup {
  id: string;
  name: string;
  projects: ProjectRef[];
  favorites: string[];
  openChats: string[];
  activeChat?: string;
  /** Chats shown side by side in the chat panel (2+); activeChat is the focused one. Empty = one chat. */
  chatPanes?: string[];
  chatProject?: string;
  openFiles?: string[];
  activeFile?: string;
  treeOpen?: string[];
}

export interface AppState {
  /** Project groups; the active one's fields are mirrored into the top-level projects/openChats/… */
  groups?: ProjectGroup[];
  activeGroup?: string;
  projects: ProjectRef[];
  favorites: string[];
  openChats: string[];
  activeChat?: string;
  /** Chats shown side by side in the chat panel (2+); activeChat is the focused one. Empty = one chat. */
  chatPanes?: string[];
  /** Expanded questions per chat (turn ids), the most recently changed chats first; kept for the last 20 chats. */
  chatExpanded?: { id: string; turns: string[] }[];
  chatProject?: string;
  chatMeta: Record<string, ChatMeta>;
  /** «Answer ready» sound: default for all chats ('none' | 'synth:<name>' | 'file:<path>') and volume 0…1. */
  sound?: { default?: string; volume?: number };
  /** Windows / macOS pop-up when an answer is ready while the window is away (default on). */
  notifications?: boolean;
  /** Задачи: to-dos with due dates and reminders, made by hand or from a chat answer. */
  tasks?: Task[];
  /** An answer cut off by the usage limit goes on by itself after the reset (default on). */
  limitResume?: boolean;
  /** Connectors without a sign-in that the user hid from the «Войти» card. */
  mcpAuthHidden?: string[];
  /** Economy: 'ask' — confirm sending to an expensive model (Opus, Fable); 'block' — they are swapped for Sonnet. */
  economy?: 'off' | 'ask' | 'block';
  /** OpenRouter models shown in the model list (ids as OpenRouter names them). */
  openrouterModels?: string[];
  /** Topics set by hand in chats: chat id → turn id → topic name ("-" — taken out of any topic). */
  turnTopics?: Record<string, Record<string, string>>;
  /** Topics also from shared memory files, edited files, task numbers and pages (default on). */
  topicAuto?: boolean;
  /** Ids of deleted tasks, so a cloud copy doesn't bring them back. */
  tasksDeleted?: string[];
  /** A chat's own «answer ready» sound (absent — the default one). */
  chatSounds?: Record<string, string>;
  deployTargets: Record<string, DeployTarget>;
  githubToken?: string;
  /** Opt-in: use the github.com credential git already stores (Credential Manager) for CI status. */
  githubFromGit?: boolean;
  keyPatterns: string[];
  /** Files older than this many days count as cleanable AI cache (chat transcripts use cacheChatDays). */
  cacheDays?: number;
  cacheChatDays?: number;
  /** Permission mode for new chats; undefined = whatever Claude Code settings say. */
  defaultPermissionMode?: string;
  /** Setup checklist items the user marked as not needed. */
  setupDismissed?: string[];
  /** Model and effort for new chats; undefined = Claude Code default. */
  defaultModel?: string;
  defaultEffort?: string;
  defaultAutoApprove?: boolean;
  /** One-time data repairs already applied. */
  repairs?: string[];
  /** Per-chat model/effort chosen in the composer (remembered across restarts). */
  /** 📱 Control from the phone (MPI Remote through Insider) is allowed. Off by default. */
  remoteAccess?: boolean;
  /** «👥 Инсайдер» switch: public chats reachable from Insider («ИИ-чат»). Undefined = on. */
  publicAccess?: boolean;
  /** Cloud settings storage; the tokens themselves live encrypted in cloud-auth.bin, not here. */
  cloud?: { server: string; auto: boolean; email?: string; name?: string; lastSyncAt?: number; hash?: string; choiceMade?: boolean };
  chatModels?: Record<string, { model?: string; effort?: string; autoApprove?: boolean; remote?: boolean; chrome?: boolean; keepWarm?: boolean; isPublic?: boolean }>;
  favoriteAnswers?: FavoriteAnswer[];
  /** Claude in Chrome for new chats (default on). */
  defaultChrome?: boolean;
  /** Unsent text and attachments per chat. */
  drafts?: Record<string, { text: string; attachments: string[] }>;
  /** Files open in the editor and the active one, restored on start. */
  openFiles?: string[];
  activeFile?: string;
  /** Main window position/size, restored on start. */
  window?: { x?: number; y?: number; width: number; height: number; maximized?: boolean };
  ui: {
    layout: Layout;
    /** Relative widths of the bottom blocks shown side by side. */
    bottomFlex?: Record<string, number>;
    /** Bottom blocks take the whole center column (the center block is collapsed). */
    bottomMax?: boolean;
    /** Where the tool blocks (Настройка, Ошибки, Пинг…) live; on the right only one is open at a time. */
    toolDock?: 'bottom' | 'right';
    toolWidth?: number;
    /** Sort order of the project tree: per folder, with a default for the rest. */
    treeSort?: Record<string, TreeSort>;
    treeSortDefault?: TreeSort;
    /** Code editor: long lines wrap to the window width instead of scrolling sideways. */
    wordWrap?: boolean;
    /** Several chats side by side: 'auto' = columns while each gets ~380px, otherwise a grid / rows. */
    chatSplit?: 'auto' | 'cols' | 'rows';
    /** The code editor is hidden: the chat (or another block) takes its space. Opening a file shows it again. */
    editorHidden?: boolean;
    /** After `!` commands finish, send their output to Claude by itself (after a short countdown). Default on. */
    autoSendShell?: boolean;
    /** Задачи are shown in place of the code editor. */
    tasksOpen?: boolean;
    /** Top-bar buttons the user hid (panel ids, 'editor', 'meters', 'layout'). */
    hiddenButtons?: string[];
    /** Project tree: the selected row and the scroll position, restored after a restart. */
    treeSelected?: string;
    treeScroll?: number;
    /** Ctrl+wheel zoom of each block (tree, chat, editor, the tool panels); 1 = normal. */
    zoom?: Record<string, number>;
    /** Expanded tree folders (lower-case paths), restored on start. */
    treeOpen?: string[];
    leftWidth: number;
    rightWidth: number;
    bottomHeight: number;
    leftTab?: string;
    visible: Record<PanelId, boolean>;
  };
}

export type PanelId = 'setup' | 'tree' | 'chat' | 'problems' | 'keys' | 'deploys' | 'tests' | 'cache' | 'ping';

export interface DirEntry {
  name: string;
  path: string;
  dir: boolean;
  size?: number;
  mtime?: number;
}

export type TreeSortBy = 'name' | 'mtime' | 'size' | 'type';
export interface TreeSort {
  by: TreeSortBy;
  desc: boolean;
}

export type MainEvent =
  | { type: 'chat'; snapshot: ChatSnapshot }
  | { type: 'chatMeta'; sessionId: string; meta: ChatMeta }
  | { type: 'problems'; problems: Problem[] }
  | { type: 'deploys'; deploys: DeployEvent[] }
  | { type: 'keys'; result: KeyScanResult }
  | { type: 'tests'; results: TestResult[] }
  | { type: 'cache'; report: CacheReport }
  | { type: 'ping'; results: PingResult[] }
  | { type: 'appState'; state: AppState }
  | { type: 'usage'; usage: UsageInfo }
  | { type: 'update'; exe: string }
  | { type: 'fileChanged'; path: string }
  | { type: 'openFile'; path: string; line?: number }
  | { type: 'openChat'; sessionId: string }
  | { type: 'openTask'; id: string }
  | { type: 'toast'; text: string; kind?: 'error' }
  | { type: 'sessionsChanged'; cwd: string }
  | { type: 'cloud'; status: CloudStatus }
  | { type: 'serverTests'; reports: Record<string, ServerTestReport> }
  | { type: 'remoteLink'; status: RemoteLinkStatus }
  | { type: 'publicLink'; status: PublicLinkStatus };

/** The Insider link of public chats: the switch, the connection, who is in them now. */
export interface PublicLinkStatus {
  enabled: boolean;
  online: boolean;
  chats: number;
  viewers: { name: string; seen: number; chats: string[] }[];
}

/** The phone link (MPI Remote): the switch, the connection to socket.mrkt.ru, phones seen in the last minutes. */
export interface RemoteLinkStatus {
  enabled: boolean;
  state: 'off' | 'connecting' | 'online' | 'error';
  error?: string;
  phones: { name: string; seen: number }[];
}

/** One saved copy of the settings in the cloud. */
export interface CloudVersion {
  id: number | string;
  created_at: string | null;
  size: number;
  device?: string | null;
  app_version?: string | null;
}

/** Cloud settings storage (Insider or a self-hosted server/): who is signed in and how syncing goes. */
export interface CloudStatus {
  /** Base URL of the storage, e.g. https://parts.mrkt.ru (Insider) or your own server. */
  server: string;
  signedIn: boolean;
  email?: string;
  name?: string;
  /** Upload automatically after every settings change. */
  auto: boolean;
  lastSyncAt?: number;
  lastError?: string;
  /** Signed in on a machine that never synced while the cloud already has settings: the user picks a direction. */
  needsChoice?: boolean;
  remote?: CloudVersion | null;
  busy?: string;
}

export interface CacheCategory {
  id: string;
  title: string;
  paths: string[];
  /** safe — only regenerable/temporary data; caution — deleting loses history (chats, rewind). */
  safety: 'safe' | 'caution';
  note: string;
  files: number;
  bytes: number;
  cleanableFiles: number;
  cleanableBytes: number;
  /** Age threshold in days used for "cleanable"; 0 = rule is not age based (e.g. old versions). */
  days: number;
}

export interface CacheFile {
  path: string;
  bytes: number;
  mtime: number;
  category: string;
  cleanable: boolean;
}

export interface CacheReport {
  scannedAt: number;
  disk?: { path: string; free: number; total: number };
  categories: CacheCategory[];
  biggest: CacheFile[];
}

export type SetupAction =
  | { kind: 'login' }
  | { kind: 'installClaude' }
  | { kind: 'testsReport'; repo: string; suggested?: string; project: string; site?: string }
  | { kind: 'cloneProject'; name: string; remote: string; root: string; branch?: string }
  | { kind: 'addProject' }
  | { kind: 'githubAccess'; repo: string; github: string }
  | { kind: 'deployTarget'; repo: string }
  | { kind: 'addTest'; repo: string }
  | { kind: 'autoDeploySetup'; repo: string; site: string; project: string }
  | { kind: 'probeDeploy'; repo: string }
  | { kind: 'permissionMode'; current?: string; fromClaude?: string }
  | { kind: 'openPanel'; panel: PanelId; label: string }
  | { kind: 'projectSettings'; project: string };

export interface SetupItem {
  id: string;
  /** todo — needs your action now; ok — done; info — FYI. */
  level: 'todo' | 'ok' | 'info';
  group: string;
  title: string;
  detail?: string;
  action?: SetupAction;
  dismissable?: boolean;
}

export interface UsageWindow {
  /** Percent of the window already used, 0-100. */
  percent: number;
  resetsAt?: number;
}

/** claude.ai plan limits: the 5-hour session window and the weekly window (plus per-model weekly windows). */
export interface UsageInfo {
  available: boolean;
  plan?: string;
  session?: UsageWindow;
  week?: UsageWindow;
  models?: (UsageWindow & { name: string })[];
  extra?: { percent?: number; used?: number; limit?: number; currency?: string };
  checkedAt?: number;
  error?: string;
}

/** Spending of one chat in the current 5-hour window (an estimate by API prices: models weigh differently). */
export interface ChatSpend {
  id: string;
  title: string;
  cwd: string;
  /** Estimated cost, $ — the share of it is the chat's share of the window. */
  est: number;
  tokens: TurnTokens;
  models: Record<string, number>;
  tools: Record<string, number>;
  turns: { startedAt: number; prompt: string; est: number; tokens: number; tools: number; model?: string }[];
  /** Estimated cost per 15 minutes of the window, from its start. */
  timeline: number[];
  /** Every question of the window in time order (for the count and the dots on the timeline). */
  points?: { startedAt: number; prompt: string; est: number; tokens: number }[];
}

/** A scheduled prompt of a chat (CronCreate / ScheduleWakeup): what, when, still alive or not. */
export interface CronJob {
  chatId: string;
  chatTitle: string;
  id?: string;
  cron?: string;
  human?: string;
  prompt: string;
  recurring: boolean;
  createdAt: number;
  /** active | cancelled | expired (7 days) | stopped (the Claude process restarted: such jobs live only in it) | done */
  state: 'active' | 'cancelled' | 'expired' | 'stopped' | 'done';
  nextRun?: string;
}

/** «🔥 держать кэш»: the ping that keeps a chat's prompt cache alive (hidden from the chat, no sound, not a task). */
export const WARM_MARK = '[MPI: подогрев кэша]';
export const WARM_PROMPT = `${WARM_MARK} Служебный запрос редактора, чтобы кэш истории не остыл. Ничего не делай, ответь одним словом: ок`;
export const isWarmPing = (t: { prompt?: string }) => !!t.prompt?.startsWith(WARM_MARK);

export interface MoveSuggestion {
  targetId: string;
  targetTitle: string;
  reason: string;
  /** The turn whose question(s) go over (with their files). */
  turnId: string;
  at: number;
  state?: 'done' | 'dismissed';
}
