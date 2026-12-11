import { type QStatus, splitQTag, tagSegments } from '../shared/qtag';
import type { BgTask, Turn, TurnItemTool } from '../shared/types';

/**
 * «Поручения»: work Claude handed to background agents, followed through the chat.
 * - an Agent/Task call whose result names `agentId: X` opens assignment X (the user's question of that turn is the
 *   request, Claude's text in that turn — what it said when handing it over);
 * - SendMessage `{"to":"X"}` in a later turn is a follow-up (that turn's question and Claude's answer);
 * - a <task-notification> with <task-id>X</task-id> is X's report (Claude's text in that turn — the answer for you).
 * Everything comes from the turns, so old chats get their assignments too.
 */
export interface ThreadEvent {
  kind: 'dispatch' | 'followup' | 'report';
  turnIndex: number;
  at: number;
  /** What the user asked in that turn (dispatch / follow-up). */
  question?: string;
  /** Claude's text in that turn. */
  answer: string;
  /** Report: the task's status and one-line summary. */
  status?: string;
  summary?: string;
  outputFile?: string;
  live?: boolean;
}

export interface AgentThread {
  id: string;
  title: string;
  /** The request that started it. */
  request: string;
  startedAt: number;
  lastAt: number;
  events: ThreadEvent[];
  state: 'running' | 'done' | 'failed' | 'stopped' | 'silent';
}

/** The marker the editor adds to a follow-up typed into an assignment (stripped when shown). */
export const FOLLOWUP_NOTE = /\n*\(Это продолжение поручения агенту [^)]*\)\s*$/;

export const turnText = (t: Turn) =>
  t.items
    .filter((i) => i.kind === 'text')
    .map((i) => (i as { text: string }).text)
    .join('\n\n')
    .trim();

const agentIdOf = (t: TurnItemTool) => (t.name === 'Agent' || t.name === 'Task' ? t.output?.match(/agentId:\s*([A-Za-z0-9_-]+)/)?.[1] : undefined);
const sendTo = (t: TurnItemTool) => (t.name === 'SendMessage' ? (t.detail ?? t.summary).match(/"to"\s*:\s*"([^"]+)"/)?.[1] : undefined);

function notes(prompt: string) {
  if (!prompt.trimStart().startsWith('<task-notification>')) return [];
  const tag = (block: string, name: string) => block.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1]?.trim();
  return [...prompt.matchAll(/<task-notification>([\s\S]*?)<\/task-notification>/g)].map((m) => ({
    taskId: tag(m[1], 'task-id'),
    status: tag(m[1], 'status'),
    summary: tag(m[1], 'summary'),
    outputFile: tag(m[1], 'output-file'),
  }));
}

export function computeThreads(turns: Turn[], tasks: BgTask[] = []): AgentThread[] {
  const byId = new Map<string, AgentThread>();
  /** The user's own words: a notification turn (Claude reacting to another agent's report) shows that report's summary. */
  const asked = (p: string) => {
    const n = notes(p);
    return n.length ? '🔔 ' + n.map((x) => x.summary ?? 'отчёт фоновой задачи').join(' · ') : p.replace(FOLLOWUP_NOTE, '').trim();
  };
  /** What the user asked that led here: the nearest question before a notification turn. */
  const requestOf = (i: number) => {
    for (let j = i; j >= 0; j--) if (!notes(turns[j].prompt).length) return asked(turns[j].prompt);
    return asked(turns[i].prompt);
  };
  turns.forEach((turn, i) => {
    const answer = turnText(turn);
    const question = asked(turn.prompt);
    for (const it of turn.items) {
      if (it.kind !== 'tool') continue;
      const id = agentIdOf(it);
      if (id && !byId.has(id)) {
        byId.set(id, {
          id,
          title: it.summary || 'Агент',
          request: requestOf(i),
          startedAt: turn.startedAt,
          lastAt: turn.startedAt,
          events: [{ kind: 'dispatch', turnIndex: i, at: turn.startedAt, question: requestOf(i), answer, live: turn.live }],
          state: 'running',
        });
        continue;
      }
      const to = sendTo(it);
      const th = to ? byId.get(to) : undefined;
      if (th && !th.events.some((e) => e.turnIndex === i && e.kind === 'followup')) {
        th.events.push({ kind: 'followup', turnIndex: i, at: turn.startedAt, question, answer, live: turn.live });
        th.lastAt = turn.startedAt;
        th.state = 'running';
      }
    }
    for (const n of notes(turn.prompt)) {
      const th = n.taskId ? byId.get(n.taskId) : undefined;
      if (!th) continue;
      th.events.push({ kind: 'report', turnIndex: i, at: turn.startedAt, answer, status: n.status, summary: n.summary, outputFile: n.outputFile, live: turn.live });
      th.lastAt = turn.startedAt;
      th.state = n.status === 'completed' ? 'done' : n.status === 'failed' ? 'failed' : n.status === 'killed' || n.status === 'stopped' ? 'stopped' : th.state;
    }
  });
  // the live process knows best what is still working; without it, an agent quiet for 3 hours has no report coming
  for (const th of byId.values()) {
    const t = tasks.find((x) => x.id === th.id);
    if (t?.status === 'running') th.state = 'running';
    else if (th.state === 'running' && Date.now() - th.lastAt > 3 * 3600_000) th.state = 'silent';
  }
  return [...byId.values()].sort((a, b) => b.lastAt - a.lastAt);
}

