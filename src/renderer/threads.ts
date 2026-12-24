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
    result: tag(m[1], 'result'),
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
/** Several tasks seen at once (one write). */
export function markThreadsSeen(sessionId: string, ids: string[]) {
  const now = Date.now();
  localStorage.setItem(seenKey(sessionId), JSON.stringify({ ...threadSeen(sessionId), ...Object.fromEntries(ids.map((x) => [x, now])) }));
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

/** Background work a task started: a subagent (Agent / Task) or a background command (Bash run_in_background). */
export interface BgRef {
  /** The tool call that started it (BgTask.toolUseId of the live task). */
  toolId: string;
  kind: 'agent' | 'bash';
  title: string;
  agentType?: string;
  at: number;
  status: 'running' | 'done' | 'failed' | 'stopped';
  /** The task it was started for. */
  tag?: string;
  /** agentId / background command id — the <task-notification> names it. */
  taskId?: string;
  /** A sync agent's report (its tool result), or the <result> of the notification. */
  result?: string;
  summary?: string;
  outputFile?: string;
  doneAt?: number;
}

export interface QTask {
  /** Subagents and background commands started for this task, with their results (from the transcript). */
  bg?: BgRef[];
  /** Tags of later questions folded into this task (same agent, or Claude linked them «#qnew ↳ #qold»). */
  merged?: string[];
  /** The folded questions themselves (in order), for the list row. */
  parts?: string[];
  /** Why each folded tag joined: «Claude: ↳», «ответ на ❓», «скриншот / вывод / короткое», «тот же агент». */
  why?: Record<string, string>;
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
  const text = turnText(turn);
  // every task of this answer is only ⏳ (handed over, in work): the report is the news, not this
  // — unless «👉 Тебе сделать» asks for something real
  const todo = text.match(/Тебе сделать\**\s*\n+([\s\S]*?)(?:\n#{1,6}\s|\n\*\*[^\n]*\*\*\s*\n|$)/i)?.[1]?.trim() ?? '';
  const nothingToDo = !todo || /^(?:\d+\.\s*|[-*]\s*)?(?:Пока ничего|Ничего|Жди)/i.test(todo);
  const segs = tagSegments(text);
  if (segs.length && segs.every((s) => s.status === 'work') && nothingToDo) return true;
  // nothing to read or do yet: it opens with «Передал агенту…» (after its tag line «#qab12 ⏳ …», if any), or
  // «👉 Тебе сделать» says «Пока ничего» / «Ждите, пока агент сделает» / «жди отчёта»
  const body = text.replace(/^\s*(?:[*_#>\s]*)#q[0-9a-z]{4}\b.*(?:\n|$)/gm, '');
  return (
    /^\s*(?:#+\s*)?(?:\*\*)?(?:пере|от)дал[аи]? (?:задачу |правк\S* )?агент/i.test(body) ||
    /Тебе сделать\**\s*\n+\s*(?:\d+\.\s*|[-*]\s*)?(?:Пока ничего|Ничего|Жди)/i.test(text) ||
    /^\s*(?:[-*]\s*)?Жди(?:те)?,? (?:пока|отч[её]т)/im.test(body.slice(0, 400))
  );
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
  /** background work by its task id (agentId / background command id) — for the reports that come later */
  const bgById = new Map<string, BgRef[]>();
  /** the refs of an agent / command still waiting for its report (a resumed agent has one per SendMessage) */
  const waiting = (id: string | undefined) => (id ? (bgById.get(id) ?? []).filter((r) => r.status === 'running') : []);
  /** agent id → tags handed to it and not reported on yet */
  const agentTags = new Map<string, Set<string>>();
  /** [new tag, the task it continues] */
  const links: [string, string][] = [];
  /** guesses from the message alone (a screenshot, terminal output, an answer to ❓): Claude's own reply overrules them */
  const guessLinks: [string, string][] = [];
  /** short replies: linked only if Claude didn't answer them under their own tag */
  const maybeLinks: [string, string][] = [];
  const shortOnes = new Set<string>();
  /** tags Claude answered with a block of their own */
  const ownBlock = new Set<string>();
  let lastTag: string | undefined;
  /** the task Claude answered last (its latest tag line): a screenshot / short reply goes there, not to an old group */
  let lastAnsweredTag: string | undefined;
  /** the latest turn with an answer: its ❓ is what a short reply answers */
  let lastAnswerTurn = -1;
  const isContinuation = (text: string) => {
    const body = questionBody(text);
    if (!body) return true;
    if (/^\S+@[\w.-]+:[^\n]*[#$]\s/.test(body) || /^(?:PS [A-Z]:\\|[A-Z]:\\[^\n]*>)/.test(body)) return true;
    // a short order («запусти мои задачи», «проверь сервер») is a new task, not a reply
    if (body.length <= 30 && !/\?/.test(body.slice(0, -1)) && !ORDER.test(body)) {
      shortOnes.add(text);
      return true;
    }
    return false;
  };
  const add = (tag: string, e: TaskEvent) => {
    const t = byTag.get(tag);
    if (!t) return;
    t.events.push(e);
    t.lastAt = Math.max(t.lastAt, e.at);
    t.status = e.status ?? (e.live ? 'work' : 'done');
  };
  turns.forEach((turn, i) => {
    const prompts = [{ prompt: turn.prompt, at: turn.startedAt }, ...(turn.more ?? []).map((m) => ({ prompt: m.prompt, at: m.at }))];
    // reports of background work started earlier (<task-notification>): status, summary, result, output file
    for (const p of prompts)
      for (const n of notes(p.prompt)) {
        for (const r of waiting(n.taskId)) {
        r.status = n.status === 'completed' ? 'done' : n.status === 'failed' || n.status === 'killed' ? 'failed' : n.status === 'stopped' ? 'stopped' : r.status;
        r.summary = n.summary ?? r.summary;
        // «the report was delivered as a message» — the report itself comes from that message (below / earlier)
        if (n.result && !/report was delivered to you as a message/i.test(n.result)) r.result = n.result;
        r.outputFile = n.outputFile ?? r.outputFile;
        r.doneAt = p.at;
        }
      }
    for (const h of turn.handbacks ?? []) {
      // the report came before the notification: refs already marked done by it get the report too
      const refs = waiting(h.from).length ? waiting(h.from) : (bgById.get(h.from) ?? []).filter((r) => r.doneAt === undefined || r.doneAt >= h.at - 60_000).slice(-1);
      for (const r of refs) {
      r.result = h.text;
      if (r.status === 'running') r.status = 'done';
      r.doneAt ??= h.at;
      }
    }
    // a subagent's final report comes as its own message («<agent-message from="id"> … The report follows:» + the
    // report indented by two spaces); the notification only points there
    for (const p of prompts)
      for (const m of p.prompt.matchAll(/<agent-message from="([^"]+)">[\s\S]*?The report follows:\n([\s\S]*?)(?:<\/agent-message>|$)/g)) {
        for (const r of waiting(m[1])) {
        r.result = m[2].replace(/^ {2}/gm, '').trim();
        if (r.status === 'running') r.status = 'done';
        r.doneAt ??= p.at;
        }
      }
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
      } else {
        byTag.set(tag, { tag, question: text, at: p.at, lastAt: p.at, events: [{ kind: 'ask', turnIndex: i, at: p.at, text }], status: 'wait' });
        // a message that only carries something for the task going on — pasted terminal output, a screenshot without
        // words, a short «зашёл, что дальше» — belongs to the previous task, not a new one
        // a short message right after Claude asked something (❓) is the answer to it: «2», «да», «первый вариант»
        // — only a ❓ from Claude's latest answer (not an old one left hanging)
        const asking = [...byTag.values()].find(
          (x) => x.tag !== tag && x.status === 'ask' && x.events.some((e) => e.kind === 'answer' && e.turnIndex === lastAnswerTurn) && p.at - x.lastAt < 6 * 3600_000,
        );
        if (asking && questionBody(text).length <= 120) guessLinks.push([tag, asking.tag]);
        else {
          const target = lastAnsweredTag ?? lastTag;
          const recent = target && p.at - (byTag.get(target)?.lastAt ?? 0) < CONTINUE_MS;
          if (target && recent && isContinuation(text)) (shortOnes.has(text) ? maybeLinks : guessLinks).push([tag, target]);
        }
      }
      lastTag = tag;
    }
    const answer = turnText(turn);
    const at = turn.answeredAt ?? turn.startedAt;
    // «#qnew ⏳ ↳ #qold …»: Claude says a new question continues a task already going
    for (const m of answer.matchAll(/#(q[0-9a-z]{4})\b[^\n#]{0,12}?(?:↳|→)\s*#(q[0-9a-z]{4})\b/g)) links.push([m[1], m[2]]);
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
    for (const x of segs) ownBlock.add(x.tag);
    for (const x of segs) add(x.tag, { kind: 'answer', turnIndex: i, at, text: x.text, status: x.status, live: turn.live });
    if (answer) {
      const status = turn.live ? 'work' : undefined;
      // the questions of this turn without a block of their own: the whole answer, done or only handed over
      for (const tag of askedHere.filter((t) => !segs.some((x) => x.tag === t))) add(tag, { kind: 'answer', turnIndex: i, at, text: answer, status: status ?? (handedOff ? 'work' : 'done'), live: turn.live });
      // an agent's report: for what was handed to it (still working on something — ⏳)
      if (!segs.length) for (const tag of reported) if (!askedHere.includes(tag)) add(tag, { kind: 'answer', turnIndex: i, at, text: answer, status: status ?? (handedOff ? 'work' : 'done'), live: turn.live });
    }
    if (answer && !turn.live) lastAnswerTurn = i;
    if (answer) lastAnsweredTag = segs.length ? segs[segs.length - 1].tag : askedHere[askedHere.length - 1] ?? lastAnsweredTag;
    // background work started in this turn goes to the task whose tag line came last before it in the answer
    // («#qab12 ⏳ …» then the Agent / Bash call); without one — to the latest question of this turn
    let owner: string | undefined;
    const fallback = askedHere[askedHere.length - 1] ?? [...reported][0];
    for (const it of turn.items) {
      if (it.kind === 'text') {
        const tags = [...it.text.matchAll(/#(q[0-9a-z]{4})\b/g)].map((m) => m[1]).filter((x) => byTag.has(x));
        if (tags.length) owner = tags[tags.length - 1];
        continue;
      }
      if (it.kind !== 'tool') continue;
      const ref = bgRefOf(it, turn.startedAt);
      // the tag written into the agent's task / message names it best (Claude is told to put it there)
      // (the message / prompt first: a summary may mention the task it relates to rather than its own)
      const detail = it.detail ?? '';
      const body = detail.slice(Math.max(0, detail.search(/"(message|prompt)"\s*:/)));
      const tagIn = (x: string) => [...x.matchAll(/#(q[0-9a-z]{4})\b/g)].map((m) => m[1]).find((x) => byTag.has(x));
      const named = ref ? tagIn(body) ?? tagIn(detail) : undefined;
      const t = ref && byTag.get(named ?? owner ?? fallback ?? '');
      if (!ref || !t) continue;
      ref.tag = t.tag;
      (t.bg ??= []).push(ref);
      if (ref.taskId) bgById.set(ref.taskId, [...(bgById.get(ref.taskId) ?? []), ref]);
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
  // Claude's tag lines decide: «#qnew ↳ #qold» joins (links); a block of its own without ↳ («#qnew ⏳ Разбираюсь…»)
  // means Claude took it as a separate task — then the guesses don't apply (a screenshot of a new problem is not a
  // continuation of the previous task)
  const linkedFrom = new Set(links.map(([t]) => t));
  const separate = new Set([...ownBlock].filter((t) => !linkedFrom.has(t)));
  mergeTasks(byTag, bgById, [
    ...links.map(([a, b]): Link => [a, b, 'Claude связал: ↳']),
    ...guessLinks.filter(([t]) => !separate.has(t)).map(([a, b]): Link => [a, b, guessWhy(byTag.get(a)?.question ?? '')]),
    ...maybeLinks.filter(([t]) => !ownBlock.has(t)).map(([a, b]): Link => [a, b, 'короткая реплика без своего ответа']),
  ]);
  // ⏳ «передал агенту» is over when everything handed over for it has reported (the report turn often answers under
  // another tag, so the task itself never gets its ✓ line)
  for (const t of byTag.values()) if (t.status === 'work' && t.bg?.length && t.bg.every((b) => b.status !== 'running') && !t.events.some((e) => e.live)) t.status = 'done';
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

/** A tool call that starts background work, as a BgRef (status from the call itself; reports update it later). */
function bgRefOf(it: TurnItemTool, at: number): BgRef | undefined {
  const detail = it.detail ?? '';
  let input: any = {};
  try {
    input = JSON.parse(detail || '{}');
  } catch {
    /* cut: the fields below fall back to regexps */
  }
  const field = (name: string) => input[name] ?? detail.match(new RegExp(`"${name}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`))?.[1];
  if (it.name === 'Agent' || it.name === 'Task') {
    const async = /async agent launched|running in (the )?background/i.test(it.output ?? '');
    return {
      toolId: it.id,
      kind: 'agent',
      title: field('description') || it.summary,
      agentType: field('subagent_type'),
      at,
      status: !it.done ? 'running' : it.error ? 'failed' : async ? 'running' : 'done',
      result: async ? undefined : it.output,
      taskId: agentIdOf(it),
    };
  }
  if (it.name === 'SendMessage') {
    const to = field('to');
    if (!to) return undefined;
    const msg = String(field('summary') || field('message') || it.summary).replace(/\n/g, ' ');
    return { toolId: it.id, kind: 'agent', title: 'Агенту: ' + msg.slice(0, 120), at, status: it.error ? 'failed' : 'running', taskId: to };
  }
  if (it.name === 'Bash' && (input.run_in_background === true || /"run_in_background"\s*:\s*true/.test(detail))) {
    return {
      toolId: it.id,
      kind: 'bash',
      title: field('description') || String(field('command') ?? it.summary).slice(0, 140),
      at,
      status: it.error ? 'failed' : 'running',
      taskId: it.output?.match(/ID:\s*([A-Za-z0-9_-]+)/)?.[1],
      outputFile: it.output?.match(/(?:written to|output file)[:\s]+(\S+)/i)?.[1]?.replace(/[.,]$/, ''),
    };
  }
  return undefined;
}

/** A follow-up sent to the agent still busy with an earlier question, within this long: one job. */
const SAME_JOB_MS = 3 * 3600_000;

/**
 * One job asked in several messages gets several tags. Folded into the earliest task: questions handed to the same
 * agent (Agent, then SendMessage to it) close together, and the ones Claude linked itself («#qnew ↳ #qold»).
 */
type Link = [string, string, string];
/** A short order is a task of its own even when short. */
const ORDER = /^(?:(?:и|а|ну|давай|теперь|ещё|еще)\s+)?(запусти|открой|сделай|проверь|добавь|убери|покажи|удали|посмотри|посомтри|глянь|выполни|закрой|почини|исправь|найди|настрой|переделай|напиши)/i;
/** A screenshot / short reply joins the task Claude answered last only this soon after it. */
const CONTINUE_MS = 30 * 60_000;
const guessWhy = (q: string) => {
  const body = questionBody(q);
  if (!body) return 'скриншот / файл без текста';
  if (/^\S+@[\w.-]+:/.test(body) || /^(?:PS [A-Z]:|[A-Z]:\\)/.test(body)) return 'вывод терминала';
  return body.length <= 120 ? 'ответ на вопрос Claude (❓)' : 'продолжение';
};
/** A follow-up sent to a busy agent joins its task only if it reads as a follow-up, not as a new order. */
const followUpLike = (q: string) => {
  const body = questionBody(q);
  return body.length <= 60 && !/^(и\s+(вот\s+)?ещ[её]|ещ[её]\s|а\s)/i.test(body) && !ORDER.test(body);
};

function mergeTasks(byTag: Map<string, QTask>, bgById: Map<string, BgRef[]>, links: Link[]) {
  const why = new Map<string, string>();
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    let r = x;
    while (parent.has(r)) r = parent.get(r)!;
    return r;
  };
  /** a message joins one task only: a second link from it would bridge two different topics into one */
  const joined = new Set<string>();
  const union = (a?: string, b?: string, reason = '') => {
    if (!a || !b || !byTag.has(a) || !byTag.has(b) || joined.has(a)) return;
    let ra = find(a);
    let rb = find(b);
    if (ra === rb) return;
    joined.add(a);
    if (!why.has(a)) why.set(a, reason);
    if (!why.has(b)) why.set(b, `через #${a}: ${reason}`);
    if (byTag.get(rb)!.at < byTag.get(ra)!.at) [ra, rb] = [rb, ra];
    parent.set(rb, ra);
  };
  for (const [a, b, reason] of links) union(a, b, reason);
  for (const refs of bgById.values()) {
    const sorted = [...refs].sort((x, y) => x.at - y.at);
    // only while the agent was still busy with the earlier one: a finished agent reused later for another job is not it
    for (let i = 1; i < sorted.length; i++) {
      const prev = sorted[i - 1];
      const cur = sorted[i];
      const busy = prev.doneAt === undefined ? prev.status === 'running' : prev.doneAt > cur.at;
      if (busy && cur.at - prev.at < SAME_JOB_MS && followUpLike(byTag.get(cur.tag ?? '')?.question ?? '')) union(cur.tag, prev.tag, 'тот же агент, ещё работал');
    }
  }
  for (const tag of [...byTag.keys()]) {
    const root = find(tag);
    if (root === tag) continue;
    const t = byTag.get(tag)!;
    const r = byTag.get(root)!;
    // its question becomes a follow-up of the main task
    r.events.push(...t.events.map((e) => (e.kind === 'ask' ? { ...e, kind: 'followup' as const } : e)));
    r.events.sort((x, y) => x.at - y.at);
    if (t.bg?.length) r.bg = [...(r.bg ?? []), ...t.bg].sort((x, y) => x.at - y.at);
    // the latest news decides the status
    if (t.lastAt > r.lastAt) {
      r.lastAt = t.lastAt;
      r.status = t.status;
    }
    r.merged = [...(r.merged ?? []), tag, ...(t.merged ?? [])];
    r.why = { ...(r.why ?? {}), ...(t.why ?? {}), [tag]: why.get(tag) || 'связан с задачей' };
    r.parts = [...(r.parts ?? []), t.question, ...(t.parts ?? [])];
    byTag.delete(tag);
  }
}

/** The words of a question: without its attachment list («Вложения: - путь»). */
export function questionBody(text: string): string {
  return text
    .replace(/\n*(?:Вложения|Attachments):\s*\n(?:\s*-\s+[^\n]*\n?)*/gi, '')
    .replace(/^🖼 ×\d+$/m, '')
    .trim();
}

/** How a question reads in a list: its words, or what it carried when there are none. */
export function questionLabel(text: string): string {
  const body = questionBody(text);
  if (body) return body;
  const files = (text.match(/^\s*-\s+\S/gm) ?? []).length || Number(text.match(/🖼 ×(\d+)/)?.[1] ?? 0);
  return files ? `🖼 вложени${files === 1 ? 'е' : 'я'}${files > 1 ? ' ×' + files : ''}` : '🖼 скриншот / файл';
}
