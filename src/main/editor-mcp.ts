import { randomUUID } from 'node:crypto';
import { shell } from 'electron';
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { emit } from './bus';
import * as deploy from './deploy';
import * as keys from './keys';
import * as ping from './ping';
import * as problems from './problems';
import * as serverTests from './server-tests';
import { stateFile } from './store';

/** What the user has in front of them in the editor; the renderer reports it (cursor/selection debounced). */
export const editorContext: { activeFile?: string; line?: number; column?: number; selection?: string; openFiles?: string[] } = {};

/**
 * Appended to every chat's system prompt so each Claude session knows the editor's panels
 * and reports into them instead of only writing to the chat.
 */
export const EDITOR_INSTRUCTIONS = `
# Редактор MPI

Ты работаешь внутри редактора MPI (Meat Proxy Interface). Пользователь видит не только чат, но и панели редактора.
Панели переключаются кнопками на верхней панели; когда в панели есть проблема, её кнопка подсвечивается.
Настраивай панели и отчитывайся в них через MCP-инструменты сервера \`editor\`:

- **Ошибки** — \`mcp__editor__report_problem\`: важные проблемы, которые пользователь не должен пропустить
  (сломанная сборка, упавший сервис, нехватка доступа, ручное действие для пользователя). Не дублируй туда мелочи.
  Когда проблема устранена — \`mcp__editor__resolve_problem\`.
- **Деплои** — пуши отслеживаются автоматически (по смене remote-ref после \`git push\`).
  Надёжная проверка — **маркер версии**: сайт отдаёт хэш коммита, из которого собран (по соглашению
  \`https://<домен>/version.json\` → \`{"commit":"<полный sha>","builtAt":"<ISO>"}\`). Хэш попадает туда при сборке/деплое
  (git rev-parse HEAD в CI, build-arg, файл, записанный скриптом деплоя), а не из рабочей папки сервера.
  Привязка — \`mcp__editor__set_deploy_target\` (url адреса версии, mode="sha"; без маркера — url сайта и mode="change").
  Что сайт отдаёт сейчас и совпадает ли с HEAD — \`mcp__editor__check_deploy_target\`.
  После пуша статус — \`mcp__editor__get_editor_state\`.
- **Тесты** — smoke-тесты после деплоя: \`mcp__editor__add_smoke_test\` (url, ожидаемый статус, текст в ответе, лимит времени).
  Запуск вручную — \`mcp__editor__run_tests\`. Падение теста попадает в «Ошибки».
- **Ключи** — редактор ищет ключи по шаблонам путей. Если хранишь ключ в новом месте, добавь шаблон
  \`mcp__editor__add_key_pattern\`. Записывая ключ с ограниченным сроком, ставь рядом строку «expires YYYY-MM-DD».
- **Пинг** — продакшен-домены и серверы проекта проверяются по расписанию. Узнал новый прод-адрес — добавь
  \`mcp__editor__add_prod_domain\`.
- **Открыть файл** у пользователя в редакторе — \`mcp__editor__open_file\`.
- **Тесты на сервере после деплоя** — если деплой проекта сам прогоняет тесты, привяжи их отчёт: \`mcp__editor__set_tests_report\`
  (URL с JSON {commit, status, tests, failures, errors, skipped, failed:[{name, message}]}). Редактор опрашивает его после каждого деплоя.
- **Журнал телефона** (MPI Remote: ошибки приложения на Android и связи редактора с телефоном) — \`mcp__editor__remote_logs\`.
- **Другие чаты редактора** (отладка: почему чат завис, что он делал, ждёт ли ответа) — \`mcp__editor__list_chats\`
  (открытые чаты: статус, режим /RC, ожидающий вопрос, последняя активность) и \`mcp__editor__read_chat\`
  (последние вопросы и ответы чата по id или части названия, с вызовами инструментов). Только чтение.
- **MCP-подключения этого чата** (коннекторы claude.ai, свои серверы) — \`mcp__editor__mcp_servers\` (статус каждого),
  \`mcp__editor__mcp_reconnect\` (переподключить без перезапуска чата). Коннектор «needs-auth» / слетел вход:
  \`mcp__editor__open_connector_settings\` (откроет пользователю страницу коннекторов claude.ai — вход делает он сам),
  затем \`mcp__editor__mcp_wait_connected\` — дождаться подключения и продолжить работу, не прося писать «готово».
- **Что у пользователя в редакторе** (открытый файл, строка курсора, выделенный текст, открытые вкладки) — \`mcp__editor__get_editor_context\`.
  Когда пользователь пишет «этот файл», «здесь», «выделенное», «эта функция» — сначала посмотри туда.

Каждый чат в этом проекте ведёт свою историю, но память (memory, CLAUDE.md) общая для всех чатов проекта —
записывай туда факты, полезные другим чатам.
`;

