#!/usr/bin/env node
/**
 * Scenario acceptance test of the built extension against a REAL model and
 * real editors: the release step before a version is proposed for the store.
 * Not part of `npm run verify`: it needs a model server and loads public editor
 * demos, so its results vary with both.
 *
 *   npm run build
 *   xvfb-run -a node tools/uat-live.mjs            # Playwright's Chromium
 *   xvfb-run -a node tools/uat-live.mjs --stub     # deterministic stub server (no Ollama needed)
 *   PROOFKEY_BROWSER=/usr/bin/brave-origin-stable xvfb-run -a node tools/uat-live.mjs
 *   UAT_ONLY=S3,S6 …                               # some scenarios only (S1–S8)
 *   UAT_DEBUG=1 …                                  # S7 prints each request and reply
 *
 * The model is any Ollama-compatible server at PROOFKEY_UAT_OLLAMA
 * (default http://127.0.0.1:11434, model PROOFKEY_UAT_MODEL, default gemma4:e4b).
 * A server on another machine can be tunnelled in, e.g.
 * `ssh -N -L 11434:127.0.0.1:11434 <host>`. Requests reach it through a logging
 * proxy started here, so "what was sent" is read, not assumed (S1, S4).
 *
 * Checks are structural (a chip survives, typing is kept, nothing leaves from
 * a frame nobody focused), never the model's exact wording.
 */
import { chromium } from 'playwright';
import http from 'node:http';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PAGES = fileURLToPath(new URL('./uat-pages/', import.meta.url));
const WORK = `${ROOT}.uat/`;
const TAG = (process.env.PROOFKEY_BROWSER ?? 'chromium').split('/').pop();
const EXT = `${WORK}ext`;
const PROFILE = `${WORK}profile-${TAG}`;
const UPSTREAM = new URL(process.env.PROOFKEY_UAT_OLLAMA ?? 'http://127.0.0.1:11434');
const STUB = process.argv.includes('--stub') || process.env.UAT_STUB === '1';
const MODEL = STUB ? 'stub-uat' : (process.env.PROOFKEY_UAT_MODEL ?? 'gemma4:e4b');
const PAGE_PORT = 8790;
const PROXY_PORT = 11435;
const LOCAL = `http://127.0.0.1:${PAGE_PORT}`;
const EDITORS = [
  { name: 'ProseMirror', url: 'https://prosemirror.net/examples/basic/', sel: '.ProseMirror' },
  { name: 'Lexical', url: 'https://playground.lexical.dev/', sel: '.ContentEditable__root' },
  { name: 'Slate', url: 'https://www.slatejs.org/examples/richtext', sel: '[data-slate-editor]' },
  // quilljs.com's own editors did not take a click (2026-11-29); the library itself does.
  { name: 'Quill', url: `${LOCAL}/quill.html`, sel: '.ql-editor' },
  { name: 'CKEditor 5', url: 'https://ckeditor.com/ckeditor-5/demo/feature-rich/', sel: '.ck-editor__editable' },
  // Classic TinyMCE renders its editable body inside a same-origin about:srcdoc iframe.
  { name: 'TinyMCE', url: `${LOCAL}/tinymce.html`, frame: 'iframe.tox-edit-area__iframe', sel: 'body#tinymce' },
];
const ORIGINS = [LOCAL, ...new Set(EDITORS.map((e) => new URL(e.url).origin))];

const want = (id) => !process.env.UAT_ONLY || process.env.UAT_ONLY.split(',').includes(id);
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
};

// ---------------------------------------------------------------- servers

/** Every request body that reached the model, oldest first, each with the reply it got. */
const sent = [];

const pageServer = http.createServer(async (req, res) => {
  const name = (req.url ?? '/').split('?')[0].replace(/^\/+/, '') || 'mail.html';
  try {
    if (!/^[\w.-]+\.html$/.test(name)) throw new Error('not a page');
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(await readFile(`${PAGES}${name}`));
  } catch {
    res.statusCode = 404;
    res.end('not found');
  }
});

