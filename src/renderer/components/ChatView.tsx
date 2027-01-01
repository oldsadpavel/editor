import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { computeTopics, ownQuestion, splitReply, type Topic } from '../topics';
import { ContextMenu } from './ContextMenu';
import { Eye } from './Eye';
import { splitQTag } from '../../shared/qtag';
import { ThreadsBar } from './Threads';
import { isWarmPing } from '../../shared/types';
import { CACHE_TTL_MS, fmtUsd, historyCost } from '../../shared/pricing';
import type { ApprovalEntry, ChatSnapshot, FavoriteAnswer, FileEdit, PermissionRequest, Turn, TurnAttachment, TurnItem, TurnItemTool } from '../../shared/types';
import { call, fileUrl } from '../api';
import { ATTACH_MAX_FILES, isImage, pasteHasFiles, readPastedFiles } from '../clipboard';
import { isFavorite, openFavorite, removeFavorite, toggleFavorite } from '../favorites';
import { PlanCard, ShellCard, TasksBar, ThinkingBlock, TodoCard, ToolDetails, openClaudeConfig, rewindTo } from './ChatExtras';
import { enqueue, isTurnUnread, limitedUntil, markTurnRead, unreadTurns } from '../store';
import { QueueBar } from './QueueBar';
import { focusChatTurn, get, openChat, closeChat, newChat, loadDraft, saveExpanded, savedExpanded, markSeen, openFile, openInSystem, openLightbox, renameChat, saveApp, sendPrompt, set, setAutoApprove, setKeepWarm, setPublic, markAllRead, handoffToNewChat, handoffRules, saveHandoffRules, DEFAULT_HANDOFF_RULES, setUi, setRemote, toast, updateDraft, useStore, type LightboxItem, type ReplyQuote } from '../store';
import { Markdown, basename, formatDuration, formatTime, plural, relPath } from '../util';
import { DeployCard } from './Panels';
import { SoundButton } from './SoundButton';
import { ModelPicker } from './Agents';
import { RemindButton, TurnContext } from './Tasks';
import { fileIcon } from './icons';

const MODES = [
  { id: '', label: 'Как в настройках Claude', short: 'Режим' },
  { id: 'default', label: 'Спрашивать', short: 'Спрашивать' },
  { id: 'acceptEdits', label: 'Правки без вопросов', short: 'Правки' },
  { id: 'auto', label: 'Авто', short: 'Авто' },
  { id: 'plan', label: 'План', short: 'План' },
  { id: 'bypassPermissions', label: 'Без ограничений', short: 'Без огранич.' },
];

export const MODELS = [
  { id: '', label: 'Модель: по умолчанию', short: 'Модель' },
  { id: 'fable', label: 'Fable — самая сильная', short: 'Fable' },
  { id: 'opus', label: 'Opus — сложные задачи', short: 'Opus' },
  { id: 'sonnet', label: 'Sonnet — быстро и умно', short: 'Sonnet' },
  { id: 'haiku', label: 'Haiku — быстрее всех', short: 'Haiku' },
];

export const EFFORTS = [
  { id: '', label: 'Качество: по умолчанию', short: 'Качество' },
  { id: 'low', label: 'Быстро (low)', short: 'low' },
  { id: 'medium', label: 'Средне (medium)', short: 'medium' },
  { id: 'high', label: 'Тщательно (high)', short: 'high' },
  { id: 'xhigh', label: 'Очень тщательно (xhigh)', short: 'xhigh' },
  { id: 'max', label: 'Максимум (max)', short: 'max' },
];

/** Thumbnail/chip of an attachment; images from a transcript are fetched only when shown. */
function useAttachmentSrc(sessionId: string, a: TurnAttachment): string | undefined {
  const [src, setSrc] = useState<string | undefined>(a.path ? fileUrl(a.path) : undefined);
  useEffect(() => {
    if (a.path || !a.ref) return;
    let alive = true;
    void call<string | null>('chat:image', sessionId, a.ref.uuid, a.ref.index).then((u) => alive && u && setSrc(u));
    return () => {
      alive = false;
    };
  }, [sessionId, a.path, a.ref?.uuid, a.ref?.index]);
  return src;
}

function AttachmentThumb({ sessionId, a, onOpen }: { sessionId: string; a: TurnAttachment; onOpen: (src: string) => void }) {
  const src = useAttachmentSrc(sessionId, a);
  if (a.kind === 'file')
    return (
      <span className="att-chip" title={a.path} onClick={() => a.path && openFile(a.path)}>
        {fileIcon(a.path ?? '')} {basename(a.path ?? 'файл')}
      </span>
    );
  return (
    <span className="att-thumb" title={a.path ?? 'Картинка из истории'} onClick={() => src && onOpen(src)}>
      {src ? <img src={src} alt="" /> : <span className="spinner" />}
    </span>
  );
}

function TurnAttachments({ sessionId, list }: { sessionId: string; list: TurnAttachment[] }) {
  // Lightbox walks through every image of the turn; transcript-only images are resolved on open.
  const open = async (clicked: TurnAttachment) => {
    const images = list.filter((a) => a.kind === 'image');
    const items: LightboxItem[] = [];
    for (const a of images) {
      const src = a.path ? fileUrl(a.path) : await call<string | null>('chat:image', sessionId, a.ref!.uuid, a.ref!.index);
      if (src) items.push({ src, path: a.path });
    }
    openLightbox(items, Math.max(0, images.indexOf(clicked)));
  };
  return (
    <div className="att-row">
      {list.map((a, i) => (
        <AttachmentThumb key={i} sessionId={sessionId} a={a} onOpen={() => void open(a)} />
      ))}
    </div>
  );
}

function editLabel(e: FileEdit) {
  const parts: string[] = [];
  if (e.count) parts.push(`${e.count} ${plural(e.count, 'замена', 'замены', 'замен')}`);
  if (e.writes) parts.push(e.writes === 1 ? 'записан целиком' : `${e.writes} перезаписи`);
  return parts.join(' · ');
}

function aggregate(turns: Turn[]) {
  const map = new Map<string, FileEdit & { turns: string[] }>();
  for (const t of turns)
    for (const e of t.edits) {
      const key = e.path.toLowerCase();
      const ex = map.get(key);
      if (!ex) map.set(key, { ...e, turns: [t.id] });
      else {
        ex.count += e.count;
        ex.writes += e.writes;
        ex.lastAt = Math.max(ex.lastAt, e.lastAt);
        ex.firstAt = Math.min(ex.firstAt, e.firstAt);
        if (!ex.turns.includes(t.id)) ex.turns.push(t.id);
      }
    }
  return [...map.values()].sort((a, b) => b.lastAt - a.lastAt);
}

/**
 * Commands Claude asked the user to run themselves in an answer: `! cmd` in inline code or as lines of a code
 * block (Claude Code's bash mode). Returned as "!cmd", newest last answer only, without duplicates.
 */
