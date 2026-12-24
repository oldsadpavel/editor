import React, { useEffect, useRef, useState } from 'react';
import type { ChatSnapshot } from '../../shared/types';
import { focusChatTurn, isTurnUnread, markAllRead, markTurnRead, sendPrompt, toast, useStore } from '../store';
import { type BgRef, type QTask, type TaskEvent, isNewAnswer, markThreadSeen, markThreadsSeen, questionLabel, threadSeen } from '../threads';
import { call } from '../api';
import { Markdown, formatTime } from '../util';

/** «🧵 Задачи»: your questions with all their answers, grouped by the #q… tag (see shared/qtag.ts). */

const RECENT_MS = 24 * 3600_000;
/** ⏳ without any news this long, nothing running: hanging, not working */
const STALE_MS = 2 * 3600_000;
const Q_STATE: Record<QTask['status'], { icon: string; label: string }> = {
  wait: { icon: '…', label: 'ждёт ответа' },
  work: { icon: '⏳', label: 'в работе' },
  done: { icon: '✓', label: 'готово' },
  ask: { icon: '❓', label: 'нужен ты' },
  fail: { icon: '✕', label: 'не получилось' },
};
const short = (s: string, n = 110) => {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? one.slice(0, n - 1) + '…' : one;
};
/** The tag line «#qab12 ✓ …» heads the block in the chat; in the dialog the status is shown separately. */
const stripTagLine = (t: string) => t.replace(/^\s*(?:#{1,6}\s+)?(?:[*_]{1,2})?\s*#q[0-9a-z]{4}\b[*_]*\s*(?:✓|✅|⏳|❓|✕|❌)?\s*/, '');

export function QTasksBar({ chat, tasks }: { chat: ChatSnapshot; tasks: QTask[] }) {
  const [open, setOpen] = useState(() => localStorage.getItem('mpi.threadsOpen') === '1');
  const [shown, setShown] = useState<string | null>(null);
  const [old, setOld] = useState(false);
  const [, bump] = useState(0);
  // a tag chip clicked in the chat opens its task
  useEffect(() => {
    const on = (e: Event) => {
      const tag = (e as CustomEvent<string>).detail;
      const t = tasks.find((x) => x.tag === tag || x.merged?.includes(tag));
      if (t) setShown(t.tag);
    };
    window.addEventListener('open-qtag', on);
    return () => window.removeEventListener('open-qtag', on);
  }, [tasks]);
  useStore((s) => s.readsV); // an answer read in the chat stops being «новое» here too
  const seen = threadSeen(chat.sessionId, tasks);
  // «новое» = an answer after the last look at this task that you haven't read in the chat either
  const isNew = (t: QTask) => isNewAnswer(t, seen) && t.events.some((e) => e.kind === 'answer' && e.status !== 'work' && e.at > (seen[t.tag] ?? 0) && !!chat.turns[e.turnIndex] && isTurnUnread(chat.sessionId, chat.turns[e.turnIndex]));
  // «очистить»: finished tasks up to that moment leave the list (still under «показать старые»)
  const clearKey = `mpi.qclear.${chat.sessionId}`;
  const [clearedAt, setClearedAt] = useState(() => Number(localStorage.getItem(clearKey)) || 0);
  useEffect(() => setClearedAt(Number(localStorage.getItem(clearKey)) || 0), [clearKey]);
  // ⏳ / … hanging for hours with nothing running (the agent's report got lost, the chat was restarted): clearable too
  const stale = (t: QTask) =>
    (t.status === 'work' || t.status === 'wait') && Date.now() - t.lastAt > STALE_MS && chat.status !== 'running' && !(t.bg ?? []).some((b) => liveBg(chat, b).status === 'running');
  const finished = (t: QTask) => t.status === 'done' || t.status === 'fail' || stale(t);
  // «✕» on a row: that task leaves the list until something new happens in it
  const dismissKey = `mpi.qdismiss.${chat.sessionId}`;
  const [dismissed, setDismissed] = useState<Record<string, number>>(() => JSON.parse(localStorage.getItem(dismissKey) || '{}'));
  useEffect(() => setDismissed(JSON.parse(localStorage.getItem(dismissKey) || '{}')), [dismissKey]);
  const dismiss = (e: React.MouseEvent, tag: string) => {
    e.stopPropagation();
    const next = Object.fromEntries([...Object.entries(dismissed), [tag, Date.now()]].slice(-500));
    localStorage.setItem(dismissKey, JSON.stringify(next));
    setDismissed(next);
  };
  const recent = tasks.filter((t) => !((dismissed[t.tag] ?? 0) >= t.lastAt && !isNew(t)) && !(finished(t) && t.lastAt <= clearedAt && !isNew(t)) && (Date.now() - t.lastAt < RECENT_MS || t.status === 'work' || t.status === 'wait' || t.status === 'ask' || isNew(t)));
  const clearable = recent.filter((t) => finished(t) && !isNew(t)).length;
  const clear = (e: React.MouseEvent) => {
    e.stopPropagation();
    const now = Date.now();
    localStorage.setItem(clearKey, String(now));
    setClearedAt(now);
  };
  const list = old ? tasks : recent;
  const ready = recent.filter((t) => t.status === 'done').length;
  const need = recent.filter((t) => t.status === 'ask').length;
  const fresh = tasks.filter((t) => isNew(t)).length;
  const toggle = () => {
    setOpen(!open);
    localStorage.setItem('mpi.threadsOpen', open ? '0' : '1');
  };
  const current = shown ? tasks.find((t) => t.tag === shown) : undefined;
  return (
    <div className="threads-bar">
      <div className="th-head" onClick={toggle}>
        <span className="twisty">{open ? '▾' : '▸'}</span> 🧵 Задачи: {recent.length ? <b>готово {ready} из {recent.length}</b> : <span className="muted">за сутки нет</span>}
        {need > 0 && <span className="th-ask"> · ❓ {need} ждут тебя</span>}
        {fresh > 0 && <span className="th-new"> · {fresh} {fresh === 1 ? 'новый ответ' : fresh < 5 ? 'новых ответа' : 'новых ответов'}</span>}
        {fresh > 0 && (
          <button
            className="btn small bar-clear"
            title="Отметить все новые ответы прочитанными (и в чате тоже)"
            onClick={(e) => {
              e.stopPropagation();
              try {
                markThreadsSeen(chat.sessionId, tasks.flatMap((t) => [t.tag, ...(t.merged ?? [])]));
              } catch (err: any) {
                toast('Не удалось сохранить отметки: ' + (err?.message ?? err), 'error');
              }
              markAllRead(chat.sessionId, tasks.flatMap((t) => t.events.filter((ev) => ev.kind === 'answer').map((ev) => chat.turns[ev.turnIndex]?.id).filter((x): x is string => !!x)));
              bump((x) => x + 1);
            }}
          >
            ✓ прочесть все
          </button>
        )}
        {clearable > 0 && (
          <button className="btn small bar-clear" onClick={clear} title="Убрать из списка готовые и неудавшиеся задачи (останутся в «показать старые»). Идущие, ждущие и с новыми ответами остаются.">
            🧹 очистить готовые{recent.some(stale) ? ' и зависшие' : ''} ({clearable})
          </button>
        )}
      </div>
      {open &&
        list.map((t) => (
          <div key={t.tag} className={`th-row q-${t.status} ${isNew(t) ? 'fresh' : ''}`} onClick={() => setShown(t.tag)} title="Открыть: вопрос и все ответы на него; можно продолжить">
            <span className="th-state" title={Q_STATE[t.status].label}>
              {Q_STATE[t.status].icon}
            </span>
            <span className="th-title">
              {short(questionLabel(t.question))}
              {t.parts?.slice(-3).map((p, k) => (
                <span key={k} className="th-part">
                  ↳ {short(questionLabel(p), 90)}
                </span>
              ))}
              {(t.parts?.length ?? 0) > 3 && <span className="th-part muted">… ещё {t.parts!.length - 3}</span>}
            </span>
            {t.merged?.length ? (
              <span className="th-bg" title={`Слиты в одну задачу: #${t.tag}, ${t.merged.map((m) => '#' + m).join(', ')}`}>
                +{t.merged.length}
              </span>
            ) : null}
            {t.bg?.length ? <BgMark chat={chat} bg={t.bg} /> : null}
            {isNew(t) && <span className="th-badge">новое</span>}
            <span className="muted small th-time">{formatTime(t.lastAt)}</span>
            <button className="th-dismiss" title="Убрать из списка (вернётся, если по задаче придёт что-то новое)" onClick={(e) => dismiss(e, t.tag)}>
              ✕
            </button>
          </div>
        ))}
      {open && tasks.length > recent.length && (
        <div className="th-more muted small" onClick={() => setOld(!old)}>
          {old ? 'скрыть старые' : `показать старые (${tasks.length - recent.length})`}
        </div>
      )}
      {current && (
        <QTaskModal
          chat={chat}
          task={current}
          onClose={() => {
            markThreadSeen(chat.sessionId, current.tag);
            // read here = read in the chat as well — but one answer often covers several tasks (questions sent while
            // Claude was busy join its turn): that turn is read only when none of its other tasks is still new
            const others = tasks.filter((t) => t.tag !== current.tag && isNew(t));
            for (const e of current.events) {
              if (e.kind !== 'answer' || !chat.turns[e.turnIndex]) continue;
              if (others.some((t) => t.events.some((x) => x.kind === 'answer' && x.turnIndex === e.turnIndex))) continue;
              markTurnRead(chat.sessionId, chat.turns[e.turnIndex].id);
            }
            setShown(null);
            bump((x) => x + 1);
          }}
        />
      )}
    </div>
  );
}

function QTaskModal({ chat, task, onClose }: { chat: ChatSnapshot; task: QTask; onClose: () => void }) {
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    box.current?.scrollTo({ top: box.current.scrollHeight });
  }, [task.events.length]);
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [onClose]);
  const send = async () => {
    const t = text.trim();
    if (!t) return;
    setSending(true);
    // the same tag: Claude answers under it, so the follow-up and its answer land in this task
    const ok = await sendPrompt(chat.sessionId, `↳ #${task.tag}: ${t}`, {}).catch((e) => (toast(String(e?.message ?? e), 'error'), false));
    setSending(false);
    if (ok !== false) {
      setText('');
      toast('Отправлено — ответ придёт сюда же');
    }
  };
  const jump = (e: TaskEvent) => {
    onClose();
    focusChatTurn(chat.sessionId, chat.turns[e.turnIndex]?.startedAt ?? e.at);
  };
  return (
    <div className="modal-bg" onMouseDown={onClose}>
      <div className="modal th-modal" onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <span>
            🧵 <span className="qtag">#{task.tag}</span>{' '}
            {task.merged?.map((m) => (
              <span key={m} className="qtag merged" title={`Слит с этой задачей: ${task.why?.[m] ?? 'связан'}`}>
                +#{m}
              </span>
            ))}{' '}
            <span className={`th-pill q-${task.status}`}>
              {Q_STATE[task.status].icon} {Q_STATE[task.status].label}
            </span>
          </span>
          <button className="btn small" style={{ marginLeft: 'auto' }} onClick={onClose}>
            ✕
          </button>
        </div>
        <div className="th-events" ref={box}>
          {task.events.map((e, i) => (
            <div key={i} className={`th-ev ${e.kind === 'answer' ? 'report' : e.kind === 'followup' ? 'followup' : 'dispatch'}`}>
              <div className="th-ev-head">
                <b>{e.kind === 'ask' ? '🙋 Твой вопрос' : e.kind === 'followup' ? '🙋 Продолжение' : `Claude ${e.status ? Q_STATE[e.status].icon : ''}`}</b>
                <span className="muted small"> · {formatTime(e.at)}</span>
                <span className="path-link small th-jump" onClick={() => jump(e)}>
                  в чате ↗
                </span>
              </div>
              {e.kind === 'answer' ? <Markdown text={stripTagLine(e.text)} cwd={chat.cwd} /> : <div className="th-q">{e.text}</div>}
            </div>
          ))}
          {task.bg?.length ? <BgList chat={chat} bg={task.bg} /> : null}
          {task.status === 'wait' && (
            <div className="muted small" style={{ margin: 8 }}>
              Ответа по этой задаче ещё нет.
            </div>
          )}
        </div>
        <div className="th-compose">
          <textarea
            value={text}
            placeholder="Продолжить эту задачу… (Enter — отправить, Shift+Enter — перенос)"
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void send();
              }
            }}
            rows={3}
          />
          <button className="btn primary" disabled={sending || !text.trim()} onClick={() => void send()}>
            Отправить
          </button>
        </div>
      </div>
    </div>
  );
}