/** Deterministic OpenAI-compatible reply for `--stub` (editor/UI checks without a model server). */
function stubCompletion(rawBody) {
  let system = '';
  let user = '';
  try {
    const parsed = JSON.parse(rawBody);
    const msgs = Array.isArray(parsed.messages) ? parsed.messages : [];
    system = String(msgs.find((m) => m.role === 'system')?.content ?? '');
    user = String([...msgs].reverse().find((m) => m.role === 'user')?.content ?? '');
  } catch {
    // leave empty
  }
  let content = user;
  if (/Translate the user's text into/i.test(system)) {
    const lang = system.match(/into(?:\s|\n)+([A-Za-z]+)/)?.[1] ?? 'French';
    content = lang === 'German' ? 'Das ist eine Beispielübersetzung.' : 'Ceci est une traduction exemple.';
  } else {
    const fixes = [
      // Some editor demos (e.g. CKEditor 5 with WProofreader) auto-insert the
      // apostrophe in "dont" while Playwright types, before Alt+G fires.
      [/\bShe don['’]?t know where is the keys, and they was late to the meeting\./g, "She doesn't know where the keys are, and they were late to the meeting."],
      [/\bhas send\b/g, 'has sent'],
      [/\bshe don['’]?t\b/g, "she doesn't"],
      [/\bhave a error\b/g, 'have an error'],
      [/\bthey was\b/g, 'they were'],
      [/\bTheir going\b/g, "They're going"],
      [/\btomorow\b/g, 'tomorrow'],
      [/\bwonderfull\b/g, 'wonderful'],
      [/\bbeatiful\b/g, 'beautiful'],
      [/\bdefinately\b/g, 'definitely'],
      [/\bfreind\b/g, 'friend'],
      [/\bsandwhiches\b/g, 'sandwiches'],
      [/(^|[.!?]\s+|\d+\.\s+)([a-z])/g, (_, p, c) => `${p}${c.toUpperCase()}`],
    ];
    for (const [pattern, replacement] of fixes) content = content.replace(pattern, replacement);
  }
  return JSON.stringify({
    id: 'chatcmpl-stub',
    object: 'chat.completion',
    model: MODEL,
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
  });
}

const proxy = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    const entry = req.method === 'POST' ? { url: req.url, body: body.toString(), reply: '', done: false } : null;
    if (entry) sent.push(entry);
    if (STUB) {
      if (req.url === '/api/tags') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ models: [{ name: MODEL }] }));
        return;
      }
      if (req.method === 'POST' && req.url?.endsWith('/chat/completions')) {
        const payload = stubCompletion(body.toString());
        if (entry) {
          entry.reply = payload;
          entry.done = true;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(payload);
        return;
      }
      res.writeHead(404);
      res.end('not found');
      return;
    }
    const upstream = http.request(
      { host: UPSTREAM.hostname, port: UPSTREAM.port || 80, path: req.url, method: req.method, headers: { ...req.headers, host: UPSTREAM.host } },
      (up) => {
        res.writeHead(up.statusCode ?? 502, up.headers);
        if (entry) {
          up.on('data', (c) => (entry.reply += c));
          up.on('end', () => (entry.done = true));
        }
        up.pipe(res);
      },
    );
    upstream.on('error', (error) => {
      if (entry) entry.done = true;
      res.statusCode = 502;
      res.end(String(error));
    });
    upstream.end(body);
  });
});

await new Promise((r) => pageServer.listen(PAGE_PORT, '127.0.0.1', r));
await new Promise((r) => proxy.listen(PROXY_PORT, '127.0.0.1', r));

try {
  const tags = await fetch(`http://127.0.0.1:${PROXY_PORT}/api/tags`).then((r) => r.json());
  if (!tags.models?.some((m) => m.name === MODEL)) throw new Error(`${MODEL} is not on ${UPSTREAM.origin}`);
} catch (error) {
  console.error(`model server not ready: ${error instanceof Error ? error.message : error}`);
  pageServer.close();
  proxy.close();
  process.exit(2);
}

// ---------------------------------------------------------------- browser

await mkdir(WORK, { recursive: true });
await rm(EXT, { recursive: true, force: true });
await cp(`${ROOT}dist`, EXT, { recursive: true });
const manifest = JSON.parse(await readFile(`${EXT}/manifest.json`, 'utf8'));
// Granted up front: Playwright cannot click the browser's own allow-site prompt.
manifest.host_permissions = [`http://127.0.0.1:${PROXY_PORT}/*`, ...ORIGINS.map((o) => `${o}/*`)];
await writeFile(`${EXT}/manifest.json`, JSON.stringify(manifest, null, 2));
await rm(PROFILE, { recursive: true, force: true });