const ok = (text: string) => ({ content: [{ type: 'text' as const, text }] });

/** Other chats of the editor, read-only (for debugging one chat from another); filled in by claude.ts. */
export const chatAccess: {
  list?: () => unknown;
  read?: (query: string, turns: number, full: boolean) => Promise<unknown>;
  /** «🧵 Задачи» of a chat as the editor groups them, with why each message joined a task (debugging the grouping). */
  tasks?: (query: string, turns: number, tag?: string) => Promise<unknown>;
  /** The chat's own Claude process (its MCP servers: status, reconnect). */
  query?: (sessionId: string) => any;
  /** Show the «Войти» card for a connector in that chat. */
  needsLogin?: (sessionId: string, name: string) => void;
  /** The latest question belongs to another open chat: offer the user to move it there. */
  suggestMove?: (sessionId: string, chat: string, reason: string) => string;
} = {};

const CONNECTORS_URL = 'https://claude.ai/settings/connectors';

async function mcpList(sessionId: string) {
  const q = chatAccess.query?.(sessionId);
  if (!q) throw new Error('У этого чата сейчас нет своего процесса Claude (режим /RC или процесс не запущен)');
  const list: any[] = await q.mcpServerStatus();
  return list.map((s) => ({ name: s.name, status: s.status, scope: s.scope ?? s.source, error: s.error }));
}

