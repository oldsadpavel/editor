import { marked } from 'marked';
import { useContext, useLayoutEffect, useMemo, useRef } from 'react';
import { TurnContext, parseDue, remindFrom } from './components/Tasks';
import { call } from './api';
import { openFile, set, toast } from './store';

export const basename = (p: string) => p.split(/[\\/]/).pop() || p;
export const dirname = (p: string) => p.replace(/[\\/][^\\/]*$/, '');

export function relPath(p: string, root?: string) {
  if (root && p.toLowerCase().startsWith(root.toLowerCase())) return p.slice(root.length).replace(/^[\\/]/, '') || basename(p);
  return p;
}

const pad = (n: number) => String(n).padStart(2, '0');

/** «сегодня 14:32», «вчера 09:10», «27.10 18:01», «27.10.2025 18:01». */
export function formatTime(ms?: number) {
  if (!ms) return '';
  const d = new Date(ms);
  const now = new Date();
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = (day(now) - day(d)) / 86_400_000;
  if (diff === 0) return `сегодня ${hm}`;
  if (diff === 1) return `вчера ${hm}`;
  if (d.getFullYear() === now.getFullYear()) return `${pad(d.getDate())}.${pad(d.getMonth() + 1)} ${hm}`;
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()} ${hm}`;
}

export function formatDuration(ms: number) {
  if (ms < 1000) return `${ms} мс`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} с`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m} мин ${s % 60} с` : `${Math.floor(m / 60)} ч ${m % 60} мин`;
}

export const plural = (n: number, one: string, few: string, many: string) => {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20)) return few;
  return many;
};

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/**
 * A file path in `code`: any letters (Cyrillic file names too), an extension, optional :line. Spaces only in
 * absolute paths (E:\\…, /…), so ordinary code with spaces isn't taken for a path.
 */
const PATH_RE = /^(?:[A-Za-z]:)?[\p{L}\p{N}_.\-\\/@()+]+\.[\p{L}\p{N}]{1,8}(?::\d+)?$/u;
const ABS_PATH_RE = /^(?:[A-Za-z]:[\\/]|\/|~\/)[^<>"|?*\n]+\.[\p{L}\p{N}]{1,8}(?::\d+)?$/u;
/**
 * Extensions a bare name (no folder) must have to count as a file — so smtp.office365.com, mail.ru or a version
 * like v1.2 stay text. With a folder in it (src/a.ts, app/1с/x.txt) any extension goes.
 */
const FILE_EXT = new Set(
  ('txt md mdx log csv tsv json jsonl yml yaml toml ini cfg conf env xml html htm css scss less sass js mjs cjs jsx ts tsx ' +
    'vue svelte php phtml blade py rb go rs java kt kts cs cpp cc c h hpp swift sql sh bash zsh ps1 psm1 bat cmd ' +
    'lock gradle properties dockerfile makefile bsl os epf erf cf cfe mxl xlsx xls docx doc pdf odt ods pptx png jpg jpeg ' +
    'gif webp svg ico bmp zip rar 7z gz tar exe dll msi apk ipa').split(' '),
);
const isPath = (raw: string) => {
  if (ABS_PATH_RE.test(raw)) return true;
  if (!PATH_RE.test(raw) || !/[\\/.]/.test(raw) || raw.includes('@')) return false;
  if (/[\\/]/.test(raw)) return true;
  const ext = raw.replace(/:\d+$/, '').split('.').pop()!.toLowerCase();
  return FILE_EXT.has(ext);
};

const RUN_RE = /^\s*!\s*(\S.*)$/;
const unescapeHtml = (s: string) => s.replace(/&(amp|lt|gt|quot|#39);/g, (_, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[e as string]!);

/** Absolute paths in plain text (E:\\dir\\file.ext, /home/…/file.ext) become links too. */
const TEXT_PATH_RE = /(?<![\p{L}\p{N}])((?:[A-Za-z]:[\\/]|(?<=\s|^)\/)[^\s<>"'`|?*,;]*[\\/][^\s<>"'`|?*,;]*\.[\p{L}\p{N}]{1,8})(?=[\s,.;:)!?»]*(?:\s|$|<))/gu;
/** Binary files: their text can't be copied, only the path. */
const BINARY_EXT = new Set('xlsx xls docx doc pdf odt ods pptx png jpg jpeg gif webp ico bmp zip rar 7z gz tar exe dll msi apk ipa epf erf cf cfe mxl'.split(' '));
/**
 * After a file path: ⧉ copies the path (a file named in instructions — «open X», «run Y»); 📄 copies the whole text of
 * the file (for text files only).
 */
const copyButton = (path: string) => {
  const bare = path.replace(/:\d+$/, '');
  const ext = bare.split('.').pop()!.toLowerCase();
  const text = /\.[\p{L}\p{N}]{1,8}$/u.test(bare) && !BINARY_EXT.has(ext);
  return `<button class="copy-file" data-copy-text="${bare}" title="Скопировать путь">⧉</button>` + (text ? `<button class="copy-file copy-content" data-copy="${path}" title="Скопировать весь текст файла в буфер">📄</button>` : '');
};
/** ⧉ after inline code that isn't a file: copies the text itself (a host, an address, a command, a hash). */
const copyTextButton = (text: string) => `<button class="copy-file" data-copy-text="${text}" title="Скопировать в буфер">⧉</button>`;
const linkPaths = (html: string) => html.replace(TEXT_PATH_RE, (m) => `<span class="path-link" data-path="${m}">${m}</span>${copyButton(m)}`);

marked.use({
  gfm: true,
  breaks: false,
  renderer: {
    // Raw HTML from the model is shown as text, never executed.
    html: ({ text }) => escapeHtml(text),
    // a command Claude asks the user to run (`! cmd`, Claude Code's bash mode): ▶ runs it in this chat
    code: ({ text }) => {
      if (!text.split('\n').some((l) => RUN_RE.test(l))) return false;
      const body = text
        .split('\n')
        .map((l) => {
          const m = l.match(RUN_RE);
          return m ? `<span class="run-line">${escapeHtml(l)}<button class="run-cmd" data-run="${escapeHtml(m[1].trim())}" title="Выполнить в этом чате">▶ выполнить</button></span>` : escapeHtml(l);
        })
        .join('\n');
      return `<pre><code>${body}</code></pre>\n`;
    },
    codespan: ({ text }) => {
      const raw = unescapeHtml(text);
      const run = raw.match(RUN_RE);
      if (run) return `<code class="run-inline" data-run="${escapeHtml(run[1].trim())}" title="Клик — выполнить в этом чате">${text}</code>`;
      if (isPath(raw)) return `<code class="path-link" data-path="${escapeHtml(raw)}">${text}</code>${copyButton(escapeHtml(raw))}`;
      return raw.trim().length >= 3 ? `<code>${text}</code>${copyTextButton(escapeHtml(raw))}` : `<code>${text}</code>`;
    },
    image: ({ href, text }) => {
      let path = href;
      try {
        path = decodeURIComponent(href);
      } catch {
        /* as is */
      }
      const src = /^(?:[A-Za-z]:[\\/]|\/)/.test(path) ? `efile:///${encodeURIComponent(path)}` : href;
      return `<img class="md-img" src="${escapeHtml(src)}" alt="${escapeHtml(text)}">`;
    },
    link: ({ href, text }) => `<a href="${escapeHtml(href)}" target="_blank">${text}</a>`,
    // like marked's own text renderer (nested tokens, escaping) plus clickable absolute paths
    text(this: any, t: any) {
      if (t.tokens) return this.parser.parseInline(t.tokens);
      return linkPaths(t.escaped ? t.text : escapeHtml(t.text));
    },
  },
});

/** The whole text of a file from an answer's link goes to the clipboard. */
export async function copyFileText(raw: string, cwd: string): Promise<boolean> {
  const rel = raw.replace(/:\d+$/, '');
  const found = await call<string | null>('fs:resolve', cwd, rel);
  if (!found) return (toast(`Файл не найден: ${rel}`, 'error'), false);
  try {
    const f = await call<{ text: string; binary: boolean }>('fs:read', found);
    if (f.binary) return (toast(`${basename(found)} — не текстовый файл, скопировать текст нельзя`, 'error'), false);
    await navigator.clipboard.writeText(f.text);
    const lines = f.text ? f.text.split('\n').length : 0;
    toast(`Скопировано в буфер: ${basename(found)} — ${lines} ${plural(lines, 'строка', 'строки', 'строк')}`);
    return true;
  } catch (e: any) {
    toast(e.message, 'error');
    return false;
  }
}

/**
 * ⧉ already pressed: remembered per answer (the same file asked for again in a new answer starts unmarked), kept
 * across restarts. The button turns into a green ✓ and can be pressed again.
 */
const COPIED_KEY = 'mpi.copied';
let copiedSet: Set<string> | null = null;
const copied = () => (copiedSet ??= new Set(JSON.parse(localStorage.getItem(COPIED_KEY) ?? '[]') as string[]));
const copyKey = (scope: string, b: HTMLElement) => `${scope}|${b.dataset.copy !== undefined ? 'f:' + b.dataset.copy : 't:' + b.dataset.copyText}`;
function markCopied(b: HTMLElement) {
  b.classList.add('copied');
  b.textContent = '✓';
  b.title = 'Уже скопировано (клик — скопировать ещё раз)';
}
function rememberCopied(scope: string, b: HTMLElement) {
  const s = copied();
  s.add(copyKey(scope, b));
  localStorage.setItem(COPIED_KEY, JSON.stringify([...s].slice(-3000)));
  markCopied(b);
}

/** Opens `path` or `path:line` relative to the chat's project. */
export async function openPathLink(raw: string, cwd: string) {
  const m = raw.match(/^(.*?)(?::(\d+))?$/)!;
  const found = await call<string | null>('fs:resolve', cwd, m[1]);
  if (found) void openFile(found, m[2] ? Number(m[2]) : undefined);
  else toast(`Файл не найден: ${m[1]}`, 'error');
}

/** Section headings in answers: what the user has to do, what's left / unchecked, what was done. */
const SECTION_KINDS: [string, RegExp][] = [
  ['warn', /не сделано|не проверено|не провер|осталось|риски|внимание|ограничени|не работает|не удалось|известные проблемы/],
  ['action', /тебе|вам |вам$|от вас|от тебя|что делать|что сделать|нужно сделать|сделать вручную|ваши действия|твои действия|ваш ход|твой ход|запусти|выполни|проверь(те)? сам|на вашей стороне|ручн/],
  ['done', /что сделано|^сделано|итог|готово|что изменено|изменения/],
  // a text to pass on to someone («Ответ Ирине:», «Текст для бухгалтера:», «Можно написать так:») — its own block, not
  // a sub-title of the block above it
  ['msg', /^(ответ|сообщени|текст|письм|черновик|комментари|пост)\S*(\s|$)|можно (сказать|написать|ответить)|переслать|отправить так/],
];
const sectionKind = (title: string) => {
  const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N} /]+/gu, ' ').replace(/\s+/g, ' ').trim();
  const kind = (t: string) => (t && t.length <= 60 ? SECTION_KINDS.find(([, re]) => re.test(t))?.[0] : undefined);
  // a long title with a tail («👉 Тебе сделать — проверка на EX00-000063 (в базе ничего не меняется)»): its head decides
  return kind(norm(title)) ?? kind(norm(title.split(/\s[—–-]\s|[(:]/)[0]));
};