const executablePath = process.env.PROOFKEY_BROWSER;
const context = await chromium.launchPersistentContext(PROFILE, {
  ...(executablePath ? { executablePath } : { channel: 'chromium' }),
  headless: false,
  viewport: { width: 1280, height: 900 },
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--no-first-run'],
});
let [worker] = context.serviceWorkers();
if (!worker) worker = await context.waitForEvent('serviceworker', { timeout: 15000 });
const extId = new URL(worker.url()).host;
console.log(`browser ${context.browser()?.version() ?? TAG}  ProofKey ${manifest.version}  model ${MODEL}`);

const connection = {
  id: 'uat-ollama', label: 'Ollama (UAT)', presetId: 'ollama', transport: 'chat_completions', authStyle: 'none',
  baseUrl: `http://127.0.0.1:${PROXY_PORT}/v1`, apiKey: '', model: MODEL,
  extraHeaders: {}, extraBody: {}, extraQuery: {}, maxOutputTokens: 1024, thinking: 'off',
};
const settingsWith = (live, { autoCorrect = false } = {}) => ({
  schemaVersion: 1, connections: [connection], activeConnectionId: connection.id, fallbackConnectionIds: [],
  customActions: [], builtInOverrides: { 'fix-grammar': { shortcut: 'Alt+KeyG' } }, defaultActionId: 'fix-grammar',
  profile: { styleGuide: '', neverFlag: [], nativeLanguage: '', explainLanguage: '', translateLanguage: '', varieties: {} },
  liveCheck: { enabledOrigins: live, blockedOrigins: [], debounceMs: 1000, minChars: 12, maxSentencesPerRequest: 8, dictionary: [], ...(autoCorrect ? { autoCorrect: true, capitaliseSentences: true } : {}) },
  shortcutOrigins: ORIGINS, frameOrigins: {},
});
const setSettings = (s) => worker.evaluate((v) => chrome.storage.local.set({ 'proofkey:settings': v }), s);
await setSettings(settingsWith([]));
await new Promise((r) => setTimeout(r, 1500));

const page = context.pages()[0] ?? (await context.newPage());
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));

const toast = (frameSel) =>
  frameSel
    ? page.evaluate(
        (sel) =>
          document.querySelector(sel)?.contentDocument?.getElementById('proofkey-root')?.shadowRoot?.querySelector('.pk-toast')?.textContent?.trim() ?? '',
        frameSel,
      )
    : page.evaluate(() => document.getElementById('proofkey-root')?.shadowRoot?.querySelector('.pk-toast')?.textContent?.trim() ?? '');
const waitToast = async (ms = 90000, frameSel) => {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const t = await toast(frameSel).catch(() => '');
    if (t && !/^(Checking|Working|Thinking|Fixing)/i.test(t)) return t;
    await page.waitForTimeout(250);
  }
  return '(no toast)';
};
const blankLines = () => page.evaluate(() => [...document.querySelectorAll('#ed > div')].filter((d) => d.innerHTML === '<br>').length);
// Underlines in a contenteditable are CSS highlights; in inputs, .pk-u marks in the overlay.
const underlines = () => page.evaluate(() => {
  let n = 0;
  for (const [name, h] of CSS.highlights) if (name.startsWith('proofkey-')) n += h.size;
  return n + (document.getElementById('proofkey-root')?.shadowRoot?.querySelectorAll('.pk-u').length ?? 0);
});
const firstUnderlineCentre = () => page.evaluate(() => {
  let r = null;
  for (const [name, h] of CSS.highlights) if (name.startsWith('proofkey-')) for (const range of h) r ??= range.getBoundingClientRect();
  r ??= document.getElementById('proofkey-root').shadowRoot.querySelector('.pk-u').getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
});
const cardOpen = () => page.evaluate(() => {
  const card = document.getElementById('proofkey-root')?.shadowRoot?.querySelector('.pk-card');
  return !!card && !card.hidden;
});