export function editorMcp(sessionId: string, cwd: string) {
  return createSdkMcpServer({
    name: 'editor',
    version: '1.0.0',
    tools: [
      tool(
        'report_problem',
        'Показать важную проблему в панели «Ошибки» редактора (кнопка панели подсветится).',
        {
          title: z.string().describe('Коротко, что сломалось'),
          detail: z.string().optional().describe('Подробности и что делать'),
          severity: z.enum(['error', 'warning']).default('error'),
          path: z.string().optional().describe('Файл, к которому относится проблема'),
        },
        async (a) => {
          const key = `chat|ai|${randomUUID()}`;
          problems.report({ source: 'chat', severity: a.severity, title: a.title, detail: a.detail, path: a.path, sessionId, key });
          return ok(`Проблема добавлена, id=${key}`);
        },
      ),
      tool(
        'resolve_problem',
        'Убрать проблему из панели «Ошибки», когда она устранена. Без id — убирает все проблемы этого чата.',
        { id: z.string().optional() },
        async (a) => {
          if (a.id) problems.remove(a.id);
          else for (const p of problems.list().filter((x) => x.sessionId === sessionId)) problems.remove(p.id);
          return ok('Готово');
        },
      ),
      tool(
        'set_deploy_target',
        'Связать git-репозиторий с сайтом, чтобы после push следить, что новая версия реально выкатилась.',
        {
          repo: z.string().optional().describe('Путь к репозиторию; по умолчанию текущий проект'),
          url: z.string().url(),
          mode: z.enum(['sha', 'change']).default('change'),
        },
        async (a) => {
          const root = (await deploy.gitRoot(a.repo ?? cwd)) ?? a.repo ?? cwd;
          const prev = stateFile.data.deployTargets[root.toLowerCase()];
          deploy.setTarget(root, { url: a.url, mode: a.mode, tests: prev?.tests ?? [] });
          await deploy.watchPath(root);
          return ok(`Сайт ${a.url} привязан к ${root}`);
        },
      ),
      tool(
        'add_smoke_test',
        'Добавить smoke-тест, который запускается после каждого успешного деплоя репозитория.',
        {
          repo: z.string().optional(),
          name: z.string(),
          url: z.string().url(),
          expectStatus: z.number().int().default(200),
          contains: z.string().optional(),
          maxMs: z.number().int().optional(),
        },
        async (a) => {
          const root = (await deploy.gitRoot(a.repo ?? cwd)) ?? a.repo ?? cwd;
          const key = root.toLowerCase();
          const t = stateFile.data.deployTargets[key] ?? { url: '', mode: 'change' as const, tests: [] };
          t.tests = [...t.tests.filter((x) => x.name !== a.name), { id: randomUUID(), name: a.name, url: a.url, expectStatus: a.expectStatus, contains: a.contains, maxMs: a.maxMs }];
          deploy.setTarget(root, t);
          return ok(`Тест «${a.name}» добавлен (${t.tests.length} всего)`);
        },
      ),
      tool(
        'check_deploy_target',
        'Что сейчас отдаёт адрес проверки деплоя репозитория и совпадает ли найденный хэш коммита с локальным HEAD (или запушенной веткой).',
        { repo: z.string().optional().describe('Путь к репозиторию; по умолчанию текущий проект') },
        async (a) => {
          const r = await deploy.probeTarget(a.repo ?? cwd);
          return ok(
            r.error
              ? `${r.url}: ошибка ${r.error}. HEAD ${r.headSha?.slice(0, 7) ?? '?'}`
              : `${r.url}: HTTP ${r.status}. Хэши на странице: ${r.found.join(', ') || 'нет'}. HEAD ${r.headSha?.slice(0, 7) ?? '?'}. ${r.matchesHead ? 'СОВПАДАЕТ — сайт работает на этом коммите' : 'НЕ совпадает'}.\nНачало ответа: ${r.snippet}`,
          );
        },
      ),
      tool(
        'run_tests',
        'Запустить smoke-тесты репозитория сейчас и вернуть результат.',
        { repo: z.string().optional() },
        async (a) => {
          const root = (await deploy.gitRoot(a.repo ?? cwd)) ?? a.repo ?? cwd;
          const res = await deploy.runTests(root);
          if (!res.length) return ok('Тестов нет. Добавьте через add_smoke_test.');
          return ok(res.map((r) => `${r.ok ? 'OK ' : 'FAIL'} ${r.name} ${r.status ?? ''} ${r.ms ?? ''}ms ${r.detail ?? ''}`).join('\n'));
        },
      ),
      tool(
        'add_key_pattern',
        'Добавить шаблон пути (glob относительно корня проекта), где лежат ключи, чтобы панель «Ключи» следила за их сроком.',
        { pattern: z.string() },
        async (a) => {
          if (!stateFile.data.keyPatterns.includes(a.pattern)) keys.setPatterns([...stateFile.data.keyPatterns, a.pattern]);
          const r = await keys.scanKeys();
          return ok(`Шаблон добавлен. Найдено ключей: ${r.keys.length}, проблемных: ${r.keys.filter((k) => k.status !== 'valid' && k.status !== 'unknown').length}`);
        },
      ),
      tool(
        'add_prod_domain',
        'Добавить продакшен-домен или сервер проекта в блок «Пинг» (проверяется по расписанию, при падении подсвечивается). target: https://site.ru, host:port или IP.',
        { target: z.string(), name: z.string().optional(), project: z.string().optional().describe('Путь проекта; по умолчанию текущий') },
        async (a) => {
          const dir = (a.project ?? cwd).toLowerCase();
          const p =
            stateFile.data.projects.find((x) => x.path.toLowerCase() === dir) ??
            stateFile.data.projects.find((x) => dir.startsWith(x.path.toLowerCase()));
          if (!p) return ok('Проект не открыт в редакторе — пользователь должен сначала добавить его.');
          if (!(p.domains ?? []).some((d) => d.target === a.target)) p.domains = [...(p.domains ?? []), { id: randomUUID(), target: a.target, name: a.name }];
          stateFile.save();
          emit({ type: 'appState', state: stateFile.data });
          const res = await ping.pingNow(p.path);
          const r = res.find((x) => x.target === a.target);
          return ok(`Добавлено в «Пинг» проекта ${p.name}. Сейчас: ${r?.ok ? 'OK' : 'НЕ ОТВЕЧАЕТ'} ${r?.ms ?? ''} мс ${r?.detail ?? ''}`);
        },
      ),
      tool(
        'set_tests_report',
        'Привязать к проекту отчёт тестов, которые сервер прогоняет при деплое: URL, отдающий JSON {commit, status: running|passed|failed|error, startedAt, finishedAt, durationMs, tests, failures, errors, skipped, failed:[{name, message}], detailsUrl}. После каждого деплоя редактор опрашивает его и показывает результат в «Тестах».',
        { url: z.string().url(), repo: z.string().optional() },
        async (a) => {
          const repo = (a.repo ?? cwd).toLowerCase();
          const root = Object.keys(stateFile.data.deployTargets).find((k) => repo.startsWith(k)) ?? repo;
          const t = stateFile.data.deployTargets[root] ?? { url: '', mode: 'change' as const, tests: [] };
          stateFile.data.deployTargets[root] = { ...t, testsReport: a.url };
          stateFile.save();
          emit({ type: 'appState', state: stateFile.data });
          const r = await serverTests.refresh(root);
          return ok(r?.fetchError ? `Привязано, но отчёт пока не читается: ${r.fetchError}` : `Привязано. Сейчас: ${r?.status} — ${r?.tests} тестов, упало ${(r?.failures ?? 0) + (r?.errors ?? 0)}, коммит ${r?.commit ?? '?'}`);
        },
      ),
      tool(
        'get_editor_context',
        'Что сейчас открыто у пользователя в редакторе: активный файл, строка и колонка курсора, выделенный текст, открытые вкладки.',
        {},
        async () => ok(JSON.stringify(editorContext, null, 2)),
      ),
      tool(
        'open_file',
        'Открыть файл у пользователя в редакторе (опционально на строке).',
        { path: z.string(), line: z.number().int().optional() },
        async (a) => {
          emit({ type: 'openFile', path: a.path, line: a.line });
          return ok('Открыто');
        },
      ),
      tool(
        'mcp_servers',
        'MCP-серверы этого чата и их статус: connected / needs-auth (нужен вход) / failed / pending / disabled, источник (claudeai — коннектор claude.ai) и ошибка.',
        {},
        async () => ok(JSON.stringify(await mcpList(sessionId), null, 1)),
      ),
      tool(
        'mcp_reconnect',
        'Переподключить MCP-сервер этого чата по имени (как в mcp_servers) без перезапуска чата; возвращает новый статус.',
        { name: z.string() },
        async (a) => {
          const q = chatAccess.query?.(sessionId);
          if (!q) return ok('Нет процесса Claude у этого чата');
          let err = '';
          await q.reconnectMcpServer(a.name).catch((e: any) => (err = e?.message ?? String(e)));
          const st = (await mcpList(sessionId)).find((s) => s.name === a.name);
          return ok(JSON.stringify({ reconnectError: err || undefined, ...st }, null, 1));
        },
      ),
      tool(
        'open_connector_settings',
        'Открыть пользователю в браузере страницу коннекторов claude.ai (Настройки → Коннекторы), чтобы он сам нажал «Подключить» / «Переподключить» и вошёл. Вход и пароли — только пользователь.',
        { name: z.string().optional().describe('Какой коннектор назвать пользователю') },
        async (a) => {
          await shell.openExternal(CONNECTORS_URL);
          if (a.name) chatAccess.needsLogin?.(sessionId, a.name);
          emit({ type: 'toast', text: `Открыл страницу коннекторов claude.ai${a.name ? ` — подключите «${a.name}»` : ''}` });
          return ok(`Открыто: ${CONNECTORS_URL}. Скажи пользователю, какой коннектор подключить, и вызови mcp_wait_connected.`);
        },
      ),
      tool(
        'mcp_wait_connected',
        'Ждать, пока MCP-сервер этого чата подключится (пользователь входит на claude.ai): каждые 10 с переподключает его и проверяет статус; до timeoutSec (по умолчанию 300).',
        { name: z.string(), timeoutSec: z.number().int().min(10).max(900).default(300) },
        async (a) => {
          const q = chatAccess.query?.(sessionId);
          if (!q) return ok('Нет процесса Claude у этого чата');
          const until = Date.now() + a.timeoutSec * 1000;
          let last: any;
          while (Date.now() < until) {
            await q.reconnectMcpServer(a.name).catch(() => {});
            last = (await mcpList(sessionId).catch(() => [])).find((s: any) => s.name === a.name);
            if (last?.status === 'connected') return ok(JSON.stringify({ connected: true, ...last }, null, 1));
            await new Promise((r) => setTimeout(r, 10_000));
          }
          return ok(JSON.stringify({ connected: false, timeoutSec: a.timeoutSec, ...last }, null, 1));
        },
      ),
      tool(
        'remote_logs',
        'Журнал ошибок приложения MPI Remote (Android) и связи редактора с телефоном — хранится в Insider (30 дней). Новые сверху. Для отладки телефона: что упало, на каком устройстве и версии, стек.',
        {
          source: z.enum(['phone', 'pc', 'all']).default('all').describe('phone — приложение, pc — сторона редактора'),
          level: z.enum(['error', 'warn', 'info', 'all']).default('all'),
          limit: z.number().int().min(1).max(500).default(50),
        },
        async (a) => {
          const cloud = await import('./cloud');
          const q = new URLSearchParams({ limit: String(a.limit) });
          if (a.source !== 'all') q.set('source', a.source);
          if (a.level !== 'all') q.set('level', a.level);
          const r = await cloud.authorizedJson('/api/editor/remote/logs?' + q.toString());
          return ok(JSON.stringify(r?.logs ?? [], null, 1));
        },
      ),
      tool(
        'list_chats',
        'Чаты, открытые в редакторе: id, название, проект, статус (running / waiting / idle / error), режим /RC, ожидающий вопрос пользователю, последняя активность, последний вопрос, очередь. Для отладки других чатов.',
        {},
        async () => ok(JSON.stringify(chatAccess.list?.() ?? [], null, 1)),
      ),
      tool(
        'read_chat',
        'Последние ходы другого чата: вопросы, ответы, вызовы инструментов (с ошибками), ожидающие запросы, файл истории. chat — id (можно начало) или часть названия вкладки. Только чтение.',
        {
          chat: z.string().describe('id чата (или его начало) или часть названия вкладки'),
          turns: z.number().int().min(1).max(30).default(3).describe('Сколько последних ходов'),
          full: z.boolean().default(false).describe('Полные тексты и выводы инструментов (длиннее)'),
        },
        async (a) => ok(JSON.stringify((await chatAccess.read?.(a.chat, a.turns, a.full)) ?? null, null, 1)),
      ),
      tool(
        'suggest_move_to_chat',
        'Вопрос пользователя явно не по теме этого чата, а по теме другого открытого чата (посмотри list_chats): редактор покажет карточку «Перенести в «…»» — по кнопке вопрос с файлами уйдёт в тот чат, а его вкладка подсветится. После вызова сам вопрос здесь не выполняй.',
        {
          chat: z.string().describe('Куда: id чата (или начало) или название вкладки из list_chats'),
          reason: z.string().describe('Коротко почему — тема того чата (одна фраза для пользователя)'),
        },
        async (a) => ok(chatAccess.suggestMove?.(sessionId, a.chat, a.reason) ?? 'Недоступно'),
      ),
      tool(
        'tasks_debug',
        'Отладка «🧵 Задачи» другого чата: как редактор сгруппировал вопросы — задача, статус, слитые метки с причиной (Claude связал ↳ / ответ на ❓ / скриншот / вывод терминала / короткая реплика / тот же агент), фоновые задачи. tag — показать одну задачу (и всё, что в неё слито) подробно.',
        {
          chat: z.string().describe('id чата (или его начало) или часть названия вкладки'),
          turns: z.number().int().min(10).max(2000).default(200).describe('Сколько последних ходов разбирать'),
          tag: z.string().optional().describe('Метка задачи (qab12 или #qab12) — подробно по ней'),
        },
        async (a) => ok(JSON.stringify((await chatAccess.tasks?.(a.chat, a.turns, a.tag)) ?? null, null, 1)),
      ),
      tool(
        'get_editor_state',
        'Текущее состояние панелей: проблемы, последние деплои, результаты тестов, привязки сайтов.',
        {},
        async () =>
          ok(
            JSON.stringify(
              {
                problems: problems.list().slice(0, 20),
                deploys: deploy.listDeploys().slice(0, 10),
                tests: deploy.listTests().slice(0, 20),
                deployTargets: stateFile.data.deployTargets,
                keyPatterns: stateFile.data.keyPatterns,
              },
              null,
              1,
            ),
          ),
      ),
    ],
  });
}