/**
 * Wraps "👉 Тебе сделать" / "Что нужно от вас:", "Не сделано / не проверено", "Что сделано" (a heading, or a short
 * paragraph ending with ":" / all in bold) together with what follows, up to the next heading, into a coloured block.
 */
function markSections(html: string) {
  if (!/<h\d|<p>/.test(html)) return html;
  const doc = new DOMParser().parseFromString(`<div>${html}</div>`, 'text/html');
  const root = doc.body.firstElementChild!;
  const isTitle = (el: Element) => {
    if (/^H[1-6]$/.test(el.tagName)) return true;
    if (el.tagName !== 'P') return false;
    const text = el.textContent?.trim() ?? '';
    const onlyBold = el.children.length === 1 && el.firstElementChild!.tagName === 'STRONG' && el.firstElementChild!.textContent?.trim() === text;
    return (text.length <= 60 && text.endsWith(':')) || (onlyBold && text.length <= 120);
  };
  let box: Element | null = null;
  /** How strong the title that opened the box is: h1 = 1 … h6 = 6, a bold / «…:» paragraph = 7. */
  let boxLevel = 0;
  let found = false;
  for (const el of Array.from(root.children)) {
    if (isTitle(el) || el.tagName === 'HR') {
      const kind = el.tagName === 'HR' ? undefined : sectionKind(el.textContent ?? '');
      const level = /^H[1-6]$/.test(el.tagName) ? Number(el.tagName[1]) : 7;
      // a sub-title of its own ("Способ 1 — по ссылке:") stays inside the block it belongs to
      if (box && !kind && el.tagName !== 'HR' && (level > boxLevel || level === 7)) {
        box.appendChild(el);
        continue;
      }
      box = null;
      if (kind) {
        boxLevel = level;
        box = doc.createElement('div');
        box.className = `md-sec sec-${kind}`;
        el.replaceWith(box);
        box.appendChild(el);
        // every block can be copied as text (top-right corner)
        const c = doc.createElement('button');
        c.className = 'sec-copy';
        c.dataset.secCopy = '1';
        c.title = 'Скопировать текст блока';
        c.textContent = '⧉';
        box.appendChild(c);
        // what the user has to do can become a task with a reminder
        if (kind === 'action') {
          const b = doc.createElement('button');
          b.className = 'sec-remind';
          b.dataset.remind = '1';
          b.title = 'Создать задачу с напоминанием из этого блока';
          b.textContent = '⏰ Напомнить';
          box.appendChild(b);
        }
        found = true;
      }
      continue;
    }
    if (box) box.appendChild(el);
  }
  // «⏰ Напомнить» only where the block names a time («завтра», «05.11», «в 18:00»): the heading and the first lines
  root.querySelectorAll('.sec-action').forEach((sec) => {
    const lines = [...sec.children].filter((c) => !c.classList.contains('sec-remind') && !c.classList.contains('sec-copy')).slice(0, 2).map((c) => c.textContent ?? '');
    if (!parseDue(lines.join(' '))) sec.querySelector('.sec-remind')?.remove();
  });
  return found ? root.innerHTML : html;
}