/** When the user last opened each assignment of a chat: a report after that is «new». */
const seenKey = (sessionId: string) => `mpi.threadSeen.${sessionId}`;
export function threadSeen(sessionId: string, threads: { id?: string; tag?: string }[] = []): Record<string, number> {
  const raw = localStorage.getItem(seenKey(sessionId));
  // the first look at a chat: what's there already counts as seen — «new» is what comes after
  if (raw === null && threads.length) {
    const all = Object.fromEntries(threads.map((t) => [t.id ?? t.tag, Date.now()]));
    localStorage.setItem(seenKey(sessionId), JSON.stringify(all));
    return all;
  }
  try {
    return JSON.parse(raw || '{}');
  } catch {
    return {};
  }
}
export function markThreadSeen(sessionId: string, id: string) {
  localStorage.setItem(seenKey(sessionId), JSON.stringify({ ...threadSeen(sessionId), [id]: Date.now() }));
}
export const isNewReport = (th: AgentThread, seen: Record<string, number>) => th.events.some((e) => e.kind === 'report' && e.at > (seen[th.id] ?? 0));

// --- «🧵 Задачи»: questions grouped with their answers by the #q… tag -----------------------------------------

export interface TaskEvent {
  kind: 'ask' | 'followup' | 'answer';
  turnIndex: number;
  at: number;
  text: string;
  status?: QStatus;
  live?: boolean;
}

export interface QTask {
  tag: string;
  question: string;
  at: number;
  lastAt: number;
  events: TaskEvent[];
  /** The latest status Claude gave; none yet — waiting for the first answer. */
  status: QStatus | 'wait';
}

/** «Передал агенту», «агент работает», «пришлю отчёт» — work handed over, not done. */
const HANDED_OFF = /(?:пере|от)дал[аи]? (?:задачу )?агент|агент[уы]? (?:работа|переда)|пока ничего|пришлю отч[её]т|когда агент закончит|агент закончит|в работе у агента/i;

