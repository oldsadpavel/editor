import type { ChatSnapshot } from '../../shared/types';
import { fileUrl } from '../api';
import { isImage } from '../clipboard';
import { type QueuedPrompt, isQueuePaused, limitedUntil, queueOf, raiseQueued, sendQueuedNow, setQueuePaused, toast, unqueue, updateDraft, useStore } from '../store';
import { basename } from '../util';

/** «📥 Очередь»: the questions waiting to go one by one (see store.ts), with their pictures; ↑, ✎ back to the field, ✕. */
export function QueueBar({ chat }: { chat: ChatSnapshot }) {
  const list = useStore((s) => queueOf(chat.sessionId, s));
  const until = useStore((s) => limitedUntil(s));
  const paused = useStore((s) => isQueuePaused(chat.sessionId, s));
  if (!list.length) return null;
  const when = paused
    ? 'на паузе — копите задачи, отправка по кнопке'
    : until
    ? `уйдут после сброса лимита (${new Date(until).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}), по одному`
    : chat.status === 'running' || chat.status === 'waiting'
      ? 'по одному, после текущего ответа'
      : 'отправляются по одному';
  const edit = (q: QueuedPrompt) => {
    unqueue(chat.sessionId, q.id);
    updateDraft(chat.sessionId, (d) => ({ text: d.text ? `${d.text}\n\n${q.text}` : q.text, attachments: [...d.attachments, ...q.attachments] }));
    toast('Вопрос из очереди — в поле ввода');
  };
  return (
    <div className="queue-bar">
      <div className="qb-head">
        📥 Очередь: <b>{list.length}</b> <span className="muted">· {when}</span>
        <span className="qb-head-acts">
          <button className="btn small" title="Отправить первый вопрос сейчас" onClick={() => sendQueuedNow(chat.sessionId)}>
            Отправить следующий
          </button>
          <button
            className={`btn small ${paused ? 'primary' : ''}`}
            title={paused ? 'Отправлять по одному: следующий — когда чат освободится (и лимит не исчерпан)' : 'Пауза: вопросы копятся, сами не уходят'}
            onClick={() => setQueuePaused(chat.sessionId, !paused)}
          >
            {paused ? '▶ Отправлять по одному' : '⏸ Пауза'}
          </button>
        </span>
      </div>
      {list.map((q, i) => (
        <div key={q.id} className="qb-row">
          <span className="qb-n">{i + 1}.</span>
          <span className="qb-text" title={q.text}>
            {q.text.replace(/\s+/g, ' ').slice(0, 160) || '(без текста)'}
          </span>
          {q.attachments.map((p) =>
            isImage(p) ? <img key={p} className="qb-img" src={fileUrl(p)} title={basename(p)} /> : <span key={p} className="qb-file" title={p}>📎 {basename(p)}</span>,
          )}
          <span className="qb-acts">
            {i > 0 && (
              <button className="btn small" title="Поднять выше" onClick={() => raiseQueued(chat.sessionId, q.id)}>
                ↑
              </button>
            )}
            <button className="btn small" title="Вернуть в поле ввода — поправить или отправить сейчас" onClick={() => edit(q)}>
              ✎
            </button>
            <button className="btn small" title="Убрать из очереди" onClick={() => unqueue(chat.sessionId, q.id)}>
              ✕
            </button>
          </span>
        </div>
      ))}
    </div>
  );
}
