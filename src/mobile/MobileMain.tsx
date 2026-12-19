import { useEffect, useRef, useState } from 'react';
import { Toast } from '../renderer/App';
import { ChatPanel } from '../renderer/components/ChatPanel';
import { EditorArea } from '../renderer/components/Editor';
import { GitDialogHost } from '../renderer/components/Git';
import { ImageLightbox } from '../renderer/components/ImageViewer';
import { StatusModal } from '../renderer/components/StatusModal';
import { TreePanel } from '../renderer/components/Tree';
import { init, set, shownStatus, useStore } from '../renderer/store';

import { startImages } from './images';
import { PUBLIC } from './public-mode';
import { ShareButton } from './ShareDialog';

export const initMain = () => {
  startImages((ch, ...a) => (window as any).bridge.invoke(ch, ...a));
  // ws-bridge tells whether the PC is there: the composer is locked while it is not (Store.pcOffline)
  (window as any).__mpiSetOffline = (why: string | undefined) => set({ pcOffline: why });
  return init();
};

type Tab = 'chats' | 'files' | 'editor';

/** One block at a time: chats, the project tree (folders load when opened), the editor. */
export function MobileMain() {
  const [tab, setTab] = useState<Tab>('chats');
  const activeFile = useStore((s) => s.activeFile);
  const activeChat = useStore((s) => s.app?.activeChat);
  const files = useStore((s) => s.files.length);
  // open chats answering right now (incl. background tasks) — a spinner on the «Чаты» tab, like the desktop tabs
  const working = useStore((s) => (s.app?.openChats ?? []).filter((id) => shownStatus(s.chats[id]) === 'running').length);
  const waiting = useStore((s) => (s.app?.openChats ?? []).filter((id) => s.chats[id]?.status === 'waiting').length);
  const first = useRef(true);
  // Insider «ИИ-чат»: files can be dropped anywhere on the chat, not only on the input
  const [dropping, setDropping] = useState(false);
  const hasFiles = (e: React.DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files');
  const dropProps = PUBLIC
    ? {
        onDragOver: (e: React.DragEvent) => {
          if (!hasFiles(e)) return;
          e.preventDefault();
          if (!dropping) setDropping(true);
        },
        onDragLeave: (e: React.DragEvent) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false);
        },
        onDrop: (e: React.DragEvent) => {
          setDropping(false);
          if (e.defaultPrevented || !e.dataTransfer?.files?.length) return; // the input took it itself
          e.preventDefault();
          window.dispatchEvent(new CustomEvent('chat-drop-files', { detail: e.dataTransfer.files }));
        },
      }
    : {};
  // opening a file in the tree shows the editor, opening a chat shows the chats
  useEffect(() => {
    if (first.current) return;
    if (activeFile) setTab('editor');
  }, [activeFile]);
  useEffect(() => {
    if (first.current) return;
    if (activeChat) setTab('chats');
  }, [activeChat]);
  useEffect(() => {
    first.current = false;
  }, []);
  return (
    <>
      <div className="m-body" {...dropProps}>
        {dropping && <div className="m-drop">📎 Отпустите, чтобы прикрепить</div>}
        <div className={`m-pane ${tab === 'chats' ? 'on' : ''}`}>
          <ChatPanel />
        </div>
        {/* Insider «ИИ-чат»: chats only — the owner's files and tree are not given out */}
        {!PUBLIC && (
          <div className={`m-pane ${tab === 'files' ? 'on' : ''}`}>
            <TreePanel />
          </div>
        )}
        {!PUBLIC && (
          <div className={`m-pane ${tab === 'editor' ? 'on' : ''}`}>
            <EditorArea />
          </div>
        )}
      </div>
      {!PUBLIC && <div className="m-tabs">
        <button className={tab === 'chats' ? 'on' : ''} onClick={() => setTab('chats')}>
          {working ? <span className="spinner" /> : '💬'} Чаты{working ? ` · ${working}` : ''}
          {waiting ? <span className="m-wait-badge" title="Ждут вашего ответа">{waiting}</span> : null}
        </button>
        <button className={tab === 'files' ? 'on' : ''} onClick={() => setTab('files')}>
          📁 Файлы
        </button>
        <button className={tab === 'editor' ? 'on' : ''} onClick={() => setTab('editor')}>
          📝 Редактор{files ? ` · ${files}` : ''}
        </button>
      </div>}
      {PUBLIC && <ShareButton />}
      <GitDialogHost />
      <ImageLightbox />
      <StatusModal />
      <Toast />
    </>
  );
}