/** The text of a highlighted block as the user sees it (innerText of the block on screen keeps line breaks), without its own buttons. */
function secText(sec: HTMLElement): string {
  // list markers aren't part of innerText: put «1.» / «•» in for the read (synchronously — never painted)
  const marks = [...sec.querySelectorAll('li')].map((li) => {
    const m = document.createElement('span');
    const list = li.parentElement;
    m.textContent = list?.tagName === 'OL' ? `${[...list.children].indexOf(li) + Number((list as HTMLOListElement).start || 1)}. ` : '• ';
    li.prepend(m);
    return m;
  });
  let text = sec.innerText;
  marks.forEach((m) => m.remove());
  sec.querySelectorAll<HTMLElement>('.sec-copy, .sec-remind').forEach((b) => (text = text.replace(b.innerText, '')));
  return text.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** #qab12 in an answer (outside code) → a chip that opens the question's task. */
function qtagChips(html: string): string {
  if (!/#q[0-9a-z]{4}/.test(html)) return html;
  return html
    .split(/(<pre[\s\S]*?<\/pre>|<code[\s\S]*?<\/code>|<[^>]+>)/)
    .map((part) => (part.startsWith('<') ? part : part.replace(/#(q[0-9a-z]{4})\b/g, '<span class="qtag" data-qtag="$1" title="Метка вопроса: нажмите — вопрос и все ответы на него">#$1</span>')))
    .join('');
}

/**
 * Lines of a quote stay lines: a quoted message to forward («> …», «> • Банк: …», «> • …» line by line) would
 * otherwise be glued into one paragraph (markdown joins lines). Outside code fences; a quoted list / heading is left
 * to markdown.
 */
function quoteBreaks(text: string): string {
  if (!text.includes('>')) return text;
  const lines = text.split('\n');
  let fence = false;
  const quoted = (l: string | undefined) => l !== undefined && /^\s*>\s*\S/.test(l);
  for (let i = 0; i < lines.length - 1; i++) {
    if (/^\s*(```|~~~)/.test(lines[i])) fence = !fence;
    if (fence || !quoted(lines[i]) || !quoted(lines[i + 1])) continue;
    if (/^\s*>\s*([-*+]\s|\d+[.)]\s|#)/.test(lines[i + 1])) continue;
    if (!/ {2}$|\\$/.test(lines[i])) lines[i] += '  ';
  }
  return lines.join('\n');
}

export function Markdown({ text, cwd }: { text: string; cwd: string }) {
  const turnCtx = useContext(TurnContext);
  const html = useMemo(() => qtagChips(markSections(marked.parse(quoteBreaks(text), { async: false }) as string)), [text]);
  const box = useRef<HTMLDivElement>(null);
  const scope = turnCtx ? `${turnCtx.sessionId}:${turnCtx.turn.startedAt}` : 'md';
  useLayoutEffect(() => {
    const s = copied();
    box.current?.querySelectorAll<HTMLElement>('[data-copy], [data-copy-text]').forEach((b) => s.has(copyKey(scope, b)) && markCopied(b));
  }, [html, scope]);
  return (
    <div
      ref={box}
      className="md"
      dangerouslySetInnerHTML={{ __html: html }}
      onClick={(e) => {
        const remind = (e.target as HTMLElement).closest('[data-remind]') as HTMLElement | null;
        if (remind) {
          // the block on screen (a detached copy would lose its line breaks in innerText)
          const sec = remind.closest('.md-sec') as HTMLElement;
          return remindFrom(turnCtx, secText(sec), sec);
        }
        const qtag = (e.target as HTMLElement).closest('[data-qtag]') as HTMLElement | null;
        if (qtag) return void window.dispatchEvent(new CustomEvent('open-qtag', { detail: qtag.dataset.qtag }));
        const secCopy = (e.target as HTMLElement).closest('[data-sec-copy]') as HTMLElement | null;
        if (secCopy)
          return void navigator.clipboard.writeText(secText(secCopy.closest('.md-sec') as HTMLElement)).then(() => {
            secCopy.textContent = '✓';
            secCopy.classList.add('done');
            setTimeout(() => {
              secCopy.textContent = '⧉';
              secCopy.classList.remove('done');
            }, 1500);
            toast('Блок скопирован');
          });
        const copyText = (e.target as HTMLElement).closest('[data-copy-text]') as HTMLElement | null;
        if (copyText)
          return void navigator.clipboard.writeText(copyText.dataset.copyText!).then(() => {
            rememberCopied(scope, copyText);
            toast(`Скопировано: ${copyText.dataset.copyText!.slice(0, 60)}`);
          });
        const copy = (e.target as HTMLElement).closest('[data-copy]') as HTMLElement | null;
        if (copy) return void copyFileText(copy.dataset.copy!, cwd).then((ok) => ok && rememberCopied(scope, copy));
        const run = (e.target as HTMLElement).closest('[data-run]') as HTMLElement | null;
        if (run) return void window.dispatchEvent(new CustomEvent('chat-run', { detail: run.dataset.run }));
        const el = (e.target as HTMLElement).closest('[data-path]') as HTMLElement | null;
        if (el) void openPathLink(el.dataset.path!, cwd);
      }}
    />
  );
}

export function Help({ id }: { id: string }) {
  return (
    <button className="icon-btn help-btn" title="Инструкция" onClick={(e) => {
        e.stopPropagation();
        set({ help: id });
      }}>
      ?
    </button>
  );
}