const BG_ICON: Record<BgRef['status'], string> = { running: '⏳', done: '✓', failed: '✕', stopped: '⏹' };

/** A ref with what the live process knows now (running / progress / summary / output file). */
function liveBg(chat: ChatSnapshot, b: BgRef): BgRef & { progress?: string } {
  const t = chat.tasks?.find((x) => x.toolUseId === b.toolId);
  if (!t) return b;
  const status = t.status === 'running' ? 'running' : t.status === 'completed' ? 'done' : t.status;
  return { ...b, status, summary: t.summary ?? b.summary, outputFile: t.outputFile ?? b.outputFile, progress: t.status === 'running' ? t.progress : undefined };
}

/** «⚙ 2» on a task row: how much background work it started (⏳ while some still runs). */
function BgMark({ chat, bg }: { chat: ChatSnapshot; bg: BgRef[] }) {
  const all = bg.map((b) => liveBg(chat, b));
  const running = all.filter((b) => b.status === 'running').length;
  return (
    <span className={`th-bg ${running ? 'running' : ''}`} title={all.map((b) => `${BG_ICON[b.status]} ${b.title}`).join('\n')}>
      {running ? '⏳' : '⚙'} {all.length}
    </span>
  );
}

/** In the task card: the subagents and background commands of this task, each opens to its result. */
function BgList({ chat, bg }: { chat: ChatSnapshot; bg: BgRef[] }) {
  return (
    <div className="th-bglist">
      <div className="th-ev-head">
        <b>⚙ Фоновые задачи ({bg.length})</b>
      </div>
      {bg.map((b) => (
        <BgItem key={b.toolId} chat={chat} b={liveBg(chat, b)} />
      ))}
    </div>
  );
}

