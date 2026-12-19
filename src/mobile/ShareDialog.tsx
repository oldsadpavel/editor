import { useEffect, useState } from 'react';
import { shareFeed } from '../shared/share-feed';
import type { ChatSnapshot } from '../shared/types';
import { get, toast, useStore } from '../renderer/store';
import { api } from './auth';
import { publicHost, setShared } from './ws-bridge';

/**
 * Insider «ИИ-чат» → «🔗 Поделиться» (#qu1l6): a read-only link to the open chat for any Insider user
 * (insider.letspack.ru/ai-chat/share/<token>), with a term, «без входа», the list of links and «Отозвать».
 * Also sends the trimmed feed of shared chats to Insider while this page is open (the owner's editor does it too).
 */

interface Share {
  id: number;
  chat_id: string;
  chat_title: string;
  anonymous: boolean;
  expires_at: string | null;
  revoked_at: string | null;
  open_count: number;
  last_opened_at: string | null;
  created_at: string;
  created_by_name: string | null;
  active: boolean;
}

const fmt = (s: string | null) => (s ? new Date(s).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' }) : '');

export function ShareButton() {
  const activeChat = useStore((s) => s.app?.activeChat);
  const chat = useStore((s) => (activeChat ? s.chats[activeChat] : undefined));
  const [open, setOpen] = useState(false);
  useFeedPusher();
  if (!chat) return null;
  return (
    <>
      <button className="btn small m-share-btn" title="Ссылка на этот чат только для просмотра — любому пользователю Insider" onClick={() => setOpen(true)}>
        🔗 Поделиться
      </button>
      {open && <ShareDialog chat={chat} onClose={() => setOpen(false)} />}
    </>
  );
}

function ShareDialog({ chat, onClose }: { chat: ChatSnapshot; onClose: () => void }) {
  const [days, setDays] = useState(7);
  const [anonymous, setAnonymous] = useState(false);
  const [list, setList] = useState<Share[] | null>(null);
  const [created, setCreated] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { owner } = publicHost();

  const load = async () => {
    const r = await api(`/api/editor/public/shares?owner=${owner}&chat=${encodeURIComponent(chat.sessionId)}`).catch((e) => (toast(e.message, 'error'), null));
    if (r) setList(r.shares);
  };
  useEffect(() => void load(), []);

  const create = async () => {
    setBusy(true);
    try {
      const r = await api('/api/editor/public/shares', { owner, chat: chat.sessionId, title: chat.title, days, anonymous });
      setCreated(r.url);
      setShared([...publicHost().shared, chat.sessionId]);
      pushFeed(chat, true);
      void navigator.clipboard?.writeText(r.url).then(() => toast('Ссылка скопирована'), () => {});
      await load();
    } catch (e: any) {
      toast(e.message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const revoke = async (id: number) => {
    await api(`/api/editor/public/shares/${id}/revoke`, {}).catch((e) => toast(e.message, 'error'));
    await load();
  };

  return (
    <div className="m-share-back" onClick={onClose}>
      <div className="m-share" onClick={(e) => e.stopPropagation()}>
        <div className="m-share-head">
          <b>🔗 Поделиться: «{chat.title}»</b>
          <span className="grow" />
          <button className="icon-btn" title="Закрыть" onClick={onClose}>
            ✕
          </button>
        </div>
        <div className="muted small">Только просмотр: вопросы, ответы и статусы. Писать, одобрять действия, видеть файлы и пути по ссылке нельзя.</div>
        <div className="m-share-row">
          <label>
            Срок{' '}
            <select value={days} onChange={(e) => setDays(Number(e.target.value))}>
              <option value={1}>1 день</option>
              <option value={7}>7 дней</option>
              <option value={30}>30 дней</option>
              <option value={0}>бессрочно</option>
            </select>
          </label>
          <label title="Без этого ссылку открывает только тот, кто вошёл в Insider через Microsoft 365">
            <input type="checkbox" checked={anonymous} onChange={(e) => setAnonymous(e.target.checked)} /> доступно без входа
          </label>
          <button className="btn primary small" disabled={busy} onClick={() => void create()}>
            {busy ? 'Создаю…' : 'Создать ссылку'}
          </button>
        </div>
        {created && (
          <div className="m-share-new">
            <input readOnly value={created} onFocus={(e) => e.target.select()} />
            <button className="btn small" onClick={() => void navigator.clipboard?.writeText(created).then(() => toast('Ссылка скопирована'))}>
              Копировать
            </button>
            <div className="muted small">Ссылка показывается один раз — сохраните её.</div>
          </div>
        )}
        <div className="m-share-list">
          <div className="muted small">Выданные ссылки на этот чат</div>
          {list === null ? (
            <div className="muted small">Загрузка…</div>
          ) : !list.length ? (
            <div className="muted small">Пока нет.</div>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Создал</th>
                  <th>Когда</th>
                  <th>До</th>
                  <th>Открывали</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {list.map((s) => (
                  <tr key={s.id} className={s.active ? '' : 'off'}>
                    <td>
                      {s.created_by_name || '—'}
                      {s.anonymous ? ' · без входа' : ''}
                    </td>
                    <td>{fmt(s.created_at)}</td>
                    <td>{s.expires_at ? fmt(s.expires_at) : 'бессрочно'}</td>
                    <td title={s.last_opened_at ? 'Последний раз: ' + fmt(s.last_opened_at) : ''}>{s.open_count}</td>
                    <td>
                      {s.active ? (
                        <button className="btn small danger" onClick={() => void revoke(s.id)}>
                          Отозвать
                        </button>
                      ) : (
                        <span className="muted small">{s.revoked_at ? 'отозвана' : 'истекла'}</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
}

// --- the feed of shared chats: sent when it changes, at most once in 5 s per chat ---------------------------------

const lastSent = new Map<string, string>();
const timers = new Map<string, number>();
function pushFeed(chat: ChatSnapshot, now = false) {
  const id = chat.sessionId;
  if (timers.has(id) && !now) return;
  clearTimeout(timers.get(id));
  timers.set(
    id,
    window.setTimeout(
      () => {
        timers.delete(id);
        const feed = shareFeed(get().chats[id] ?? chat);
        const body = JSON.stringify(feed);
        if (lastSent.get(id) === body) return;
        lastSent.set(id, body);
        void api('/api/editor/public/feed', { owner: publicHost().owner, chat: id, feed }).catch(() => lastSent.delete(id));
      },
      now ? 300 : 5000,
    ),
  );
}

function useFeedPusher() {
  const chats = useStore((s) => s.chats);
  useEffect(() => {
    for (const id of publicHost().shared) {
      const c = chats[id];
      if (c) pushFeed(c);
    }
  }, [chats]);
}
