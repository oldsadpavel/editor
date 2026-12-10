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

export function computeTasks(turns: Turn[]): QTask[] {
  const byTag = new Map<string, QTask>();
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
    const segs = tagSegments(answer).filter((s) => byTag.has(s.tag));
    const at = turn.answeredAt ?? turn.startedAt;
    // Claude didn't mark its answer, but the turn had exactly one tagged question: the whole answer is for it
    if (!segs.length && askedHere.length === 1 && answer) segs.push({ tag: askedHere[0], status: turn.live ? undefined : undefined, text: answer });
    for (const s of segs) {
      const t = byTag.get(s.tag)!;
      t.events.push({ kind: 'answer', turnIndex: i, at, text: s.text, status: s.status, live: turn.live });
      t.lastAt = Math.max(t.lastAt, at);
      t.status = s.status ?? (turn.live ? 'work' : 'done');
    }
  });
  return [...byTag.values()].sort((a, b) => b.lastAt - a.lastAt);
}

export const isNewAnswer = (t: QTask, seen: Record<string, number>) => t.events.some((e) => e.kind === 'answer' && e.at > (seen[t.tag] ?? 0));