// ---- S1 a mail-like editor: the chip and the blank lines survive a real fix
if (want('S1')) {
  console.log('\nS1 mail-like editor, Fix grammar by shortcut:');
  await page.goto(`${LOCAL}/mail.html`);
  await page.waitForTimeout(800);
  const before = await blankLines();
  const mark = sent.length;
  await page.click('#ed');
  await page.keyboard.press('Control+KeyA');
  await page.keyboard.press('Alt+KeyG');
  const t = await waitToast();
  const text = await page.locator('#ed').innerText();
  const chip = await page.evaluate(() => {
    const c = document.querySelector('#ed .chip');
    return c ? { text: c.textContent, editable: c.getAttribute('contenteditable') } : null;
  });
  console.log(`  toast: ${t}\n  text: ${JSON.stringify(text)}`);
  check('S1 the chip element survives', chip?.text === '@Ana Pérez' && chip.editable === 'false', JSON.stringify(chip));
  check('S1 blank lines kept', (await blankLines()) === before, `${before} → ${await blankLines()}`);
  check('S1 the errors are fixed', !/has send|she dont/.test(text));
  check('S1 one request, to the chosen provider', sent.length - mark === 1 && sent.at(-1).url.endsWith('/v1/chat/completions'), `${sent.length - mark} request(s)`);
}

// ---- S2 typing while the model works is never overwritten
if (want('S2')) {
  console.log('\nS2 typing while the model works:');
  await page.goto(`${LOCAL}/mail.html`);
  await page.waitForTimeout(800);
  await page.click('#ed');
  await page.keyboard.press('Control+KeyA');
  await page.keyboard.press('Alt+KeyG');
  await page.waitForTimeout(400);
  await page.keyboard.press('Control+End');
  await page.keyboard.type(' TYPED-MEANWHILE');
  const t = await waitToast();
  const text = await page.locator('#ed').innerText();
  console.log(`  toast: ${t}\n  text: ${JSON.stringify(text)}`);
  check('S2 what was typed during the request is still there', text.includes('TYPED-MEANWHILE'));
  check('S2 the chip survives', (await page.locator('#ed .chip').count()) === 1);
}

// ---- S3 the live card: a click opens it, Ctrl+Enter applies, Cmd/Meta+Enter reaches the page
if (want('S3')) {
  console.log('\nS3 live check card:');
  await setSettings(settingsWith([LOCAL]));
  await page.waitForTimeout(1200);
  await page.goto(`${LOCAL}/mail.html`);
  await page.waitForTimeout(1000);
  await page.click('#ed');
  await page.keyboard.press('Control+End');
  await page.keyboard.type(' Their going to the meeting tomorow.');
  const until = Date.now() + 90000;
  let marks = 0;
  while (Date.now() < until && !(marks = await underlines())) await page.waitForTimeout(500);
  check('S3 live check underlines something', marks > 0, `${marks} underline(s)`);
  if (marks) {
    const at = await firstUnderlineCentre();
    await page.mouse.click(at.x, at.y);
    await page.waitForTimeout(600);
    check('S3 clicking an underline opens the card', await cardOpen());
    await page.keyboard.press('Meta+Enter');
    await page.waitForTimeout(300);
    const keys = await page.evaluate(() => window.__keys);
    check('S3 Meta+Enter reaches the page', keys.some((k) => k === 'Meta+Enter defaultPrevented=false'), JSON.stringify(keys));
    check('S3 and does not apply (card still open)', await cardOpen());
    const before = await page.locator('#ed').innerText();
    await page.keyboard.press('Control+Enter');
    await page.waitForTimeout(800);
    const after = await page.locator('#ed').innerText();
    check('S3 Ctrl+Enter applies the suggestion', after !== before, `${JSON.stringify(before)} → ${JSON.stringify(after)}`);
  }
  await setSettings(settingsWith([]));
  await page.waitForTimeout(800);
}

// ---- S4 a prefilled editor in a frame nobody focused is never sent
if (want('S4')) {
  console.log('\nS4 frames (live checking on):');
  await setSettings(settingsWith([LOCAL]));
  await page.waitForTimeout(1200);
  const mark = sent.length;
  await page.goto(`${LOCAL}/frames.html`);
  await page.waitForTimeout(9000);
  const leaked = () => sent.slice(mark).filter((r) => r.body.includes('PREFILLED-SECRET')).length;
  check('S4 the prefilled frame editor nobody focused is not sent', leaked() === 0, `${leaked()} request(s) carried it`);
  await page.click('#top');
  await page.keyboard.press('Control+KeyA');
  await page.keyboard.press('Alt+KeyG');
  const t = await waitToast();
  const top = await page.locator('#top').inputValue();
  console.log(`  toast: ${t}\n  top: ${JSON.stringify(top)}`);
  check('S4 the focused textarea is fixed', !/have a error/.test(top));
  check('S4 still nothing from the frame after a shortcut run', leaked() === 0);
  await setSettings(settingsWith([]));
  await page.waitForTimeout(800);
}

