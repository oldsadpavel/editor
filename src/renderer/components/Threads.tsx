import { useEffect, useMemo, useRef, useState } from 'react';
import type { ChatSnapshot } from '../../shared/types';
import { focusChatTurn, openFile, sendPrompt, toast } from '../store';
import { type AgentThread, type ThreadEvent, computeTasks, computeThreads, isNewReport, markThreadSeen, threadSeen } from '../threads';
import { QTasksBar } from './QTasks';
import { Markdown, formatTime } from '../util';

const STATE: Record<AgentThread['state'], { icon: string; label: string }> = {
  running: { icon: '⏳', label: 'работает' },
  done: { icon: '✓', label: 'готово' },
  failed: { icon: '✕', label: 'с ошибкой' },
  stopped: { icon: '⏹', label: 'остановлено' },
  silent: { icon: '·', label: 'без отчёта' },
};
const RECENT_MS = 24 * 3600_000;

const short = (s: string, n = 90) => {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? one.slice(0, n - 1) + '…' : one;
};

/**
 * «🧵 Поручения»: what Claude handed to background agents in this chat — which are ready, which still work, which
 * have a report you haven't opened. A row opens the assignment as a mini-dialog.
 */
export function ThreadsBar({ chat }: { chat: ChatSnapshot }) {
  // questions tagged #q… (new chats): grouped question → answers; older chats: the work handed to agents
  const tasks = useMemo(() => computeTasks(chat.turns), [chat.turns]);
  return tasks.length ? <QTasksBar chat={chat} tasks={tasks} /> : <AgentThreadsBar chat={chat} />;
}

function AgentThreadsBar({ chat }: { chat: ChatSnapshot }) {
  const threads = useMemo(() => computeThreads(chat.turns, chat.tasks), [chat.turns, chat.tasks]);
  const [open, setOpen] = useState(() => localStorage.getItem('mpi.threadsOpen') === '1');
  const [shown, setShown] = useState<string | null>(null);
  const [, bump] = useState(0);
  const [old, setOld] = useState(false);
  if (!threads.length) return null;
  const seen = threadSeen(chat.sessionId, threads);
  // the latest day (and anything still working or unread); older ones behind «показать старые»
  const recent = threads.filter((t) => Date.now() - t.lastAt < RECENT_MS || t.state === 'running' || isNewReport(t, seen));
  const list = old ? threads : recent;
  const ready = recent.filter((t) => t.state !== 'running').length;
  const fresh = threads.filter((t) => isNewReport(t, seen)).length;
  const toggle = () => {
    setOpen(!open);
    localStorage.setItem('mpi.threadsOpen', open ? '0' : '1');
  };
  const current = shown ? threads.find((t) => t.id === shown) : undefined;
  return (
    <div className="threads-bar">
      <div className="th-head" onClick={toggle}>
        <span className="twisty">{open ? '▾' : '▸'}</span> 🧵 Поручения агентам: {recent.length ? <b>готово {ready} из {recent.length}</b> : <span className="muted">за сутки нет</span>}
        {fresh > 0 && <span className="th-new"> · {fresh} {fresh === 1 ? 'новый отчёт' : fresh < 5 ? 'новых отчёта' : 'новых отчётов'}</span>}
      </div>
      {open &&
        list.map((t) => (
          <div key={t.id} className={`th-row ${t.state} ${isNewReport(t, seen) ? 'fresh' : ''}`} onClick={() => setShown(t.id)} title="Открыть поручение: запрос, ответы, отчёты — и продолжить его">
            <span className="th-state">{STATE[t.state].icon}</span>
            <span className="th-title">{t.title}</span>
            <span className="th-req muted">— {short(t.request, 70)}</span>
            {isNewReport(t, seen) && <span className="th-badge">новое</span>}
            <span className="muted small th-time">{formatTime(t.lastAt)}</span>
          </div>
        ))}
      {open && threads.length > recent.length && (
        <div className="th-more muted small" onClick={() => setOld(!old)}>
          {old ? 'скрыть старые' : `показать старые (${threads.length - recent.length})`}
        </div>
      )}
      {current && (
        <ThreadModal
          chat={chat}
          thread={current}
          onClose={() => {
            markThreadSeen(chat.sessionId, current.id);
            setShown(null);
            bump((x) => x + 1);
          }}
        />
      )}
    </div>
  );
}

function EventCard({ e, chat, onJump }: { e: ThreadEvent; chat: ChatSnapshot; onJump: () => void }) {
  const head = e.kind === 'dispatch' ? '🙋 Твой запрос' : e.kind === 'followup' ? '↳ Продолжение' : `📬 Отчёт агента${e.status === 'completed' ? '' : e.status ? ` (${e.status})` : ''}`;
  return (
    <div className={`th-ev ${e.kind}`}>
      <div className="th-ev-head">
        <b>{head}</b>
        <span className="muted small"> · {formatTime(e.at)}</span>
        <span className="path-link small th-jump" onClick={onJump}>
          в чате ↗
        </span>
        {e.outputFile && (
          <span className="path-link small" onClick={() => openFile(e.outputFile!)}>
            вывод агента
          </span>
        )}
      </div>
      {e.question && e.kind !== 'report' && <div className="th-q">{e.question}</div>}
      {e.kind === 'report' && e.summary && <div className="th-q muted">{e.summary}</div>}
      <div className="th-a">
        <div className="th-who muted small">Claude:</div>
        {e.answer ? <Markdown text={e.answer} cwd={chat.cwd} /> : <span className="muted small">{e.live ? 'отвечает…' : 'без текста'}</span>}
      </div>
    </div>
  );
}

/** One assignment as a mini-dialog: the request, Claude's answers, the agent's reports; continue it from here. */
function ThreadModal({ chat, thread, onClose }: { chat: ChatSnapshot; thread: AgentThread; onClose: () => void }) {
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  // a dialog: open at its latest event
  useEffect(() => {
    box.current?.scrollTo({ top: box.current.scrollHeight });
  }, [thread.events.length]);
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [onClose]);
  const send = async () => {
    const t = text.trim();
    if (!t) return;
    setSending(true);
    // Claude passes it on to that very agent (SendMessage) — the follow-up then shows up in this assignment
    const ok = await sendPrompt(chat.sessionId, `↳ По поручению «${thread.title}»: ${t}\n\n(Это продолжение поручения агенту ${thread.id}: передай ему через SendMessage и коротко ответь мне здесь.)`, {}).catch((e) => (toast(String(e?.message ?? e), 'error'), false));
    setSending(false);
    if (ok !== false) {
      setText('');
      toast('Отправлено в чат — Claude передаст агенту');
    }
  };
  const jump = (e: ThreadEvent) => {
    onClose();
    focusChatTurn(chat.sessionId, chat.turns[e.turnIndex]?.startedAt ?? e.at);
  };
  return (
    <div className="modal-bg" onMouseDown={onClose}>
      <div className="modal th-modal" onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <span>
            🧵 <b>{thread.title}</b> <span className={`th-pill ${thread.state}`}>{STATE[thread.state].icon} {STATE[thread.state].label}</span>
          </span>
          <button className="btn small" style={{ marginLeft: 'auto' }} onClick={onClose}>
            ✕
          </button>
        </div>
        <div className="th-events" ref={box}>
          {thread.events.map((e, i) => (
            <EventCard key={i} e={e} chat={chat} onJump={() => jump(e)} />
          ))}
        </div>
        <div className="th-compose">
          <textarea
            value={text}
            placeholder="Продолжить это поручение… (Enter — отправить, Shift+Enter — перенос). Claude передаст агенту."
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