function BgItem({ chat, b }: { chat: ChatSnapshot; b: BgRef & { progress?: string } }) {
  const [open, setOpen] = useState(false);
  const [out, setOut] = useState<string | null>(null);
  const showOutput = async () => {
    if (!b.outputFile) return;
    const r = await call<{ text: string; binary: boolean; size: number }>('fs:read', b.outputFile).catch((e) => (toast(String(e?.message ?? e), 'error'), null));
    if (!r) return;
    const text = r.binary ? '(двоичный файл)' : r.text;
    setOut(text.length > 20000 ? '…\n' + text.slice(-20000) : text || '(пусто)');
  };
  const body = b.result || b.summary;
  return (
    <div className={`th-bg-item ${b.status}`}>
      <div className="th-bg-head" onClick={() => setOpen(!open)} title="Показать результат">
        <span className="twisty">{open ? '▾' : '▸'}</span>
        <span>{BG_ICON[b.status]}</span>
        <span className="th-bg-title">{b.title}</span>
        <span className="muted small">
          {b.kind === 'agent' ? `агент${b.agentType ? ' · ' + b.agentType : ''}` : 'команда'} · {formatTime(b.at)}
          {b.doneAt ? ` → ${formatTime(b.doneAt)}` : ''}
          {b.progress ? ` · ${b.progress}` : ''}
        </span>
      </div>
      {open && (
        <div className="th-bg-body">
          {body ? <Markdown text={body} cwd={chat.cwd} /> : <div className="muted small">{b.status === 'running' ? 'Ещё работает — результат появится здесь, когда закончит.' : 'Результата в истории нет.'}</div>}
          {b.outputFile && (
            <div className="th-bg-out">
              <span className="path-link small" onClick={() => void showOutput()}>
                {out === null ? 'показать вывод' : 'обновить вывод'}
              </span>
              <span className="muted small"> · {b.outputFile}</span>
              {out !== null && <pre className="sh-out">{out}</pre>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