// ---- S5 real editors take the write and keep working
for (const ed of EDITORS.filter(() => want('S5'))) {
  console.log(`\nS5 ${ed.name}:`);
  try {
    await page.goto(ed.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    const box = (ed.frame ? page.frameLocator(ed.frame) : page).locator(ed.sel).first();
    await box.waitFor({ timeout: 30000 });
    await page.waitForTimeout(1500);
    await box.click();
    await page.keyboard.press('Control+KeyA');
    await page.keyboard.press('Delete');
    await page.keyboard.type('She dont know where is the keys, and they was late to the meeting.', { delay: 15 });
    await page.waitForTimeout(400);
    await page.keyboard.press('Control+KeyA');
    await page.keyboard.press('Alt+KeyG');
    const t = await waitToast(90000, ed.frame);
    let text = (await box.innerText()).trim();
    console.log(`  toast: ${t}\n  text: ${JSON.stringify(text.length > 240 ? `${text.slice(0, 120)} … ${text.slice(-120)}` : text)}`);
    const fixed = () => !/she don['’]?t|they was/i.test(text) && /late to the meeting/i.test(text) && /keys/i.test(text);
    check(`S5 ${ed.name}: the fix is written`, fixed());
    await page.keyboard.press('Control+End');
    await page.keyboard.type(' ZZ');
    await page.waitForTimeout(400);
    text = (await box.innerText()).trim();
    check(`S5 ${ed.name}: the editor keeps working after the write`, text.endsWith('ZZ'), JSON.stringify(text.slice(-40)));
    // An editor whose model never heard of the write shows it until the next
    // key, then draws the old text again. Slate did, up to 0.1.35.
    check(`S5 ${ed.name}: the fix is still there after typing`, fixed(), fixed() ? '' : JSON.stringify(text.slice(0, 80)));
  } catch (error) {
    check(`S5 ${ed.name}: reachable`, false, String(error).split('\n')[0]);
  }
}

// ---- S6 the settings page: a number header value, and a 0.1.27 backup
if (want('S6')) {
  console.log('\nS6 settings page:');
  await page.goto(`chrome-extension://${extId}/options/index.html`);
  await page.locator('text=Providers').first().waitFor({ timeout: 10000 });
  await page.waitForTimeout(600);
  const area = page.locator('.field', { hasText: 'Extra headers' }).locator('textarea').first();
  await page.locator('details').filter({ has: area }).first().evaluate((d) => (d.open = true)).catch(() => {});
  await area.fill('{"X-Org": 1}');
  await page.waitForTimeout(200);
  check('S6 a number header value is accepted', (await area.getAttribute('aria-invalid')) !== 'true');
  await page.locator('button', { hasText: 'Save' }).last().click();
  await page.waitForTimeout(800);
  const saved = await worker.evaluate(async () => (await chrome.storage.local.get('proofkey:settings'))['proofkey:settings'].connections[0].extraHeaders);
  check('S6 and saved as text', saved?.['X-Org'] === '1', JSON.stringify(saved));

  const base = settingsWith([]);
  const backup = {
    proofkey: 'proofkey-settings', formatVersion: 1, extensionVersion: '0.1.27', exportedAt: new Date().toISOString(), secretsIncluded: false,
    settings: {
      ...base,
      connections: [{ ...connection, id: 'old-a', extraHeaders: { 'X-Org': 7, 'X-Flag': true } }, { ...connection, id: 'old-b', label: 'Second' }],
      activeConnectionId: 'old-a',
      liveCheck: { ...base.liveCheck, connectionId: 'old-b' },
    },
  };
  await writeFile(`${WORK}backup-0.1.27.json`, JSON.stringify(backup, null, 2));
  await page.locator('input[type=file]').first().setInputFiles(`${WORK}backup-0.1.27.json`);
  await page.waitForTimeout(1500);
  check('S6 the backup loads and asks for Save', (await page.locator('text=Check it, then click Save').count()) > 0);
  await page.locator('button', { hasText: 'Save' }).last().click();
  await page.waitForTimeout(1200);
  const stored = await worker.evaluate(async () => (await chrome.storage.local.get('proofkey:settings'))['proofkey:settings']);
  const a = stored?.connections?.find((c) => c.id === 'old-a');
  check('S6 the 0.1.27 backup imports', !!a, JSON.stringify(stored?.connections?.map((c) => c.id)));
  check('S6 header numbers and booleans come in as text', a?.extraHeaders?.['X-Org'] === '7' && a?.extraHeaders?.['X-Flag'] === 'true', JSON.stringify(a?.extraHeaders));
  check('S6 the live-check provider is kept', stored?.liveCheck?.connectionId === 'old-b', String(stored?.liveCheck?.connectionId));
}

// ---- S7 auto-correct writes every spelling fix in a field, in a textarea and in a contenteditable
if (want('S7')) {
  console.log('\nS7 auto-correct, a textarea and a contenteditable:');
  const TEXT =
    'The weather was wonderfull and the view was beatiful. we had a picnic there, and definately a good time, but they was tired after the long hike. my freind bought some sandwhiches for everyone.';
  const MISSPELT = /wonderfull|beatiful|definately|freind|sandwhiches/i;
  const fields = [
    { kind: 'textarea', sel: '#ta', other: '#ce', marker: 'BYSTANDER-DIV-ALPHA' },
    { kind: 'contenteditable', sel: '#ce', other: '#ta', marker: 'BYSTANDER-AREA-BETA' },
  ];
  for (const f of fields) {
    const read = () => page.evaluate((sel) => { const n = document.querySelector(sel); return 'value' in n ? n.value : n.innerText; }, f.sel);
    await setSettings(settingsWith([LOCAL], { autoCorrect: true }));
    await page.waitForTimeout(1200);
    await page.goto(`${LOCAL}/autocorrect.html`);
    await page.waitForTimeout(1000);
    // Text the user left in the other field: it has to stay out of every request.
    await page.evaluate(([sel, marker]) => {
      const n = document.querySelector(sel);
      const text = `${marker} nothing to see in this other field here.`;
      if ('value' in n) n.value = text; else n.textContent = text;
    }, [f.other, f.marker]);
    const mark = sent.length;
    await page.click(f.sel);
    await page.keyboard.type(TEXT, { delay: 20 });
    // Done when the text has changed at least once, has stopped changing for a
    // while, and no request is still with the model: a reply can take longer
    // than any fixed quiet window.
    const until = Date.now() + 120000;
    let last = await read();
    let changedAt = 0;
    while (Date.now() < until) {
      await page.waitForTimeout(500);
      const now = await read();
      if (now !== last) { last = now; if (now !== TEXT) changedAt = Date.now(); }
      if (changedAt && Date.now() - changedAt > 6000 && sent.every((r) => r.done)) break;
    }
    const after = await read();
    console.log(`  ${f.kind} before: ${JSON.stringify(TEXT)}\n  ${f.kind} after:  ${JSON.stringify(after)}`);
    const name = `S7 ${f.kind}`;
    if (process.env.UAT_DEBUG) for (const r of sent.slice(mark)) console.log(`  >> ${r.body.slice(-400)}\n  << ${r.reply.slice(0, 1200)}`);
    check(`${name}: auto-correct wrote something`, changedAt > 0 && after !== TEXT);
    check(`${name}: every misspelled word is fixed`, !MISSPELT.test(after), (after.match(MISSPELT) ?? []).join(', '));
    const starts = after.split(/(?<=[.!?])\s+/).filter(Boolean).map((s) => s.trim()[0]);
    check(`${name}: every sentence starts upper case`, starts.length === 3 && starts.every((c) => c === c.toUpperCase() && c !== c.toLowerCase()), starts.join(''));
    check(`${name}: the grammar error is left alone`, /they was/i.test(after));
    let marks = 0;
    const underUntil = Date.now() + 20000;
    while (Date.now() < underUntil && !(marks = await underlines())) await page.waitForTimeout(500);
    check(`${name}: and still underlined`, marks > 0, `${marks} underline(s)`);
    await page.keyboard.press('Control+End');
    await page.keyboard.type(' ZZ', { delay: 20 });
    await page.waitForTimeout(400);
    const end = (await read()).trim();
    check(`${name}: text typed afterwards lands at the end`, end.endsWith('ZZ'), JSON.stringify(end.slice(-40)));
    const leaked = sent.slice(mark).filter((r) => r.body.includes(f.marker)).length;
    check(`${name}: nothing from the other field was sent`, leaked === 0, `${leaked} of ${sent.length - mark} request(s)`);
  }
  await setSettings(settingsWith([]));
  await page.waitForTimeout(800);
}

// ---- S8 Translate from the menu: page prose gets a panel, a field gets the text written
if (want('S8')) {
  console.log('\nS8 Translate from the menu:');
  await setSettings(settingsWith([]));
  await page.waitForTimeout(1500);
  await page.goto(`${LOCAL}/prose.html`);
  await page.waitForTimeout(1200);
  // Playwright cannot click the browser's context menu; this is the message the worker's
  // click handler sends (invokeInTab), sent from the worker so it takes the same route.
  const invokeTranslate = (language) =>
    worker.evaluate(async (lang) => {
      const tab = (await chrome.tabs.query({ active: true })).find((t) => t.url?.includes('/prose.html'));
      if (!tab?.id) return 'no tab';
      await chrome.tabs.sendMessage(tab.id, { type: 'proofkey:invoke', actionId: 'translate', targetLanguage: lang }, { frameId: 0 });
      return 'sent';
    }, language);
  const panel = () => page.evaluate(() => {
    const r = document.getElementById('proofkey-root')?.shadowRoot?.querySelector('.pk-result');
    if (!r || r.hidden) return null;
    return {
      title: r.querySelector('.pk-result__title')?.textContent?.trim() ?? '',
      body: r.querySelector('.pk-result__body')?.textContent?.trim() ?? '',
      copy: r.querySelector('.pk-result__copy')?.textContent?.trim() ?? null,
    };
  });
  const asks = (language) => new RegExp(`into(?:\\s|\\\\n)+${language}`);
  const chatRequests = (mark) => sent.slice(mark).filter((r) => r.url.endsWith('/chat/completions'));

  // Part A: text on the page, which cannot be written back
  const source = await page.locator('#p').innerText();
  await page.evaluate(() => {
    const range = document.createRange();
    range.selectNodeContents(document.getElementById('p'));
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  });
  let mark = sent.length;
  check('S8 the invoke reaches the tab', (await invokeTranslate('French')) === 'sent');
  let shown = null;
  for (const until = Date.now() + 90000; Date.now() < until && !(shown = await panel()); ) await page.waitForTimeout(250);
  console.log(`  panel: ${JSON.stringify(shown)}`);
  check('S8 the result panel opens, titled for French', shown?.title === 'Translate to French', shown?.title ?? '(no panel)');
  check('S8 the translation is not empty and differs from the source', !!shown?.body && shown.body !== source.trim(), shown?.body.slice(0, 60));
  check('S8 the panel has a Copy button', shown?.copy === 'Copy', String(shown?.copy));
  await page.waitForTimeout(1000);
  const reqA = chatRequests(mark);
  check('S8 exactly one request went out', reqA.length === 1, `${reqA.length} request(s)`);
  check('S8 and it asks for French', reqA.length === 1 && asks('French').test(reqA[0].body));
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  check('S8 Escape closes the panel', (await panel()) === null);
  check('S8 the paragraph on the page is unchanged', (await page.locator('#p').innerText()) === source);

  // Part B: a field, where the translation is written in place
  const fieldBefore = await page.locator('#ta').inputValue();
  await page.click('#ta');
  await page.keyboard.press('Control+KeyA');
  mark = sent.length;
  await invokeTranslate('German');
  let fieldAfter = fieldBefore;
  for (const until = Date.now() + 90000; Date.now() < until && fieldAfter === fieldBefore; ) {
    await page.waitForTimeout(250);
    fieldAfter = await page.locator('#ta').inputValue();
  }
  console.log(`  field: ${JSON.stringify(fieldBefore)} → ${JSON.stringify(fieldAfter)}`);
  check('S8 the field now holds a translation', fieldAfter !== fieldBefore && fieldAfter.trim() !== '');
  const reqB = chatRequests(mark);
  check('S8 the field request asks for German', reqB.length === 1 && asks('German').test(reqB[0].body), `${reqB.length} request(s)`);

  // Part C: the worker remembers the picks (it records them in the run, not in the menu click)
  const recents = await worker.evaluate(async () => (await chrome.storage.local.get('proofkey:recent-languages'))['proofkey:recent-languages']);
  check('S8 the picks are remembered, latest first', JSON.stringify(recents) === JSON.stringify(['German', 'French']), JSON.stringify(recents));
}

const ours = errors.filter((e) => /proofkey|chrome-extension/i.test(e));
check('no page errors from ProofKey', ours.length === 0, ours.join('; '));
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed} PASS / ${failed} FAIL`);
await context.close();
pageServer.close();
proxy.close();
process.exit(failed ? 1 : 0);