/** A turn that only hands work to an agent («передал агенту, пришлю отчёт») — not an answer to read yet. */
export function isHandoffOnly(turn: Turn): boolean {
  const toAgent = turn.items.some((i) => i.kind === 'tool' && (i.name === 'Agent' || i.name === 'Task' || i.name === 'SendMessage'));
  if (!toAgent) return false;
  // nothing to read or do yet: it opens with «Передал агенту…», or «👉 Тебе сделать» says «Пока ничего»
  const text = turnText(turn);
  return /^\s*(?:#+\s*)?(?:\*\*)?(?:пере|от)дал[аи]? (?:задачу |правк\S* )?агент/i.test(text) || /^\s*(?:#+\s*)?(?:👉\s*)?Тебе сделать\**\s*\n+\s*Пока ничего/i.test(text);
}

/**
 * Grouped by the #q tags. Claude doesn't always mark its answers (long chats keep their habits), so besides the tag
 * lines it also counts:
 * - tags named inside a line (a status table «| #qab12 | … | ✅ … |», a bullet) — that line, with its status mark;
 * - an unmarked answer — for every tagged question of that turn (⏳ if it only handed the work over);
 * - an agent's report — for the questions handed to that agent (Agent / SendMessage in their turn).
 */
export function computeTasks(turns: Turn[]): QTask[] {
  const byTag = new Map<string, QTask>();
  /** agent id → tags handed to it and not reported on yet */
  const agentTags = new Map<string, Set<string>>();
  const add = (tag: string, e: TaskEvent) => {
    const t = byTag.get(tag);
    if (!t) return;
    t.events.push(e);
    t.lastAt = Math.max(t.lastAt, e.at);
    t.status = e.status ?? (e.live ? 'work' : 'done');
  };
  turns.forEach((turn, i) => {
    const prompts = [{ prompt: turn.prompt, at: turn.startedAt }, ...(turn.more ?? []).map((m) => ({ prompt: m.prompt, at: m.at }))];
    const askedHere: string[] = [];
    for (const p of prompts) {
      const { text, tag } = splitQTag(p.prompt);
      if (!tag) continue;
      askedHere.push(tag);
      const t = byTag.get(tag);
      if (t) {
        t.events.push({ kind: 'followup', turnIndex: i, at: p.at, text: text.replace(/^↳\s*#q[0-9a-z]{4}:?\s*/, '') });
        t.lastAt = p.at;
        if (t.status === 'done') t.status = 'wait';
      } else byTag.set(tag, { tag, question: text, at: p.at, lastAt: p.at, events: [{ kind: 'ask', turnIndex: i, at: p.at, text }], status: 'wait' });
    }
    const answer = turnText(turn);
    const at = turn.answeredAt ?? turn.startedAt;
    // agents this turn handed work to, and agents whose report this turn is
    const handedTo = new Set<string>();
    for (const it of turn.items) if (it.kind === 'tool') for (const id of [agentIdOf(it), sendTo(it)]) if (id) handedTo.add(id);
    const reportOf = notes(turn.prompt).map((n) => n.taskId).filter((x): x is string => !!x);
    const reported = new Set<string>();
    for (const id of reportOf) for (const tag of agentTags.get(id) ?? []) reported.add(tag);
    for (const id of reportOf) agentTags.delete(id);
    // only handed over (nothing to read yet): the same rule as for unread answers
    const handedOff = isHandoffOnly(turn);
    const segs = tagSegments(answer).filter((x) => byTag.has(x.tag));
    for (const x of segs) add(x.tag, { kind: 'answer', turnIndex: i, at, text: x.text, status: x.status, live: turn.live });
    if (answer) {
      const status = turn.live ? 'work' : undefined;
      // the questions of this turn without a block of their own: the whole answer, done or only handed over
      for (const tag of askedHere.filter((t) => !segs.some((x) => x.tag === t))) add(tag, { kind: 'answer', turnIndex: i, at, text: answer, status: status ?? (handedOff ? 'work' : 'done'), live: turn.live });
      // an agent's report: for what was handed to it (still working on something — ⏳)
      if (!segs.length) for (const tag of reported) if (!askedHere.includes(tag)) add(tag, { kind: 'answer', turnIndex: i, at, text: answer, status: status ?? (handedOff ? 'work' : 'done'), live: turn.live });
    }
    // what this turn handed to agents waits for their reports
    for (const id of handedTo) {
      const set = agentTags.get(id) ?? new Set<string>();
      for (const tag of askedHere) set.add(tag);
      // still working on a reported question (handed again) — keep waiting for the next report
      for (const tag of reported) if (byTag.get(tag)?.status === 'work') set.add(tag);
      if (set.size) agentTags.set(id, set);
    }
  });
  // ❓ «нужен ты» is over once you wrote anything in this chat after that answer (the reply rarely carries the tag)
  const asked = turns.flatMap((t) => (t.prompt.startsWith('[MPI: подогрев кэша]') ? [] : [t.startedAt, ...(t.more ?? []).map((m) => m.at)]));
  for (const t of byTag.values()) {
    if (t.status !== 'ask') continue;
    const last = Math.max(...t.events.filter((e) => e.kind === 'answer').map((e) => e.at));
    if (asked.some((at) => at > last)) t.status = 'done';
  }
  return [...byTag.values()].sort((a, b) => b.lastAt - a.lastAt);
}

/** A new answer: after the last look, and a real one — «передал агенту» (⏳) isn't news yet, the report will be. */
export const isNewAnswer = (t: QTask, seen: Record<string, number>) => t.events.some((e) => e.kind === 'answer' && e.status !== 'work' && e.at > (seen[t.tag] ?? 0));
