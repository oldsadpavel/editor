/**
 * Question tags: the editor ends each question with `#q` + 4 characters; Claude starts every block about that question
 * (the answer now, «handed to an agent», the report later) with the same tag and a status. The «🧵 Задачи» panel
 * groups question → all its answers by the tag, wherever in the chat they came.
 */
export const QTAG_RE = /#q[0-9a-z]{4}\b/;
const TAIL_RE = /\s*#q([0-9a-z]{4})\s*$/;

export type QStatus = 'done' | 'work' | 'ask' | 'fail';
export const Q_STATUS_MARK: Record<string, QStatus> = { '✓': 'done', '✅': 'done', '⏳': 'work', '❓': 'ask', '✕': 'fail', '❌': 'fail' };

export const newQTag = () => '#q' + Math.random().toString(36).slice(2, 6).padEnd(4, '0');

/** A question gets its tag; commands (/…, !…) and text that already names a tag (a follow-up) stay as they are. */
export function tagQuestion(text: string): string {
  const t = text.trimEnd();
  if (!t || /^[/!]/.test(t.trimStart()) || QTAG_RE.test(t)) return text;
  return `${t}\n\n${newQTag()}`;
}

/** The question without its trailing tag, and the tag (a follow-up «↳ #qab12: …» names it inside). */
export function splitQTag(prompt: string): { text: string; tag?: string } {
  const tail = prompt.match(TAIL_RE);
  if (tail) return { text: prompt.slice(0, tail.index).trimEnd(), tag: 'q' + tail[1] };
  const any = prompt.match(QTAG_RE);
  return { text: prompt, tag: any ? any[0].slice(1) : undefined };
}

/** Claude's text cut into blocks by tag lines: «#qab12 ✓ …» (also as a heading or in bold) starts a block. */
export function tagSegments(text: string): { tag: string; status?: QStatus; text: string }[] {
  const out: { tag: string; status?: QStatus; text: string }[] = [];
  let cur: { tag: string; status?: QStatus; lines: string[] } | null = null;
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*(?:#{1,6}\s+)?(?:[*_]{1,2})?\s*#q([0-9a-z]{4})\b[*_]*\s*(✓|✅|⏳|❓|✕|❌)?/);
    if (m) {
      if (cur) out.push({ tag: cur.tag, status: cur.status, text: cur.lines.join('\n').trim() });
      cur = { tag: 'q' + m[1], status: m[2] ? Q_STATUS_MARK[m[2]] : undefined, lines: [line] };
    } else cur?.lines.push(line);
  }
  if (cur) out.push({ tag: cur.tag, status: cur.status, text: cur.lines.join('\n').trim() });
  // a tag named inside a line — a status table «| #qab12 | что | ✅ … |» or a bullet: that line is about it
  const inBlock = new Set(out.map((o) => o.tag));
  for (const line of text.split('\n')) {
    if (/^\s*(?:#{1,6}\s+)?(?:[*_]{1,2})?\s*#q[0-9a-z]{4}\b/.test(line)) continue;
    const tags = [...line.matchAll(/#q([0-9a-z]{4})\b/g)].map((m) => 'q' + m[1]);
    if (!tags.length || /^\s*\|?\s*-{3}/.test(line)) continue;
    const mark = line.match(/✓|✅|⏳|❓|✕|❌/)?.[0];
    const clean = line.replace(/^\s*\|\s*|\s*\|\s*$/g, '').replace(/\s*\|\s*/g, ' · ').trim();
    for (const tag of tags) if (!inBlock.has(tag)) out.push({ tag, status: mark ? Q_STATUS_MARK[mark] : undefined, text: clean });
  }
  return out;
}

/** For Claude (appended to the system prompt). */
export const QTAG_INSTRUCTIONS = `
## Метки вопросов (#q…)

Редактор дописывает в конец каждого вопроса пользователя метку вида \`#qab12\`. Пользователь видит ответы, сгруппированные по меткам («🧵 Задачи»): вопрос и все ответы на него, даже если они пришли позже и вперемешку с другими. Поэтому:
- Каждый блок ответа по вопросу начинай отдельной строкой: метка, статус и пара слов о чём — \`#qab12 ✓ Кнопка «Файлы» вернулась\`. Статусы: ✓ готово, ⏳ в работе или передано агенту, ❓ нужен ответ пользователя, ✕ не получилось.
- Пришло несколько вопросов сразу — отдельный блок на каждую метку.
- Отдаёшь задачу агенту — впиши метку в его задание (prompt / SendMessage). Пришёл его отчёт — ответ пользователю начни с той же метки и нового статуса.
- Вопрос с уже упомянутой меткой («↳ #qab12: …») — продолжение той же задачи: отвечай под той же меткой.
- Новый вопрос (со своей новой меткой) на деле продолжает уже идущую задачу — уточнение, дополнение, «туда же», то, что ты отдаёшь тому же агенту: начни его строку своей меткой и ссылкой на основную — \`#qnew ⏳ ↳ #qold Уточнение: …\`. Агенту в SendMessage указывай основную метку. Редактор сольёт их в одну задачу.
- Ответ пользователя на твой ❓-вопрос («2», «да», выбор варианта) тоже приходит с новой меткой — это продолжение той задачи: \`#qnew ✓ ↳ #qold Сделал по варианту 2…\`, без отдельного блока под новой меткой.
- Вопрос явно по теме другого открытого чата редактора (list_chats — их названия), а не этого: не делай его здесь — вызови suggest_move_to_chat (пользователь одной кнопкой перенесёт вопрос с файлами туда) и ответь одной строкой. Сомневаешься — делай здесь.
- Метки не придумывай и не меняй. Служебные сообщения без метки — как обычно.
`;