function userCommands(turn: Turn): string[] {
  const out: string[] = [];
  const add = (raw: string) => {
    const cmd = raw.trim().replace(/^!\s*/, '');
    if (cmd && cmd.length < 2000 && !out.includes('!' + cmd)) out.push('!' + cmd);
  };
  for (const it of turn.items) {
    if (it.kind !== 'text') continue;
    // in the order they appear: lines of code blocks that start with !, and inline `! cmd`
    for (const m of it.text.matchAll(/```[^\n]*\n([\s\S]*?)```|`(!\s*[^`\n]+)`/g)) {
      if (m[2]) add(m[2]);
      else for (const line of m[1].split('\n')) if (/^\s*!\s*\S/.test(line)) add(line);
    }
  }
  return out;
}

/** Opens a separate window with what these answers changed in the file. */
function openDiff(sessionId: string, turnIds: string[], file: string) {
  call('chat:diff', sessionId, turnIds, file).catch((e) => toast(e.message, 'error'));
}

/** A background task finished (Bash run_in_background, subagent…): Claude Code tells the model with a <task-notification>. */
interface TaskNote {
  taskId?: string;
  status?: string;
  summary?: string;
  outputFile?: string;
}

function taskNotes(prompt: string): TaskNote[] | null {
  if (!prompt.trimStart().startsWith('<task-notification>')) return null;
  const tag = (block: string, name: string) => block.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1]?.trim();
  return [...prompt.matchAll(/<task-notification>([\s\S]*?)<\/task-notification>/g)].map((m) => ({
    taskId: tag(m[1], 'task-id'),
    status: tag(m[1], 'status'),
    summary: tag(m[1], 'summary'),
    outputFile: tag(m[1], 'output-file'),
  }));
}

const NOTE_STATUS: Record<string, string> = { completed: '✓ завершена', failed: '✕ с ошибкой', killed: '⏹ остановлена', running: '⏳ идёт' };

/** One line for the turn head: what finished, without the XML. */

/**
 * «↑ 2 новых ответа»: answers you haven't scrolled to yet. Shown in the chat you're in when the first of them is off
 * screen; a click brings it into view (it then counts as read).
 */
function JumpToUnread({ chat, scroller }: { chat: ChatSnapshot; scroller: React.RefObject<HTMLDivElement | null> }) {
  const unread = useStore((s) => (s.readsV, unreadTurns(chat.sessionId, s)));
  const [where, setWhere] = useState<'up' | 'down' | null>(null);
  const [pos, setPos] = useState<React.CSSProperties>({});
  const first = unread[0];
  useEffect(() => {
    const box = scroller.current;
    if (!box || !first) return void setWhere(null);
    const check = () => {
      const el = box.querySelector(`[data-turn-id="${CSS.escape(first.id)}"]`) as HTMLElement | null;
      if (!el) return setWhere('up'); // not rendered yet (an earlier page of the chat)
      const b = box.getBoundingClientRect();
      const r = el.getBoundingClientRect();
      const w = r.bottom < b.top + 40 ? 'up' : r.top > b.bottom - 40 ? 'down' : null;
      setWhere(w);
      // over the scrolling area itself (not the toolbar), at its top or bottom edge
      const parent = box.offsetParent as HTMLElement | null;
      if (parent) setPos(w === 'down' ? { bottom: parent.clientHeight - (box.offsetTop + box.clientHeight) + 10 } : { top: box.offsetTop + 10 });
    };
    check();
    box.addEventListener('scroll', check, { passive: true });
    const t = setInterval(check, 1500);
    return () => {
      box.removeEventListener('scroll', check);
      clearInterval(t);
    };
  }, [scroller, first?.id]);
  if (!first || !where) return null;
  const n = unread.length;
  return (
    <div className={`jump-unread-wrap ${where}`} style={pos}>
    <button
      className={`jump-unread ${where}`}
      title="Перейти к ответу, который вы ещё не прочитали"
      onClick={() => {
        // opens the answer (folded ones too) and brings it into view; you went there on purpose — it's read,
        // and the button moves on to the next new answer instead of pointing back at this one
        focusChatTurn(chat.sessionId, first.startedAt);
        markTurnRead(chat.sessionId, first.id);
      }}
    >
      {where === 'up' ? '↑' : '↓'} {n} {n === 1 ? 'новый ответ' : n < 5 ? 'новых ответа' : 'новых ответов'}
    </button>
    {n > 1 && (
      <button
        className="jump-unread jump-read-all"
        title={`Отметить все ${n} прочитанными (в том числе отчёты агентов и ответы вне «🧵 Задач»)`}
        onClick={() => markAllRead(chat.sessionId)}
      >
        ✓ все
      </button>
    )}
    </div>
  );
}

/**
 * A question sent while Claude was answering goes straight into Claude Code's own queue — there is no taking it out.
 * «✕ отозвать» sends right after it «don't do it»: Claude gets both together and skips it; here it's crossed out.
 */
const withdrawnKey = (id: string) => `mpi.withdrawn.${id}`;
function isWithdrawn(sessionId: string, m: { prompt: string; at: number }) {
  try {
    return (JSON.parse(localStorage.getItem(withdrawnKey(sessionId)) || '[]') as number[]).includes(m.at);
  } catch {
    return false;
  }
}
async function withdraw(sessionId: string, m: { prompt: string; at: number }) {
  const what = splitQTag(m.prompt).text.replace(/\s+/g, ' ').slice(0, 200);
  const tag = splitQTag(m.prompt).tag;
  const ok = await sendPrompt(sessionId, `Отмена: вопрос «${what}»${tag ? ` (#${tag})` : ''} не выполняй — я передумал. Если уже начал, остановись и коротко скажи, что успел сделать.`, {});
  if (!ok) return;
  const list = [...(JSON.parse(localStorage.getItem(withdrawnKey(sessionId)) || '[]') as number[]), m.at].slice(-100);
  localStorage.setItem(withdrawnKey(sessionId), JSON.stringify(list));
  set((s) => ({ readsV: (s.readsV ?? 0) + 1 })); // re-render
  toast('Вопрос отозван — Claude его пропустит');
}

/** #qab12 of a question: click — its task in «🧵 Задачи». */
function QTagChip({ tag }: { tag: string }) {
  return (
    <span className="qtag" title="Метка вопроса: нажмите — вопрос и все ответы на него" onClick={(e) => (e.stopPropagation(), window.dispatchEvent(new CustomEvent('open-qtag', { detail: tag })))}>
      #{tag}
    </span>
  );
}

function promptHeadline(raw: string): string {
  const prompt = splitQTag(raw).text;
  const reply = splitReply(prompt);
  if (reply) return '↩ ' + firstLine(reply.rest || reply.question);
  const notes = taskNotes(prompt);
  if (!notes) return firstLine(prompt);
  return '🔔 ' + notes.map((n) => n.summary ?? `Фоновая задача ${n.taskId ?? ''}`).join(' · ');
}

/** The question part of a turn: a normal prompt, or a card for background-task notifications. */
function PromptText({ prompt: raw, cwd }: { prompt: string; cwd: string }) {
  const { text: prompt, tag } = splitQTag(raw);
  const chip = tag ? <QTagChip tag={tag} /> : null;
  const reply = splitReply(prompt);
  if (reply)
    return (
      <>
        <div className="q-reply" title={reply.quote}>
          ↩ {reply.part ? 'про фрагмент ответа' : 'про ответ'} на «{reply.question}» · {reply.when}
          <div className="q-reply-text">{reply.quote}</div>
        </div>
        <div className="q-text">
          {reply.rest}
          {chip}
        </div>
      </>
    );
  const notes = taskNotes(prompt);
  if (!notes)
    return (
      <div className="q-text">
        {prompt}
        {chip}
      </div>
    );
  return (
    <div className="task-notes">
      {notes.map((n, i) => (
        <div key={i} className={`task-note ${n.status ?? ''}`} title={`Фоновая задача ${n.taskId ?? ''} — Claude Code сообщил о ней сам, это не ваш вопрос`}>
          <span className="tn-ico">🔔</span>
          <span className="tn-text">
            Фоновая задача {NOTE_STATUS[n.status ?? ''] ?? n.status ?? ''}
            {n.summary && <b> · {n.summary}</b>}
          </span>
          {n.outputFile && (
            <span className="path-link" title={n.outputFile} onClick={() => openFile(n.outputFile!)}>
              вывод: {relPath(n.outputFile, cwd).split(/[\\/]/).pop()}
            </span>
          )}
        </div>
      ))}
    </div>
  );
}

/** How long a compaction usually takes for this much context (rough, from observed runs). */
export const compactEstimateMs = (tokens?: number) => Math.min(240_000, Math.max(10_000, 5_000 + (tokens ?? 120_000) / 4)); // 34k ≈ 13 s (measured 7 s), 200k ≈ 55 s

const kTok = (n?: number) => (n === undefined ? '?' : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

/** Big bar while Claude Code compacts the chat history: elapsed time against a rough estimate. */
function CompactBar({ state }: { state: NonNullable<ChatSnapshot['compacting']> }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, []);
  const elapsed = now - state.since;
  const expected = compactEstimateMs(state.preTokens);
  const pct = Math.min(95, (elapsed / expected) * 100);
  const sec = (ms: number) => `${Math.floor(ms / 60000)}:${String(Math.floor((ms % 60000) / 1000)).padStart(2, '0')}`;
  return (
    <div className="compact-bar" title="Claude Code сжимает историю чата: контекст заполнился, старые сообщения заменяются сводкой. Новые вопросы подождут в очереди.">
      <div className="cb-text">
        <span className="spinner" /> <b>Сжимаю историю чата</b>
        <span>
          {sec(elapsed)} из ~{sec(expected)}
          {elapsed > expected ? ' — дольше обычного' : ''}
        </span>
        <span className="muted">контекст ~{kTok(state.preTokens)} токенов → сводка</span>
      </div>
      <div className="cb-track">
        <div className="cb-fill" style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

function CompactMarks({ marks }: { marks: NonNullable<Turn['compacts']> }) {
  return (
    <>
      {marks.map((m, i) => (
        <div key={i} className={`compact-mark ${m.failed ? 'failed' : ''}`}>
          🗜 {m.failed ? `Сжатие истории не удалось: ${m.failed}` : `История чата сжата${m.trigger === 'manual' ? ' (/compact)' : ' автоматически'}`}
          {!m.failed && m.preTokens ? ` · ${kTok(m.preTokens)} → ${kTok(m.postTokens)} токенов` : ''}
          {m.durationMs ? ` · ${Math.round(m.durationMs / 1000)} с` : ''}
          <span className="muted"> · {formatTime(m.at)}</span>
        </div>
      ))}
    </>
  );
}

/** What Claude asked (AskUserQuestion) and what you answered; ▸ shows every option, the chosen ones marked. */
function AskedCard({ tool }: { tool: TurnItemTool }) {
  const [open, setOpen] = useState(false);
  const qa = tool.qa ?? [];
  // one answer, or several joined with «, » (multiSelect); a label may itself contain a comma
  const chosen = (answer: string | undefined, label: string) => !!answer && (answer === label || answer.split(/,\s*/).includes(label));
  const state = !tool.done ? 'ждёт ответа' : tool.error ? 'без ответа' : '';
  const hasDesc = qa.some((q) => q.options.some((o) => o.description));
  return (
    <div className={`asked-card${tool.done ? '' : ' waiting'}`}>
      <div className="asked-head" onClick={() => setOpen(!open)} title={hasDesc ? 'Нажмите — пояснения к вариантам' : undefined}>
        {hasDesc && <span className="twisty">{open ? '▾' : '▸'}</span>}❓ {qa.length > 1 ? `Вопросы Claude (${qa.length})` : 'Вопрос Claude'}
        {state && <span className="muted"> · {state}</span>}
      </div>
      {qa.map((q, i) => (
        <div key={i} className="asked-q">
          <div className="asked-text">
            {q.header && <span className="asked-tag">{q.header}</span>}
            {q.question}
          </div>
          {/* every option is listed; the chosen ones marked ✓, the descriptions behind ▸ */}
          {q.options.length > 0 && (
            <ul className={`asked-opts${q.answer ? ' answered' : ''}`}>
              {q.options.map((o, j) => (
                <li key={j} className={chosen(q.answer, o.label) ? 'on' : ''}>
                  <span className="mark">{chosen(q.answer, o.label) ? '✓' : q.multi ? '☐' : '○'}</span>
                  <b>{o.label}</b>
                  {open && o.description && <span className="muted"> — {o.description}</span>}
                </li>
              ))}
            </ul>
          )}
          <div className="asked-answer">
            {q.answer ? (
              q.options.some((o) => chosen(q.answer, o.label)) ? null : (
                <>
                  → <b>{q.answer}</b> <span className="muted">(свой ответ)</span>
                </>
              )
            ) : (
              <span className="muted">{tool.done ? (tool.error ? (tool.errorText ?? 'Вопрос отклонён').slice(0, 300) : 'ответ не записан') : 'ответа пока нет'}</span>
            )}
            {q.note && <div className="muted small">Заметка: {q.note}</div>}
          </div>
        </div>
      ))}
    </div>
  );
}

function ToolGroup({ tools, cwd }: { tools: Extract<TurnItem, { kind: 'tool' }>[]; cwd: string }) {
  const [open, setOpen] = useState(false);
  const [shown, setShown] = useState<Set<string>>(new Set());
  const toggleRow = (id: string) => setShown((s) => (s.has(id) ? (s.delete(id), new Set(s)) : new Set(s).add(id)));
  const errors = tools.filter((t) => t.error).length;
  const running = tools.some((t) => !t.done);
  // «Bash ×9, Edit ×2»
  const counts = new Map<string, number>();
  for (const t of tools) counts.set(t.name.replace(/^mcp__/, ''), (counts.get(t.name.replace(/^mcp__/, '')) ?? 0) + 1);
  const names = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([n, c]) => (c > 1 ? `${n} ×${c}` : n)).join(', ');
  return (
    <div className="tool-group">
      <div className="tool-head" onClick={() => setOpen(!open)}>
        <span className="twisty">{open ? '▾' : '▸'}</span>
        {running ? <span className="spinner" /> : '⚙'} {tools.length} {plural(tools.length, 'действие', 'действия', 'действий')}
        <span className="muted"> · {names}</span>
        {errors > 0 && (
          <span
            className="err-count"
            title={tools
              .filter((t) => t.error)
              .map((t) => `${t.name}${t.path ? ' ' + basename(t.path) : ''}: ${t.errorText ?? 'ошибка'}`)
              .join('\n\n')}
          >
            ! {errors} с ошибкой
          </span>
        )}
      </div>
      {open && (
        <div className="tool-list">
          {tools.map((t) => (
            <div key={t.id} className="tool-item">
            <div className={`tool-row ${t.error ? 'err' : ''} ${shown.has(t.id) ? 'open' : ''}`} title={t.error ? t.errorText : 'Нажмите — команда целиком и что она вернула'} onClick={() => toggleRow(t.id)}>
              <span className="twisty">{shown.has(t.id) ? '▾' : '▸'}</span>
              {t.error && (
                <span className="err-mark" title={t.errorText ?? 'Ошибка'}>
                  !
                </span>
              )}
              <span className="tname">{t.name.replace(/^mcp__/, '')}</span>
              {t.path ? (
                <span className="path-link" onClick={(e) => (e.stopPropagation(), openFile(t.path!))}>
                  {relPath(t.path, cwd)}
                </span>
              ) : (
                <span className="tsum">{t.summary}</span>
              )}
              {!t.done && <span className="spinner" />}
              {t.sub?.length ? <span className="muted small">· {t.sub.length} шагов</span> : null}
            </div>
            {shown.has(t.id) && <ToolDetails t={t} />}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

type BodyTab = 'answer' | 'thinking' | 'files' | 'approvals';

/** Who answers: an OpenRouter model by its name (DeepSeek, GPT…), otherwise Claude. */
export function workerName(model?: string) {
  if (!model?.startsWith('or:')) return 'Claude';
  const id = model.slice(3).replace(/^~/, '').replace(/\[1m\]$/, '');
  const name = id.split('/').pop() ?? id;
  return name.replace(/-latest$/, '').replace(/^./, (c) => c.toUpperCase());
}
/** «Око» + who works: amber for Claude, emerald for an OpenRouter model; staring when the chat waits for you. */
/** What the eye says while it works: a new line every few seconds, in random order. */
const WORKING_LINES = [
  'Работаем…',
  'Думаем над этим…',
  'Копаемся в коде…',
  'Читаем файлы…',
  'Сверяемся с памятью…',
  'Прикидываем варианты…',
  'Шуршим…',
  'Колдуем…',
  'Вникаем…',
  'Собираем кусочки…',
  'Перепроверяем…',
  'Почти придумали…',
  'Ворочаем шестерёнки…',
  'Смотрим во все глаза…',
  'Не моргаем… почти',
  'Чешем затылок…',
  'Сводим концы с концами…',
  'Разбираемся, что к чему…',
];
const WAITING_LINES = ['Ждём вашего ответа', 'Нужно ваше слово', 'Смотрим на вас — ваш ход', 'Без вас дальше никак'];

/** «Око» + a rotating line; staring and asking when the chat waits for you. The model is in the tooltip. */
function WorkingEye({ sessionId }: { sessionId: string }) {
  const model = useStore((s) => s.chats[sessionId]?.model);
  const waiting = useStore((s) => s.chats[sessionId]?.status === 'waiting');
  const lines = waiting ? WAITING_LINES : WORKING_LINES;
  const [i, setI] = useState(() => Math.floor(Math.random() * 1000));
  useEffect(() => {
    const t = setInterval(() => setI((x) => x + 1 + Math.floor(Math.random() * 3)), waiting ? 6000 : 4000);
    return () => clearInterval(t);
  }, [waiting]);
  return (
    <span className="working-line" title={`Отвечает: ${workerName(model)}`}>
      <Eye size={20} state={waiting ? 'wait' : 'run'} variant={model?.startsWith('or:') ? 'emerald' : 'amber'} />{' '}
      <span key={i} className="working-text">
        {lines[i % lines.length]}
      </span>
    </span>
  );
}

function TurnBody({
  turn,
  cwd,
  partial,
  partialThinking,
  sessionId,
  approvals,
  tab,
  setTab,
}: {
  turn: Turn;
  cwd: string;
  partial?: string;
  partialThinking?: string;
  sessionId: string;
  approvals: ApprovalEntry[];
  tab: BodyTab;
  setTab: (t: BodyTab) => void;
}) {
  // Consecutive tool calls are folded into one group so the text answer stays readable.
  const blocks: ({ kind: 'text'; text: string } | { kind: 'thinking'; text: string } | { kind: 'tools'; tools: Extract<TurnItem, { kind: 'tool' }>[] } | { kind: 'ask'; tool: TurnItemTool })[] = [];
  // Only the latest thinking is shown in the answer (all are on the 💭 tab), so earlier thinking doesn't split
  // consecutive tool calls into separate groups.
  const lastThinkingItem = turn.items.map((i) => i.kind).lastIndexOf('thinking');
  // The latest thinking that falls among tool calls is shown right after their group.
  let deferred: string | null = null;
  const flush = () => {
    if (deferred !== null) blocks.push({ kind: 'thinking', text: deferred });
    deferred = null;
  };
  turn.items.forEach((it, idx) => {
    const last = blocks[blocks.length - 1];
    if (it.kind === 'text') {
      flush();
      blocks.push({ kind: 'text', text: it.text });
    } else if (it.kind === 'thinking') {
      if (idx !== lastThinkingItem) return;
      if (last?.kind === 'tools') deferred = it.text;
      else blocks.push({ kind: 'thinking', text: it.text });
    } else if (it.qa?.length) {
      // Claude's questions and the user's answers: a card of their own, not folded among the tool calls
      flush();
      blocks.push({ kind: 'ask', tool: it });
    } else if (last?.kind === 'tools') last.tools.push(it);
    else blocks.push({ kind: 'tools', tools: [it] });
  });
  flush();
  const edits = [...turn.edits].sort((a, b) => b.lastAt - a.lastAt);
  // In the answer only the latest thinking block is kept; all of them are on the 💭 side tab.
  const thoughts = turn.items.filter((b) => b.kind === 'thinking') as { kind: 'thinking'; text: string }[];
  const lastThinking = blocks.map((b) => b.kind).lastIndexOf('thinking');
  const autoN = approvals.filter((a) => a.decision === 'auto').length;
  const denyN = approvals.filter((a) => a.decision === 'deny').length;
  return (
    <div className="turn-body turn-split">
      <div className="turn-main">
      <div className="question">
        <div className="q-label">
          {turn.more?.length ? `Вопрос 1 из ${turn.more.length + 1}` : 'Вопрос'} · {formatTime(turn.startedAt)}
          {(window as any).__mpiPublic && (
            // Insider «ИИ-чат»: only what reached the PC is shown here — and what became of it there
            <span className={`q-status ${turn.live ? 'run' : turn.error ? 'err' : 'done'}`}>
              {turn.live ? ' · ⚙ выполняется' : turn.error ? ' · ✕ ошибка' : ' · ✓ готово'}
            </span>
          )}
        </div>
        {turn.prompt && !turn.shell && <PromptText prompt={turn.prompt} cwd={cwd} />}
        {turn.shellContext?.length ? (
          <div className="shell-ctx" title="Вывод этих команд (!…) передан Claude вместе с вопросом">
            📟 с выводом: {turn.shellContext.map((c, i) => <code key={i}>!{c}</code>)}
          </div>
        ) : null}
        {turn.attachments?.length ? (
          <TurnAttachments sessionId={sessionId} list={turn.attachments} />
        ) : (
          !turn.prompt && turn.images > 0 && !turn.more?.length && <div className="q-text">[{turn.images} изображение]</div>
        )}
        {turn.more?.map((m, i) => (
          <div key={i} className={`q-more ${m.pending ? 'pending' : ''} ${isWithdrawn(sessionId, m) ? 'withdrawn' : ''}`} title={m.pending ? 'В очереди: Claude ещё не взял этот вопрос в работу' : 'Claude взял этот вопрос в работу'}>
            <div className="q-label">
              Вопрос {i + 2} из {turn.more!.length + 1} · {formatTime(m.at)} ·{' '}
              {isWithdrawn(sessionId, m) ? '✕ отозван — Claude его пропустит' : m.pending ? ((window as any).__mpiPublic ? '📨 доставлено, ждёт' : '⏳ в очереди — Claude ещё не взял') : '✓ взят в работу — ответ общий'}
              {m.pending && !isWithdrawn(sessionId, m) && (
                <button className="btn small q-withdraw" title="Передумал: Claude пропустит этот вопрос" onClick={(e) => (e.stopPropagation(), void withdraw(sessionId, m))}>
                  ✕ отозвать
                </button>
              )}
            </div>
            {m.prompt && <PromptText prompt={m.prompt} cwd={cwd} />}
            {m.attachments?.length ? <TurnAttachments sessionId={sessionId} list={m.attachments} /> : null}
          </div>
        ))}
      </div>
      {tab === 'answer' && (
        <>
          {turn.shell && <ShellCard run={turn.shell} />}
          {turn.todos?.length ? <TodoCard todos={turn.todos} /> : null}
          {blocks.map((b, i) =>
            b.kind === 'thinking' && i !== lastThinking ? null : b.kind === 'text' ? <Markdown key={i} text={b.text} cwd={cwd} /> : b.kind === 'thinking' ? <ThinkingBlock key={i} text={b.text} live={!!turn.live && i === blocks.length - 1 && !partial && !partialThinking} /> : b.kind === 'ask' ? <AskedCard key={i} tool={b.tool} /> : <ToolGroup key={i} tools={b.tools} cwd={cwd} />,
          )}
          {turn.compacts?.length ? <CompactMarks marks={turn.compacts} /> : null}
          {turn.fallbacks?.map((f, i) => (
            <div key={i} className="fallback-mark" title="Защитный фильтр модели остановил ответ, Claude Code продолжил другой моделью. Новая модель заново читает всю историю чата — отсюда большая запись в кеш (токены).">
              🛡 {f.from ? modelName(f.from) : 'Модель'}: защитный фильтр остановил ответ{f.category ? ` [${f.category}]` : ''} → продолжил {f.to ? modelName(f.to) : 'другой моделью'} · история чата перечитана заново
            </div>
          ))}
          {partialThinking && !partial && <ThinkingBlock key="live-thinking" text={partialThinking} live />}
          {partial && <Markdown text={partial} cwd={cwd} />}
          {turn.live && !partial && (
            <div className="thinking">
              <WorkingEye sessionId={sessionId} />
            </div>
          )}
          {turn.error && <div className="turn-error">⚠ {turn.error}</div>}
          {turn.error && /tool call could not be parsed/i.test(turn.error) && (
            <div className="turn-error-hint">
              Модель выдала вызов инструмента в формате, который Claude Code не смог разобрать (он сам повторил — не помогло). Так бывает у не-Anthropic моделей через OpenRouter: полную совместимость с Claude Code OpenRouter гарантирует только для моделей Anthropic.{' '}
              <button
                className="btn small"
                title="Отправить «продолжай» ещё раз — иногда со второго захода модель вызывает инструмент правильно"
                onClick={() => {
                  const chat = get().chats[sessionId];
                  if (chat) void sendPrompt(sessionId, 'продолжай', { model: chat.model, permissionMode: chat.permissionMode });
                }}
              >
                Повторить
              </button>{' '}
              Если повторяется — смените модель для этого шага (например на Claude или другую модель OpenRouter) и продолжите в этом же чате.
            </div>
          )}
          {turn.error && /support image input/i.test(turn.error) && (
            <div className="turn-error-hint">
              Эта модель не принимает картинки, а в истории чата они есть (скриншоты, Claude in Chrome) — модель получает всю историю, поэтому падает каждый вопрос.{' '}
              <button
                className="btn small"
                title="Картинки в истории этого чата заменятся короткой пометкой (копия истории сохранится рядом), и вопрос уйдёт снова"
                onClick={() =>
                  void call<number>('chat:stripImages', sessionId).then(
                    (n) => {
                      toast(`Убрано картинок из истории: ${n}. Отправляю вопрос снова`);
                      const chat = get().chats[sessionId];
                      if (chat && turn.prompt) void sendPrompt(sessionId, turn.prompt, { model: chat.model, permissionMode: chat.permissionMode });
                    },
                    (e) => toast(e.message, 'error'),
                  )
                }
              >
                Убрать картинки из истории и повторить
              </button>{' '}
              Или выберите модель с 👁 в «⚙ OpenRouter…». Если включён Chrome — снимите галочку, его скриншоты тоже картинки.
            </div>
          )}
          {turn.reads.length > 0 && (
            <div className="reads">
              Прочитаны:{' '}
              {turn.reads.slice(0, 12).map((r) => (
                <span key={r} className="path-link" onClick={() => openFile(r)} title={r}>
                  {basename(r)}
                </span>
              ))}
              {turn.reads.length > 12 && <span className="muted"> и ещё {turn.reads.length - 12}</span>}
            </div>
          )}
        </>
      )}
      {tab === 'thinking' && (
        <div className="turn-thoughts">
          {thoughts.map((b, i) => (
            <div key={i} className="thought">
              <div className="thought-n">💭 {i + 1} из {thoughts.length}</div>
              <div className="thought-text">{b.text}</div>
            </div>
          ))}
          {partialThinking?.replace(/\u200b/g, '').trim() ? (
            <div className="thought live">
              <div className="thought-n">💭 сейчас</div>
              <div className="thought-text">{partialThinking}</div>
            </div>
          ) : null}
          {!thoughts.length && !partialThinking && <div className="muted small">В этом ответе размышлений нет (или модель их не показывает).</div>}
        </div>
      )}
      {tab === 'files' && (
        <div className="turn-files">
          {edits.map((e) => (
            <div key={e.path} className="dd-row" onClick={() => openFile(e.path)} title={e.path}>
              <span className="dd-name">{basename(e.path)}</span>
              <span className="dd-path">{relPath(e.path, cwd).replace(/[^\\/]*$/, '')}</span>
              <span className="dd-meta">{editLabel(e)}</span>
              <span className="dd-time">{formatTime(e.lastAt)}</span>
              <button
                className="btn small diff-btn"
                title="Что изменилось в этом файле в этом ответе — в отдельном окне"
                onClick={(ev) => (ev.stopPropagation(), openDiff(sessionId, [turn.id], e.path))}
              >
                Δ изменения
              </button>
            </div>
          ))}
          {!edits.length && <div className="muted small">В этом ответе файлы не менялись.</div>}
        </div>
      )}
      {tab === 'approvals' && (
        <div className="turn-files">
          {approvals.map((a, i) => (
            <div key={i} className={`approval-row inline ${a.decision}`}>
              <span className="adecision">{DECISION_LABEL[a.decision]}</span>
              <span className="atool">{a.tool.replace(/^mcp__/, '')}</span>
              <span className="asum" title={a.summary}>
                {a.summary}
              </span>
              <span className="muted small">{formatTime(a.at)}</span>
            </div>
          ))}
          {!approvals.length && <div className="muted small">В этом ответе Claude ничего не спрашивал.</div>}
        </div>
      )}
      </div>
      {/* Vertical tabs on the right of the answer */}
      <div className="turn-side">
        <span className={`side-tab ${tab === 'answer' ? 'on' : ''}`} onClick={() => setTab('answer')} title="Ответ">
          <span className="side-ico">💬</span>
        </span>
        <span className={`side-tab ${tab === 'thinking' ? 'on' : ''} ${!thoughts.length ? 'empty' : ''}`} onClick={() => setTab('thinking')} title={`Все размышления модели в этом ответе: ${thoughts.length}`}>
          <span className="side-ico">💭</span>
          {thoughts.length > 1 && <span className="count">{thoughts.length}</span>}
        </span>
        <span className={`side-tab ${tab === 'files' ? 'on' : ''} ${!edits.length ? 'empty' : ''}`} onClick={() => setTab('files')} title={`Файлы, изменённые в этом ответе: ${edits.length}`}>
          <span className="side-ico">✎</span>{edits.length > 0 && <span className="count">{edits.length}</span>}
        </span>
        <span
          className={`side-tab ${tab === 'approvals' ? 'on' : ''} ${!approvals.length ? 'empty' : ''} ${denyN ? 'deny' : autoN && autoN === approvals.length ? 'auto' : ''}`}
          onClick={() => setTab('approvals')}
          title={`Что Claude спрашивал в этом ответе и как решено${autoN ? `\n⚡ авто: ${autoN}` : ''}${denyN ? `\n✕ отклонено: ${denyN}` : ''}`}
        >
          <span className="side-ico">🛡</span>{approvals.length > 0 && <span className="count">{approvals.length}</span>}
        </span>
      </div>
    </div>
  );
}

const kTokens = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

/**
 * Tokens spent on the answer. The headline is what the model processed (fresh input + cache writes + output);
 * cache reads are cheap and shown only in the tooltip.
 */
/** «claude-fable-5-1» → «Fable 5.1»; unknown ids are shown as they are. */
function modelName(id: string) {
  const m = id.match(/^claude-([a-z]+)-(\d+)(?:-(\d+))?/);
  return m ? `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] && m[3].length <= 2 ? '.' + m[3] : ''}` : id;
}

/** m:ss (or h:mm:ss) since the question was sent. */
function sinceStart(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

/** Tooltip lines: each model call of the answer — time from the question, what it added, the running total. */
function tokenHistory(turn: Turn): string[] {
  const log = turn.tokenLog ?? [];
  if (!log.length) return [];
  const SHOW = 40;
  let total = 0;
  const rows = log.map((e) => {
    const add = e.input + e.cacheWrite + e.output;
    total += add;
    const parts = [
      e.cacheWrite ? `кеш-запись ${kTokens(e.cacheWrite)}` : '',
      e.input ? `вход ${kTokens(e.input)}` : '',
      e.output ? `выход ${kTokens(e.output)}` : '',
      e.cacheRead ? `из кеша ${kTokens(e.cacheRead)}` : '',
    ].filter(Boolean);
    const warn = e.cacheWrite > 50_000 ? '  ⚠' : '';
    return `+${sinceStart(e.at - turn.startedAt)}   +${kTokens(add)} → ${kTokens(total)}   (${parts.join(', ')})${warn}`;
  });
  return [
    '',
    `Как росло (время от отправки вопроса · добавлено → всего), обращений к модели: ${log.length}`,
    ...(rows.length > SHOW ? [`… ещё ${rows.length - SHOW} раньше`] : []),
    ...rows.slice(-SHOW),
  ];
}

/** «12 с», «3 мин 05 с», «2 ч 14 мин». */
function agoText(sec: number) {
  if (sec < 60) return `${sec} с`;
  if (sec < 3600) return `${Math.floor(sec / 60)} мин ${String(sec % 60).padStart(2, '0')} с`;
  return `${Math.floor(sec / 3600)} ч ${Math.floor((sec % 3600) / 60)} мин`;
}

function TokensBadge({ turn }: { turn: Turn }) {
  // the «last change» line is computed when the pointer comes over the badge, so it's never stale
  const [now, setNow] = useState(Date.now);
  const t = turn.tokens;
  if (!t) return null;
  const main = t.input + t.cacheWrite + t.output;
  const lastAt = Math.max(turn.startedAt, turn.answeredAt ?? 0, ...(turn.tokenLog?.map((e) => e.at) ?? []));
  const ago = Math.max(0, Math.round((now - lastAt) / 1000));
  const when = new Date(lastAt).toLocaleTimeString('ru-RU');
  const lastLine = turn.live
    ? `⏱ Последнее изменение: ${agoText(ago)} назад (${when})${ago >= 120 ? ' — похоже, завис: ⟳ под полем ввода перезапустит чат' : ''}`
    : `⏱ Ответ закончен ${agoText(ago)} назад (${when})`;
  // Subagents (Agent/Task tool) did part of the work in their own context.
  const agents = turn.items.filter((i) => i.kind === 'tool' && (i.name === 'Agent' || i.name === 'Task')).map((i) => (i as TurnItemTool).summary).filter(Boolean);
  const tip = [
    lastLine,
    '',
    turn.models?.length ? `Отвечал: ${turn.models.map((m) => `${modelName(m)} (${m})`).join(', ')}` : 'Модель: нет данных',
    ...(turn.fallbacks?.length
      ? turn.fallbacks.map((f) => `Защитный фильтр ${modelName(f.from ?? '?')} остановил ответ${f.category ? ` [${f.category}]` : ''} → ответил ${modelName(f.to ?? '?')}`)
      : []),
    ...(agents.length ? [`Субагенты: ${agents.slice(0, 5).join('; ')}${agents.length > 5 ? ` и ещё ${agents.length - 5}` : ''}`] : []),
    '',
    'Токены на этот ответ',
    `Вход: ${t.input.toLocaleString('ru-RU')}`,
    `Выход: ${t.output.toLocaleString('ru-RU')}`,
    `Запись в кеш: ${t.cacheWrite.toLocaleString('ru-RU')}`,
    `Чтение из кеша: ${t.cacheRead.toLocaleString('ru-RU')} (в 10–20 раз дешевле обычного входа)`,
    `Всего с кешем: ${(main + t.cacheRead).toLocaleString('ru-RU')}`,
    ...(turn.costUsd !== undefined ? [`Стоимость по ценам API: $${turn.costUsd.toFixed(4)}`] : []),
    ...tokenHistory(turn),
    ...(t.cacheWrite > 50_000
      ? [
          '',
          `⚠ Почти всё здесь — запись в кеш (${kTokens(t.cacheWrite)}): модель заново прочитала всю историю чата.`,
          'Так бывает при смене модели (в т.ч. автоматической после защитного фильтра), /model, перезапуске процесса',
          'или если чат не трогали больше часа. Чем длиннее чат, тем дороже: /compact или новый чат уменьшат это.',
        ]
      : []),
  ].join('\n');
  return (
    <span className="turn-tokens" title={tip} onMouseEnter={() => setNow(Date.now())}>
      {turn.fallbacks?.length ? (
        <span className="turn-model fallback">
          {modelName(turn.fallbacks[0].from ?? '').split(' ')[0]}→{modelName(turn.fallbacks[turn.fallbacks.length - 1].to ?? turn.models?.[turn.models.length - 1] ?? '').split(' ')[0]}
        </span>
      ) : turn.models?.length ? (
        <span className="turn-model">{modelName(turn.models[turn.models.length - 1]).split(' ')[0]}</span>
      ) : null}
      🪙 {kTokens(main)}
    </span>
  );
}

/** Turn head for a question without text: what was attached (file names, or that it is a picture). */
function attachmentsHeadline(attachments: Turn['attachments'], images?: unknown): string {
  const files = (attachments ?? []).filter((a) => a.kind === 'file' && a.path).map((a) => a.path!.split(/[\\/]/).pop());
  if (files.length) return files.join(', ');
  return attachments?.length || images ? '(изображение)' : '(вложение)';
}

function firstLine(s: string) {
  const l = s.trim().split('\n')[0];
  return l.length > 140 ? l.slice(0, 140) + '…' : l;
}

function FavStar({ sessionId, turn }: { sessionId: string; turn: Turn }) {
  const fav = useStore((s) => isFavorite(s.app?.favoriteAnswers, sessionId, turn));
  return (
    <span
      className={`fav-star ${fav ? 'on' : ''}`}
      title={fav ? 'В избранном — нажмите, чтобы убрать' : 'Сохранить ответ в избранное'}
      onClick={(e) => (e.stopPropagation(), toggleFavorite(sessionId, turn))}
    >
      {fav ? '★' : '☆'}
    </span>
  );
}

/** Tasks of «Задачи» made from this chat (for topics). */
const chatTasksOf = (sessionId: string) =>
  (get().app?.tasks ?? []).filter((x) => x.source?.sessionId === sessionId).map((x) => ({ title: x.title, sourceAt: x.source!.turnStartedAt, command: x.command, createdAt: x.createdAt }));

/** The topic label of a turn (or a faint # on hover): click — put into a topic, a new one, rename, take out. */
function TopicChip({ sessionId, turn, topic, topics }: { sessionId: string; turn: Turn; topic?: Topic; topics: Topic[] }) {
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [renaming, setRenaming] = useState(false);
  const setName = (name: string) => {
    const all = get().app?.turnTopics ?? {};
    const mine = { ...(all[sessionId] ?? {}) };
    if (name) mine[turn.id] = name;
    else delete mine[turn.id];
    void saveApp({ turnTopics: { ...all, [sessionId]: mine } });
  };
  /** Into an existing topic: an automatic one gets its name fixed on all its questions, so they stay one topic. */
  const joinTopic = (t: Topic) => {
    const name = t.key.startsWith('n:') ? t.key.slice(2) : t.name;
    const all = get().app?.turnTopics ?? {};
    const mine = { ...(all[sessionId] ?? {}) };
    const chat = get().chats[sessionId];
    if (chat && !t.key.startsWith('n:')) for (const [id, x] of computeTopics(chat.turns, mine, get().app?.topicAuto !== false, chatTasksOf(sessionId))) if (x.key === t.key) mine[id] = name;
    mine[turn.id] = name;
    void saveApp({ turnTopics: { ...all, [sessionId]: mine } });
  };
  const renameTopic = (from: Topic, to: string) => {
    const all = get().app?.turnTopics ?? {};
    const mine = { ...(all[sessionId] ?? {}) };
    // every turn of the topic gets the name (auto-linked ones too)
    const chat = get().chats[sessionId];
    const members = chat ? computeTopics(chat.turns, mine, get().app?.topicAuto !== false, chatTasksOf(sessionId)) : new Map();
    for (const [id, t] of members) if (t.key === from.key) mine[id] = to;
    void saveApp({ turnTopics: { ...all, [sessionId]: mine } });
  };
  return (
    <>
      <span
        className={`topic-chip ${topic ? '' : 'empty'}`}
        style={topic ? { background: topic.color } : undefined}
        title={topic ? `Тема: ${topic.name} · вопросов: ${topic.size}${topic.reasons.length ? `\nСвязаны: ${topic.reasons.join(', ')}` : ''}\nКлик — сменить тему, переименовать, убрать` : 'Отнести к теме (вопросы одной задачи — одним цветом)'}
        onClick={(e) => {
          e.stopPropagation();
          setMenu({ x: e.clientX, y: e.clientY });
        }}
      >
        {topic ? topic.name : '#'}
      </span>
      {menu && (
        <ContextMenu
          {...menu}
          onClose={() => setMenu(null)}
          items={[
            ...topics.filter((t) => t.key !== topic?.key).map((t) => ({ label: `● ${t.name}`, action: () => joinTopic(t) })),
            { label: '＋ Новая тема из этого вопроса', action: () => setName(ownQuestion(turn.prompt).replace(/\s+/g, ' ').trim().slice(0, 40) || 'тема') },
            ...(topic ? [{ label: '✎ Переименовать тему…', action: () => setRenaming(true) }, { label: '✕ Убрать из темы', action: () => setName('-') }] : []),
            {
              label: get().app?.topicAuto === false ? '○ Связывать автоматически (общая память, файлы, номера задач)' : '● Связывать автоматически (общая память, файлы, номера задач)',
              action: () => void saveApp({ topicAuto: get().app?.topicAuto === false }),
            },
          ]}
        />
      )}
      {renaming && topic && (
        <div className="modal-bg" onMouseDown={() => setRenaming(false)}>
          <div className="modal" style={{ width: 'min(420px, 92vw)' }} onMouseDown={(e) => e.stopPropagation()}>
            <b>Название темы</b>
            <input
              autoFocus
              defaultValue={topic.name}
              style={{ width: '100%', marginTop: 8 }}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setRenaming(false);
                if (e.key === 'Enter') {
                  const to = (e.target as HTMLInputElement).value.trim();
                  if (to) renameTopic(topic, to);
                  setRenaming(false);
                }
              }}
            />
            <div className="muted small" style={{ marginTop: 6 }}>Enter — сохранить, Esc — отмена</div>
          </div>
        </div>
      )}
    </>
  );
}

function TurnRow({
  turn,
  cwd,
  open,
  onToggle,
  partial,
  partialThinking,
  highlight,
  sessionId,
  approvals,
  topic,
  topics,
}: {
  turn: Turn;
  cwd: string;
  open: boolean;
  onToggle: () => void;
  partial?: string;
  partialThinking?: string;
  highlight?: boolean;
  sessionId: string;
  approvals: ApprovalEntry[];
  topic?: Topic;
  topics?: Topic[];
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [bodyTab, setBodyTab] = useState<BodyTab>('answer');
  useStore((s) => s.readsV); // re-render when something is marked read
  // computed here, not in the selector: the selector's cache is per store state and would keep an older `turn`
  const unread = isTurnUnread(sessionId, turn);
  useEffect(() => {
    const el = ref.current;
    // a folded answer isn't read yet: only an open one, scrolled to
    if (!unread || !open || !el) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let box: HTMLElement | null = el.parentElement;
    while (box && !/(auto|scroll)/.test(getComputedStyle(box).overflowY)) box = box.parentElement;
    // read = the end of the answer (or most of it) stayed on screen for a moment while the window is in front.
    // Checked on every scroll, not by IntersectionObserver thresholds: a tall answer never crosses them while you
    // scroll through it, so its end coming into view went unnoticed and it stayed «new».
    const seen = () => {
      const r = el.getBoundingClientRect();
      const b = box ? box.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
      const visible = Math.min(r.bottom, b.bottom) - Math.max(r.top, b.top);
      return visible > 0 && (r.bottom <= b.bottom + 4 || visible > 0.6 * r.height);
    };
    const check = () => {
      clearTimeout(timer);
      if (seen()) timer = setTimeout(() => seen() && document.hasFocus() && document.visibilityState === 'visible' && markTurnRead(sessionId, turn.id), 600);
    };
    check();
    box?.addEventListener('scroll', check, { passive: true });
    window.addEventListener('focus', check);
    const t = setInterval(check, 2000); // content growing / window focus changes without a scroll
    return () => {
      clearTimeout(timer);
      clearInterval(t);
      box?.removeEventListener('scroll', check);
      window.removeEventListener('focus', check);
    };
  }, [unread, open, sessionId, turn.id]);
  useEffect(() => {
    if (highlight) ref.current?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }, [highlight]);
  const dur = turn.answeredAt ? turn.answeredAt - turn.startedAt : 0;
  const showTab = (t: BodyTab) => {
    setBodyTab(t);
    if (!open) onToggle();
  };
  const chatTitle = useStore((s) => s.chats[sessionId]?.title);
  return (
    <div data-turn-id={turn.id} className={`turn ${open ? 'open' : ''} ${turn.live ? 'live' : ''} ${turn.error ? 'failed' : ''} ${highlight ? 'flash' : ''} ${topic ? 'has-topic' : ''} ${unread ? 'unread' : ''}`} ref={ref} style={topic ? ({ '--topic': topic.color } as React.CSSProperties) : undefined}>
      <div className="turn-head" onClick={onToggle}>
        <span className="twisty">{open ? '▾' : '▸'}</span>
        <span className="turn-q">
          {turn.attachments?.length ? (
            <span className="att-badge" title="Вложения">
              📎{turn.attachments.length}
            </span>
          ) : null}
          {promptHeadline(turn.prompt) || attachmentsHeadline(turn.attachments, turn.images)}
        </span>
        {turn.more?.length ? (
          <span className="more-badge" title={turn.more.map((m) => promptHeadline(m.prompt)).join('\n')}>
            +{turn.more.length} {plural(turn.more.length, 'вопрос', 'вопроса', 'вопросов')}
          </span>
        ) : null}
        {turn.edits.length > 0 && (
          <span
            className="edits-btn"
            title="Файлы, изменённые в этом ответе"
            onClick={(e) => {
              e.stopPropagation();
              showTab('files');
            }}
          >
            ✎ {turn.edits.length} {plural(turn.edits.length, 'файл', 'файла', 'файлов')}
          </span>
        )}
        {approvals.length > 0 && (
          <span
            className={`perm-badge ${approvals.some((a) => a.decision === 'deny') ? 'deny' : approvals.every((a) => a.decision === 'auto') ? 'auto' : ''}`}
            title="Разрешения в этом ответе"
            onClick={(e) => {
              e.stopPropagation();
              showTab('approvals');
            }}
          >
            🛡 {approvals.length}
          </span>
        )}
        <TopicChip sessionId={sessionId} turn={turn} topic={topic} topics={topics ?? []} />
        <TokensBadge turn={turn} />
        {!turn.live && <FavStar sessionId={sessionId} turn={turn} />}
        {!turn.live && <RemindButton ctx={{ sessionId, cwd, chatTitle: chatTitle ?? '', turn }} />}
        {!turn.live && !turn.shell && (
          <span
            className="reply-btn"
            title="Ответить на этот ответ: следующий вопрос будет про него (выделите часть ответа — процитируется только она)"
            onMouseDown={(e) => e.preventDefault() /* keep the selection */}
            onClick={(e) => {
              e.stopPropagation();
              quoteTurn(sessionId, turn, e.currentTarget.closest('.turn'));
            }}
          >
            ↩
          </span>
        )}
        {!turn.live && !turn.shell && (
          <span
            className="rewind-btn"
            title="Откатить сюда: вернуть разговор (и файлы) к моменту перед этим вопросом — как Esc Esc в Claude Code"
            onClick={(e) => {
              e.stopPropagation();
              const chat = get().chats[sessionId];
              if (chat) void rewindTo(chat, turn);
            }}
          >
            ↶
          </span>
        )}
        <span className="turn-date" title={`Вопрос: ${new Date(turn.startedAt).toLocaleString('ru-RU')}${turn.answeredAt ? `\nОтвет: ${new Date(turn.answeredAt).toLocaleString('ru-RU')}` : ''}`}>
          {turn.live ? <span className="spinner" /> : turn.error ? '⚠' : '✓'} {formatTime(turn.answeredAt ?? turn.startedAt)}
          {dur > 0 && !turn.live && <span className="muted"> · {formatDuration(dur)}</span>}
        </span>
      </div>
      {open && (
        <TurnContext.Provider value={{ sessionId, cwd, chatTitle: chatTitle ?? '', turn }}>
          <TurnBody turn={turn} cwd={cwd} partial={partial} partialThinking={partialThinking} sessionId={sessionId} approvals={approvals} tab={bodyTab} setTab={setBodyTab} />
        </TurnContext.Provider>
      )}
    </div>
  );
}

function PermissionCard({ req }: { req: PermissionRequest }) {
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const answer = (behavior: 'allow' | 'deny', extra: object = {}) => call('chat:permission', req.sessionId, req.id, { behavior, ...extra });
  const input: any = req.input;

  if (req.toolName === 'ExitPlanMode') return <PlanCard req={req} answer={answer} />;
  if (req.toolName === 'AskUserQuestion') {
    const qs: any[] = input.questions ?? [];
    return (
      <div className="perm-card question-card">
        <div className="perm-title">Claude спрашивает</div>
        {qs.map((q) => (
          <div key={q.question} className="ask">
            <div className="ask-q">{q.question}</div>
            <div className="ask-opts">
              {q.options?.map((o: any) => (
                <button
                  key={o.label}
                  className={`btn ${answers[q.question] === o.label ? 'primary' : ''}`}
                  title={o.description}
                  onClick={() => setAnswers({ ...answers, [q.question]: o.label })}
                >
                  {o.label}
                </button>
              ))}
              <input placeholder="Свой ответ…" onChange={(e) => setAnswers({ ...answers, [q.question]: e.target.value })} />
            </div>
          </div>
        ))}
        <div className="perm-actions">
          <button className="btn primary" disabled={qs.some((q) => !answers[q.question])} onClick={() => answer('allow', { updatedInput: { ...input, answers } })}>
            Ответить
          </button>
          <button className="btn" onClick={() => answer('deny', { message: 'Пользователь пропустил вопрос' })}>
            Пропустить
          </button>
        </div>
      </div>
    );
  }

  if (req.toolName === 'ExitPlanMode') {
    return (
      <div className="perm-card">
        <div className="perm-title">План готов — выполнять?</div>
        <div className="plan">
          <Markdown text={String(input.plan ?? '')} cwd="" />
        </div>
        <div className="perm-actions">
          <button className="btn primary" onClick={() => answer('allow')}>
            Выполнять
          </button>
          <button className="btn" onClick={() => answer('deny', { message: 'Пользователь хочет доработать план' })}>
            Доработать план
          </button>
        </div>
      </div>
    );
  }

  const preview =
    input.command ??
    (input.old_string !== undefined ? `— ${String(input.old_string).slice(0, 600)}\n+ ${String(input.new_string ?? '').slice(0, 600)}` : undefined) ??
    (input.content !== undefined ? String(input.content).slice(0, 800) : JSON.stringify(input, null, 1).slice(0, 800));
  return (
    <div className="perm-card">
      <div className="perm-title">
        Разрешить <b>{req.toolName.replace(/^mcp__/, '')}</b>
        {input.file_path && (
          <>
            {' '}
            для <span className="path-link" onClick={() => openFile(input.file_path)}>{basename(input.file_path)}</span>
          </>
        )}
        ?
      </div>
      {req.title && <div className="muted">{req.title}</div>}
      {input.description && <div className="muted">{input.description}</div>}
      <pre className="perm-preview">{preview}</pre>
      <div className="perm-actions">
        <button className="btn primary" onClick={() => answer('allow')}>
          Разрешить
        </button>
        {req.hasSuggestions && (
          <button className="btn" onClick={() => answer('allow', { always: true })}>
            Всегда разрешать
          </button>
        )}
        <button
          className="btn auto-all"
          title="Включить автоодобрение для этого чата: этот и все следующие запросы одобряются сами (журнал — во вкладке «Разрешения»)"
          onClick={() => setAutoApprove(req.sessionId, true)}
        >
          ⚡ Разрешать всё в этом чате
        </button>
        <button className="btn danger" onClick={() => answer('deny')}>
          Отклонить
        </button>
      </div>
    </div>
  );
}

function AttachmentChips({ paths, onRemove }: { paths: string[]; onRemove: (p: string) => void }) {
  if (!paths.length) return null;
  const images = paths.filter(isImage);
  return (
    <div className="att-row composer-atts">
      {paths.map((p) =>
        isImage(p) ? (
          <span key={p} className="att-thumb" title={p} onClick={() => openLightbox(images.map((x) => ({ src: fileUrl(x), path: x })), images.indexOf(p))}>
            <img src={fileUrl(p)} alt="" />
            <span className="att-x" onClick={(e) => (e.stopPropagation(), onRemove(p))} title="Убрать">
              ×
            </span>
          </span>
        ) : (
          <span key={p} className="att-chip" title={p} onClick={() => openInSystem(p)}>
            {fileIcon(p)} {basename(p)}
            <span className="att-x" onClick={(e) => (e.stopPropagation(), onRemove(p))} title="Убрать">
              ×
            </span>
          </span>
        ),
      )}
    </div>
  );
}

function Composer({ chat, onSent }: { chat: ChatSnapshot; onSent: () => void }) {
  // The draft (text + attachments) lives in the store per chat, so switching chats or restarting keeps it.
  const draft = useStore((s) => s.drafts[chat.sessionId]) ?? loadDraft(chat.sessionId);
  const text = draft.text;
  const attachments = draft.attachments;
  const setText = (v: string | ((prev: string) => string)) => updateDraft(chat.sessionId, (d) => ({ ...d, text: typeof v === 'function' ? v(d.text) : v }));
  const setAttachments = (v: string[] | ((prev: string[]) => string[])) =>
    updateDraft(chat.sessionId, (d) => ({ ...d, attachments: typeof v === 'function' ? v(d.attachments) : v }));
  const [dragOver, setDragOver] = useState(false);
  // a quiet composer is one thin line: «Пишете в», the options and the buttons show on focus, typing or hover
  const [focusIn, setFocusIn] = useState(false);
  const [hover, setHover] = useState(false);
  const leaveTimer = useRef<number | undefined>(undefined);
  const defaultMode = useStore((s) => s.app!.defaultPermissionMode ?? '');
  const [mode, setMode] = useState(chat.permissionMode ?? defaultMode);
  /** Phone: model / quality / mode / switches are folded under ⚙. */
  const [optsOpen, setOptsOpen] = useState(false);
  const [model, setModel] = useState(chat.model ?? '');
  const [effort, setEffort] = useState(chat.effort ?? '');
  const ref = useRef<HTMLTextAreaElement>(null);
  const busy = chat.status === 'running' || chat.status === 'waiting';
  const pcOffline = useStore((s) => s.pcOffline);
  const activeFile = useStore((s) => s.activeFile);

  const addFiles = (paths: string[]) => {
    if (!paths.length) return;
    setAttachments((a) => {
      const next = [...a, ...paths.filter((p) => !a.includes(p))];
      // Insider «ИИ-чат»: a message carries at most ATTACH_MAX_FILES attachments
      if ((window as any).__mpiPublic && next.length > ATTACH_MAX_FILES) {
        toast(`Не больше ${ATTACH_MAX_FILES} вложений в одном сообщении — лишние не добавлены`, 'error');
        return next.slice(0, ATTACH_MAX_FILES);
      }
      return next;
    });
    ref.current?.focus();
  };
  /** Files dropped / pasted from the page: saved on the PC (errors — size, count, PC away — as a toast). */
  const attachFiles = async (files: FileList | null | undefined, fallback = false) => {
    if (pcOffline) return void toast(pcOffline, 'error');
    const n = files?.length ?? 0;
    const slow = (window as any).__mpiPublic && Array.from(files ?? []).some((f) => f.size > 1_500_000);
    if (slow) toast(`Загружаю ${n > 1 ? `${n} файла(ов)` : `«${files![0].name}»`} на компьютер…`);
    try {
      addFiles(await readPastedFiles(files, { fallback }));
    } catch (err: any) {
      toast(err?.message ?? String(err), 'error');
    }
  };

  // Big text goes to a file and the question gets a link to it: the chat history (and every re-read of it) stays small.
  const BIG_TEXT = 4000;
  const rawPaste = useRef(false);
  const textToFile = async (t: string) => {
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    const bytes = new TextEncoder().encode(t);
    const p = await call<string>('attach:saveBlob', bytes, 'text/plain', `text-${stamp}.txt`);
    const lines = t.split('\n').length;
    setText((v) => `${v}${v && !v.endsWith('\n') ? '\n' : ''}[текст в файле: ${p} — ${lines} строк, ${(bytes.length / 1024).toFixed(1)} КБ]\n`);
    toast(`Текст сохранён в файл (${lines} строк) — в вопросе только ссылка, Claude прочитает файл сам`);
    ref.current?.focus();
  };
  const pasteTextAsFile = async () => {
    const t = await call<string>('clipboard:text').catch(() => '');
    if (!t.trim()) return toast('В буфере обмена нет текста — скопируйте текст и нажмите ещё раз', 'error');
    await textToFile(t);
  };

  const onPaste = async (e: React.ClipboardEvent) => {
    if (!pasteHasFiles(e)) {
      // ordinary text: default paste, but a very long one goes to a file (Ctrl+Shift+V pastes as is)
      const t = e.clipboardData.getData('text/plain');
      if (t.length > BIG_TEXT && !rawPaste.current) {
        e.preventDefault();
        await textToFile(t);
      }
      rawPaste.current = false;
      return;
    }
    e.preventDefault();
    await attachFiles(e.clipboardData.files, true);
  };

  const onDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    // A file dragged from the project tree carries its path as text.
    const treePath = e.dataTransfer.getData('application/x-editor-path');
    if (treePath) return addFiles([treePath]);
    await attachFiles(e.dataTransfer.files);
  };
  // Insider «ИИ-чат»: files dropped anywhere on the chat (MobileMain) come here
  useEffect(() => {
    const onDropped = (e: Event) => {
      if (get().app?.activeChat !== chat.sessionId) return;
      void attachFiles((e as CustomEvent).detail as FileList);
    };
    window.addEventListener('chat-drop-files', onDropped);
    return () => window.removeEventListener('chat-drop-files', onDropped);
  });

  useEffect(() => {
    const onInsert = (e: Event) => {
      if (get().app?.activeChat !== chat.sessionId) return; // several chats side by side: the focused one
      const t = (e as CustomEvent).detail as string;
      setText((v) => (v && !v.endsWith(' ') ? v + ' ' : v) + t + ' ');
      ref.current?.focus();
    };
    window.addEventListener('chat-insert', onInsert);
    // ↩ on an answer: the input of that chat gets the focus
    const onFocus = (e: Event) => (e as CustomEvent).detail === chat.sessionId && ref.current?.focus();
    window.addEventListener('chat-focus-input', onFocus);
    return () => {
      window.removeEventListener('chat-insert', onInsert);
      window.removeEventListener('chat-focus-input', onFocus);
    };
  }, []);

  // ▶ on a `! cmd` in an answer: run it right away, as if typed with ! and sent
  useEffect(() => {
    const onRun = (e: Event) => {
      const cmd = ((e as CustomEvent).detail as string).trim();
      if (!cmd || get().app?.activeChat !== chat.sessionId) return;
      onSent();
      void call('chat:shell', chat.sessionId, cmd).catch((err) => toast(err.message, 'error'));
    };
    window.addEventListener('chat-run', onRun);
    return () => window.removeEventListener('chat-run', onRun);
  }, [chat.sessionId]);

  // Typing anywhere that isn't a text field (code editor, inputs, open dialogs) goes straight into the question box;
  // Tab there takes Claude Code's suggested next question, like in the terminal.
  // What Tab offers: commands Claude asked to run by hand (`! …`, e.g. when it isn't allowed to run them itself)
  // in its last answer, then Claude Code's suggested next question. Repeated Tab walks through them.
  const tabOffers = useMemo(() => {
    const last = chat.turns[chat.turns.length - 1];
    const cmds = last && !last.live ? userCommands(last) : [];
    return [...cmds, ...(chat.suggestion ? [chat.suggestion] : [])];
  }, [chat.turns, chat.suggestion]);
  const suggestionRef = useRef(tabOffers);
  suggestionRef.current = tabOffers;
  /** Next Tab offer after what the field holds now (the first one when it's empty). */
  const nextOffer = (current: string) => {
    const list = suggestionRef.current;
    if (!list.length) return null;
    const i = list.indexOf(current);
    if (current && i < 0) return null; // the user typed something of their own: Tab doesn't replace it
    return list[(i + 1) % list.length];
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Ctrl+V anywhere outside a text field (and outside the tree, which pastes files into a folder) pastes into the
      // question box: text, screenshots and files all go there. KeyV — any keyboard layout (м on the Russian one).
      const paste = (e.ctrlKey || e.metaKey) && !e.altKey && e.code === 'KeyV';
      if (e.defaultPrevented || ((e.ctrlKey || e.metaKey || e.altKey) && !paste)) return;
      if (get().app?.activeChat !== chat.sessionId) return;
      if (paste && (document.activeElement as HTMLElement | null)?.closest('.tree-body')) return;
      const el = document.activeElement as HTMLElement | null;
      if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || el.closest('.cm-editor'))) return;
      if (document.querySelector('.modal-bg, .ctx-menu')) return;
      const box = ref.current;
      if (!box) return;
      if (e.key === 'Tab' && !e.shiftKey && !box.value) {
        const offer = nextOffer('');
        if (!offer) return;
        e.preventDefault();
        box.focus();
        setText(offer);
        return;
      }
      if (e.key.length !== 1) return;
      // focusing during keydown lets the browser type this very key into the box
      box.focus();
      box.setSelectionRange(box.value.length, box.value.length);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  useLayoutEffect(() => {
    const el = ref.current!;
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 260) + 'px';
  }, [text]);

  // `/` menu: editor commands plus the session's own Claude Code commands (loaded when the menu opens).
  const [commands, setCommands] = useState<SlashItem[] | null>(null);
  const [menuIndex, setMenuIndex] = useState(0);
  const slashQuery = /^\/[^\s]*$/.test(text) ? text.slice(1).toLowerCase() : null;
  useEffect(() => {
    if (slashQuery === null || commands) return;
    void call<SlashItem[]>('chat:commands', chat.sessionId).then((list) => setCommands(list), () => setCommands([]));
  }, [slashQuery !== null]);
  const menu = slashQuery === null ? [] : mergeCommands(commands ?? []).filter((c) => c.name.toLowerCase().includes(slashQuery)).slice(0, 12);
  useEffect(() => setMenuIndex(0), [slashQuery]);
  const pickCommand = (c: SlashItem) => {
    setText(`/${c.name}${c.local && !c.argumentHint ? '' : ' '}`);
    ref.current?.focus();
  };

  // @-mentions: project files matching what follows the @ before the cursor
  const [mention, setMention] = useState<{ q: string; start: number; items: string[]; index: number } | null>(null);
  const updateMention = (value: string, caret: number) => {
    const m = value.slice(0, caret).match(/(^|\s)@([^\s@]*)$/);
    if (!m) return setMention(null);
    const q = m[2];
    const start = caret - q.length - 1;
    void call<string[]>('files:search', chat.cwd, q).then((items) => setMention(items.length ? { q, start, items, index: 0 } : null), () => setMention(null));
  };
  const pickMention = (rel: string) => {
    if (!mention) return;
    const caret = mention.start + 1 + mention.q.length;
    setText((v) => v.slice(0, mention.start) + '@' + rel + ' ' + v.slice(caret));
    setMention(null);
    ref.current?.focus();
  };
  // ↑ / ↓ in an empty field: my earlier questions of this chat (to fix and resend)
  const cold = useColdCache(chat);
  const history = useMemo(() => chat.turns.filter((t) => !isWarmPing(t)).map((t) => t.prompt).filter((p) => p && !p.startsWith('<')).reverse(), [chat.turns]);
  const histPos = useRef(-1);

  const [rulesOpen, setRulesOpen] = useState(false);
  const submitToNewChat = async () => {
    const t = text.trim();
    if (!t && !attachments.length) return;
    const sent = { text, attachments };
    setText('');
    setAttachments([]);
    onSent();
    const ok = await handoffToNewChat(chat.sessionId, t, { permissionMode: mode || undefined, model, effort, attachments: sent.attachments });
    if (!ok) {
      setText(sent.text);
      setAttachments(sent.attachments);
    }
  };
  const submit = async (toQueue = false) => {
    const t = text.trim();
    if (!t && !attachments.length) return;
    // the PC is away (phone / Insider): nothing is sent and nothing waits «for later» — the text stays in the field
    if (pcOffline) return void toast(pcOffline, 'error');
    histPos.current = -1;
    if (t.startsWith('!') && t.length > 1 && !attachments.length) {
      setText('');
      onSent();
      await call('chat:shell', chat.sessionId, t.slice(1).trim()).catch((e) => toast(e.message, 'error'));
      return;
    }
    const local: Record<string, () => void> = {
      '/clear': () => {
        void newChat(chat.cwd).then((id) => {
          if (id) void closeChat(chat.sessionId);
        });
        toast('Новый чат с чистым контекстом; прежний — в «Истории»');
      },
      '/fork': () => void call<ChatSnapshot>('chat:fork', chat.sessionId).then((snap) => (set((s) => ({ chats: { ...s.chats, [snap.sessionId]: snap } })), openChat(snap.sessionId, chat.cwd)), (e) => toast(e.message, 'error')),
      '/export': () => void call<string | null>('chat:export', chat.sessionId).then((f) => f && toast(`Чат сохранён: ${f}`), (e) => toast(e.message, 'error')),
      '/mcp': () => set({ mcpFor: chat.sessionId }),
      '/memory': () => void openClaudeConfig(chat.cwd, 'memory'),
      '/permissions': () => void openClaudeConfig(chat.cwd, 'settings'),
      '/hooks': () => void openClaudeConfig(chat.cwd, 'settings'),
      '/agents': () => void openClaudeConfig(chat.cwd, 'agents'),
      '/plugin': () => void call<string>('claude:plugins').then((out) => alert(`Плагины Claude Code\n\n${out || '(нет)'}\n\nУстановить: в терминале  claude plugin install <имя>@<маркетплейс>`)),
      '/ide': () => toast('Claude видит открытый у вас файл, строку курсора и выделение (инструмент get_editor_context) — просто пишите «этот файл», «выделенное»'),
    };
    if (local[t]) {
      setText('');
      local[t]();
      return;
    }
    // Editor-side commands are answered here, not sent to Claude.
    const rename = t.match(/^\/rename\s+(.+)$/s);
    if (rename) {
      setText('');
      void renameChat(chat.sessionId, rename[1].trim());
      toast(`Чат переименован: ${rename[1].trim()}`);
      return;
    }
    if (t === '/chrome') {
      setText('');
      void call('chat:chrome', chat.sessionId, !chat.chrome);
      toast(chat.chrome ? 'Claude in Chrome выключен для этого чата' : 'Claude in Chrome включён: Claude может открывать страницы, кликать и читать их в вашем Chrome');
      return;
    }
    if (t === '/rc' || t === '/remote-control') {
      setText('');
      void setRemote(chat.sessionId, !chat.remote);
      return;
    }
    if (t === '/status' || t === '/context') {
      setText('');
      set({ statusFor: { sessionId: chat.sessionId, section: t === '/context' ? 'context' : undefined } });
      return;
    }
    // out of tokens: the question waits in the queue and goes on its own after the reset
    // Insider «ИИ-чат»: no local «send later» queue — a message either reaches the PC now or stays in the field
    if (!(window as any).__mpiPublic && (toQueue || limitedUntil())) {
      enqueue(chat.sessionId, t, attachments);
      setText('');
      setAttachments([]);
      const until = limitedUntil();
      toast(until ? `📥 В очереди — уйдёт после сброса лимита (${new Date(until).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}), по одному` : '📥 В очереди — уйдёт, когда чат освободится');
      return;
    }
    const sent = { text, attachments };
    const quote = get().quotes?.[chat.sessionId];
    setText('');
    setAttachments([]);
    onSent();
    if (quote) set((s) => ({ quotes: { ...s.quotes, [chat.sessionId]: undefined as unknown as ReplyQuote } }));
    const ok = await sendPrompt(chat.sessionId, quote ? withQuote(quote, t) : t, { permissionMode: mode || undefined, model, effort, attachments: sent.attachments });
    if (!ok) {
      if (quote) set((s) => ({ quotes: { ...s.quotes, [chat.sessionId]: quote } }));
      // Keep what the user typed if sending failed.
      setText(sent.text);
      setAttachments(sent.attachments);
    }
  };

  const collapsed = !focusIn && !hover && !dragOver && !text.trim() && !attachments.length && !rulesOpen && !menu.length && !mention;
  return (
    <div
      className={`composer ${dragOver ? 'drag-over' : ''} ${collapsed ? 'collapsed' : ''} ${collapsed && cold ? 'cold' : ''}`}
      onFocusCapture={() => setFocusIn(true)}
      onBlurCapture={(e) => {
        // focus moved to another control of the composer (a select, a button): still open
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocusIn(false);
      }}
      onMouseEnter={() => {
        // a short wait: the mouse passing over it on the way elsewhere doesn't open it
        window.clearTimeout(leaveTimer.current);
        leaveTimer.current = window.setTimeout(() => setHover(true), 120);
      }}
      onMouseLeave={() => {
        window.clearTimeout(leaveTimer.current);
        leaveTimer.current = window.setTimeout(() => setHover(false), 350);
      }}
      onDragOver={(e) => {
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={onDrop}
    >
      <AttachmentChips paths={attachments} onRemove={(p) => setAttachments((a) => a.filter((x) => x !== p))} />
      {rulesOpen && <HandoffRules onClose={() => setRulesOpen(false)} />}
      {menu.length > 0 && (
        <div className="slash-menu">
          {menu.map((c, i) => (
            <div
              key={c.name}
              className={`slash-item ${i === menuIndex ? 'on' : ''}`}
              onMouseEnter={() => setMenuIndex(i)}
              onMouseDown={(e) => {
                e.preventDefault();
                pickCommand(c);
              }}
            >
              <span className="slash-name">/{c.name}</span>
              {c.argumentHint && <span className="muted"> {c.argumentHint}</span>}
              <span className="slash-desc">{c.description}</span>
              {c.local && <span className="chip">редактор</span>}
            </div>
          ))}
        </div>
      )}
      {chat.mcpAuth?.length ? <McpAuthCard chat={chat} /> : null}
      {chat.moveSuggestion && !chat.moveSuggestion.state ? <MoveCard chat={chat} /> : null}
      {/* Which chat this goes to — hard to miss, so a question doesn't land in the wrong chat. */}
      <div className="composer-target" title={`${chat.title}\n${chat.cwd}`}>
        <span className="muted">Пишете в:</span> <b>{chat.title}</b>
        <span className="ct-project">{basename(chat.cwd)}</span>
        {chat.contextTokens ? (
          <span
            className={`ct-context ${chat.contextTokens > 150_000 ? 'big' : ''}`}
            title={`История чата сейчас занимает ~${Math.round(chat.contextTokens / 1000)}k токенов. Каждый раз, когда модель меняется (вручную или после защитного фильтра) или чат простоял больше часа, вся история заново пишется в кеш — это и есть большие цифры токенов. /compact сожмёт историю, новый чат начнёт с нуля.`}
          >
            контекст {Math.round(chat.contextTokens / 1000)}k{chat.contextTokens > 150_000 ? ' — дорого, /compact' : ''}
          </span>
        ) : null}
        {!chat.agent || chat.agent === 'claude' ? <KeepWarm chat={chat} /> : null}
      </div>
      {mention && (
        <div className="slash-menu mention-menu">
          {mention.items.map((f, i) => (
            <div
              key={f}
              className={`slash-item ${i === mention.index ? 'on' : ''}`}
              onMouseEnter={() => setMention((m) => m && { ...m, index: i })}
              onMouseDown={(e) => (e.preventDefault(), pickMention(f))}
            >
              <span className="slash-name">{f.slice(f.lastIndexOf('/') + 1)}</span>
              <span className="slash-desc">{f}</span>
            </div>
          ))}
        </div>
      )}
      <ReplyChip sessionId={chat.sessionId} />
      {pcOffline && <div className="m-offline-note">⛔ {pcOffline}. Отправка недоступна, пока компьютер не в сети.</div>}
      <textarea
        ref={ref}
        value={text}
        disabled={!!pcOffline}
        placeholder={
          chat.remote && !(tabOffers.length && !busy)
            ? `«${chat.title}» · удалённый режим: вопрос уйдёт в тот же чат, что и на телефоне`
            : busy
            ? `«${chat.title}» · ${workerName(chat.model)} работает… можно дописать — сообщение уйдёт в очередь`
            : tabOffers.length
            ? `↹ Tab: ${tabOffers[0]}${tabOffers.length > 1 ? `   (ещё ${tabOffers.length - 1} — Tab ещё раз)` : ''}`
            : `Вопрос в «${chat.title}» (${basename(chat.cwd)})…${(window as any).__mpiMobile ? "" : " Enter — отправить, Shift+Enter — перенос, Ctrl+V — скриншот или файлы"}`
        }
        onPaste={onPaste}
        onChange={(e) => {
          setText(e.target.value);
          updateMention(e.target.value, e.target.selectionStart ?? e.target.value.length);
        }}
        onKeyDown={(e) => {
          if (e.key.toLowerCase() === 'v' && e.ctrlKey && e.shiftKey) rawPaste.current = true;
          if (mention) {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault();
              setMention((m) => m && { ...m, index: (m.index + (e.key === 'ArrowDown' ? 1 : m.items.length - 1)) % m.items.length });
              return;
            }
            if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
              e.preventDefault();
              pickMention(mention.items[mention.index]);
              return;
            }
            if (e.key === 'Escape') {
              e.preventDefault();
              setMention(null);
              return;
            }
          }
          if (e.key === 'Tab' && !e.shiftKey && !menu.length && !mention) {
            const offer = nextOffer(text);
            if (offer) {
              e.preventDefault();
              setText(offer);
              return;
            }
          }
          if (!menu.length && (e.key === 'ArrowUp' || e.key === 'ArrowDown') && history.length && (!text || histPos.current >= 0) && !e.shiftKey) {
            const next = histPos.current + (e.key === 'ArrowUp' ? 1 : -1);
            if (next < -1 || next >= history.length) return;
            e.preventDefault();
            histPos.current = next;
            setText(next === -1 ? '' : history[next]);
            return;
          }
          if (menu.length) {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault();
              setMenuIndex((i) => (i + (e.key === 'ArrowDown' ? 1 : menu.length - 1)) % menu.length);
              return;
            }
            // Tab completes; Enter completes too unless the command is already typed in full.
            if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && text.trim() !== `/${menu[menuIndex].name}`)) {
              e.preventDefault();
              pickCommand(menu[menuIndex]);
              return;
            }
          }
          // on the phone Enter is a new line (the on-screen keyboard has no Shift+Enter): sent with the ➤ button
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && !(window as any).__mpiMobile) {
            e.preventDefault();
            void submit();
          }
          if (e.key === 'Escape' && busy) void call('chat:interrupt', chat.sessionId);
        }}
      />
      <ShellAutoSend
        chat={chat}
        typing={!!text.trim()}
        send={(t) => {
          onSent();
          void sendPrompt(chat.sessionId, t, { permissionMode: mode || undefined, model, effort });
        }}
      />
      <div className={`composer-bar ${optsOpen ? 'opts' : ''}`}>
        {(window as any).__mpiMobile && (
          <button className={`btn small m-opts ${optsOpen ? 'on' : ''}`} title="Модель, качество, режим, автоодобрение, после лимита, Chrome" onClick={() => setOptsOpen((v) => !v)}>
            ⚙
          </button>
        )}
        <ModelPicker chat={chat} model={model} onModel={(m) => (setModel(m), void call('chat:options', chat.sessionId, { model: m }))} />
        {!chat.agent && <select value={effort} onChange={(e) => (setEffort(e.target.value), void call('chat:options', chat.sessionId, { effort: e.target.value }))} title="Качество ответа: сколько модель думает перед ответом">
          {EFFORTS.map((m) => (
            <option key={m.id} value={m.id} title={m.label}>
              {m.short}
            </option>
          ))}
        </select>}
        <select value={mode} onChange={(e) => (setMode(e.target.value), void call('chat:options', chat.sessionId, { permissionMode: e.target.value }))} title="Режим разрешений">
          {MODES.map((m) => (
            <option key={m.id} value={m.id} title={m.label}>
              {m.short}
            </option>
          ))}
        </select>
        <label
          className={`auto-approve approve-all ${chat.autoApprove ? 'on' : ''}`}
          title={
            chat.autoApprove
              ? 'Подтверждать всё — включено: всё, что Claude просит подтвердить (команды, правки, выполнение плана), одобряется само. Журнал — вкладка «Разрешения». Нажмите, чтобы выключить.'
              : 'Подтверждать всё (автоодобрение): одобрять всё, что Claude просит подтвердить. Каждое решение пишется во вкладку «Разрешения».'
          }
        >
          <input type="checkbox" checked={!!chat.autoApprove} onChange={(e) => setAutoApprove(chat.sessionId, e.target.checked)} />
          ⚡
        </label>
        <LimitResume chat={chat} />
        {!chat.agent && !(window as any).__mpiPublic && (
          <label
            className={`auto-approve public ${chat.isPublic ? 'on' : ''}`}
            title={
              chat.isPublic
                ? 'Публичный чат: в нём пишут все суперадмины Insider (раздел «ИИ-чат»), одобряют запросы Claude тоже они. Выполняется на этом компьютере. Каждое действие из Insider пишется в public-audit.jsonl. Снимите галочку, чтобы закрыть.'
                : 'Публичный: открыть чат всем суперадминам Insider (раздел «ИИ-чат»). Они смогут писать, останавливать, менять режим и одобрять действия Claude. Выполняется всё здесь, на этом компьютере, с вашими доступами.'
            }
          >
            <input type="checkbox" checked={!!chat.isPublic} onChange={(e) => setPublic(chat.sessionId, e.target.checked)} />
            👥
          </label>
        )}
        {!chat.agent && (<>
        <label
          className={`auto-approve remote ${chat.remote ? 'on' : ''}`}
          title={
            chat.remote
              ? '/RC (Remote Control) включён: чат виден и управляется с claude.ai/code и из приложения Claude, и отсюда тоже. Подтверждения — с телефона или ⚡ Авто. Снимите галочку, чтобы вернуть обычный режим.'
              : '/RC — Remote Control, как в Claude Code: чат появится на claude.ai/code и в приложении Claude на телефоне; писать можно и там, и здесь. На Windows нужен Git for Windows (winpty), на macOS ничего не нужно.'
          }
        >
          <input type="checkbox" checked={!!chat.remote} onChange={(e) => setRemote(chat.sessionId, e.target.checked)} />
          /RC
        </label>
        <label
          className={`auto-approve chrome ${chat.chrome ? 'on' : ''}`}
          title="Chrome — Claude in Chrome (/chrome): Claude управляет вашим Chrome через расширение — открывает страницы, кликает, читает, заполняет формы. Нужно расширение Claude in Chrome. Переключение перезапускает процесс Claude (история сохраняется)."
        >
          <input type="checkbox" checked={!!chat.chrome} onChange={(e) => void call('chat:chrome', chat.sessionId, e.target.checked)} />
          🌐
        </label>
        </>)}
        {chat.remote && (
          <a className="small" href="https://claude.ai/code" target="_blank" title="Открыть список сессий на claude.ai/code">
            claude.ai/code ↗
          </a>
        )}
        <button className="btn small" title="Прикрепить файл (или Ctrl+V / перетащите файл сюда)" onClick={() => pickFiles(addFiles)}>
          📎
        </button>
        {(window as any).__mpiPasteImage && (
          <button
            className="btn small"
            title="Вставить картинку из буфера обмена телефона"
            onClick={() =>
              void (window as any)
                .__mpiPasteImage()
                .then((p: string | null) => p && addFiles([p]))
                .catch((e: Error) => toast(e.message, 'error'))
            }
          >
            📋
          </button>
        )}
        <button
          className="btn small paste-text"
          title={`Вставить большой текст файлом: текст из буфера обмена сохраняется во временный файл, в вопрос попадает только ссылка — история чата не раздувается.\nДлинный текст (> ${BIG_TEXT} символов), вставленный Ctrl+V, уходит в файл сам; Ctrl+Shift+V — вставить как есть.`}
          onClick={() => void pasteTextAsFile()}
        >
          📄 текст
        </button>
        {activeFile && (
          <button className="btn small insert-path" title={`Вставить путь открытого файла: ${basename(activeFile)}\n${activeFile}`} onClick={() => setText((v) => v + (v ? ' ' : '') + activeFile + ' ')}>
            @F
          </button>
        )}
        <div className="grow" />
        {busy && <RestartButton chat={chat} />}
        {busy && (
          chat.turns[chat.turns.length - 1]?.more?.some((m) => m.pending) ? (
            <button
              className="btn danger small icon-only"
              onClick={() => call('chat:interrupt', chat.sessionId)}
              title="Стоп и к новому (Esc): бросить текущий ответ и сразу взяться за вопросы из очереди (серые)"
            >
              ⏭
            </button>
          ) : (
            <button className="btn danger small icon-only" onClick={() => call('chat:interrupt', chat.sessionId)} title="Стоп (Esc): остановить ответ">
              ⏹
            </button>
          )
        )}
        <button
          className="btn small icon-only queue-btn"
          disabled={!text.trim() && !attachments.length}
          onClick={() => void submit(true)}
          title="В очередь: отдельным вопросом (с картинками), уйдёт сам, когда чат освободится и лимит сброшен"
        >
          📥
        </button>
        {cold && (
          <button
            className="btn small handoff-btn"
            disabled={!text.trim() && !attachments.length}
            onClick={() => void submitToNewChat()}
            onContextMenu={(e) => (e.preventDefault(), setRulesOpen(true))}
            title={`🆕 В новый чат: создать чат «${chat.title}» взамен этого (тот закроется и останется в «Истории») и отправить вопрос туда.\nИстория не перезаписывается в кэш — новый чат начинает почти с нуля. Ему передаются правила, последние вопросы, незаконченные задачи и путь к прежнему транскрипту.\n\nПравый клик — правила для нового чата.`}
          >
            🆕
          </button>
        )}
        <button
          className={`btn primary small icon-only send-btn ${cold ? 'cold' : ''}`}
          disabled={!!pcOffline || (!text.trim() && !attachments.length)}
          onClick={() => void submit()}
          title={(busy ? 'Отправить (Enter): вопрос встанет в очередь за текущим ответом' : 'Отправить (Enter)') + (cold ? '\n\n' + cold : '')}
        >
          ➤{cold ? <span className="cold-mark">$</span> : null}
        </button>
      </div>
    </div>
  );
}

const SHELL_SEND_S = 5;

/**
 * Outputs of `!` commands wait for the next message. When the commands are done, this sends them to Claude by itself
 * after a short countdown — restarted by every new command, paused while the user types (then they go with that
 * question), and only when Claude isn't busy. «Не отправлять» keeps them for the next message.
 */
function ShellAutoSend({ chat, typing, send }: { chat: ChatSnapshot; typing: boolean; send: (text: string) => void }) {
  const auto = useStore((s) => s.app?.ui.autoSendShell ?? true);
  const pending = chat.shellPending ?? 0;
  const running = chat.turns.some((t) => t.shell?.running);
  const busy = chat.status === 'running' || chat.status === 'waiting';
  const [left, setLeft] = useState(SHELL_SEND_S);
  const [skipped, setSkipped] = useState(0);
  // these outputs were already sent (the snapshot catches up a moment later): never twice
  const sent = useRef(0);
  if (!pending) sent.current = 0;
  const go = () => {
    if (sent.current === pending) return;
    sent.current = pending;
    send(text);
  };
  const armed = pending > 0 && pending !== skipped && !running && !busy;
  const text = pending > 1 ? 'Выполнил команды — вывод выше. Посмотри и продолжай.' : 'Выполнил команду — вывод выше. Посмотри и продолжай.';
  // every new output (another command) starts the countdown again
  useEffect(() => setLeft(SHELL_SEND_S), [pending, running]);
  useEffect(() => {
    if (!armed || !auto || typing) return;
    if (left <= 0) return go();
    const t = setTimeout(() => setLeft((x) => x - 1), 1000);
    return () => clearTimeout(t);
  }, [armed, auto, typing, left]);
  if (!pending || pending === skipped || sent.current === pending) return null;
  return (
    <div className="shell-autosend">
      <span>
        💻 {pending > 1 ? `Вывод ${pending} команд` : 'Вывод команды'}
        {running
          ? ' — ждём, пока команда закончится'
          : busy
            ? ' уйдёт Claude, когда он освободится'
            : typing
              ? ' уйдёт вместе с вашим вопросом'
              : auto
                ? ` уйдёт Claude через ${left} с`
                : ' уйдёт с вашим следующим вопросом'}
      </span>
      <div className="grow" />
      {!running && !busy && (
        <button className="btn primary small" onClick={go} title="Отправить вывод Claude сейчас">
          ➤ Отправить сейчас
        </button>
      )}
      {auto && !running && !busy && !typing && (
        <button className="btn small" onClick={() => setSkipped(pending)} title="Не отправлять сейчас: вывод уйдёт с вашим следующим вопросом">
          Не отправлять
        </button>
      )}
      <label className="muted small" title="Сразу отправлять вывод `!`-команд Claude, когда они закончились">
        <input type="checkbox" checked={auto} onChange={(e) => setUi({ autoSendShell: e.target.checked })} /> авто
      </label>
    </div>
  );
}

const STALL_MS = 3 * 60_000;

/**
 * ⟳ while Claude works: restarts the chat's Claude process when an answer hangs (spinner turns, nothing comes) and sends
 * the questions it never got to again. After 3 minutes of silence it turns orange and says how long it's been quiet.
 */
function RestartButton({ chat }: { chat: ChatSnapshot }) {
  const last = chat.turns[chat.turns.length - 1];
  const since = Math.max(last?.answeredAt ?? 0, last?.startedAt ?? 0, ...(last?.more?.map((m) => m.at) ?? []));
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(t);
  }, []);
  // streaming text or reasoning means it's alive
  const quiet = chat.partial || chat.partialThinking ? 0 : now - since;
  const stalled = since > 0 && quiet > STALL_MS;
  const [busy, setBusy] = useState(false);
  return (
    <button
      className={`btn small icon-only restart ${stalled ? 'stalled' : ''}`}
      disabled={busy}
      title={
        (stalled ? `Похоже, завис: от Claude ничего не приходит ${Math.round(quiet / 60_000)} мин.\n` : '') +
        'Перезапустить чат: процесс Claude этого чата запускается заново (история сохраняется), зависший ответ закрывается, а вопросы, до которых Claude не дошёл (серые), отправляются снова. Вложения при повторе не прикладываются.'
      }
      onClick={() => {
        setBusy(true);
        void call<number>('chat:restart', chat.sessionId)
          .then((n) => toast(n ? `Чат перезапущен, отправлено заново: ${n}` : 'Чат перезапущен'))
          .catch((e) => toast(e.message, 'error'))
          .finally(() => setBusy(false));
      }}
    >
      ⟳
    </button>
  );
}

interface SlashItem {
  name: string;
  description: string;
  argumentHint?: string;
  /** Handled by the editor itself instead of being sent to Claude Code. */
  local?: boolean;
}

const LOCAL_COMMANDS: SlashItem[] = [
  { name: 'status', description: 'Состояние чата: модель, режим, MCP-серверы, контекст, лимиты', local: true },
  { name: 'clear', description: 'Новый чат с чистым контекстом (этот останется в истории)', local: true },
  { name: 'fork', description: 'Ответвить чат: копия, чтобы попробовать другой путь', local: true },
  { name: 'export', description: 'Сохранить чат в Markdown', local: true },
  { name: 'mcp', description: 'MCP-серверы: статус, вход, переподключение, вкл/выкл', local: true },
  { name: 'memory', description: 'Память Claude: открыть CLAUDE.md проекта и общую', local: true },
  { name: 'permissions', description: 'Правила разрешений (allow/deny): открыть settings Claude Code', local: true },
  { name: 'hooks', description: 'Хуки Claude Code: открыть settings', local: true },
  { name: 'agents', description: 'Свои агенты (.claude/agents)', local: true },
  { name: 'plugin', description: 'Плагины Claude Code', local: true },
  { name: 'ide', description: 'Что Claude видит из редактора (открытый файл, выделение)', local: true },
  { name: 'context', description: 'Сколько занято окно контекста и чем', local: true },
  { name: 'rename', description: 'Переименовать этот чат: /rename новое имя', argumentHint: '<имя>', local: true },
  { name: 'chrome', description: 'Claude in Chrome: включить/выключить управление браузером через расширение', local: true },
  { name: 'rc', description: 'Remote Control: включить/выключить — чат на claude.ai/code и в приложении Claude', local: true },
];

/** Editor commands first; Claude Code's own list follows (its /status and /context are replaced by the editor's). */
function mergeCommands(session: SlashItem[]): SlashItem[] {
  const local = new Set(LOCAL_COMMANDS.map((c) => c.name));
  return [...LOCAL_COMMANDS, ...session.filter((c) => !local.has(c.name))];
}

/** Over the input: which answer the next question is about; ✕ — drop it. Click — show that answer. */
function ReplyChip({ sessionId }: { sessionId: string }) {
  const q = useStore((s) => s.quotes?.[sessionId]);
  if (!q) return null;
  return (
    <div className="reply-chip" title={q.text}>
      <span className="reply-chip-body" title="Показать этот ответ" onClick={() => focusChatTurn(sessionId, q.startedAt)}>
        ↩ <b>{q.selected ? 'Фрагмент ответа' : 'Ответ'}</b> на «{q.question.replace(/\s+/g, ' ').slice(0, 60)}» — <span className="muted">{q.text.replace(/\s+/g, ' ').slice(0, 120)}</span>
      </span>
      <button className="icon-btn" title="Не отвечать на него" onClick={() => set((s) => ({ quotes: { ...s.quotes, [sessionId]: undefined as unknown as ReplyQuote } }))}>
        ×
      </button>
    </div>
  );
}

/** ↩ on a turn: what the next question answers — the selection inside this turn, else the answer's last text. */
function quoteTurn(sessionId: string, turn: Turn, el: Element | null) {
  const sel = window.getSelection();
  const picked = sel && !sel.isCollapsed && el && el.contains(sel.anchorNode) ? sel.toString().trim() : '';
  const texts = turn.items.filter((i) => i.kind === 'text').map((i) => (i as { text: string }).text.trim()).filter(Boolean);
  const answer = texts[texts.length - 1] ?? '';
  const text = (picked || answer).slice(0, 1500);
  if (!text) return toast('В этом ответе нет текста для цитаты', 'error');
  set((s) => ({ quotes: { ...s.quotes, [sessionId]: { turnId: turn.id, question: ownQuestion(turn.prompt).slice(0, 200), text, at: turn.answeredAt ?? turn.startedAt, startedAt: turn.startedAt, selected: !!picked } } }));
  window.dispatchEvent(new CustomEvent('chat-focus-input', { detail: sessionId }));
}

/** The quote put in front of the question so Claude knows which of its answers it is about. */
function withQuote(q: ReplyQuote, question: string) {
  const when = new Date(q.at).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  const lines = q.text.split('\n').map((l) => '> ' + l).join('\n');
  return `Это про ${q.selected ? 'фрагмент твоего ответа' : 'твой ответ'} на мой вопрос «${q.question.replace(/\s+/g, ' ').slice(0, 150)}» (${when}):\n${lines}\n\n${question}`;
}

/** System "open file" dialog through a hidden <input type=file>; paths come from the preload bridge. */
function pickFiles(onPick: (paths: string[]) => void) {
  const input = document.createElement('input');
  input.type = 'file';
  input.multiple = true;
  input.onchange = () => void readPastedFiles(input.files).then(onPick);
  input.click();
}

const NO_APPROVALS: ApprovalEntry[] = [];
const DECISION_LABEL: Record<ApprovalEntry['decision'], string> = {
  auto: '⚡ автоодобрено',
  allow: '✓ разрешено вами',
  always: '✓✓ разрешено навсегда',
  deny: '✕ отклонено вами',
};

function ApprovalsTab({ chat }: { chat: ChatSnapshot }) {
  const list = [...chat.approvals].reverse();
  return (
    <div className="approvals-tab">
      <label className={`auto-approve big ${chat.autoApprove ? 'on' : ''}`}>
        <input type="checkbox" checked={!!chat.autoApprove} onChange={(e) => setAutoApprove(chat.sessionId, e.target.checked)} />
        ⚡ Одобрять все запросы разрешений автоматически в этом чате
      </label>
      <div className="muted small approvals-note">
        Журнал всех решений по разрешениям в этом чате — и ваших кликов, и автоодобрения. Хранится в approvals.jsonl в папке данных редактора.
      </div>
      {list.map((a, i) => (
        <div key={i} className={`approval-row ${a.decision}`}>
          <span className="adecision">{DECISION_LABEL[a.decision]}</span>
          <span className="atool">{a.tool.replace(/^mcp__/, '')}</span>
          <span className="asum" title={a.summary}>
            {a.summary}
          </span>
          <span className="muted small">{formatTime(a.at)}</span>
        </div>
      ))}
      {!list.length && <div className="empty">Решений по разрешениям в этом чате ещё не было.</div>}
    </div>
  );
}

export { MODES };

/** Questions drawn at once; scrolling to the top adds this many more. */
const TURN_PAGE = 40;

export function ChatView({ chat }: { chat: ChatSnapshot }) {
  const [tab, setTab] = useState<'chat' | 'files' | 'deploys' | 'approvals' | 'favorites' | 'questions'>('chat');
  const favCount = useStore((s) => (s.app?.favoriteAnswers ?? []).filter((f) => f.sessionId === chat.sessionId).length);
  // open questions come back as they were (last 20 chats); a chat seen for the first time opens its last question
  // the saved layout, plus the last answer when it's unread (it may have come while this chat wasn't on screen)
  const [expanded, setExpanded] = useState<Set<string>>(() => {
    const saved = savedExpanded(chat.sessionId);
    const lastTurn = chat.turns[chat.turns.length - 1];
    const set = new Set(saved ?? chat.turns.slice(-1).map((t) => t.id));
    if (lastTurn && (lastTurn.live || isTurnUnread(chat.sessionId, lastTurn))) set.add(lastTurn.id);
    return set;
  });
  const firstExpanded = useRef(true);
  useEffect(() => {
    if (firstExpanded.current) return void (firstExpanded.current = false);
    saveExpanded(chat.sessionId, [...expanded]);
  }, [expanded]);
  const [q, setQ] = useState('');
  const manualTopics = useStore((s) => s.app?.turnTopics?.[chat.sessionId]);
  const autoTopics = useStore((s) => s.app?.topicAuto !== false);
  const allTasks = useStore((s) => s.app?.tasks);
  const chatTasks = useMemo(
    () => (allTasks ?? []).filter((x) => x.source?.sessionId === chat.sessionId).map((x) => ({ title: x.title, sourceAt: x.source!.turnStartedAt, command: x.command, createdAt: x.createdAt })),
    [allTasks, chat.sessionId],
  );
  const topicOf = useMemo(() => computeTopics(chat.turns, manualTopics, autoTopics, chatTasks), [chat.turns, manualTopics, autoTopics, chatTasks]);
  const topicList = useMemo(() => [...new Map([...topicOf.values()].map((t) => [t.key, t])).values()], [topicOf]);
  const [topicFilter, setTopicFilter] = useState('');
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  /** When the user last scrolled by hand (wheel, touch, keys, scrollbar). Only that can unpin the view. */
  const userScrollAt = useRef(0);
  const focus = useStore((s) => (s.focusTurn?.sessionId === chat.sessionId ? s.focusTurn : undefined));
  const deploys = useStore((s) => s.deploys.filter((d) => d.sessionId === chat.sessionId));
  const files = useMemo(() => aggregate(chat.turns), [chat.turns]);
  const questionCount = useMemo(() => myQuestions(chat.turns).length, [chat.turns]);
  const last = chat.turns[chat.turns.length - 1];
  const chatBusy = chat.status === 'running' || chat.status === 'waiting';
  // A decision belongs to the turn that was running when it was made. Matched by time, because a turn's id
  // differs between the live run (random) and the transcript reload (message uuid).
  const approvalsByTurn = useMemo(() => {
    const m = new Map<string, ApprovalEntry[]>();
    const starts = chat.turns.map((t) => t.startedAt);
    for (const a of chat.approvals) {
      let i = starts.findIndex((s) => s > a.at) - 1;
      if (i === -2) i = starts.length - 1;
      const id = chat.turns[i]?.id;
      if (id) (m.get(id) ?? m.set(id, []).get(id)!).push(a);
    }
    return m;
  }, [chat.approvals, chat.turns]);

  useEffect(() => markSeen(chat.sessionId), [chat.sessionId, chat.status]);

  // A new last question (asked here, from the phone, or re-read from the transcript with a new id) auto-expands
  // so its answer is visible.
  const lastSeenId = useRef(last?.id);
  useEffect(() => {
    if (!last) return;
    // also when it just finished unread: the answer you were waiting for is open, not folded
    if (last.live || last.id !== lastSeenId.current || isTurnUnread(chat.sessionId, last)) setExpanded((s) => (s.has(last.id) ? s : new Set(s).add(last.id)));
    lastSeenId.current = last.id;
  }, [last?.id, last?.live, last?.answeredAt]);

  useEffect(() => {
    if (!focus) return;
    setTab('chat');
    setExpanded((s) => new Set(s).add(focus.turnId));
    stick.current = false;
    // Bring the question to the top once it's drawn (it may be on a page that loads just now, and the chat's own
    // scrolling can cut a smooth scroll short).
    const toTurn = () => scroller.current?.querySelector('.turn.flash')?.scrollIntoView({ block: 'start' });
    const s1 = setTimeout(toTurn, 120);
    const s2 = setTimeout(toTurn, 500);
    // The jump is done once the turn is on screen; after that the chat follows new output again (if at the bottom).
    const t = setTimeout(() => set({ focusTurn: undefined }), 1500);
    return () => [s1, s2, t].forEach(clearTimeout);
  }, [focus?.nonce]);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || !stick.current || tab !== 'chat' || focus) return;
    el.scrollTop = el.scrollHeight;
    // Effects of this same render can still change the height (a new question opens right after it appears): it may
    // shrink and grow back within one frame, which the ResizeObserver never sees — so settle at the end once more.
    const f = requestAnimationFrame(() => {
      if (stick.current && !focusRef.current) el.scrollTop = el.scrollHeight;
    });
    return () => cancelAnimationFrame(f);
  }, [chat, tab]);

  // Content keeps growing after a render (a turn expands, thumbnails load, the answer streams): while the view is
  // pinned to the bottom, every size change scrolls to the end again.
  // The scroll area itself also shrinks and grows (permission cards, composer height, window size).
  const content = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = content.current;
    const sc0 = scroller.current;
    if (!el || !sc0) return;
    const ro = new ResizeObserver(() => {
      const sc = scroller.current;
      if (sc && stick.current && !focusRef.current) sc.scrollTop = sc.scrollHeight;
    });
    ro.observe(el);
    ro.observe(sc0);
    return () => ro.disconnect();
  }, [tab]);
  const focusRef = useRef(focus);
  focusRef.current = focus;

  const needle = q.toLowerCase();
  const shown = useMemo(() => chat.turns.filter((t) => !isWarmPing(t)), [chat.turns]);
  const byTopic = topicFilter ? shown.filter((t) => topicOf.get(t.id)?.key === topicFilter) : shown;
  const found = needle
    ? byTopic.filter(
        (t) =>
          t.prompt.toLowerCase().includes(needle) ||
          t.more?.some((m) => m.prompt.toLowerCase().includes(needle)) ||
          t.items.some((i) => i.kind === 'text' && i.text.toLowerCase().includes(needle)),
      )
    : byTopic;
  // Long chats draw only the last questions; earlier ones come in pages when scrolled to the top.
  const [limit, setLimit] = useState(TURN_PAGE);
  const turns = found.length > limit ? found.slice(-limit) : found;
  const hidden = found.length - turns.length;
  /** The first drawn question and where it was on screen before earlier ones were added above it. */
  const growFrom = useRef<{ el: Element; top: number } | null>(null);
  const showEarlier = () => {
    if (!hidden || growFrom.current) return;
    const first = content.current?.querySelector(':scope > :not(.load-earlier)');
    growFrom.current = first ? { el: first, top: first.getBoundingClientRect().top } : null;
    setLimit((l) => l + TURN_PAGE);
  };
  // keep what was on screen in place (whatever the browser's own scroll anchoring already did)
  useLayoutEffect(() => {
    const el = scroller.current;
    const g = growFrom.current;
    growFrom.current = null;
    if (!g || !el) return;
    el.scrollTop += g.el.getBoundingClientRect().top - g.top;
  }, [limit]);
  // a jump to a question that isn't drawn yet (favorites, search in other tabs)
  useEffect(() => {
    if (!focus) return;
    const i = found.findIndex((t) => t.id === focus.turnId);
    if (i >= 0 && i < found.length - limit) setLimit(found.length - i + 3);
  }, [focus?.nonce]);

  const toggle = (id: string) =>
    setExpanded((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  return (
    <div className="chat-view">
      {tab === 'chat' && (
        <div className="chat-toolbar">
          <input className="search" placeholder="Поиск по вопросам и ответам…" value={q} onChange={(e) => setQ(e.target.value)} />
          {topicList.length > 0 && (
            <select className="topic-filter" value={topicFilter} onChange={(e) => setTopicFilter(e.target.value)} title="Показать только вопросы одной темы">
              <option value="">Все темы</option>
              {topicList.map((t) => (
                <option key={t.key} value={t.key}>
                  ● {t.name} ({t.size})
                </option>
              ))}
            </select>
          )}
          <span className="muted">
            {found.length} {plural(found.length, 'вопрос', 'вопроса', 'вопросов')}
          </span>
          <button className="btn small" onClick={() => setExpanded(new Set(turns.map((t) => t.id)))} title="Развернуть все">
            ⊞
          </button>
          <SoundButton sessionId={chat.sessionId} />
          <button className="btn small" onClick={() => setExpanded(new Set())} title="Свернуть все">
            ⊟
          </button>
        </div>
      )}
      {chat.compacting && <CompactBar state={chat.compacting} />}
      <JumpToUnread chat={chat} scroller={scroller} />
      <div
        className="chat-scroll"
        ref={scroller}
        // The view leaves the end of the chat only when the user scrolls up by hand (wheel / keys / touch / dragging
        // the scrollbar) and comes back to it when they scroll down to the end or send a question. Content growing
        // or shrinking (streaming, a page of earlier questions, cards) never unpins it.
        onWheel={(e) => {
          const el = e.currentTarget;
          // only when there is somewhere to scroll up to
          if (e.deltaY < 0 && !e.ctrlKey && el.scrollTop > 0) stick.current = false;
        }}
        onTouchMove={() => (userScrollAt.current = Date.now())}
        onKeyDown={(e) => {
          if (['PageUp', 'ArrowUp', 'Home'].includes(e.key)) stick.current = false;
        }}
        onPointerDown={(e) => {
          // a press on the scrollbar (past the content box; offsetX is in the element's own units, zoom or not)
          if (e.nativeEvent.offsetX <= e.currentTarget.clientWidth) return;
          userScrollAt.current = Number.MAX_SAFE_INTEGER;
          const done = () => (userScrollAt.current = 0);
          window.addEventListener('pointerup', done, { once: true });
          window.addEventListener('pointercancel', done, { once: true });
          window.addEventListener('blur', done, { once: true });
        }}
        onScroll={(e) => {
          const el = e.currentTarget;
          const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
          if (atBottom) stick.current = true;
          // dragging the scrollbar or swiping away from the end unpins
          else if (userScrollAt.current === Number.MAX_SAFE_INTEGER || Date.now() - userScrollAt.current < 300) stick.current = false;
          if (el.scrollTop < 300 && hidden) showEarlier();
        }}
      >
        {tab === 'chat' && (
          <div ref={content}>
            {hidden > 0 && (
              <button className="btn small load-earlier" onClick={showEarlier}>
                ↑ Ещё {Math.min(hidden, TURN_PAGE)} {plural(Math.min(hidden, TURN_PAGE), 'вопрос', 'вопроса', 'вопросов')} · скрыто {hidden} из {found.length}
              </button>
            )}
            {turns.map((t) => (
              <TurnRow
                key={t.id}
                // A question can only be "in progress" while the chat itself is working.
                turn={t.live && !chatBusy ? { ...t, live: false } : t}
                cwd={chat.cwd}
                sessionId={chat.sessionId}
                open={expanded.has(t.id) || (!!needle && turns.length <= 3)}
                onToggle={() => toggle(t.id)}
                partial={t === last ? chat.partial : undefined}
                partialThinking={t === last ? chat.partialThinking : undefined}
                highlight={focus?.turnId === t.id}
                approvals={approvalsByTurn.get(t.id) ?? NO_APPROVALS}
                topic={topicOf.get(t.id)}
                topics={topicList}
              />
            ))}
            {!chat.turns.length && <div className="empty">Новый чат в {chat.cwd}. Задайте вопрос ниже.</div>}
          </div>
        )}
        {tab === 'files' && (
          <div className="files-tab">
            {files.map((f) => (
              <div key={f.path} className="file-row" title={f.path}>
                <span className="path-link fname" onClick={() => openFile(f.path)}>
                  {basename(f.path)}
                </span>
                <span className="fdir">{relPath(f.path, chat.cwd).replace(/[^\\/]*$/, '')}</span>
                <span className="fmeta">{editLabel(f)}</span>
                <button
                  className="btn small"
                  title="Показать ответы, где правился файл"
                  onClick={() => set({ focusTurn: { sessionId: chat.sessionId, turnId: f.turns[f.turns.length - 1], nonce: Date.now() } })}
                >
                  в {f.turns.length} {plural(f.turns.length, 'ответе', 'ответах', 'ответах')} →
                </button>
                <button className="btn small diff-btn" title="Все изменения этого файла в чате — в отдельном окне" onClick={() => openDiff(chat.sessionId, f.turns, f.path)}>
                  Δ
                </button>
                <span className="ftime">{formatTime(f.lastAt)}</span>
              </div>
            ))}
            {!files.length && <div className="empty">В этом чате файлы ещё не правились.</div>}
          </div>
        )}
        {tab === 'deploys' && (
          <div className="deploys-tab">
            {deploys.map((d) => (
              <DeployCard key={d.id} d={d} />
            ))}
            {!deploys.length && <div className="empty">Пушей из этого чата пока не было. Как только чат сделает git push — здесь появится статус выкладки.</div>}
          </div>
        )}
        {tab === 'approvals' && <ApprovalsTab chat={chat} />}
        {tab === 'favorites' && <FavoritesTab chat={chat} onOpen={() => setTab('chat')} />}
        {tab === 'questions' && <QuestionsTab chat={chat} onOpen={() => setTab('chat')} />}
      </div>
      <ThreadsBar chat={chat} />
      <QueueBar chat={chat} />
      <TasksBar chat={chat} />
      {chat.pending.map((p) => (
        <PermissionCard key={p.id} req={p} />
      ))}
      {tab === 'chat' && (
        <Composer
          chat={chat}
          onSent={() => {
            // A new question always brings the view to the end of the chat, even if it was scrolled up.
            stick.current = true;
            set({ focusTurn: undefined });
            setQ('');
            requestAnimationFrame(() => scroller.current && (scroller.current.scrollTop = scroller.current.scrollHeight));
          }}
        />
      )}
      <div className="tabs bottom-tabs">
        <div className={`tab ${tab === 'chat' ? 'on' : ''}`} onClick={() => setTab('chat')}>
          💬 Чат
        </div>
        <div className={`tab ${tab === 'files' ? 'on' : ''}`} onClick={() => setTab('files')}>
          📄 Файлы {files.length > 0 && <span className="count">{files.length}</span>}
        </div>
        <div className={`tab ${tab === 'deploys' ? 'on' : ''} ${deploys.some((d) => d.state === 'failed' || d.state === 'stuck') ? 'alert' : ''}`} onClick={() => setTab('deploys')}>
          🚀 Деплои {deploys.length > 0 && <span className="count">{deploys.length}</span>}
        </div>
        <div className={`tab ${tab === 'approvals' ? 'on' : ''}`} onClick={() => setTab('approvals')} title="Журнал разрешений и автоодобрений">
          🛡 Разрешения {chat.approvals.length > 0 && <span className="count">{chat.approvals.length}</span>}
          {chat.autoApprove && <span className="auto-dot" title="Автоодобрение включено" />}
        </div>
        <div className={`tab ${tab === 'favorites' ? 'on' : ''}`} onClick={() => setTab('favorites')} title="Ответы, сохранённые в избранное (☆ у ответа)">
          ★ Избранное {favCount > 0 && <span className="count">{favCount}</span>}
        </div>
        <div className={`tab ${tab === 'questions' ? 'on' : ''}`} onClick={() => setTab('questions')} title="Все мои запросы в этом чате — списком">
          ❓ Мои запросы {questionCount > 0 && <span className="count">{questionCount}</span>}
        </div>
        <div className="grow" />
        <span className="muted chat-cwd" title={chat.sessionId}>
          {chat.cwd}
        </span>
      </div>
    </div>
  );
}


interface MyQuestion {
  turnId: string;
  text: string;
  at: number;
  files: number;
}

/** Everything I asked in this chat, in order: each question and the follow-ups sent while Claude was answering. */
function myQuestions(turns: Turn[]): MyQuestion[] {
  const out: MyQuestion[] = [];
  const add = (turnId: string, text: string, at: number, files: number) => {
    // slash commands and other service entries aren't questions
    if (text.trimStart().startsWith('<')) return;
    if (!text.trim() && !files) return;
    out.push({ turnId, text, at, files });
  };
  for (const t of turns) {
    add(t.id, t.prompt, t.startedAt, t.attachments?.length ?? t.images ?? 0);
    for (const m of t.more ?? []) add(t.id, m.prompt, m.at, m.attachments?.length ?? 0);
  }
  return out;
}

/** «Мои запросы»: all my prompts as a list; click — the whole text, → — show it in the chat, ⧉ — copy, ↩ — into the box. */
function QuestionsTab({ chat, onOpen }: { chat: ChatSnapshot; onOpen: () => void }) {
  const all = useMemo(() => myQuestions(chat.turns), [chat.turns]);
  const [q, setQ] = useState('');
  const [newestFirst, setNewestFirst] = useState(true);
  const [open, setOpen] = useState<number | null>(null);
  const needle = q.trim().toLowerCase();
  const rows = all.map((x, i) => ({ ...x, n: i + 1 })).filter((x) => !needle || x.text.toLowerCase().includes(needle));
  if (newestFirst) rows.reverse();
  const show = (turnId: string) => {
    onOpen();
    set({ focusTurn: { sessionId: chat.sessionId, turnId, nonce: Date.now() } });
  };
  return (
    <div className="questions-tab">
      <div className="q-bar">
        <input className="search" placeholder="Поиск по моим запросам…" value={q} onChange={(e) => setQ(e.target.value)} />
        <span className="muted">
          {rows.length} из {all.length}
        </span>
        <button className="btn small" onClick={() => setNewestFirst(!newestFirst)} title="Порядок">
          {newestFirst ? '↓ новые сверху' : '↑ старые сверху'}
        </button>
      </div>
      {rows.map((x) => (
        <div key={`${x.n}`} className={`q-item ${open === x.n ? 'open' : ''}`}>
          <div className="q-head" onClick={() => setOpen(open === x.n ? null : x.n)} title={open === x.n ? '' : x.text.slice(0, 1500)}>
            <span className="q-num">#{x.n}</span>
            <span className="q-text">{x.text.trim() ? (open === x.n ? '' : x.text.replace(/\s+/g, ' ').slice(0, 300)) : '(только вложения)'}</span>
            {x.files > 0 && <span className="muted small">📎{x.files}</span>}
            <span className="muted small q-time">{formatTime(x.at)}</span>
            <button className="icon-btn" title="Показать в чате" onClick={(e) => (e.stopPropagation(), show(x.turnId))}>
              →
            </button>
            <button
              className="icon-btn"
              title="Скопировать текст запроса"
              onClick={(e) => (e.stopPropagation(), void navigator.clipboard.writeText(x.text).then(() => toast('Запрос скопирован')))}
            >
              ⧉
            </button>
            <button
              className="icon-btn"
              title="Вставить в поле ввода (чтобы поправить и отправить снова)"
              // the question box exists only on the chat tab: switch first, insert once it's there
              onClick={(e) => (e.stopPropagation(), onOpen(), setTimeout(() => window.dispatchEvent(new CustomEvent('chat-insert', { detail: x.text })), 50))}
            >
              ↩
            </button>
          </div>
          {open === x.n && <div className="q-full">{x.text}</div>}
        </div>
      ))}
      {!rows.length && <div className="empty">{all.length ? 'Ничего не найдено' : 'Запросов пока нет'}</div>}
    </div>
  );
}

/** Saved answers: this chat's first, other chats on request. Click — jump to the answer (opens its chat). */
function FavoritesTab({ chat, onOpen }: { chat: ChatSnapshot; onOpen: () => void }) {
  const all = useStore((s) => s.app?.favoriteAnswers ?? NO_FAVS);
  const [everywhere, setEverywhere] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const list = [...all].filter((f) => everywhere || f.sessionId === chat.sessionId).sort((a, b) => b.savedAt - a.savedAt);
  return (
    <div className="favorites-tab">
      <div className="fav-bar">
        <label>
          <input type="checkbox" checked={everywhere} onChange={(e) => setEverywhere(e.target.checked)} /> из всех чатов ({all.length})
        </label>
      </div>
      {list.map((f: FavoriteAnswer) => (
        <div key={f.id} className="fav-item">
          <div className="fav-head" onClick={() => setOpen(open === f.id ? null : f.id)}>
            <span className="twisty">{open === f.id ? '▾' : '▸'}</span>
            <span className="fav-q">{f.prompt.split('\n')[0].slice(0, 140) || '(без текста)'}</span>
            {f.sessionId !== chat.sessionId && (
              <span className="tproj" title={f.cwd}>
                {f.chatTitle}
              </span>
            )}
            <span className="muted small">{formatTime(f.startedAt)}</span>
            <button className="btn small" title="Показать в чате" onClick={(e) => (e.stopPropagation(), onOpen(), void openFavorite(f))}>
              → в чат
            </button>
            <button className="btn small" title="Убрать из избранного" onClick={(e) => (e.stopPropagation(), removeFavorite(f.id))}>
              ✕
            </button>
          </div>
          {open === f.id && (
            <div className="fav-body">
              <Markdown text={f.answer || '(ответ без текста)'} cwd={f.cwd} />
            </div>
          )}
        </div>
      ))}
      {!list.length && <div className="empty">Здесь будут ответы, отмеченные ☆ в заголовке ответа.</div>}
    </div>
  );
}

const NO_FAVS: FavoriteAnswer[] = [];

/** ⏳ An answer cut off by the usage limit goes on by itself after the reset (all chats); the time when it will. */
function LimitResume({ chat }: { chat: ChatSnapshot }) {
  const on = useStore((s) => s.app?.limitResume !== false);
  const at = chat.limitResumeAt;
  return (
    <label
      className={`auto-approve limit-resume ${on ? 'on' : ''} ${at ? 'armed' : ''}`}
      title={
        (at ? `Ответ оборвался из-за лимита. Продолжу сам в ${new Date(at).toLocaleString('ru-RU')} (через 15 секунд после сброса). ` : '') +
        'После лимита продолжить: если ответ оборвался на «You\'ve hit your … limit · resets …», чат сам напишет «продолжай» через 15 секунд после сброса. Для всех чатов.'
      }
    >
      <input type="checkbox" checked={on} onChange={(e) => void saveApp({ limitResume: e.target.checked })} />
      ⏳{at ? ` ${new Date(at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}` : ''}
    </label>
  );
}

/**
 * Connectors of this chat that need a sign-in: «Войти» opens claude.ai in the browser; the chat reconnects by itself.
 * The ones Claude asked for are in full; the rest (connected once, unused now) fold into one line and can be hidden.
 */
function McpAuthCard({ chat }: { chat: ChatSnapshot }) {
  const hidden = useStore((s) => s.app?.mcpAuthHidden ?? []);
  const [open, setOpen] = useState(false);
  const list = (chat.mcpAuth ?? []).filter((a) => a.asked || a.waiting || !hidden.includes(a.name));
  const main = list.filter((a) => a.asked || a.waiting);
  const rest = list.filter((a) => !a.asked && !a.waiting);
  if (!list.length) return null;
  const row = (a: NonNullable<ChatSnapshot['mcpAuth']>[number], small?: boolean) => (
    <div key={a.name} className={`mcp-auth-row ${small ? 'small' : ''}`}>
      <span>
        🔌 <b>{a.name.replace(/^claude\.ai /, '')}</b> — {a.status === 'needs-auth' ? 'нужен вход' : 'не подключился'}
      </span>
      <span className="mcp-auth-acts">
        {a.waiting ? (
          <span className="muted small">⏳ жду входа в браузере… (проверяю каждые 10 с)</span>
        ) : (
          <button className="btn small primary" title="Откроет claude.ai → Коннекторы: нажмите «Подключить» и подтвердите вход. Чат сам переподключится и продолжит." onClick={() => void call('mcp:login', chat.sessionId, a.name).catch((e) => toast(e.message, 'error'))}>
            Войти
          </button>
        )}
        {small && (
          <button className="btn small" title="Не показывать этот коннектор (во всех чатах)" onClick={() => void saveApp({ mcpAuthHidden: [...hidden, a.name] })}>
            скрыть
          </button>
        )}
      </span>
    </div>
  );
  return (
    <div className={`mcp-auth ${main.length ? '' : 'quiet'}`}>
      {main.map((a) => row(a))}
      {rest.length > 0 && (
        <>
          <div className="mcp-auth-more" onClick={() => setOpen(!open)}>
            {open ? '▾' : '▸'} 🔌 {main.length ? 'Ещё ' : ''}{rest.length} {rest.length === 1 ? 'коннектор' : rest.length < 5 ? 'коннектора' : 'коннекторов'} без входа
            <button
              className="btn small mcp-auth-hideall"
              title="Убрать эту панель: не показывать эти коннекторы во всех чатах. Коннектор, который Claude попросит сам, всё равно появится."
              onClick={(e) => {
                e.stopPropagation();
                void saveApp({ mcpAuthHidden: [...new Set([...hidden, ...rest.map((a) => a.name)])] });
                toast('Коннекторы без входа скрыты. Вернуть: ▦ Раскладка → «Показать скрытые коннекторы»');
              }}
            >
              скрыть все
            </button>
          </div>
          {open && rest.map((a) => row(a, true))}
        </>
      )}
    </div>
  );
}

const hhmm = (t: number) => new Date(t).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });

/** Re-renders every 30 s: the cache going cold is a matter of time, not of a new snapshot. */
function useMinuteTick() {
  const [, setN] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setN((n) => n + 1), 30_000);
    return () => clearInterval(t);
  }, []);
}

/** The cache expired: the next question writes the whole history again. A text for the send button, or null. */
function useColdCache(chat: ChatSnapshot): string | null {
  useMinuteTick();
  if (chat.agent && chat.agent !== 'claude') return null;
  const ctx = chat.contextTokens;
  const at = chat.cacheAt;
  if (!ctx || ctx < 20_000 || !at || Date.now() - at < CACHE_TTL_MS || chat.status === 'running') return null;
  const c = historyCost(ctx, chat.model);
  return [
    `💸 Кэш остыл: последний запрос к модели был в ${hhmm(at)}, кэш живёт 1 час.`,
    `Этот вопрос заново запишет в кэш всю историю (~${Math.round(ctx / 1000)}k токенов): ≈ ${fmtUsd(c.cold)} только на это, плюс сам ответ.`,
    `С тёплым кэшем было бы ≈ ${fmtUsd(c.warm)}.`,
    'Дешевле: кнопка 🆕 рядом — новый чат с тем же названием (правила и выжимка прежнего передаются), или /compact. Чтобы кэш не остывал — галочка «🔥 держать кэш».',
  ].join('\n');
}

/** «🔥 держать кэш»: the main process pings the chat after 58 min of quiet while the 1-hour cache is still alive. */
function KeepWarm({ chat }: { chat: ChatSnapshot }) {
  useMinuteTick();
  const on = !!chat.keepWarm;
  const at = chat.cacheAt;
  const alive = at !== undefined && Date.now() - at < CACHE_TTL_MS;
  const tip = [
    'Кэш истории живёт 1 час с последнего запроса к модели. Остыл — следующий вопрос заново пишет в кэш всю историю (при 245k это ≈ $2 и заметная доля 5-часового лимита).',
    'С галочкой: после 58 минут тишины редактор сам шлёт короткий служебный запрос, и кэш живёт ещё час (в 20–40 раз дешевле новой записи). В ленте его не видно, звука и отметки «новый ответ» нет.',
    'Только пока час не прошёл: остывший кэш не подогревается. Процесс Claude этого чата не выгружается из памяти, пока кэш держится.',
    on && at ? (alive ? `Кэш тёплый с ${hhmm(at)}, следующий подогрев около ${hhmm(at + 58 * 60_000)}.` : `Кэш остыл (последний запрос в ${hhmm(at)}) — подогрев начнётся после следующего вопроса.`) : '',
    on && chat.warmedAt ? `Последний подогрев: ${hhmm(chat.warmedAt)}.` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
  return (
    <label className={`keep-warm ${on ? 'on' : ''}`} title={tip}>
      <input type="checkbox" checked={on} onChange={(e) => setKeepWarm(chat.sessionId, e.target.checked)} />
      🔥 держать кэш{on && at ? (alive ? ` · до ${hhmm(at + CACHE_TTL_MS)}` : ' · остыл') : ''}
    </label>
  );
}

/** Rules the «🆕 в новый чат» note starts with (one set for all chats, kept in localStorage). */
function HandoffRules({ onClose }: { onClose: () => void }) {
  const [v, setV] = useState(handoffRules);
  return (
    <div className="handoff-rules">
      <div className="muted small">Правила для нового чата «🆕» — идут первыми, перед списком последних вопросов и путём к прежнему транскрипту:</div>
      <textarea value={v} onChange={(e) => setV(e.target.value)} rows={6} />
      <div className="hr-buttons">
        <button className="btn small" onClick={() => setV(DEFAULT_HANDOFF_RULES)}>по умолчанию</button>
        <button className="btn small" onClick={onClose}>отмена</button>
        <button className="btn primary small" onClick={() => (saveHandoffRules(v), onClose())}>сохранить</button>
      </div>
    </div>
  );
}

/** Claude found the question belongs to another chat: move it there (text + files) or keep it here. */
function MoveCard({ chat }: { chat: ChatSnapshot }) {
  const s = chat.moveSuggestion!;
  const [busy, setBusy] = useState(false);
  return (
    <div className="move-card">
      <div>
        ↪ Похоже, это для чата <b>«{s.targetTitle}»</b>
        {s.reason ? <span className="muted"> — {s.reason}</span> : null}
      </div>
      <div className="move-buttons">
        <button
          className="btn primary small"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            const { moveQuestion } = await import('../store');
            await moveQuestion(chat.sessionId);
            setBusy(false);
          }}
        >
          Перенести туда (с файлами)
        </button>
        <button className="btn small" disabled={busy} onClick={() => void call('chat:moveState', chat.sessionId, 'dismissed')}>
          Нет, оставить здесь
        </button>
      </div>
    </div>
  );
}
