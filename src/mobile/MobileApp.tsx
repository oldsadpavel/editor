import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '../renderer/styles.css';
import './mobile.css';
import { Boot } from '../renderer/components/Boot';
import { Logo } from '../renderer/components/Logo';
import { finishLogin, logout, signedIn, startLogin, viaInsider, who } from './auth';
import { log, setAppVersion, startLogging } from './log';
import { check, currentBuild, install, type Available } from './update';
import { offlineText, onLink, onPending, resync, start, type LinkState } from './ws-bridge';
import { PUBLIC } from './public-mode';

const PUBLIC_WEB = PUBLIC && !(window as any).Capacitor?.isNativePlatform?.();

/** MPI Remote: sign-in → connection to the PC → the editor's own chats / tree / editor, one screen at a time. */
function Root() {
  const [authed, setAuthed] = useState(signedIn());
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const done = (url: string) => {
      setBusy(true);
      finishLogin(url)
        .then(() => setAuthed(true))
        .catch((e) => setErr(e.message))
        .finally(() => setBusy(false));
    };
    // web build / test: the code comes back in the query
    if (/[?&]code=/.test(location.search)) {
      const url = location.href;
      history.replaceState(null, '', location.pathname);
      done(url);
    }
    const cap = (window as any).Capacitor;
    if (cap?.isNativePlatform?.()) {
      void import('@capacitor/app').then(({ App }) => {
        void App.addListener('appUrlOpen', ({ url }) => {
          if (!url.startsWith('mpiremote://callback')) return;
          void import('@capacitor/browser').then(({ Browser }) => Browser.close().catch(() => {}));
          done(url);
        });
      });
    }
  }, []);

  if (!authed)
    return (
      <div className="m-login">
        <Logo size={110} animated className="boot-logo" />
        <div className="m-logo">MPI</div>
        <div className="muted">{(window as any).__mpiPublic ? 'ИИ-чат Insider: общие чаты Claude для суперадминов' : 'Управление редактором на компьютере'}</div>
        <button
          className="btn primary"
          disabled={busy}
          onClick={() => {
            setErr(null);
            setBusy(true);
            startLogin()
              .catch((e) => setErr(e.message))
              .finally(() => setBusy(false));
          }}
        >
          {busy ? 'Вход…' : 'Войти через Microsoft 365'}
        </button>
        <div className="muted small">
          {(window as any).__mpiPublic
            ? 'Тот же аккаунт Insider (нужна роль суперадмина). Обычно вход не нужен: откройте «ИИ-чат» в Insider, где вы уже вошли.'
            : 'Тот же аккаунт Insider, что в редакторе. На компьютере должна стоять галочка «📱 Телефон».'}
        </div>
        {err && <div className="m-err">{err}</div>}
      </div>
    );
  return <Connected onLogout={() => (logout(), location.reload())} />;
}

