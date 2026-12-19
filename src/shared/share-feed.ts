import type { ChatSnapshot } from './types';

/**
 * «Поделиться» (Insider «ИИ-чат», #qu1l6): what a read-only viewer of a shared chat gets — questions, the text of the
 * answers, statuses, attachment NAMES. No tool calls, thinking, file paths of the PC, permissions or settings.
 * Built here (the owner's editor and the super-admin's web build) and sent to Insider (POST /api/editor/public/feed);
 * the server keeps only these fields again.
 */
export interface ShareTurn {
  prompt: string;
  at: number;
  status: 'run' | 'done' | 'err';
  answer: string;
  tools: number;
  files: string[];
  more: { prompt: string; pending: boolean }[];
}
export interface ShareFeed {
  title: string;
  status: string;
  turns: ShareTurn[];
}

/** The web build holds the last 30 turns of a chat — the editor sends as many, so the feed doesn't jump. */
const TURNS = 30;
const baseName = (p: string) => p.split(/[\\/]/).pop() || p;
/** The editor appends «Вложения:» with full paths to a question — only the names are shown. */
function cleanPrompt(p: string): string {
  const i = p.indexOf('\n\nВложения:\n');
  const text = i >= 0 ? p.slice(0, i) : p;
  return text.replace(/\[текст в файле: [^\]]*\]/g, '[текст во вложении]').slice(0, 8000);
}

export function shareFeed(s: ChatSnapshot): ShareFeed {
  const turns = s.turns
    .filter((t) => !t.prompt.startsWith('[MPI: подогрев кэша]') && !t.shell)
    .slice(-TURNS)
    .map<ShareTurn>((t) => ({
      prompt: cleanPrompt(t.prompt),
      at: t.startedAt,
      status: t.live ? 'run' : t.error ? 'err' : 'done',
      answer: t.items
        .filter((i) => i.kind === 'text')
        .map((i) => (i as { text: string }).text)
        .join('\n\n')
        .slice(0, 40000),
      tools: t.items.filter((i) => i.kind === 'tool').length,
      files: (t.attachments ?? []).map((a) => (a.path ? baseName(a.path) : 'изображение')).slice(0, 20),
      more: (t.more ?? []).map((m) => ({ prompt: cleanPrompt(m.prompt), pending: !!m.pending })),
    }));
  return { title: s.title, status: s.status, turns };
}
