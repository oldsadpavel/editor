import React, { useEffect, useRef, useState } from 'react';
import type { ChatSnapshot } from '../../shared/types';
import { focusChatTurn, isTurnUnread, markTurnRead, sendPrompt, toast, useStore } from '../store';
import { type QTask, type TaskEvent, isNewAnswer, markThreadSeen, threadSeen } from '../threads';
import { Markdown, formatTime } from '../util';

/** «🧵 Задачи»: your questions with all their answers, grouped by the #q… tag (see shared/qtag.ts). */

const RECENT_MS = 24 * 3600_000;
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
      if (tasks.some((t) => t.tag === tag)) setShown(tag);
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
  const finished = (t: QTask) => t.status === 'done' || t.status === 'fail';
  const recent = tasks.filter((t) => !(finished(t) && t.lastAt <= clearedAt && !isNew(t)) && (Date.now() - t.lastAt < RECENT_MS || t.status === 'work' || t.status === 'wait' || t.status === 'ask' || isNew(t)));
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
        {clearable > 0 && (
          <button className="btn small bar-clear" onClick={clear} title="Убрать из списка готовые и неудавшиеся задачи (останутся в «показать старые»). Идущие, ждущие и с новыми ответами остаются.">
            🧹 очистить готовые ({clearable})
          </button>
        )}
      </div>
      {open &&
        list.map((t) => (
          <div key={t.tag} className={`th-row q-${t.status} ${isNew(t) ? 'fresh' : ''}`} onClick={() => setShown(t.tag)} title="Открыть: вопрос и все ответы на него; можно продолжить">
            <span className="th-state" title={Q_STATE[t.status].label}>
              {Q_STATE[t.status].icon}
            </span>
            <span className="th-title">{short(t.question)}</span>
            {isNew(t) && <span className="th-badge">новое</span>}
            <span className="muted small th-time">{formatTime(t.lastAt)}</span>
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