let started = false;
function Connected({ onLogout }: { onLogout: () => void }) {
  const [link, setLink] = useState<LinkState>({ state: 'connecting' });
  const [Main, setMain] = useState<null | (() => React.JSX.Element)>(null);
  useEffect(() => {
    if (!started) {
      started = true;
      start();
    }
    return onLink(setLink);
  }, []);
  // the editor UI is loaded (and its store initialised) once the PC answered the first time
  useEffect(() => {
    if (link.state !== 'online' || Main) return;
    void import('./MobileMain').then((m) => m.initMain().then(() => setMain(() => m.MobileMain)));
  }, [link.state, Main]);
  const me = who();
  return (
    <div className={`m-app ${PUBLIC_WEB ? 'm-public' : ''}`}>
      <div className="m-head">
        <PendingSpinner />
        <span className={`m-dot ${link.state}`} />
        {PUBLIC_WEB ? (
          // Insider «ИИ-чат»: is the owner's PC there right now (its frames / announce, fresh within 3 min)
          <span className={`m-pc m-pc-public ${link.state}`} title={link.pc ? `Компьютер: ${link.pc.name}. Нажмите — заново загрузить чаты` : link.error || ''} onClick={() => void resync()}>
            {link.state === 'online' ? 'Компьютер в сети' : link.state === 'connecting' && !link.lastSeen ? 'Подключение…' : offlineText(link)}
          </span>
        ) : (
          <span className="m-pc" title="Нажмите — заново загрузить открытые чаты с компьютера" onClick={() => void resync()}>{link.pc ? link.pc.name : link.state === 'connecting' ? 'Подключение…' : 'Нет связи'}</span>
        )}
        <span className="grow" />
        <UpdateButton />
        {!viaInsider() && (
          <button className="icon-btn" title={`Выйти${me?.email ? ' (' + me.email + ')' : ''}`} onClick={onLogout}>
            ⎋
          </button>
        )}
      </div>
      {link.state !== 'online' && link.error && <div className="m-banner">{link.error}</div>}
      {Main ? (
        <Main />
      ) : (
        <div className="m-wait">
          <Boot note={link.state === 'online' ? undefined : link.error ? link.error : 'Жду компьютер…'} extra={PHONE_LINES} />
        </div>
      )}
    </div>
  );
}

/** Phone-only lines for the loading screen (mixed with the editor's own). */
const PHONE_LINES = [
  'Ищем компьютер через Insider',
  'Будим мясной прокси на расстоянии',
  'Протягиваем провод через весь город',
  'Уговариваем компьютер не спать',
  'Передаём кожаному привет из кармана',
  'Сжимаем историю чатов в карман',
];

/** ⟳ — checks GitHub for a newer APK; found — downloads it and opens the installer. Checked by itself too. */
function UpdateButton() {
  const [avail, setAvail] = useState<Available | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [mine, setMine] = useState('');
  useEffect(() => {
    void currentBuild().then((c) => setMine(c.build ? `${c.version} (b${c.build})` : c.version));
    const look = () => void check().then(setAvail).catch(() => {});
    look();
    const t = setInterval(look, 3 * 3600_000);
    return () => clearInterval(t);
  }, []);
  const run = async () => {
    setBusy('Проверяю…');
    try {
      const a = avail ?? (await check());
      if (!a) {
        setBusy('Установлена последняя версия');
        setTimeout(() => setBusy(null), 2500);
        return;
      }
      setAvail(a);
      setBusy(`Скачиваю b${a.build} (${(a.size / 1048576).toFixed(1)} МБ)…`);
      const r = await install(a);
      setBusy(r === 'permission' ? 'Разрешите установку из этого приложения и нажмите «Обновить» ещё раз' : 'Открыл установку');
      setTimeout(() => setBusy(null), r === 'permission' ? 8000 : 4000);
    } catch (e: any) {
      setBusy('Ошибка: ' + (e?.message ?? e));
      setTimeout(() => setBusy(null), 6000);
    }
  };
  return (
    <>
      <button className={`m-upd ${avail ? 'new' : ''}`} title={`Версия ${mine}`} onClick={() => void run()}>
        {avail ? `⬆ b${avail.build}` : '⟳'}
      </button>
      {busy && <div className="m-upd-note">{busy}</div>}
    </>
  );
}

/** A call to the PC takes longer than 0.3 s (through Insider): the loader, like the spinners on the desktop. */
function PendingSpinner() {
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let t: number | undefined;
    return onPending((n) => {
      clearTimeout(t);
      if (n > 0) t = window.setTimeout(() => setBusy(true), 300);
      else setBusy(false);
    });
  }, []);
  return busy ? <span className="spinner m-pending" title="Жду ответа компьютера" /> : null;
}

export function mount() {
  startLogging();
  void currentBuild().then((c) => setAppVersion(`${c.version} b${c.build}`));
  // the editor's error toasts are logged too
  (window as any).__mpiLog = (text: string) => log('error', 'Сообщение: ' + text);
  createRoot(document.getElementById('root')!).render(<Root />);
}
