/**
 * Integration test for the content script's rendering and apply paths.
 *
 *     node tools/render-test.mjs            # headless
 *     node tools/render-test.mjs --headed   # watch it run
 *     node tools/render-test.mjs --parts    # the same checks, a browser per part, side by side
 *     RENDER_ONLY=ux,result node tools/render-test.mjs
 *
 * Loads the real built `dist/content.js` against `tools/harness.html`, which
 * stubs the service worker with canned corrections. No provider or API key is
 * involved, so this exercises segmentation, diffing, offset mapping, underline
 * rendering and text replacement on their own.
 *
 * The alignment assertion is the point of the exercise: the mirror overlay for
 * `<input>` and `<textarea>` only lands underlines under the right glyphs if
 * every property affecting text layout is copied from the field. Comparing the
 * two computed styles catches a missed property immediately, where a screenshot
 * would need a human to notice a few pixels of drift.
 */

import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

/** Set by `startServer`: each run serves its own checkout on a port of its own. */
let BASE = '';
const SHOTS = fileURLToPath(new URL('../.test-shots/', import.meta.url));
const ROOT = fileURLToPath(new URL('..', import.meta.url));

const MIRRORED = [
  'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'letterSpacing', 'wordSpacing',
  'lineHeight', 'textTransform', 'textIndent', 'textAlign', 'direction',
  'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'boxSizing',
];

let failures = 0;

function check(name, ok, detail = '') {
  if (!ok) failures++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

/**
 * How many underlines are showing, whichever surface drew them: a mirror
 * overlay for `<input>` and `<textarea>`, CSS custom highlights for rich text.
 */
const underlineCount = (state) => (state.marks.length ? state.marks.length : state.highlightCounts);

/** Viewport rect of the first underline, from whichever surface holds it. */
async function firstUnderline(page, state) {
  if (state.marks.length) return state.marks[0].rect;
  return page.evaluate(() => {
    const highlight = ['proofkey-grammar', 'proofkey-spelling', 'proofkey-style']
      .map((name) => CSS.highlights.get(name))
      .find((set) => set && set.size);
    const range = highlight ? [...highlight][0] : null;
    if (!range) return null;
    const r = range.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height };
  });
}

/**
 * Works through a field the way a user does: click the first underline, press
 * Apply, repeat until none are left. Returns how many were there to start with,
 * how many actually went through, and the final probe.
 */
async function applyEachInTurn(page, probeArgs, limit = 8) {
  let rounds = 0;
  let state = await page.evaluate(probe, probeArgs);
  const started = underlineCount(state);

  // Why the loop ended, when it ended early. A run in Brave 153 on 2026-09-16
  // stopped at 2 of 4 once, and in none of the four Brave runs after it;
  // without the reason there was no telling a lost click from a missing underline.
  let stopped = '';
  while (underlineCount(state) > 0 && rounds < limit) {
    const rect = await firstUnderline(page, state);
    if (!rect) {
      stopped = 'no rect for the first underline';
      break;
    }
    await page.mouse.click(rect.x + rect.w / 2, rect.y + rect.h / 2);
    await page.waitForTimeout(200);

    const applyAt = await page.evaluate(() => {
      const shadow = document.getElementById('proofkey-root').shadowRoot;
      const card = shadow.querySelector('.pk-card');
      if (!card || card.hidden) return null;
      const button = shadow.querySelector('.pk-btn--primary').getBoundingClientRect();
      return { x: button.x + button.width / 2, y: button.y + button.height / 2 };
    });
    if (!applyAt) {
      stopped = `no card 200 ms after clicking the underline at ${Math.round(rect.x)},${Math.round(rect.y)}`;
      break;
    }

    await page.mouse.click(applyAt.x, applyAt.y);
    await page.waitForTimeout(300);
    rounds++;
    state = await page.evaluate(probe, probeArgs);
  }

  return { started, rounds, state, stopped };
}

/** What the suggestion card is showing, or null when it is closed. */
const cardProbe = () => {
  const shadow = document.getElementById('proofkey-root')?.shadowRoot;
  const card = shadow?.querySelector('.pk-card');
  if (!card || card.hidden) return null;
  const rect = card.getBoundingClientRect();
  return {
    before: shadow.querySelector('.pk-card__before')?.textContent,
    after: shadow.querySelector('.pk-card__after')?.textContent,
    rect: { x: rect.x, y: rect.y },
  };
};

/** Replaces a field's whole contents and leaves the caret at the end, as a paste does. */
const paste = ([id, text]) => {
  const field = document.getElementById(id);
  field.focus();
  if (field instanceof HTMLTextAreaElement || field instanceof HTMLInputElement) {
    field.value = text;
    field.setSelectionRange(text.length, text.length);
  } else {
    field.replaceChildren(document.createTextNode(text));
    const range = document.createRange();
    range.selectNodeContents(field);
    range.collapse(false);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  }
  field.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste' }));
};

/** Everything the page can tell us about what ProofKey drew. */
const probe = ([id, props]) => {
  {
    const shadow = document.getElementById('proofkey-root')?.shadowRoot;
    if (!shadow) return { error: 'no shadow root — content script did not mount' };

    const field = document.getElementById(id);
    const fieldRect = field.getBoundingClientRect();
    const overlay = shadow.querySelector('.pk-overlay');
    const content = shadow.querySelector('.pk-overlay__content');
    const badge = shadow.querySelector('.pk-badge');

    const marks = [...shadow.querySelectorAll('.pk-u')].map((mark) => {
      const rect = mark.getBoundingClientRect();
      return {
        text: mark.textContent,
        rect: { x: rect.x, y: rect.y, w: rect.width, h: rect.height },
      };
    });

    let styleDrift = [];
    if (content) {
      const a = getComputedStyle(field);
      const b = getComputedStyle(content);
      styleDrift = props.filter((property) => a[property] !== b[property])
        .map((property) => `${property}: field=${a[property]} overlay=${b[property]}`);
    }

    const highlightNames = ['proofkey-grammar', 'proofkey-spelling', 'proofkey-style'];
    const highlightCounts = typeof CSS !== 'undefined' && CSS.highlights
      ? highlightNames.map((n) => (CSS.highlights.get(n)?.size ?? 0)).reduce((a, b) => a + b, 0)
      : -1;

    const overlayRect = overlay?.getBoundingClientRect();

    // The width the text wraps at, in the field and in the mirror.
    const textWidth = (node, outer) => {
      const s = getComputedStyle(node);
      return outer - parseFloat(s.borderLeftWidth) - parseFloat(s.borderRightWidth)
        - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight);
    };
    const wrapWidths = content && field.tagName === 'TEXTAREA'
      ? {
          field: field.clientWidth - parseFloat(getComputedStyle(field).paddingLeft) - parseFloat(getComputedStyle(field).paddingRight),
          mirror: textWidth(content, content.getBoundingClientRect().width),
          scrollbar: field.offsetWidth - field.clientWidth
            - parseFloat(getComputedStyle(field).borderLeftWidth) - parseFloat(getComputedStyle(field).borderRightWidth),
        }
      : null;

    return {
      marks,
      styleDrift,
      highlightCounts,
      badge: badge && !badge.hidden
        ? { text: badge.textContent, rect: badge.getBoundingClientRect().toJSON() }
        : null,
      fieldRect: { x: fieldRect.x, y: fieldRect.y, w: fieldRect.width, h: fieldRect.height },
      overlayRect: overlayRect
        ? { x: overlayRect.x, y: overlayRect.y, w: overlayRect.width, h: overlayRect.height }
        : null,
      wrapWidths,
      fieldText: field.value ?? field.innerText,
      hasStrong: !!document.querySelector('#rich strong'),
    };
  }
};

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };

/**
 * Serves this checkout to the harness. It used to take port 8777 and reuse
 * whatever already answered there, so a server left up from another clone had
 * its `dist` tested under this one's name, green or red. A free port also lets
 * runs, and the parts of one run, go side by side.
 */
async function startServer() {
  await readFile(join(ROOT, 'dist/content.js')).catch(() => {
    console.error('No dist/content.js. Run `npm run build` first.');
    process.exit(1);
  });
  const server = createServer(async (request, response) => {
    const path = normalize(decodeURIComponent(new URL(request.url, 'http://localhost').pathname));
    const body = await readFile(join(ROOT, path)).catch(() => null);
    response.writeHead(body ? 200 : 404, { 'content-type': TYPES[extname(path)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
    response.end(body ?? 'Not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  BASE = `http://localhost:${server.address().port}/tools/harness.html`;
}

/** The parts of this file, and which of them share a browser under `--parts`: the longest groups first. */
const GROUPS = [
  ['toasts'], ['fields'], ['auto'], ['ux'], ['write'], ['page'], ['capitalise', 'autosplit', 'result'], ['apply-all', 'toast-placement', 'review-keys'],
];
/** Browsers at once: enough to fill four cores without starving a test that measures time. */
const SIDE_BY_SIDE = 5;
const PARTS = GROUPS.flat();

const wanted = (process.env['RENDER_ONLY'] ?? '').split(',').filter(Boolean);
const unknown = wanted.filter((name) => !PARTS.includes(name));
if (unknown.length > 0) {
  console.error(`RENDER_ONLY names no such part: ${unknown.join(', ')}. The parts: ${PARTS.join(', ')}.`);
  process.exit(2);
}
const part = (name) => wanted.length === 0 || wanted.includes(name);

/** Runs every group in a process of its own, and prints each one's output whole once it ends. */
async function runParts() {
  const queue = [...GROUPS];
  const results = [];
  const runGroup = (group) => new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url)], {
      env: { ...process.env, RENDER_ONLY: group.join(',') },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    child.on('close', (code) => {
      const passed = output.match(/^  PASS  /gm)?.length ?? 0;
      console.log(`\n== ${group.join(', ')} (${Math.round((Date.now() - started) / 1000)} s)${output}`);
      // A group that checked nothing is a failure whatever it exited with.
      resolve({ group, passed, ok: code === 0 && passed > 1 });
    });
  });
  await Promise.all(Array.from({ length: SIDE_BY_SIDE }, async () => {
    for (let group = queue.shift(); group; group = queue.shift()) results.push(await runGroup(group));
  }));
  const bad = results.filter((result) => !result.ok);
  const total = results.reduce((sum, result) => sum + result.passed, 0);
  console.log(bad.length === 0
    ? `\nrender: all ${total} checks pass in ${GROUPS.length} groups.`
    : `\nrender: FAILED in ${bad.map((result) => result.group.join(', ')).join('; ')} (${total} checks passed).`);
  process.exit(bad.length === 0 ? 0 : 1);
}

async function run() {
  await startServer();

  await mkdir(SHOTS, { recursive: true });
  // PROOFKEY_BROWSER renders in another Chromium build, e.g. Microsoft Edge.
  const executablePath = process.env['PROOFKEY_BROWSER'];
  const browser = await chromium.launch({
    headless: !process.argv.includes('--headed'),
    ...(executablePath ? { executablePath } : {}),
    // Playwright hides scrollbars when headless, and a scrollbar is what the
    // `scrolled` field is about: it narrows the text the mirror has to match.
    ignoreDefaultArgs: ['--hide-scrollbars'],
  });
  // Clipboard access so one case can paste for real. A synthetic ClipboardEvent
  // is not enough: Lexical ignores an untrusted one, and a test that cannot
  // paste quietly proves nothing about pasting.
  const context = await browser.newContext({ viewport: { width: 700, height: 820 } });
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const page = await context.newPage();

  const pageErrors = [];
  page.on('console', (message) => {
    if (message.type() === 'error') console.log(`    [page error] ${message.text()}`);
  });
  page.on('pageerror', (error) => {
    pageErrors.push(error.message);
    console.log(`    [page exception] ${error.message}`);
  });

  if (part('fields')) {
  for (const field of ['plain', 'odd', 'scrolled', 'single', 'chat', 'rich']) {
    console.log(`\n${field}:`);
    await page.goto(`${BASE}?field=${field}`, { waitUntil: 'load' });
    await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(600);

    const before = await page.evaluate(probe, [field, MIRRORED]);
    if (before.error) {
      check('content script mounted', false, before.error);
      continue;
    }

    const isOverlay = field !== 'rich';
    const drew = isOverlay ? before.marks.length > 0 : before.highlightCounts > 0;
    check('underlines drawn', drew, isOverlay
      ? `${before.marks.length} mark(s)`
      : `${before.highlightCounts} highlighted range(s)`);

    if (isOverlay) {
      check('overlay typography matches field', before.styleDrift.length === 0,
        before.styleDrift.join('; ') || 'all mirrored properties equal');

      const r = before.overlayRect;
      const f = before.fieldRect;
      const aligned = r && Math.abs(r.x - f.x) < 1 && Math.abs(r.y - f.y) < 1
        && Math.abs(r.w - f.w) < 1 && Math.abs(r.h - f.h) < 1;
      check('overlay box aligns with field', !!aligned,
        r ? `overlay ${r.x},${r.y} ${r.w}x${r.h} vs field ${f.x},${f.y} ${f.w}x${f.h}` : 'no overlay');

      // A field scrolled to the caret has lines above its box; the overlay
      // clips their marks, so only the sideways bound applies to it.
      const inside = before.marks.every((m) =>
        m.rect.x >= f.x - 2 && m.rect.x + m.rect.w <= f.x + f.w + 2 &&
        (field === 'scrolled' || (m.rect.y >= f.y - 2 && m.rect.y + m.rect.h <= f.y + f.h + 2)));
      check('every underline sits inside the field', inside);

      const w = before.wrapWidths;
      if (w) {
        check('the mirror wraps at the width the field wraps at', Math.abs(w.field - w.mirror) < 1,
          `field ${w.field.toFixed(1)} vs mirror ${w.mirror.toFixed(1)} (scrollbar ${w.scrollbar}px)`);
      }
      if (field === 'scrolled') {
        check('this field really has a scrollbar, or the check above proves nothing', (w?.scrollbar ?? 0) > 0, `${w?.scrollbar}px`);
      }
    }

    check('badge shown near field', !!before.badge, before.badge
      ? `"${before.badge.text}" at ${Math.round(before.badge.rect.x)},${Math.round(before.badge.rect.y)}`
      : 'missing');

    if (field === 'chat') {
      // The reported bug, stated as an assertion. A single unterminated
      // sentence is the caret's own sentence, so nothing was ever sent — and
      // the badge reported that silence as a clean result. The tick is only
      // honest once the settle pass has actually checked something.
      check('lone sentence is not reported clean without being checked',
        before.badge?.text !== '✓',
        `badge reads ${JSON.stringify(before.badge?.text ?? '(hidden)')}`);
    }

    await page.screenshot({ path: `${SHOTS}${field}.png` });

    // Open the card by clicking the first underline, then apply it.
    const targetRect = isOverlay
      ? before.marks[0]?.rect
      : await page.evaluate(() => {
          const h = CSS.highlights.get('proofkey-grammar') ?? CSS.highlights.get('proofkey-spelling');
          const range = h ? [...h][0] : null;
          if (!range) return null;
          const r = range.getBoundingClientRect();
          return { x: r.x, y: r.y, w: r.width, h: r.height };
        });

    if (!targetRect) {
      check('card opens on click', false, 'nothing to click');
      continue;
    }

    await page.mouse.click(targetRect.x + targetRect.w / 2, targetRect.y + targetRect.h / 2);
    await page.waitForTimeout(200);

    const card = await page.evaluate(() => {
      const shadow = document.getElementById('proofkey-root').shadowRoot;
      const node = shadow.querySelector('.pk-card');
      if (!node || node.hidden) return null;
      const apply = shadow.querySelector('.pk-btn--primary').getBoundingClientRect();
      return {
        before: shadow.querySelector('.pk-card__before')?.textContent,
        after: shadow.querySelector('.pk-card__after')?.textContent,
        category: shadow.querySelector('.pk-chip')?.textContent,
        apply: { x: apply.x + apply.width / 2, y: apply.y + apply.height / 2 },
      };
    });

    check('card opens on click', !!card, card ? `${card.category}: "${card.before}" -> "${card.after}"` : 'card stayed hidden');
    if (!card) continue;

    await page.screenshot({ path: `${SHOTS}${field}-card.png` });

    await page.mouse.click(card.apply.x, card.apply.y);
    await page.waitForTimeout(300);

    const after = await page.evaluate(probe, [field, MIRRORED]);
    const applied = after.fieldText.includes(card.after.trim());
    check('apply writes the correction', applied,
      applied ? `field now contains "${card.after.trim()}"` : `field text: ${JSON.stringify(after.fieldText.slice(0, 80))}`);

    // Applying one correction must not retire the others. The corrected
    // sentence hashes differently afterwards, and the apply path used to record
    // that new hash as clean — which threw away every remaining finding in the
    // same sentence and left a green tick over text that still had errors in it.
    const countOf = (probed) => (isOverlay ? probed.marks.length : probed.highlightCounts);
    if (countOf(before) > 1) {
      check('other suggestions survive an apply',
        countOf(after) === countOf(before) - 1,
        `${countOf(before)} before -> ${countOf(after)} after, badge reads ${JSON.stringify(after.badge?.text ?? '(hidden)')}`);
    }

    if (field === 'rich') {
      check('bold survives the edit', after.hasStrong);
    }
  }

  // Applying every suggestion one at a time, the way a user actually works
  // through a message. One apply is not enough to catch this: the bug retired
  // the *other* findings in the corrected sentence, so the failure only shows
  // from the second correction onwards. The tick at the end has to be earned by
  // arriving at the same text the model would have written in one pass.
  {
    console.log('\nchat — apply every suggestion in turn:');
    await page.goto(`${BASE}?field=chat`, { waitUntil: 'load' });
    await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(600);

    const expected = await page.evaluate(() =>
      window.__pkCorrect(document.getElementById('chat').value).replace(/^t/, 'T'),
    );

    const { started, rounds, state, stopped } = await applyEachInTurn(page, ['chat', MIRRORED]);

    check('every suggestion could be applied in turn', rounds === started,
      `${started} found, ${rounds} applied, ${state.marks.length} left${stopped ? `; ${stopped}` : ''}`);
    const counted = await page.evaluate(() => window.__pkSent.filter((type) => type === 'proofkey:applied').length);
    check('each one applied is counted for the rating question', counted === rounds, `${counted} counted, ${rounds} applied`);
    check('text matches a single-pass correction',
      state.fieldText.trim() === expected.trim(),
      `got ${JSON.stringify(state.fieldText.trim())}`);
    // Asserted as a conjunction on purpose. A bare `badge === '✓'` passes in the
    // broken state too — the tick was exactly what the bug produced — so on its
    // own it would be one more check that has never failed and proves nothing.
    check('tick appears only once the text is actually clean',
      state.badge?.text === '✓' && state.fieldText.trim() === expected.trim(),
      `badge reads ${JSON.stringify(state.badge?.text ?? '(hidden)')} over ${JSON.stringify(state.fieldText.trim())}`);

    await page.screenshot({ path: `${SHOTS}chat-applied.png` });
  }

  // Correcting a sentence must not blacklist it. Reported from x.com and
  // WhatsApp: work through a message suggestion by suggestion, then put the
  // original text back — paste it, undo, retype it — and the findings do not
  // come back. The badge sits on a green tick over text nobody corrected.
  //
  // Both fields are here because the two report sites differ in kind: x.com and
  // WhatsApp compose in a contenteditable, and a textarea is the simpler case
  // that proves the fault is in the session bookkeeping rather than in either
  // editor. The single-issue field is the one that reaches a full green tick —
  // with several findings only the first is lost, which is quieter and worse.
  for (const [field, seed] of [
    ['chat', null],
    ['rich', 'the meating is at noon and we all need to be there '],
  ]) {
    console.log(`\n${field} — the old text pasted back is checked again:`);
    await page.goto(`${BASE}?field=${field}`, { waitUntil: 'load' });
    await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(600);

    if (seed) {
      await page.evaluate(paste, [field, seed]);
      await page.waitForTimeout(1400);
    }

    const original = await page.evaluate(
      (id) => document.getElementById(id).value ?? document.getElementById(id).innerText,
      field,
    );

    const { started, rounds, state, stopped } = await applyEachInTurn(page, [field, MIRRORED]);
    check('field was corrected before the paste', started > 0 && rounds === started,
      `${started} found, ${rounds} applied, badge reads ${JSON.stringify(state.badge?.text ?? '(hidden)')}${stopped ? `; ${stopped}` : ''}`);

    await page.evaluate(paste, [field, original]);
    await page.waitForTimeout(1600);

    const after = await page.evaluate(probe, [field, MIRRORED]);
    check('the original text is underlined again', underlineCount(after) === started,
      `${started} before, ${underlineCount(after)} after the paste`);
    check('badge counts them instead of reporting clean',
      after.badge?.text === String(started),
      `badge reads ${JSON.stringify(after.badge?.text ?? '(hidden)')} over ${JSON.stringify(after.fieldText.trim().slice(0, 60))}`);

    await page.screenshot({ path: `${SHOTS}${field}-pasted-back.png` });
  }

  // The caret does not have to be at the end for a message to be finished. Click
  // back into the middle to fix a word, or paste and then click somewhere, and a
  // one-sentence message is the caret's sentence — skipped by the ordinary check
  // by design, and refused by the settle pass because the caret is not at the
  // end. Nothing was ever sent. The badge said so, greyly and honestly, forever.
  {
    console.log('\nchat — caret parked in the middle of the message:');
    await page.goto(`${BASE}?field=chat`, { waitUntil: 'load' });
    await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(600);

    await page.evaluate(() => {
      const field = document.getElementById('chat');
      field.focus();
      field.value = 'i has been writing this mesage and dont want to be late';
      field.setSelectionRange(12, 12); // mid-message, where a click would leave it
      field.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste' }));
    });
    await page.waitForTimeout(2500);

    const state = await page.evaluate(probe, ['chat', MIRRORED]);
    check('it is checked anyway once typing stops', state.marks.length > 0,
      `${state.marks.length} underline(s), badge reads ${JSON.stringify(state.badge?.text ?? '(hidden)')}`);
    check('and the badge reports the count, not "not checked yet"',
      state.badge?.text === String(state.marks.length),
      `badge reads ${JSON.stringify(state.badge?.text ?? '(hidden)')}`);

    await page.screenshot({ path: `${SHOTS}chat-caret-mid.png` });
  }

  // The same thing again on the real Lexical editor, driven the way a user
  // drives it: select all, Ctrl+V. Every other case in this file pastes by
  // assigning to the DOM, which fires `input` — and `input` was the only signal
  // the live layer had. Lexical fires none for a paste or an undo: it handles
  // the command itself and reconciles, leaving a DOM mutation and nothing else.
  // So the whole message could be swapped under a green tick with nothing
  // looking again, which is what X and WhatsApp reported.
  {
    console.log('\nlexical — text replaced by a real paste is checked again:');
    await page.goto(`${BASE}?field=lexical`, { waitUntil: 'load' });
    await page.waitForTimeout(500);
    await page.click('#lexical');
    await page.waitForTimeout(1800);

    const read = () => page.evaluate(() => window.__pkLexicalText());
    const original = await read();

    const { started, rounds, state, stopped } = await applyEachInTurn(page, ['lexical', MIRRORED], 12);
    check('the editor was corrected before the paste', started > 0 && rounds === started,
      `${started} found, ${rounds} applied, badge reads ${JSON.stringify(state.badge?.text ?? '(hidden)')}${stopped ? `; ${stopped}` : ''}`);
    check('and reads clean afterwards', state.badge?.text === '✓',
      `badge reads ${JSON.stringify(state.badge?.text ?? '(hidden)')}`);

    await page.evaluate((text) => navigator.clipboard.writeText(text), original);
    await page.click('#lexical');
    await page.keyboard.press('Control+A');
    await page.keyboard.press('Control+V');
    await page.waitForTimeout(2000);

    // Asserted separately and first. A paste that silently fails to land leaves
    // the field genuinely clean, and every check after this one would pass for
    // the wrong reason — which is exactly how this bug was nearly missed.
    const restored = await read();
    check('the paste actually landed', restored.trim() === original.trim(),
      restored.trim() === original.trim()
        ? 'field holds the uncorrected text again'
        : `field reads ${JSON.stringify(restored.slice(0, 60))}`);

    const after = await page.evaluate(probe, ['lexical', MIRRORED]);
    check('the pasted text is underlined again', after.highlightCounts === started,
      `${started} before, ${after.highlightCounts} after`);
    check('badge counts them instead of holding its old tick',
      after.badge?.text === String(started),
      `badge reads ${JSON.stringify(after.badge?.text ?? '(hidden)')}`);

    await page.screenshot({ path: `${SHOTS}lexical-pasted-back.png` });
  }

  // An open card describes text that can move out from under it — a paste, an
  // undo, one more keystroke. Its offsets were captured when it opened, and the
  // write path indexes the field by exactly those offsets, so an Apply pressed
  // afterwards lands the replacement over whatever now sits at them.
  //
  // Two defences, tested separately because either alone leaves the other case
  // open: the card closes when the text it describes goes, and the write itself
  // refuses when the text under the offsets is not what was offered.
  {
    const REPLACED = 'The meeting is at noon and we all need to be there. ';

    /** Loads the chat field and opens the card on its first underline. */
    async function openFirstCard() {
      await page.goto(`${BASE}?field=chat`, { waitUntil: 'load' });
      await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(600);
      const state = await page.evaluate(probe, ['chat', MIRRORED]);
      const rect = state.marks[0]?.rect;
      if (!rect) return null;
      await page.mouse.click(rect.x + rect.w / 2, rect.y + rect.h / 2);
      await page.waitForTimeout(200);
      return page.evaluate(cardProbe);
    }

    console.log('\nchat — a card left open while the text changes underneath it:');
    let opened = await openFirstCard();
    check('a card is open to begin with', !!opened,
      opened ? `"${opened.before}" -> "${opened.after}"` : 'card stayed hidden');

    await page.evaluate(paste, ['chat', REPLACED]);
    await page.waitForTimeout(1600);

    const lingering = await page.evaluate(cardProbe);
    check('the card closes once the text it described is gone', lingering === null,
      lingering ? `still offering "${lingering.before}" -> "${lingering.after}"` : 'closed');

    console.log('\nchat — Apply pressed before the card could close:');
    opened = await openFirstCard();
    check('a card is open to begin with', !!opened,
      opened ? `"${opened.before}" -> "${opened.after}"` : 'card stayed hidden');

    // Paste and press Apply inside one task, so the debounce that closes the
    // card has not run: it is still open and still describes the old text. This
    // is the race a user hits by pasting and clicking straight away, and
    // nothing about the test's timing decides the outcome.
    await page.evaluate((text) => {
      const field = document.getElementById('chat');
      field.focus();
      field.value = text;
      field.setSelectionRange(text.length, text.length);
      field.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste' }));

      const shadow = document.getElementById('proofkey-root').shadowRoot;
      shadow.querySelector('.pk-btn--primary').click();
    }, REPLACED);
    await page.waitForTimeout(700);

    const afterApply = await page.evaluate(probe, ['chat', MIRRORED]);
    check('an Apply against text that has moved is refused',
      afterApply.fieldText === REPLACED,
      `field reads ${JSON.stringify(afterApply.fieldText)}`);
  }

  // The other half of that rule. A suggestion can survive an edit and still
  // move — inserting a sentence ahead of it shifts every offset after it — and
  // a card left pinned where the word used to be points at the wrong one.
  {
    console.log('\nplain — a card follows the word it describes:');
    await page.goto(`${BASE}?field=plain`, { waitUntil: 'load' });
    await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(600);

    const before = await page.evaluate(probe, ['plain', MIRRORED]);
    // Deliberately a word in a later sentence, so inserting ahead of it moves it
    // without touching the sentence it lives in — its cache entry has to survive
    // for this to be testing re-anchoring rather than a re-check.
    const word = before.marks.find((mark) => mark.text === 'projet') ?? before.marks.at(-1);
    check('a later sentence has an underline to open', !!word,
      word ? `"${word.text}"` : `marks: ${before.marks.map((m) => m.text).join(', ')}`);

    if (word) {
      await page.mouse.click(word.rect.x + word.rect.w / 2, word.rect.y + word.rect.h / 2);
      await page.waitForTimeout(200);
      const opened = await page.evaluate(cardProbe);
      check('card opens on it', !!opened,
        opened ? `"${opened.before}" -> "${opened.after}"` : 'card stayed hidden');

      await page.evaluate(() => {
        const field = document.getElementById('plain');
        field.focus();
        field.value = `Adding a whole new sentence in front of it here. ${field.value}`;
        field.setSelectionRange(0, 0);
        field.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
      });
      await page.waitForTimeout(1600);

      const after = await page.evaluate(probe, ['plain', MIRRORED]);
      const moved = after.marks.find((mark) => mark.text === opened?.before);
      const card = await page.evaluate(cardProbe);

      check('the card stays open on the same word', !!card && card.before === opened?.before,
        card ? `"${card.before}" -> "${card.after}"` : 'card closed');
      // GAP is 8px below the word, and this field sits high enough on the page
      // that the card never flips above it.
      check('and re-anchors to where that word moved to',
        !!(moved && card) && Math.abs(card.rect.y - (moved.rect.y + moved.rect.h + 8)) < 2,
        moved && card
          ? `card top ${Math.round(card.rect.y)}, word bottom ${Math.round(moved.rect.y + moved.rect.h)}`
          : 'word or card missing');
    }

    // Adding an internal space before a misspelled word must re-check under a
    // distinct cache key rather than reusing stale offsets.
    {
      console.log('\nchat — internal whitespace change re-checks and keeps Apply aligned:');
      await page.goto(`${BASE}?field=chat`, { waitUntil: 'load' });
      await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
      await page.evaluate(paste, ['chat', 'I saw teh cat.']);
      await page.waitForTimeout(900);
      const first = await page.evaluate(probe, ['chat', MIRRORED]);
      check('initial misspelling is underlined', first.marks.length === 1 && first.marks[0].text === 'teh', JSON.stringify(first.marks));

      await page.evaluate(() => {
        window.__pkSent.length = 0;
        const field = document.getElementById('chat');
        field.focus();
        field.value = 'I saw  teh cat.';
        field.setSelectionRange(field.value.length, field.value.length);
        field.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
      });
      await page.waitForTimeout(900);

      const rechecked = await page.evaluate(() => ({
        checks: window.__pkSent.filter((t) => t === 'proofkey:check').length,
      }));
      const second = await page.evaluate(probe, ['chat', MIRRORED]);
      check('adding a second space sends a re-check', rechecked.checks >= 1, JSON.stringify(rechecked));
      check('and underlines teh at its new offset', second.marks.length === 1 && second.marks[0].text === 'teh', JSON.stringify(second.marks));

      if (second.marks.length === 1) {
        const r = second.marks[0].rect;
        await page.mouse.click(r.x + r.w / 2, r.y + r.h / 2);
        await page.waitForTimeout(200);
        await page.locator('#proofkey-root .pk-btn--primary').click();
        await page.waitForTimeout(300);
        const applied = await page.evaluate(probe, ['chat', MIRRORED]);
        check('Apply produces "I saw  the cat." without corruption', applied.fieldText === 'I saw  the cat.', JSON.stringify(applied.fieldText));
      }
    }

    // Zero-width insertion suggestion must refuse to apply if text shifted before Apply runs.
    {
      console.log('\nchat — zero-width insertion refuses when surrounding text shifts:');
      await page.goto(`${BASE}?field=chat`, { waitUntil: 'load' });
      await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
      await page.evaluate(() => {
        const origSend = window.chrome.runtime.sendMessage;
        window.chrome.runtime.sendMessage = async (message) => {
          if (message.type === 'proofkey:check') {
            window.__pkSent.push(message.type);
            return {
              ok: true,
              value: { corrections: message.sentences.map((s) => s.replace('I talked to about', 'I talked to Ana about')) },
            };
          }
          return origSend(message);
        };
      });
      await page.evaluate(paste, ['chat', 'I talked to about the plan.']);
      await page.waitForTimeout(900);
      const state = await page.evaluate(probe, ['chat', MIRRORED]);
      const rect = state.marks[0]?.rect;
      check('insertion suggestion is underlined', !!rect, JSON.stringify(state.marks));
      if (rect) {
        await page.mouse.click(rect.x + rect.w / 2, rect.y + rect.h / 2);
        await page.waitForTimeout(200);
        await page.evaluate(() => {
          const field = document.getElementById('chat');
          field.focus();
          field.value = 'Today I talked to about the plan.';
          field.setSelectionRange(field.value.length, field.value.length);
          field.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste' }));
          document.getElementById('proofkey-root').shadowRoot.querySelector('.pk-btn--primary').click();
        });
        await page.waitForTimeout(500);
        const after = await page.evaluate(probe, ['chat', MIRRORED]);
        check('shifted insertion refuses to apply and leaves text uncorrupted',
          after.fieldText === 'Today I talked to about the plan.',
          JSON.stringify(after.fieldText));
      }
    }
  }

  }

  if (part('write')) {
  // The Ctrl+Shift+K path: one rewrite of the whole field. Distinct from
  // applying a single card, and the path that scrambled a WhatsApp message.
  for (const field of ['lexical', 'rerender', 'rich']) {
    console.log(`\n${field} — whole-field invoke:`);
    await page.goto(`${BASE}?field=${field}`, { waitUntil: 'load' });
    await page.waitForTimeout(400);

    const read = (id) =>
      id === 'lexical' && window.__pkLexicalText
        ? window.__pkLexicalText()
        : document.getElementById(id).textContent;

    const readField = (id) =>
      page.evaluate(
        (i) =>
          i === 'lexical' && window.__pkLexicalText
            ? window.__pkLexicalText()
            : document.getElementById(i).textContent,
        id,
      );

    const before = await readField(field);
    const expected = await page.evaluate(
      (id) => {
        const readField = (i) =>
          i === 'lexical' && window.__pkLexicalText
            ? window.__pkLexicalText()
            : document.getElementById(i).textContent;
        return window.__pkCorrect(readField(id));
      },
      field,
    );

    await page.evaluate(() => window.__pkInvoke('fix-grammar'));
    await page.waitForTimeout(700);

    const actual = await page.evaluate(
      (id) =>
        id === 'lexical' && window.__pkLexicalText
          ? window.__pkLexicalText()
          : document.getElementById(id).textContent,
      field,
    );

    const ok = actual.replace(/\s+/g, ' ').trim() === expected.replace(/\s+/g, ' ').trim();
    check('whole-field rewrite lands intact', ok);
    if (!ok) {
      // Show where it diverges, not the start — corruption is usually well in.
      const e = expected.replace(/\s+/g, ' ').trim();
      const a = actual.replace(/\s+/g, ' ').trim();
      let i = 0;
      while (i < e.length && i < a.length && e[i] === a[i]) i++;
      const from = Math.max(0, i - 30);
      console.log(`      diverges at char ${i}`);
      console.log(`      expected: …${JSON.stringify(e.slice(from, i + 70))}`);
      console.log(`      actual:   …${JSON.stringify(a.slice(from, i + 70))}`);
    }
    if (field === 'rich') {
      check('bold survives whole-field rewrite', await page.evaluate(() => !!document.querySelector('#rich strong')));
    }

    await page.screenshot({ path: `${SHOTS}${field}-invoke.png` });

    // One shortcut, one undo. Each `execCommand` is its own undo transaction, so
    // a rewrite issued as one command per changed word took a press of Ctrl+Z
    // per word to take back — three here, five on a field that fell through to
    // the atomic replacement partway. Counting presses is the only way to see
    // it: the text after N presses is correct either way, so every assertion
    // above passed throughout.
    //
    // `rerender` is excluded rather than skipped quietly: it rebuilds its text
    // nodes on every input event, which destroys the browser's undo stack
    // outright. No number of presses restores it, before or after this fix, and
    // there is nothing the extension can preserve once the page has done that.
    if (field !== 'rerender') {
      const normalize = (text) => text.replace(/\s+/g, ' ').replace(/\u00a0/g, ' ').trim();
      await page.keyboard.press('Control+z');
      await page.waitForTimeout(300);
      const undone = await readField(field);
      check(
        'one Ctrl+Z restores the original',
        normalize(undone) === normalize(before),
        normalize(undone) === normalize(before) ? '' : `got ${JSON.stringify(normalize(undone).slice(0, 60))}`,
      );
    }
  }

  // Found 2026-12-28 on slatejs.org, the engine under Discord's message box:
  // the correction showed, the toast said "Applied", and the next key brought
  // the old text back, because Slate's model had never heard of the edit. The
  // page alone cannot show this, so the model is read, and a key is typed.
  {
    console.log('\nslate-like — the write reaches the editor\'s model:');
    const cases = [
      ['a whole-field rewrite', ['Their is alot to say. The meating is on thursday.'],
        ['There is a lot to say. The meeting is on Thursday.'], 'invoke'],
      ['a rewrite over two paragraphs', ['Their is alot to say.', 'The meating is on thursday.'],
        ['There is a lot to say.', 'The meeting is on Thursday.'], 'invoke'],
      ['one card applied', ['The meating is at noon, then lunch.'],
        ['The meeting is at noon, then lunch.'], 'card'],
      ['a word taken out', ['Send it to the the team before noon.'],
        ['Send it to the team before noon.'], 'reply'],
      ['a line break added to the last paragraph', ['Kept as it is.', 'One thing. Another thing.'],
        ['Kept as it is.', 'One thing.', 'Another thing.'], 'reply'],
      ['a line broken inside one paragraph', ['One is teh first.\nTwo is teh second.'],
        ['One is the first.\nTwo is the second.'], 'invoke'],
    ];
    for (const [name, lines, want, how] of cases) {
      await page.goto(`${BASE}?field=slate`, { waitUntil: 'load' });
      await page.evaluate((next) => window.__pkSlateSet(next), lines);
      await page.click('#slate');
      await page.keyboard.press('Control+End');
      if (how === 'card') {
        await page.keyboard.type(' ');
        await page.waitForTimeout(900);
        await page.keyboard.press('F8');
        await page.waitForTimeout(300);
        await page.keyboard.press('Control+Enter');
      } else {
        await page.waitForTimeout(200);
        if (how === 'reply') await page.evaluate((text) => { window.__pkRunReply = { text }; }, want.join('\n'));
        await page.evaluate(() => window.__pkInvoke('fix-grammar'));
      }
      await page.waitForTimeout(700);
      const model = await page.evaluate(() => window.__pkSlateLines());
      const trimmed = model.map((line) => line.trimEnd());
      check(`${name} is in the model`, JSON.stringify(trimmed) === JSON.stringify(want), JSON.stringify(model));
      if (lines[0] === want[0]) {
        // Written whole, the untouched paragraph would lose its bold.
        const touched = await page.evaluate(() => window.__pkSlateTouched);
        check(`${name} leaves the paragraph before it alone`, touched > 0, `first line written: ${touched}`);
      }
      await page.keyboard.press('Control+End');
      await page.keyboard.type('ZZ');
      const typed = await page.evaluate(() => [...document.querySelectorAll('#slate p')].map((p) => p.textContent.replace(/\u00a0/g, ' ')));
      check(`${name} survives the next key typed`,
        JSON.stringify(typed.map((line) => line.replace(/ ?ZZ$/, ''))) === JSON.stringify(want) && typed.at(-1).endsWith('ZZ'), JSON.stringify(typed));
    }
  }

  {
    console.log('\nslate-like — an editor that does not take the offer keeps its text:');
    const TEXT = 'The meating is at noon. Their is alot.';
    for (const how of ['invoke', 'card', 'all']) {
      await page.goto(`${BASE}?field=slate`, { waitUntil: 'load' });
      await page.evaluate((text) => { window.__pkSlateDeaf = true; window.__pkSlateSet([text]); }, TEXT);
      await page.click('#slate');
      await page.keyboard.press('Control+End');
      await page.waitForTimeout(900);
      if (how === 'card') {
        await page.keyboard.press('F8');
        await page.waitForTimeout(300);
        await page.keyboard.press('Control+Enter');
      } else if (how === 'all') {
        await page.keyboard.press('F8');
        await page.waitForTimeout(300);
        await page.getByRole('button', { name: /^Apply all/ }).click();
      } else await page.evaluate(() => window.__pkInvoke('fix-grammar'));
      await page.waitForTimeout(700);
      const now = await page.evaluate(() => ({
        model: window.__pkSlateLines(),
        shown: document.getElementById('slate').textContent,
        selected: String(getSelection()),
        toast: [...(document.getElementById('proofkey-root')?.shadowRoot?.querySelectorAll('.pk-toast') ?? [])].map((t) => t.textContent).join(' | '),
      }));
      check(`${how}: the text is left as it was`, now.shown === TEXT && JSON.stringify(now.model) === JSON.stringify([TEXT]), JSON.stringify(now));
      check(`${how}: nothing stays selected for the next key to wipe`, now.selected === '', JSON.stringify(now.selected));
      check(`${how}: and nothing says it was applied`, !/Applied/.test(now.toast), JSON.stringify(now.toast));
      // The card has closed by then: without a word, nothing at all seemed to happen.
      check(`${how}: the user is told it was not written`,
        (how === 'invoke' ? /would not accept/ : /could not be written.*left as it was/).test(now.toast), JSON.stringify(now.toast));
    }

    console.log('\na card in an editor that writes something else — the user is told to look:');
    await page.goto(`${BASE}?field=settle`, { waitUntil: 'load' });
    await page.click('#settle');
    await page.keyboard.press('Control+End');
    await page.keyboard.type(' ');
    await page.waitForTimeout(900);
    await page.evaluate(() => {
      const own = document.execCommand.bind(document);
      document.execCommand = (command, ui, value) => {
        if (command !== 'insertText') return own(command, ui, value);
        document.getElementById('settle').append('stray ');
        return true;
      };
    });
    await page.keyboard.press('F8');
    await page.waitForTimeout(300);
    await page.keyboard.press('Control+Enter');
    await page.waitForTimeout(700);
    const odd = await page.evaluate(() => [...(document.getElementById('proofkey-root')?.shadowRoot?.querySelectorAll('.pk-toast') ?? [])].map((t) => t.textContent).join(' | '));
    check('a card write that went wrong says to look the text over', /[Ll]ook it over/.test(odd), JSON.stringify(odd));

    console.log('\nslate-like — a caption inside a void block is a field of its own:');
    await page.goto(`${BASE}?field=slate`, { waitUntil: 'load' });
    await page.evaluate(() => { window.__pkSlateSet(['Untouched paragraph.']); window.__pkSlateCaption('The meating is at noon.'); });
    await page.waitForTimeout(300);
    await page.evaluate(() => window.__pkInvoke('fix-grammar'));
    await page.waitForTimeout(700);
    const caption = await page.evaluate(() => ({ caption: document.getElementById('slatecaption')?.textContent, model: window.__pkSlateLines() }));
    check('the caption is corrected and the editor\'s own text is not touched',
      caption.caption === 'The meeting is at noon.' && JSON.stringify(caption.model) === '["Untouched paragraph."]', JSON.stringify(caption));
  }

  // A rewrite the editor takes but writes differently must not be written again.
  // On playground.lexical.dev on 2026-09-16 a model ended every line with two
  // spaces; Lexical took the atomic insert and dropped them, the exact comparison
  // failed, and the paste fallback then pasted the whole document on top — the
  // field held it twice, under a toast saying the editor would not accept it.
  {
    console.log('\nlexical — a rewrite with trailing spaces on every line lands once:');
    const TEXT = 'The meating is on thursday.\n\nWe should of finish the projet by then.\n\nPlease bring you notes.';
    await page.goto(`${BASE}?field=lexical`, { waitUntil: 'load' });
    await page.waitForTimeout(500);
    await page.evaluate((text) => navigator.clipboard.writeText(text), TEXT);
    await page.click('#lexical');
    await page.keyboard.press('Control+A');
    await page.keyboard.press('Control+V');
    await page.waitForTimeout(1500);

    const read = () => page.evaluate(() => window.__pkLexicalText());
    const normalize = (text) => text.replace(/\s+/g, ' ').replace(/\u00a0/g, ' ').trim();
    const before = await read();
    check('the three paragraphs are in the editor', normalize(before) === normalize(TEXT),
      JSON.stringify(normalize(before).slice(0, 80)));
    const expected = await page.evaluate((text) => window.__pkCorrect(text), before);

    await page.evaluate(() => { window.__pkTrailingSpaces = true; });
    await page.evaluate(() => window.__pkInvoke('fix-grammar'));
    await page.waitForTimeout(1500);
    await page.evaluate(() => { window.__pkTrailingSpaces = false; });

    const after = await read();
    const copies = after.split('meeting is on').length - 1;
    check('the rewrite is in the field once, not twice', copies === 1, `${copies} copies: ${JSON.stringify(normalize(after).slice(0, 120))}`);
    check('and it is the rewrite', normalize(after) === normalize(expected), JSON.stringify(normalize(after).slice(0, 120)));
    const toastText = await page.evaluate(() =>
      [...(document.getElementById('proofkey-root')?.shadowRoot?.querySelectorAll('.pk-toast') ?? [])].map((t) => t.textContent).join(' | '));
    // Until 2026-09-23 Lexical took this insert and moved the line breaks, so the
    // write came out wrong with the words right and the toast asked the user to
    // look it over. The multi-line insert now goes in as `insertReplacementText`,
    // which Lexical builds line breaks from, so the rewrite lands exactly and says
    // so — with the paragraphs where they were, not merely the same words. The
    // stub stands in for the worker, which in the product takes those spaces off
    // first (`dropAddedTrailingSpaces`); here they arrive, so the field has to
    // hold exactly what the content script was handed.
    const handed = expected.replace(/\n/g, '  \n');
    check('and it is exactly what was handed over, line breaks included', after === handed, JSON.stringify(after.slice(0, 120)));
    check('and the toast says it was applied', /Applied/.test(toastText), JSON.stringify(toastText));
  }

  // Reported 2026-09-23 on WhatsApp Web: correcting a message of several lines
  // wrecked it. WhatsApp breaks lines with Shift+Enter, which Lexical keeps as
  // <br> inside one paragraph, and a message that ends on Shift+Enter gets a
  // second, placeholder <br>. Two faults stacked: the second surgical edit also
  // wrote the first edit's text onto that empty last line, and the fallback
  // then inserted the whole rewrite with `insertText`, which drops every line
  // break in Lexical — three lines came back as one run-on line.
  {
    console.log('\nlexical — lines typed with Shift+Enter survive a whole-field rewrite:');
    for (const trailing of [false, true]) {
      await page.goto(`${BASE}?field=lexical`, { waitUntil: 'load' });
      await page.waitForTimeout(500);
      await page.click('#lexical');
      await page.keyboard.press('Control+A');
      await page.keyboard.press('Delete');
      const LINES = ['Their is a problem here.', 'The projet needs alot of work.', 'Please dont be late.'];
      for (let i = 0; i < LINES.length; i++) {
        if (i) await page.keyboard.press('Shift+Enter');
        await page.keyboard.type(LINES[i]);
      }
      if (trailing) await page.keyboard.press('Shift+Enter');
      await page.waitForTimeout(300);

      const read = () => page.evaluate(() => window.__pkLexicalText());
      const before = await read();
      const expected = await page.evaluate((text) => window.__pkCorrect(text), before);
      await page.evaluate(() => window.__pkInvoke('fix-grammar'));
      await page.waitForTimeout(1500);
      const after = await read();
      const label = trailing ? 'ending on Shift+Enter' : 'no break at the end';
      check(`${label}: the field is exactly the rewrite`, after === expected, JSON.stringify(after));
      const inside = await page.evaluate(() =>
        [...document.querySelectorAll('#lexical span')].some((span) => span.textContent.includes('\n')));
      check(`${label}: the line breaks are Lexical's own, not newlines inside a text node`, !inside);
    }
  }

  // The same message, with only part of it selected. A rewrite of a range
  // that the surgical path gives up on went to a write of that range alone,
  // and on Lexical that lost both things the whole-field write is there for:
  // the line breaks `insertText` drops, and the repair of an edit Lexical put
  // on the empty last line, which was left there with the edit undone.
  {
    console.log('\nlexical — a rewrite of part of a Shift+Enter message:');
    const typeLines = async (lines) => {
      await page.goto(`${BASE}?field=lexical`, { waitUntil: 'load' });
      await page.waitForTimeout(500);
      await page.click('#lexical');
      await page.keyboard.press('Control+A');
      await page.keyboard.press('Delete');
      for (let i = 0; i < lines.length; i++) {
        if (i) await page.keyboard.press('Shift+Enter');
        await page.keyboard.type(lines[i]);
      }
      await page.waitForTimeout(300);
    };
    // Selects from the start of the field to the end of the line `last` names,
    // as dragging over those lines would, and runs the action with `reply`.
    // With `newLine`, the user goes on typing while the request is out: caret
    // to the end, Shift+Enter, and the reply arrives before Lexical has
    // settled that line break, so its caret on the new empty line is where an
    // edit can land.
    const rewriteThrough = async (last, reply, newLine = false) => {
      await page.evaluate(async ({ last, reply, newLine }) => {
        const field = document.getElementById('lexical');
        const texts = [...field.querySelectorAll('span')].map((span) => span.firstChild).filter(Boolean);
        const end = texts.find((text) => text.data === last);
        getSelection().setBaseAndExtent(texts[0], 0, end, end.data.length);
        await new Promise((resolve) => setTimeout(resolve, 100));
        window.__pkTexts.length = 0;
        window.__pkRunReply = { text: reply };
        window.__pkRunBefore = newLine ? () => new Promise((resolve) => { window.__pkReplyNow = resolve; }) : null;
        window.__pkInvoke('fix-grammar');
      }, { last, reply, newLine });
      if (newLine) {
        await page.waitForTimeout(200);
        await page.evaluate(() => {
          const texts = [...document.querySelectorAll('#lexical span')].map((span) => span.firstChild).filter(Boolean);
          getSelection().collapse(texts.at(-1), texts.at(-1).data.length);
        });
        await page.waitForTimeout(100);
        await page.keyboard.press('Shift+Enter');
        await page.evaluate(() => window.__pkReplyNow());
      }
      await page.waitForTimeout(1500);
      return page.evaluate(() => {
        window.__pkRunReply = null;
        window.__pkRunBefore = null;
        return {
          sent: window.__pkTexts[0],
          text: window.__pkLexicalText(),
          inside: [...document.querySelectorAll('#lexical span')].some((span) => span.textContent.includes('\n')),
        };
      });
    };

    // Two lines rewritten while the user starts a third: Lexical wrote one of
    // the two edits onto the new empty line, which is the case.
    await typeLines(['i has a apple', 'it are red']);
    const two = await rewriteThrough('it are red', 'i have a apple\nit is red', true);
    check('a Shift+Enter message: the target is the two lines, not the field',
      two.sent === 'i has a apple\nit are red', JSON.stringify(two.sent));
    check('a Shift+Enter message: rewriting two of its lines lands exactly',
      two.text === 'i have a apple\nit is red\n', JSON.stringify(two.text));

    // One line of two rewritten as two lines: the line break is in the reply
    // and nowhere in the field.
    await typeLines(['I has a apple and it are red. We goes home now.', 'Last line here.']);
    const split = await rewriteThrough('I has a apple and it are red. We goes home now.',
      'I have an apple and it is red.\nWe go home now.');
    check('a partial rewrite that adds a line break: the target is the first line',
      split.sent === 'I has a apple and it are red. We goes home now.', JSON.stringify(split.sent));
    check('a partial rewrite that adds a line break keeps it',
      split.text === 'I have an apple and it is red.\nWe go home now.\nLast line here.', JSON.stringify(split.text));
    check('and the line breaks are Lexical\'s own, not newlines inside a text node', !split.inside);
  }

  // The reported case, on the real Lexical instance: a short plain message with
  // a few word-level fixes, which is what a WhatsApp message is.
  //
  // The seeded Lexical text above does not cover this. It has more corrections
  // than the surgical path will attempt, so it goes straight to the atomic
  // replacement and costs one press either way — the bug was invisible there.
  // This message takes the surgical path, and took three presses before those
  // edits were collapsed into one.
  {
    console.log('\nlexical — a short message undoes in one press:');
    const TEXT = 'we should of finish the projet on thursday';

    await page.goto(`${BASE}?field=lexical`, { waitUntil: 'load' });
    await page.waitForTimeout(500);

    // A real paste: Lexical ignores an untrusted synthetic ClipboardEvent.
    await page.evaluate((text) => navigator.clipboard.writeText(text), TEXT);
    await page.click('#lexical');
    await page.keyboard.press('Control+A');
    await page.keyboard.press('Control+V');
    await page.waitForTimeout(1500);

    const read = () => page.evaluate(() => window.__pkLexicalText());
    const normalize = (text) => text.replace(/\s+/g, ' ').replace(/\u00a0/g, ' ').trim();
    const before = await read();

    // Asserted first: a paste that did not land leaves the seeded text in place,
    // and everything below would then measure the wrong field.
    check('the message is in the editor', normalize(before) === TEXT,
      normalize(before) === TEXT ? '' : `field reads ${JSON.stringify(normalize(before).slice(0, 60))}`);

    await page.evaluate(() => window.__pkInvoke('fix-grammar'));
    await page.waitForTimeout(1000);

    const rewritten = await read();
    check('it is rewritten', normalize(rewritten) !== normalize(before),
      JSON.stringify(normalize(rewritten)));

    await page.keyboard.press('Control+z');
    await page.waitForTimeout(300);
    const undone = await read();
    check('one Ctrl+Z restores the original', normalize(undone) === normalize(before),
      normalize(undone) === normalize(before) ? '' : `got ${JSON.stringify(normalize(undone))}`);
  }

  // The per-action shortcut. Everything above drives the rewrite by handing the
  // content script a message; this presses the key, which is the half that can
  // fail on its own — a chord that is stored but never matched is invisible,
  // because a shortcut that does nothing looks exactly like a broken action.
  {
    console.log('\nper-action shortcut:');
    await page.goto(`${BASE}?field=plain`, { waitUntil: 'load' });
    await page.waitForTimeout(400);

    const readPlain = () => page.evaluate(() => document.getElementById('plain').value);
    const original = await readPlain();
    const expected = await page.evaluate((text) => window.__pkCorrect(text), original);

    await page.focus('#plain');

    // The control first: a chord nothing is bound to must leave the text alone.
    // Without it, a shortcut path that rewrites on *any* keypress would pass the
    // check below and look correct.
    await page.keyboard.press('Alt+KeyH');
    await page.waitForTimeout(500);
    check('an unbound chord changes nothing', (await readPlain()) === original);

    // A page script can dispatch the same chord as a synthetic keydown; it must
    // not spend a request on the user's text with the user's key.
    const runs = () => page.evaluate(() => window.__pkSent.filter((type) => type === 'proofkey:run').length);
    const runsBefore = await runs();
    await page.evaluate(() => {
      document.getElementById('plain').dispatchEvent(new KeyboardEvent('keydown', {
        key: 'g', code: 'KeyG', altKey: true, bubbles: true, cancelable: true, composed: true,
      }));
    });
    await page.waitForTimeout(500);
    check('a page script\'s synthetic Alt+G starts no request',
      (await runs()) === runsBefore && (await readPlain()) === original,
      `${(await runs()) - runsBefore} run request(s)`);

    await page.keyboard.press('Alt+KeyG');
    await page.waitForTimeout(700);
    check('the user\'s Alt+G starts one', (await runs()) === runsBefore + 1, `${(await runs()) - runsBefore} run request(s)`);
    const afterBound = await readPlain();
    check(
      'the bound chord runs its action',
      afterBound.replace(/\s+/g, ' ').trim() === expected.replace(/\s+/g, ' ').trim(),
      afterBound === original ? 'the field was not touched' : JSON.stringify(afterBound.slice(0, 60)),
    );

    // Rebinding in the options page has to reach tabs that are already open.
    // Before the storage listener existed this needed a reload, which reads as
    // the feature being broken.
    await page.goto(`${BASE}?field=plain`, { waitUntil: 'load' });
    await page.waitForTimeout(400);
    await page.evaluate(() => {
      window.__pkState = { ...window.__pkState, shortcuts: [{ actionId: 'fix-grammar', chord: 'Alt+KeyH' }] };
      window.__pkFireStorageChange();
    });
    await page.waitForTimeout(300);
    await page.focus('#plain');

    await page.keyboard.press('Alt+KeyG');
    await page.waitForTimeout(500);
    check('the old chord stops working', (await readPlain()) === original);

    await page.keyboard.press('Alt+KeyH');
    await page.waitForTimeout(700);
    check(
      'the new one works without a reload',
      (await readPlain()).replace(/\s+/g, ' ').trim() === expected.replace(/\s+/g, ' ').trim(),
    );
  }

  }

  if (part('toasts')) {
  // A selection is supposed to scope the action to itself -- `readTarget` says
  // so in as many words. It does, right up until the selection crosses a block
  // boundary: the browser then reports a *`<p>`* as an endpoint rather than a
  // text node, `offsetOfPoint` cannot map an element, and the whole field is the
  // fallback. Triple-clicking one paragraph of an email and pressing the
  // shortcut therefore rewrote the entire email, with nothing on screen to say
  // so. Every other rich field in this harness is a single run of text and
  // cannot express the case.
  {
    console.log('\nselection scoping across block boundaries:');
    await page.goto(`${BASE}?field=blocks`, { waitUntil: 'load' });
    await page.waitForTimeout(400);

    const read = () => page.evaluate(() => document.getElementById('blocks').textContent);
    const before = await read();

    // Triple-click is how people select a paragraph, and it is the gesture that
    // produces the unmappable endpoint.
    await page.click('#blocks p:nth-child(2)', { clickCount: 3 });

    // The control. If a browser change ever made triple-click return text nodes
    // at both ends, everything below would still pass while testing nothing --
    // so assert that the hard case is actually the case being run.
    const endpoints = await page.evaluate(() => {
      const range = getSelection().getRangeAt(0);
      return {
        text: range.toString().trim(),
        elementEndpoint:
          range.startContainer.nodeType !== Node.TEXT_NODE ||
          range.endContainer.nodeType !== Node.TEXT_NODE,
      };
    });
    check(
      'the selection has an element endpoint (the case under test)',
      endpoints.elementEndpoint,
      endpoints.elementEndpoint ? '' : 'both endpoints are text nodes — this run proves nothing',
    );
    check(
      'the selection is the middle paragraph',
      endpoints.text.startsWith('The projet needs alot'),
      JSON.stringify(endpoints.text.slice(0, 50)),
    );

    await page.evaluate(() => window.__pkInvoke('fix-grammar'));
    await page.waitForTimeout(900);

    const after = await read();
    check('the selected paragraph is corrected', after.includes('The project needs a lot of attention.'),
      after === before ? 'nothing changed at all' : JSON.stringify(after.slice(0, 80)));
    check('the paragraph above it is untouched', after.includes('Their is a problem on the first line.'),
      after.includes('There is a problem on the first line.') ? 'it was rewritten too' : '');
    check('the paragraph below it is untouched', after.includes('Their is one more line after it.'),
      after.includes('There is one more line after it.') ? 'it was rewritten too' : '');

    // A rewrite of one paragraph too big for the surgical path: more than four
    // changes across markup of its own. The fallback used to be `selectAll` and
    // one flat insert of the whole field, which took the bold and the links out
    // of the paragraphs nobody selected.
    await page.goto(`${BASE}?field=blocks`, { waitUntil: 'load' });
    await page.waitForTimeout(400);
    await page.evaluate(() => {
      const field = document.getElementById('blocks');
      field.innerHTML =
        '<p>Hello <b>bold</b> and <a href="https://x.test">link</a> here.</p>' +
        '<p>the projet need <i>alot</i> of work for real now.</p>' +
        '<p>Bye <b>friend</b> and <a href="https://y.test">you</a>.</p>';
      field.focus();
      const middle = field.querySelectorAll('p')[1];
      getSelection().setBaseAndExtent(middle.firstChild, 0, middle.lastChild, middle.lastChild.data.length);
      window.__pkRunReply = { text: 'The project needs a lot of work, truly, right now.' };
      window.__pkInvoke('fix-grammar');
    });
    await page.waitForTimeout(900);
    const big = await page.evaluate(() => {
      window.__pkRunReply = null;
      const field = document.getElementById('blocks');
      return {
        middle: field.querySelectorAll('p')[1]?.textContent,
        firstBold: !!field.querySelector('p:first-child b'),
        firstLink: !!field.querySelector('p:first-child a'),
        lastBold: !!field.querySelector('p:last-child b'),
        html: field.innerHTML,
      };
    });
    check('a large rewrite of one paragraph lands in it', big.middle === 'The project needs a lot of work, truly, right now.',
      JSON.stringify(big.middle));
    check('and the formatting of the paragraphs around it survives',
      big.firstBold && big.firstLink && big.lastBold, big.html.slice(0, 160));

    // The same over two paragraphs, so the reply carries a line break. Lexical
    // needs the whole-field write for one; a field that takes the break in
    // place must not pay for that with the bold around the selection.
    await page.goto(`${BASE}?field=blocks`, { waitUntil: 'load' });
    await page.waitForTimeout(400);
    await page.evaluate(() => {
      const field = document.getElementById('blocks');
      field.innerHTML =
        '<p>Hello <b>bold</b> and <a href="https://x.test">link</a> here.</p>' +
        '<p>the projet need alot of work.</p>' +
        '<p>it are due friday.</p>' +
        '<p>Bye <b>friend</b>.</p>';
      field.focus();
      const [, second, third] = field.querySelectorAll('p');
      getSelection().setBaseAndExtent(second.firstChild, 0, third.firstChild, third.firstChild.data.length);
      window.__pkRunReply = { text: 'The project needs a lot of work.\nIt is due on Friday.' };
      window.__pkInvoke('fix-grammar');
    });
    await page.waitForTimeout(900);
    const pair = await page.evaluate(() => {
      window.__pkRunReply = null;
      const field = document.getElementById('blocks');
      return {
        lines: [...field.querySelectorAll('p')].map((p) => p.textContent),
        firstBold: !!field.querySelector('p:first-child b'),
        lastBold: !!field.querySelector('p:last-child b'),
        html: field.innerHTML,
      };
    });
    check('a rewrite of two paragraphs, line break and all, lands in them',
      pair.lines[1] === 'The project needs a lot of work.' && pair.lines[2] === 'It is due on Friday.',
      JSON.stringify(pair.lines));
    check('and the formatting of the paragraphs around them survives', pair.firstBold && pair.lastBold, pair.html.slice(0, 160));

    // Dragging from a line into the blank one under it, or out of the blank one
    // above, ends in an element with no text to resolve the point to. The whole
    // field was sent and rewritten instead of the line.
    for (const [how, from, to] of [['ending', 0, 1], ['starting', 1, 2]]) {
      await page.goto(`${BASE}?field=blocks`, { waitUntil: 'load' });
      await page.waitForTimeout(400);
      await page.evaluate(([first, last]) => {
        const field = document.getElementById('blocks');
        field.innerHTML = '<div>teh first line</div><div><br></div><div>teh third line</div>';
        field.focus();
        const lines = field.children;
        const point = (line, end) => (line === 1 ? [lines[1], 0] : [lines[line].firstChild, end ? lines[line].firstChild.data.length : 0]);
        getSelection().setBaseAndExtent(...point(first, false), ...point(last, true));
        window.__pkTexts.length = 0;
        window.__pkRunReply = { text: 'REWRITTEN' };
        window.__pkInvoke('fix-grammar');
      }, [from, to]);
      await page.waitForTimeout(700);
      const drag = await page.evaluate(() => {
        window.__pkRunReply = null;
        return { sent: window.__pkTexts, lines: [...document.getElementById('blocks').children].map((line) => line.textContent) };
      });
      const line = from === 0 ? 'teh first line' : 'teh third line';
      check(`a selection ${how} on a blank line sends only the line in it`,
        drag.sent.length === 1 && drag.sent[0] === line, JSON.stringify(drag.sent));
      check('and leaves the line outside it alone',
        JSON.stringify(drag.lines) === JSON.stringify(from === 0 ? ['REWRITTEN', '', 'teh third line'] : ['teh first line', '', 'REWRITTEN']),
        JSON.stringify(drag.lines));
    }

    // A blank line Slate draws as a zero-width sentinel holds no text the
    // field counts, so a selection starting on it had an endpoint nothing
    // mapped, and the target widened to the whole field.
    await page.goto(`${BASE}?field=blocks`, { waitUntil: 'load' });
    await page.waitForTimeout(400);
    const slate = await page.evaluate(async () => {
      const field = document.getElementById('blocks');
      field.innerHTML =
        '<p>Their is a problem on the first line.</p>' +
        '<p><span data-slate-zero-width="n">\uFEFF<br></span></p>' +
        '<p>The projet needs alot of attention.</p>' +
        '<p>Their is one more line after it.</p>';
      field.focus();
      const blank = field.querySelector('[data-slate-zero-width]').firstChild;
      const target = field.querySelectorAll('p')[2].firstChild;
      getSelection().setBaseAndExtent(blank, 0, target, target.data.length);
      window.__pkTexts.length = 0;
      window.__pkInvoke('fix-grammar');
      await new Promise((resolve) => setTimeout(resolve, 900));
      return { sent: window.__pkTexts[0], text: field.textContent };
    });
    check('a selection starting on a zero-width blank line targets only the text after it',
      slate.sent === 'The projet needs alot of attention.', JSON.stringify(slate.sent));
    check('and the paragraphs outside it are untouched',
      slate.text.includes('Their is a problem on the first line.') && slate.text.includes('Their is one more line after it.'),
      JSON.stringify(slate.text));

    // Text typed with decomposed accents (NFD) and a model answering in NFC.
    // The diff took every accented word for a change, so one visible fix was
    // written as three edits, three presses of Ctrl+Z. It leaves them alone
    // now, which only holds if the one edit is cut from the field's own text
    // and judged by NFC: either slip rewrote the whole field flat, bold and all.
    await page.goto(`${BASE}?field=blocks`, { waitUntil: 'load' });
    await page.waitForTimeout(400);
    const nfd = await page.evaluate(async () => {
      const field = document.getElementById('blocks');
      field.innerHTML = '<p>Le caf\u00e9 <b>cr\u00e8me</b> est teh meilleur.</p>'.normalize('NFD');
      field.focus();
      const range = document.createRange();
      range.selectNodeContents(field);
      range.collapse(false);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      window.__pkRunReply = { text: 'Le caf\u00e9 cr\u00e8me est the meilleur.' };
      window.__pkInvoke('fix-grammar');
      await new Promise((resolve) => setTimeout(resolve, 900));
      window.__pkRunReply = null;
      return {
        text: field.textContent.normalize('NFC'),
        bold: !!field.querySelector('b'),
        asTyped: field.textContent.includes('caf\u00e9 cr\u00e8me'.normalize('NFD')),
      };
    });
    check('a fix in NFD text written against an NFC reply keeps the formatting',
      nfd.text === 'Le caf\u00e9 cr\u00e8me est the meilleur.' && nfd.bold, JSON.stringify(nfd));
    check('and the words it did not change keep their accents as typed', nfd.asTyped, JSON.stringify(nfd));
  }

  // What happens when the model answers with nothing. `runAction` checks the text
  // going out and never checks what came back, so an empty completion -- or a
  // refusal that trims away to nothing -- used to be written straight over the
  // target. With a selection that is not the whole field, that deletes exactly
  // the words the user picked out and leaves the rest looking untouched.
  {
    console.log('\nempty reply from the provider:');
    await page.goto(`${BASE}?field=blocks`, { waitUntil: 'load' });
    await page.waitForTimeout(400);
    await page.evaluate(() => { window.__pkEmptyReply = true; });

    const read = () => page.evaluate(() => document.getElementById('blocks').textContent);
    const before = await read();

    await page.click('#blocks p:nth-child(2)', { clickCount: 3 });
    await page.evaluate(() => window.__pkInvoke('fix-grammar'));
    await page.waitForTimeout(900);

    const after = await read();
    check('the selected text is not deleted', after === before,
      after === before ? '' : `field became ${JSON.stringify(after.slice(0, 70))}`);

    const toast = await page.evaluate(() => {
      const shadow = document.getElementById('proofkey-root')?.shadowRoot;
      return [...(shadow?.querySelectorAll('.pk-toast') ?? [])].map((t) => t.textContent).join(' | ');
    });
    check('it says the provider returned nothing', /returned nothing/i.test(toast),
      JSON.stringify(toast.slice(0, 90)));

    await page.evaluate(() => { window.__pkEmptyReply = false; });
  }

  // The toolbar button on a page it had to load the script into. The stored
  // switch said on, nothing was running, and a plain toggle turned it off —
  // "Live checking is off for this site" in answer to a click meant to start
  // it. Measured 2026-09-16 on the 0.1.9 code through the real worker. Here the
  // harness plays the worker, so this is the content script's half.
  {
    console.log('\ntoolbar button, live checking on for the site:');
    const lastToast = () => page.evaluate(() =>
      [...(document.getElementById('proofkey-root')?.shadowRoot?.querySelectorAll('.pk-toast') ?? [])]
        .map((t) => t.textContent).pop() ?? '');
    const fresh = async () => {
      await page.goto(`${BASE}?field=plain`, { waitUntil: 'load' });
      await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(400);
    };

    await fresh();
    await page.evaluate(() => window.__pkToggleLive(true));
    await page.waitForTimeout(400);
    const started = await lastToast();
    check('a click that brought the script in turns it on, not off', /is on/.test(started), JSON.stringify(started));
    check('and does not store the switch as off', await page.evaluate(() =>
      window.__pkState.liveEnabled === true && !window.__pkSent.includes('proofkey:set-live')));

    await page.evaluate(() => window.__pkToggleLive(false));
    await page.waitForTimeout(400);
    const stopped = await lastToast();
    check('a click with the script already running still turns it off', /is off/.test(stopped), JSON.stringify(stopped));

    await fresh();
    await page.evaluate(() => { window.__pkSiteNeeded = true; window.__pkState.liveEnabled = true; });
    await page.evaluate(() => window.__pkToggleLive(true));
    await page.waitForTimeout(400);
    const offer = await lastToast();
    check('with the site not granted, it offers to keep it on across reloads',
      offer.includes(`Allow ${new URL(BASE).host}`) && /reloads/.test(offer), JSON.stringify(offer));
    const allow = page.locator('#proofkey-root .pk-toast__action');
    if (await allow.count()) await allow.click();
    await page.waitForTimeout(400);
    const granted = await lastToast();
    check('and Allow asks the worker for the site', await page.evaluate(() => window.__pkSent.includes('proofkey:site-grant')));
    check('then says it stays on', /stays on/.test(granted), JSON.stringify(granted));
    await page.evaluate(() => { window.__pkSiteNeeded = false; });
  }

  // An error toast has to stay long enough to read, and to reach its button.
  // Every toast used to go after 4.5 s, hovered or not; Brave's built-in-model
  // message is 41 words with an "Open settings" button, and in Brave 153 on
  // 2026-09-16 it was gone between 4 and 6 s with the pointer resting on it.
  {
    console.log('\nerror toasts stay until they can be read:');
    const BRAVE = "Brave switches off Chrome's built-in model, even on computers where Google Chrome runs it. With no key, run a model on this computer with LM Studio, Ollama or llama.cpp, or use Google Chrome. Or add a provider with an API key.";
    const shown = () => page.evaluate(() =>
      !!document.getElementById('proofkey-root')?.shadowRoot?.querySelector('.pk-toast--error'));
    const failWith = async (message) => {
      await page.goto(`${BASE}?field=plain`, { waitUntil: 'load' });
      await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
      await page.evaluate((error) => { window.__pkRunError = error; }, message);
      await page.focus('#plain');
      await page.evaluate(() => window.__pkInvoke('fix-grammar'));
      await page.waitForTimeout(300);
      return shown();
    };

    check('a long error is shown', await failWith(BRAVE));
    await page.mouse.move(5, 5);
    await page.waitForTimeout(6500);
    check('and is still there at 7 s, untouched', await shown());
    await page.waitForTimeout(8000);
    check('but still goes on its own once there was time to read it', !(await shown()));

    // The language guard's refusal: the reply was another language, so the
    // author's text must stay exactly as it was and the reason must be on screen.
    const DRIFT = 'Fix grammar came back in a different language from your text, so ProofKey left your text as it was. Try again, or use a provider with a key.';
    {
      await page.goto(`${BASE}?field=plain`, { waitUntil: 'load' });
      await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
      const before = await page.inputValue('#plain');
      await failWith(DRIFT);
      const text = await page.evaluate(() =>
        document.getElementById('proofkey-root')?.shadowRoot?.querySelector('.pk-toast--error')?.textContent ?? '');
      check('a reply in another language is reported on the page', text.includes('different language'), JSON.stringify(text.slice(0, 60)));
      check('and the field keeps the author\'s text', (await page.inputValue('#plain')) === before);
    }

    check('a short error is shown', await failWith('Nothing to work on.'));
    await page.waitForTimeout(5000);
    check('and still goes on its own', !(await shown()));

    await failWith('Nothing to work on.');
    const box = await page.evaluate(() =>
      document.getElementById('proofkey-root').shadowRoot.querySelector('.pk-toast--error').getBoundingClientRect().toJSON());
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.waitForTimeout(6000);
    check('a toast under the pointer stays', await shown());
    await page.mouse.move(5, 5);
    await page.waitForTimeout(5000);
    check('and goes once the pointer leaves', !(await shown()));

    await page.evaluate(() => { window.__pkRunError = null; });
  }

  // The offer to allow a frame's origin names the host twice, once in the
  // message and once on the button, and real hosts are long. On iCloud Mail
  // (`www-mail.icloud-sandbox.com`) the button took the width and the message
  // wrapped to a word or two per line, worst in the narrow compose frame the
  // toast is drawn in. The host here is longer still, and resolves to this
  // server because Chrome sends every `*.localhost` name to loopback.
  for (const width of [700, 360]) {
    console.log(`\nframe offer toast, ${width}px wide:`);
    await page.setViewportSize({ width, height: 820 });
    await page.goto(`${BASE}?field=plain`, { waitUntil: 'load' });
    await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});

    await page.evaluate(() => {
      window.__pkFrameNeeded = true;
      const frame = document.createElement('iframe');
      frame.src = `http://www-mail.icloud-sandbox.localhost:${location.port}/tools/no-such-page`;
      document.body.append(frame);
      frame.focus();
    });
    await page.waitForTimeout(400);

    const layout = await page.evaluate(() => {
      const toast = document.getElementById('proofkey-root')?.shadowRoot?.querySelector('.pk-toast');
      if (!toast) return null;
      const box = (el) => {
        const r = el.getBoundingClientRect();
        return { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom };
      };
      const text = toast.querySelector('.pk-toast__text');
      const action = toast.querySelector('.pk-toast__action');
      const close = toast.querySelector('.pk-toast__close');
      return {
        toast: box(toast),
        text: box(text),
        action: action ? box(action) : null,
        close: box(close),
        lines: Math.round(text.getBoundingClientRect().height / parseFloat(getComputedStyle(text).lineHeight)),
        label: action?.textContent ?? '',
        viewport: innerWidth,
      };
    });
    await page.screenshot({ path: `${SHOTS}frame-offer-${width}.png` });

    check('the offer is shown with the host on its button',
      !!layout?.action && layout.label.includes('www-mail.icloud-sandbox.localhost'),
      layout ? JSON.stringify(layout.label) : 'no toast');
    if (!layout?.action) continue;

    const { toast, text, action, close } = layout;
    check('the message keeps most of the toast\'s width', text.w >= toast.w * 0.6,
      `message ${Math.round(text.w)}px of ${Math.round(toast.w)}px`);
    check('and reads in a few lines, not a word per line', layout.lines <= 5, `${layout.lines} lines`);
    check('the toast stays inside the viewport', toast.x >= 0 && toast.right <= layout.viewport,
      `${Math.round(toast.x)}..${Math.round(toast.right)} of ${layout.viewport}`);
    const inside = (el) => el.x >= toast.x && el.right <= toast.right && el.y >= toast.y && el.bottom <= toast.bottom;
    check('the Allow button sits inside it', inside(action),
      `button ${Math.round(action.x)}..${Math.round(action.right)}, toast ${Math.round(toast.x)}..${Math.round(toast.right)}`);
    check('and so does the dismiss button', inside(close));

    await page.evaluate(() => { window.__pkFrameNeeded = false; });
  }

  // A frame that needs nothing at first (shortcuts already on there) and does
  // once live checking is switched on for the page: the first answer was kept
  // as if the user had been asked, so the offer never came until a reload.
  {
    console.log('\nframe that needs the grant later:');
    await page.goto(`${BASE}?field=plain`, { waitUntil: 'load' });
    await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
    const focusFrame = async (needed) => {
      await page.evaluate((value) => {
        window.__pkFrameNeeded = value;
        document.getElementById('plain').focus();
        let frame = document.getElementById('late-frame');
        if (!frame) {
          frame = document.createElement('iframe');
          frame.id = 'late-frame';
          frame.src = `http://late-frame.localhost:${location.port}/tools/no-such-page`;
          document.body.append(frame);
        }
      }, needed);
      await page.waitForTimeout(150);
      await page.evaluate(() => document.getElementById('late-frame').focus());
      await page.waitForTimeout(300);
      return page.evaluate(() => ({
        asked: window.__pkSent.filter((type) => type === 'proofkey:frame-offer').length,
        toast: document.getElementById('proofkey-root')?.shadowRoot?.querySelector('.pk-toast__action')?.textContent ?? '',
      }));
    };
    const early = await focusFrame(false);
    const late = await focusFrame(true);
    const again = await focusFrame(true);
    check('nothing is offered while the frame needs nothing', early.asked > 0 && early.toast === '', JSON.stringify(early));
    check('it is offered once it does', late.toast.includes('late-frame.localhost'), JSON.stringify(late));
    check('and only once', late.asked === again.asked, JSON.stringify(again));
    await page.evaluate(() => { window.__pkFrameNeeded = false; });
  }

  // A busy toast with an action button switches from flex to grid; without a
  // column of its own, the spinner auto-placed into 1/2 right on top of text.
  {
    console.log('\nbusy toast with action button:');
    await page.setViewportSize({ width: 700, height: 820 });
    await page.goto(`${BASE}?field=plain`, { waitUntil: 'load' });
    await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});

    const layout = await page.evaluate(() => {
      const shadow = document.getElementById('proofkey-root')?.shadowRoot;
      if (!shadow) return null;
      const node = document.createElement('div');
      node.className = 'pk-toast pk-toast--busy pk-toast--with-action';
      const spinner = document.createElement('span');
      spinner.className = 'pk-spinner';
      const text = document.createElement('span');
      text.className = 'pk-toast__text';
      text.textContent = 'Working… Fix grammar';
      const action = document.createElement('button');
      action.className = 'pk-toast__action';
      action.textContent = 'Cancel';
      const close = document.createElement('button');
      close.className = 'pk-toast__close';
      close.textContent = '×';
      node.append(spinner, text, action, close);
      shadow.append(node);
      const box = (el) => {
        const r = el.getBoundingClientRect();
        return { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom };
      };
      const measured = {
        toast: box(node),
        spinner: box(spinner),
        text: box(text),
        action: box(action),
        close: box(close),
      };
      node.remove();
      return measured;
    });

    check('spinner sits to the left of the text without overlapping it',
      !!layout && layout.spinner.right <= layout.text.x,
      layout ? `spinner ${Math.round(layout.spinner.x)}..${Math.round(layout.spinner.right)}, text ${Math.round(layout.text.x)}..${Math.round(layout.text.right)}` : 'no shadow root');
    check('close button stays to the right of the text',
      !!layout && layout.text.right <= layout.close.x,
      layout ? `text right ${Math.round(layout.text.right)}, close x ${Math.round(layout.close.x)}` : 'no shadow root');
    check('action button sits below the first row',
      !!layout && layout.action.y >= layout.text.bottom,
      layout ? `text bottom ${Math.round(layout.text.bottom)}, action y ${Math.round(layout.action.y)}` : 'no shadow root');
  }

  // The one rating question. The worker decides when (tools/review-check.ts);
  // this is the content script's half: the plain "Applied" until told otherwise,
  // the question in its place the one time it is, and a button that asks the
  // worker to open the page rather than opening anything itself.
  {
    console.log('\nthe rating question:');
    const toasts = () => page.evaluate(() =>
      [...(document.getElementById('proofkey-root')?.shadowRoot?.querySelectorAll('.pk-toast') ?? [])].map((t) => t.textContent));
    const rewrite = async (ask) => {
      await page.goto(`${BASE}?field=plain`, { waitUntil: 'load' });
      await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(400);
      await page.evaluate((value) => { window.__pkAskReview = value; }, ask);
      await page.focus('#plain');
      await page.evaluate(() => window.__pkInvoke('fix-grammar'));
      await page.waitForTimeout(700);
    };

    await rewrite(false);
    const plain = await toasts();
    check('a rewrite is counted', await page.evaluate(() => window.__pkSent.includes('proofkey:applied')));
    check('and says only "Applied." when it is not the time to ask', plain.join() === 'Applied.×', JSON.stringify(plain));

    await rewrite(true);
    const asking = await toasts();
    check('the one time it is, the question takes its place',
      asking.length === 1 && asking[0].startsWith('Applied. If ProofKey has been useful') && asking[0].includes('Rate ProofKey'),
      JSON.stringify(asking));
    // A real click: the in-page buttons ignore a page script's `.click()`.
    await page.locator('#proofkey-root .pk-toast__action', { hasText: 'Rate ProofKey' }).click();
    await page.waitForTimeout(200);
    check('the button asks the worker to open the reviews page',
      await page.evaluate(() => window.__pkSent.includes('proofkey:open-review')));
    check('and the question goes away', (await toasts()).length === 0, JSON.stringify(await toasts()));
  }

  }

  if (part('auto')) {
  // Automatic correction. Off by default, so every case above already proves
  // the off state leaves the text alone; these switch it on with `?auto`.
  {
    const toastTexts = () => page.evaluate(() =>
      [...(document.getElementById('proofkey-root')?.shadowRoot?.querySelectorAll('.pk-toast') ?? [])].map((t) => t.textContent));
    const chatState = () => page.evaluate(() => {
      const field = document.getElementById('chat');
      return { value: field.value, caret: field.selectionStart, end: field.selectionEnd };
    });

    console.log('\nautomatic correction — off unless switched on:');
    await page.goto(`${BASE}?field=chat`, { waitUntil: 'load' });
    await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(600);
    const untouched = await chatState();
    check('without the setting nothing is written', untouched.value.includes('corectly'), JSON.stringify(untouched.value));

    console.log('\nautomatic correction — spelling written on the pause, the rest underlined:');
    await page.goto(`${BASE}?field=chat&auto`, { waitUntil: 'load' });
    await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(600);
    const original = 'this is a test, and ai want to see if mi extencion is working corectly ';
    const notice = await toastTexts();
    const fixed = await chatState();
    check('typos are fixed in place',
      fixed.value === 'This is a test, and ai want to see if mi extension is working correctly ',
      JSON.stringify(fixed.value));
    const fixedProbe = await page.evaluate(probe, ['chat', MIRRORED]);
    check('the different-word changes stay underlined',
      fixedProbe.marks.map((mark) => mark.text).join('|') === 'ai|mi',
      JSON.stringify(fixedProbe.marks.map((mark) => mark.text)));
    check('the caret is back where the writer left it',
      fixed.caret === fixed.value.length && fixed.end === fixed.value.length,
      `caret ${fixed.caret}-${fixed.end} of ${fixed.value.length}`);
    check('a notice says what changed and offers Undo',
      notice.length === 1 && notice[0].startsWith('Corrected 3 words') && notice[0].includes('Undo'),
      JSON.stringify(notice));
    check('a fix nobody clicked is not counted for the rating question',
      !(await page.evaluate(() => window.__pkSent.includes('proofkey:applied'))));

    await page.locator('#proofkey-root .pk-toast__action', { hasText: 'Undo' }).click();
    // Polled, not a fixed sleep: under load the write lands after 300 ms (failed once on 11-28).
    await page.waitForFunction((text) => document.getElementById('chat').value === text, original, { timeout: 2000 })
      .catch(() => {});
    const undone = await chatState();
    check('Undo puts the original text back', undone.value === original, JSON.stringify(undone.value));
    await page.waitForTimeout(1500);
    const later = await chatState();
    const laterProbe = await page.evaluate(probe, ['chat', MIRRORED]);
    check('and a later pause does not write it again', later.value === original, JSON.stringify(later.value));
    check('the undone fixes are offered as underlines instead', laterProbe.marks.length === 5,
      `${laterProbe.marks.length} underline(s)`);
    // Typing on gives the sentence a new hash, so remembering the sentence is
    // not enough: the next check would offer the same fixes and write them.
    await page.focus('#chat');
    await page.keyboard.press('End');
    await page.keyboard.type('ok');
    await page.waitForTimeout(1500);
    check('nor once the writer types on in the same sentence',
      (await chatState()).value === `${original}ok`, JSON.stringify((await chatState()).value));

    // A model converting a correct spelling system is not fixing a typo.
    console.log('\nautomatic correction — the spelling system is the writer\'s unless a variety is pinned:');
    const varietyValue = () => page.evaluate(() => document.getElementById('variety').value);
    await page.goto(`${BASE}?field=variety&auto`, { waitUntil: 'load' });
    await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(600);
    check('unpinned, analyze is left as written', (await varietyValue()) === 'We analyze the logs every morning ',
      JSON.stringify(await varietyValue()));
    check('and offered as an underline',
      (await page.evaluate(probe, ['variety', MIRRORED])).marks.map((mark) => mark.text).join('|') === 'analyze',
      JSON.stringify((await page.evaluate(probe, ['variety', MIRRORED])).marks.map((mark) => mark.text)));
    await page.goto(`${BASE}?field=variety&auto&pinned`, { waitUntil: 'load' });
    await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(600);
    check('pinned, the variety\'s spelling is written', (await varietyValue()) === 'We analyse the logs every morning ',
      JSON.stringify(await varietyValue()));

    // Ctrl+Z is the other way back, and it bypasses the notice entirely.
    console.log('\nautomatic correction — Ctrl+Z is not fought:');
    await page.goto(`${BASE}?field=chat&auto`, { waitUntil: 'load' });
    await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(600);
    await page.focus('#chat');
    for (let i = 0; i < 4 && (await chatState()).value !== original; i++) {
      await page.keyboard.press('Control+Z');
      await page.waitForTimeout(100);
    }
    const reverted = await chatState();
    check('the undo landed', reverted.value === original, JSON.stringify(reverted.value));
    await page.keyboard.press('End');
    await page.keyboard.type('ok');
    await page.waitForTimeout(1500);
    check('and the fixes are not written back once typing goes on', (await chatState()).value === `${original}ok`,
      JSON.stringify((await chatState()).value));

    // A check that comes back while the user is typing must not write. The edit
    // would select a word somewhere else, and the next keystroke would replace it.
    console.log('\nautomatic correction — never while typing:');
    await page.goto(`${BASE}?field=chat&auto`, { waitUntil: 'load' });
    await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(600);
    await page.evaluate(() => { window.__pkCheckDelayMs = 900; });
    await page.evaluate(paste, ['chat', 'The meating is at noon. Then']);
    await page.waitForTimeout(250); // the debounce has fired and the check is out
    const typed = ' we eat lunch together';
    const typing = (async () => {
      for (const key of typed) {
        await page.keyboard.type(key);
        await page.waitForTimeout(80);
      }
    })();
    await typing;
    const midway = await chatState();
    check('the check came back during typing and wrote nothing',
      midway.value === `The meating is at noon. Then${typed}`, JSON.stringify(midway.value));
    await page.waitForTimeout(1200);
    const settled = await chatState();
    check('once typing stops the fix is written',
      settled.value.startsWith('The meeting is at noon.'), JSON.stringify(settled.value));
    check('and every typed character is where it was typed',
      settled.value === `The meeting is at noon. Then${typed}`, JSON.stringify(settled.value));
    await page.keyboard.type('!');
    await page.waitForTimeout(50);
    check('the next keystroke lands at the end, not in the corrected word',
      (await chatState()).value.endsWith('together!'), JSON.stringify((await chatState()).value));
    await page.evaluate(() => { window.__pkCheckDelayMs = 0; });

    // What was learnt about a field went when the focus left it: coming back
    // wrote the fix the user had taken back, and sent every sentence again.
    console.log('\nleaving a field and coming back:');
    await page.goto(`${BASE}?field=chat&auto`, { waitUntil: 'load' });
    await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(600);
    await page.evaluate(paste, ['chat', 'The meating is at noon. Then we eat lunch.']);
    await page.waitForTimeout(1200);
    const beforeUndo = (await chatState()).value;
    await page.locator('#proofkey-root .pk-toast__action', { hasText: 'Undo' }).click();
    await page.waitForTimeout(700);
    const takenBack = (await chatState()).value;
    const comeBack = async () => {
      await page.evaluate(() => { window.__pkChecked.length = 0; });
      await page.focus('#single');
      await page.waitForTimeout(100);
      await page.focus('#chat');
      await page.waitForTimeout(1200);
      return { value: (await chatState()).value, sent: await page.evaluate(() => window.__pkChecked.filter((s) => /noon|lunch/.test(s))) };
    };
    const back = await comeBack();
    check('a fix taken back stays taken back',
      beforeUndo.startsWith('The meeting') && takenBack.startsWith('The meating') && back.value === takenBack,
      JSON.stringify({ beforeUndo, takenBack, back: back.value }));
    check('and nothing already checked is sent again', back.sent.length === 0, JSON.stringify(back.sent));
    await page.evaluate(() => {
      document.getElementById('single').focus();
      window.__pkState = { ...window.__pkState, checkSignature: 'another model' };
      window.__pkFireStorageChange();
    });
    await page.waitForTimeout(200);
    const otherModel = await comeBack();
    check('after another model was picked meanwhile, it is asked', otherModel.sent.length === 2, JSON.stringify(otherModel.sent));

    // An ignored suggestion is known by its place among the sentence's changes,
    // which says nothing about the changes of another model.
    await page.goto(`${BASE}?field=chat`, { waitUntil: 'load' });
    await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(600);
    await page.evaluate(paste, ['chat', 'The meating is at noon.']);
    await page.waitForTimeout(900);
    const marked = () => page.evaluate(() => [...document.getElementById('proofkey-root').shadowRoot.querySelectorAll('.pk-u')].map((mark) => mark.textContent));
    const box = await page.evaluate(() => {
      const { x, y, width, height } = document.getElementById('proofkey-root').shadowRoot.querySelector('.pk-u').getBoundingClientRect();
      return [x + width / 2, y + height / 2];
    });
    await page.mouse.click(...box);
    await page.locator('#proofkey-root button', { hasText: /^Ignore$/ }).click();
    await page.waitForTimeout(150);
    await comeBack();
    const stillIgnored = await marked();
    await page.evaluate(() => {
      document.getElementById('single').focus();
      window.__pkState = { ...window.__pkState, checkSignature: 'a third model' };
      window.__pkFireStorageChange();
    });
    await page.waitForTimeout(200);
    await comeBack();
    const fromOther = await marked();
    check('an ignored suggestion stays ignored on coming back', stillIgnored.length === 0, JSON.stringify(stillIgnored));
    check('and does not hide what another model finds', fromOther.length === 1, JSON.stringify(fromOther));

    // An answer on its way when the focus moves, or when a shortcut takes the
    // field, was thrown away, and the same sentences went out again.
    console.log('\na check still out when something else starts:');
    for (const how of ['the focus moves', 'a shortcut starts']) {
      await page.goto(`${BASE}?field=chat`, { waitUntil: 'load' });
      await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(600);
      await page.evaluate(() => { window.__pkCheckDelayMs = 400; window.__pkChecked.length = 0; });
      await page.evaluate(paste, ['chat', 'The meating is at noon. Then we eat lunch.']);
      await page.waitForFunction(() => window.__pkChecked.length > 0, null, { timeout: 3000 }).catch(() => {});
      if (how === 'the focus moves') {
        await page.focus('#single');
        await page.waitForTimeout(700);
        await page.focus('#chat');
      } else {
        // The reply changes nothing, so every sentence is still there to be sent again.
        await page.evaluate(() => {
          window.__pkRunReply = { text: document.getElementById('chat').value };
          window.__pkRunBefore = () => new Promise((resolve) => setTimeout(resolve, 700));
          window.__pkInvoke('improve-writing');
        });
        await page.waitForTimeout(700);
      }
      await page.waitForTimeout(1400);
      const once = await page.evaluate(() => {
        window.__pkCheckDelayMs = 0;
        window.__pkRunReply = null;
        window.__pkRunBefore = null;
        return {
          sent: window.__pkChecked.filter((text) => text.includes('noon')).length,
          marks: [...document.getElementById('proofkey-root').shadowRoot.querySelectorAll('.pk-u')].map((mark) => mark.textContent),
        };
      });
      check(`${how}: the sentence is sent once, and its mistake is underlined`,
        once.sent === 1 && once.marks.includes('meating'), JSON.stringify(once));
    }

    // Tabs are folded to spaces before a sentence is sent, and the difference
    // came back as "Missing word" on every column of a pasted table.
    console.log('\na row pasted from a table:');
    await page.evaluate(paste, ['chat', 'Large box\t12 meating rooms\t\t30 euros']);
    await page.waitForTimeout(1200);
    const row = await page.evaluate(() =>
      [...document.getElementById('proofkey-root').shadowRoot.querySelectorAll('.pk-u')].map((mark) => mark.textContent));
    check('its tabs are not mistakes, and its typo is', JSON.stringify(row) === '["meating"]', JSON.stringify(row));
    await page.evaluate(paste, ['chat', 'So  we \ud83d\ude00\tate  teh  meating']);
    await page.waitForTimeout(1200);
    const spaced = await page.evaluate(() =>
      [...document.getElementById('proofkey-root').shadowRoot.querySelectorAll('.pk-u')].map((mark) => mark.textContent));
    check('and after an emoji and double spaces each typo is found where it is',
      JSON.stringify(spaced) === '["teh","meating"]', JSON.stringify(spaced));

    // The real Lexical editor: no click to place the selection, and a caret the
    // editor keeps in its own model.
    console.log('\nautomatic correction — real Lexical:');
    await page.goto(`${BASE}?field=lexical&auto`, { waitUntil: 'load' });
    await page.waitForTimeout(500);
    const seed = await page.evaluate(() => window.__pkLexicalText());
    await page.click('#lexical');
    await page.keyboard.press('Control+End');
    await page.waitForTimeout(2500);
    const lexicalFixed = await page.evaluate(() => window.__pkLexicalText());
    const lexicalExpected = await page.evaluate((text) => window.__pkCorrect(text).replace(/^u/, 'U'), seed);
    check('every accent and typo is fixed in the editor\'s own model',
      lexicalFixed === lexicalExpected, JSON.stringify(lexicalFixed.slice(0, 80)));
    await page.keyboard.type(' fin');
    await page.waitForTimeout(200);
    const lexicalTyped = await page.evaluate(() => window.__pkLexicalText());
    check('typing afterwards continues at the end',
      lexicalTyped === `${lexicalExpected} fin`, JSON.stringify(lexicalTyped.slice(-40)));

    // A fix selects its word, waits two frames for the editor to hear of it,
    // and writes. The user can move the caret in those frames, and the word
    // then went in where they had moved it. The frames are held here until the
    // key or the click is in: `before` the write, or `after` it.
    console.log('\nautomatic correction — the caret moved while a fix is being written:');
    for (const [how, moment] of [['End', 'before'], ['a click', 'before'], ['a click', 'after']]) {
      await page.goto(`${BASE}?field=lexical&auto`, { waitUntil: 'load' });
      await page.evaluate((when) => {
        const { requestAnimationFrame: frame } = window;
        const held = [];
        let writes = 0;
        let letGo = false;
        window.__pkAstray = [];
        const { execCommand } = document;
        document.execCommand = (...args) => {
          writes++;
          // Every fix here replaces a word, so a write with nothing selected is astray.
          if (args[0] !== 'insertText' || getSelection().isCollapsed) window.__pkAstray.push(args.join(' ').trim().slice(0, 30));
          return execCommand.apply(document, args);
        };
        window.requestAnimationFrame = (callback) => {
          const selection = getSelection();
          const editing = !!selection.focusNode && document.getElementById('lexical').contains(selection.focusNode);
          if (letGo || !editing || (when === 'before' ? selection.isCollapsed : writes === 0)) return frame.call(window, callback);
          return held.push(callback);
        };
        window.__pkHeld = () => held.length > 0;
        window.__pkLetGo = () => { letGo = true; for (const callback of held) frame.call(window, callback); };
        window.__pkCaret = () => {
          const range = document.createRange();
          range.selectNodeContents(document.getElementById('lexical'));
          range.setEnd(getSelection().focusNode, getSelection().focusOffset);
          return range.toString().length;
        };
      }, moment);
      await page.focus('#lexical');
      const reached = await page.waitForFunction(() => window.__pkHeld(), null, { timeout: 5000 }).then(() => true, () => false);
      if (how === 'End') await page.keyboard.press('Control+End');
      else await page.click('#lexical', { position: { x: 60, y: 14 } });
      await page.waitForTimeout(60);
      const moved = await page.evaluate(() => window.__pkCaret());
      await page.evaluate(() => window.__pkLetGo());
      await page.waitForTimeout(2600);
      const kept = await page.evaluate(() => ({ text: window.__pkLexicalText(), caret: window.__pkCaret(), astray: window.__pkAstray }));
      check(`${how} ${moment} the write: no word goes in where the caret went`, reached && kept.text === lexicalExpected && kept.astray.length === 0,
        `${kept.text.length} characters, ${lexicalExpected.length} expected; astray: ${kept.astray.join(', ') || 'none'}`);
      check(`${how} ${moment} the write: the caret stays where the user put it`,
        reached && Math.abs(kept.caret - moved) <= 2, `put at ${moved}, now at ${kept.caret}`);
    }
  }

  // What's new: one note, in a page where ProofKey is already at work, that
  // waits its turn behind anything already on screen.
  {
    const toastTexts = () => page.evaluate(() =>
      [...(document.getElementById('proofkey-root')?.shadowRoot?.querySelectorAll('.pk-toast') ?? [])].map((t) => t.textContent));
    const sent = (type) => page.evaluate((t) => window.__pkSent.filter((x) => x === t).length, type);

    console.log('\nwhat\'s new — a note once live checking takes a field:');
    await page.goto(`${BASE}?field=plain&news`, { waitUntil: 'load' });
    await page.waitForTimeout(400);
    check('nothing is asked the moment the field is taken', (await sent('proofkey:news')) === 0);
    await page.waitForTimeout(1600);
    const shown = await toastTexts();
    check('then the note shows, with its button',
      shown.length === 1 && shown[0].startsWith('New in ProofKey') && shown[0].includes('Turn on'), JSON.stringify(shown));
    await page.focus('#single');
    await page.waitForTimeout(1800);
    check('it is asked for once per page, not per field', (await sent('proofkey:news')) === 1, `${await sent('proofkey:news')} asks`);
    // The button sits in the page's own document, in an open shadow root, so a
    // page script can reach it; its `.click()` must not switch anything on.
    await page.evaluate(() => {
      [...document.getElementById('proofkey-root').shadowRoot.querySelectorAll('.pk-toast__action')]
        .find((button) => button.textContent === 'Turn on')?.click();
    });
    await page.waitForTimeout(200);
    check('a page script clicking the button asks the worker nothing', (await sent('proofkey:news-act')) === 0,
      `${await sent('proofkey:news-act')} news-act`);
    // Gone already when the scripted click went through.
    const turnOn = page.locator('#proofkey-root .pk-toast__action', { hasText: 'Turn on' });
    if (await turnOn.count()) await turnOn.click();
    await page.waitForTimeout(200);
    const after = await toastTexts();
    check('the button asks the worker to carry it out', (await sent('proofkey:news-act')) === 1);
    check('and says it is done, and where to undo it',
      after.length === 1 && after[0].startsWith('Automatic correction is on'), JSON.stringify(after));

    console.log('\nwhat\'s new — waits behind a notice already up:');
    await page.goto(`${BASE}?field=chat&auto&news`, { waitUntil: 'load' });
    await page.waitForTimeout(2200);
    const busy = await toastTexts();
    check('the Undo notice keeps the screen', busy.length === 1 && busy[0].startsWith('Corrected'), JSON.stringify(busy));
    check('and the note is not asked for, so it is not used up', (await sent('proofkey:news')) === 0,
      `${await sent('proofkey:news')} asks`);
  }

  // Clicking Explain on an open card must keep the card open and show the
  // explanation (a capture-phase document click handler used to close the card
  // before the button's handler could run).
  {
    console.log('\ncard — Explain button and Ctrl+Enter shortcut:');
    await page.goto(`${BASE}?field=plain`, { waitUntil: 'load' });
    await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(600);

    const before = await page.evaluate(probe, ['plain', MIRRORED]);
    const rect = before.marks[0]?.rect;
    check('underline available for Explain check', !!rect);
    if (rect) {
      await page.mouse.click(rect.x + rect.w / 2, rect.y + rect.h / 2);
      await page.waitForTimeout(200);
      const explainPos = await page.evaluate(() => {
        const shadow = document.getElementById('proofkey-root')?.shadowRoot;
        const btn = [...(shadow?.querySelectorAll('.pk-btn--ghost') ?? [])].find((b) => b.textContent === 'Explain');
        if (!btn) return null;
        const r = btn.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      });
      check('Explain button is visible in the card', !!explainPos);
      if (explainPos) {
        // Explain spends a request on the user's key, and the card sits in an
        // open shadow root the page can reach: a page script's `.click()`
        // must send nothing, the user's click must.
        const explains = () => page.evaluate(() => window.__pkSent.filter((type) => type === 'proofkey:explain').length);
        await page.evaluate(() => {
          [...(document.getElementById('proofkey-root')?.shadowRoot?.querySelectorAll('.pk-btn--ghost') ?? [])]
            .find((b) => b.textContent === 'Explain')?.click();
        });
        await page.waitForTimeout(250);
        check('a page script clicking Explain sends no request', (await explains()) === 0, `${await explains()} explain request(s)`);
        await page.mouse.click(explainPos.x, explainPos.y);
        await page.waitForTimeout(250);
        check('the user\'s click on Explain sends one', (await explains()) === 1, `${await explains()} explain request(s)`);
        const explained = await page.evaluate(() => {
          const shadow = document.getElementById('proofkey-root')?.shadowRoot;
          const card = shadow?.querySelector('.pk-card');
          const text = shadow?.querySelector('.pk-card__explanation')?.textContent ?? '';
          return { open: !!card && !card.hidden, text };
        });
        check(
          'clicking Explain keeps the card open and renders the explanation',
          explained.open && explained.text.includes('Subject and verb must agree.'),
          JSON.stringify(explained),
        );
      }

      // Meta+Enter is Gmail/Slack's send: the card must not consume it. The
      // event reaches the page untouched, the card stays open, the text is
      // untouched.
      await page.evaluate(() => {
        window.__pkLeakedEnter = false;
        window.addEventListener('keydown', (event) => {
          if (event.key === 'Enter') window.__pkLeakedEnter = true;
        });
      });
      await page.keyboard.press('Meta+Enter');
      await page.waitForTimeout(250);
      const afterMetaEnter = await page.evaluate(() => ({
        leaked: !!window.__pkLeakedEnter,
        cardOpen: !document.getElementById('proofkey-root')?.shadowRoot?.querySelector('.pk-card')?.hidden,
        value: document.getElementById('plain').value,
      }));
      check(
        'Meta+Enter is not consumed: it reaches the page and the card stays open',
        afterMetaEnter.leaked && afterMetaEnter.cardOpen && !afterMetaEnter.value.includes('There is'),
        JSON.stringify(afterMetaEnter),
      );

      // A page script's synthetic Ctrl+Enter must not apply the suggestion to
      // the user's text behind their back.
      await page.evaluate(() => {
        document.getElementById('plain').dispatchEvent(new KeyboardEvent('keydown', {
          key: 'Enter', code: 'Enter', ctrlKey: true, bubbles: true, cancelable: true, composed: true,
        }));
      });
      await page.waitForTimeout(250);
      const afterScriptedEnter = await page.evaluate(() => ({
        cardOpen: !document.getElementById('proofkey-root')?.shadowRoot?.querySelector('.pk-card')?.hidden,
        value: document.getElementById('plain').value,
      }));
      check(
        'a page script\'s synthetic Ctrl+Enter applies nothing and leaves the card open',
        afterScriptedEnter.cardOpen && !afterScriptedEnter.value.includes('There is'),
        JSON.stringify(afterScriptedEnter),
      );

      // Pressing Ctrl+Enter while the card is open applies the suggestion, and
      // the page never sees it: outside macOS it is Gmail's own send, so
      // applying a fix also sent the message. Held down, its repeats arrive
      // with the card already closed, and must not send it either.
      await page.evaluate(() => { window.__pkLeakedEnter = false; });
      await page.keyboard.down('Control');
      await page.keyboard.down('Enter');
      await page.keyboard.down('Enter');
      await page.keyboard.up('Enter');
      await page.keyboard.up('Control');
      await page.waitForTimeout(250);
      const afterCtrlEnter = await page.evaluate(() => ({
        leaked: !!window.__pkLeakedEnter,
        cardOpen: !document.getElementById('proofkey-root')?.shadowRoot?.querySelector('.pk-card')?.hidden,
        value: document.getElementById('plain').value,
      }));
      check(
        'Ctrl+Enter applies the suggestion and closes the card',
        !afterCtrlEnter.cardOpen && afterCtrlEnter.value.includes('There is'),
        JSON.stringify(afterCtrlEnter),
      );
      check('and the page never sees it: a composer that sends on Ctrl+Enter does not send', !afterCtrlEnter.leaked);
      await page.keyboard.press('Control+Enter');
      const secondPress = await page.evaluate(() => window.__pkLeakedEnter);
      check('with the card closed, Ctrl+Enter is the page\'s again', secondPress);
    }
  }

  // The guard above takes only trusted clicks, so it must not shut out the
  // keyboard: Enter and Space on the focused button are the browser's own
  // activation, and come through trusted. (A screen reader's press is Chrome's
  // accessibility default action, also trusted; that needs an AT-SPI bus and
  // was measured outside this harness.)
  {
    console.log('\ncard — Explain from the keyboard:');
    for (const key of ['Enter', 'Space']) {
      await page.goto(`${BASE}?field=plain`, { waitUntil: 'load' });
      await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(600);
      const rect = (await page.evaluate(probe, ['plain', MIRRORED])).marks[0]?.rect;
      if (!rect) {
        check(`${key} on the focused Explain button sends one request`, false, 'no underline to open a card from');
        continue;
      }
      await page.mouse.click(rect.x + rect.w / 2, rect.y + rect.h / 2);
      await page.waitForTimeout(200);
      const focused = await page.evaluate(() => {
        const button = [...(document.getElementById('proofkey-root')?.shadowRoot?.querySelectorAll('.pk-btn--ghost') ?? [])]
          .find((b) => b.textContent === 'Explain');
        button?.focus();
        return !!button && button.getRootNode().activeElement === button;
      });
      await page.keyboard.press(key);
      await page.waitForTimeout(250);
      const explains = await page.evaluate(() => window.__pkSent.filter((type) => type === 'proofkey:explain').length);
      check(`${key} on the focused Explain button sends one request`, focused && explains === 1,
        `focused: ${focused}, ${explains} explain request(s)`);
    }
  }

  // Sensitive fields (OTP / credit card / password) must never be live-checked.
  {
    console.log('\nsensitive field — never live-checked:');
    await page.goto(`${BASE}?field=sensitive`, { waitUntil: 'load' });
    await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(700);
    const state = await page.evaluate(probe, ['sensitive', MIRRORED]);
    const checkCount = await page.evaluate(() => window.__pkSent.filter((t) => t === 'proofkey:check').length);
    check(
      'sensitive field gets no underlines, no badge, and sends no check request',
      state.marks.length === 0 && state.badge === null && checkCount === 0,
      JSON.stringify({ marks: state.marks.length, badge: state.badge, checkCount }),
    );
  }

  // Nor sent by the keyboard command or the context menu (both arrive as
  // `proofkey:invoke`): a password, a field named for an API key, an editor
  // labelled secret, whole or with a selection in it.
  {
    console.log('\nsensitive field — never sent by the shortcut or the menu:');
    await page.goto(`${BASE}?field=plain`, { waitUntil: 'load' });
    await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
    await page.evaluate(() => {
      const text = 'Their is alot of things to do.';
      const password = Object.assign(document.createElement('input'), { id: 'pk-s-password', type: 'password', value: `${text} Mine.` });
      const apiKey = Object.assign(document.createElement('input'), { id: 'pk-s-apikey', type: 'text', name: 'api_key', value: text });
      const secret = Object.assign(document.createElement('div'), { id: 'pk-s-secret', contentEditable: 'true', textContent: text });
      secret.setAttribute('aria-label', 'Secret');
      document.body.append(password, apiKey, secret);
    });
    const runsAfter = (how) => page.evaluate(async (how) => {
      const before = window.__pkSent.filter((t) => t === 'proofkey:run').length;
      const sel = window.getSelection();
      sel.removeAllRanges();
      const node = document.getElementById(how.id);
      node.focus();
      if (how.select && node instanceof HTMLInputElement) node.setSelectionRange(0, 5);
      else if (how.select) {
        const range = document.createRange();
        range.setStart(node.firstChild, 0);
        range.setEnd(node.firstChild, 5);
        sel.addRange(range);
      }
      window.__pkInvoke('fix-grammar');
      await new Promise((resolve) => setTimeout(resolve, 400));
      return window.__pkSent.filter((t) => t === 'proofkey:run').length - before;
    }, how);
    check('the control: the plain field is sent', (await runsAfter({ id: 'plain' })) === 1);
    for (const [name, id] of [['a password field', 'pk-s-password'], ['a field named api_key', 'pk-s-apikey'], ['an editor labelled "Secret"', 'pk-s-secret']]) {
      check(`${name}, whole, is not sent`, (await runsAfter({ id })) === 0);
      check(`${name}, a selection in it, is not sent`, (await runsAfter({ id, select: true })) === 0);
    }

    await page.evaluate(() => {
      const text = 'Their is alot of things to do.';
      const ccAria = Object.assign(document.createElement('input'), { id: 'pk-s-cc-aria', type: 'text', value: text });
      ccAria.setAttribute('aria-label', 'Credit card number');
      const ccName = Object.assign(document.createElement('input'), { id: 'pk-s-cc-name', type: 'text', name: 'card_number', value: text });
      const ccLabel = document.createElement('label');
      ccLabel.setAttribute('for', 'card-id');
      ccLabel.textContent = 'Credit card number';
      const ccByLabel = Object.assign(document.createElement('input'), { id: 'card-id', type: 'text', value: text });
      const trello = Object.assign(document.createElement('input'), { id: 'pk-s-trello', type: 'text', value: text });
      trello.setAttribute('aria-label', 'Trello card description');
      document.body.append(ccAria, ccName, ccLabel, ccByLabel, trello);
    });
    check('aria-label="Credit card number" is not sent', (await runsAfter({ id: 'pk-s-cc-aria' })) === 0);
    check('name="card_number" is not sent', (await runsAfter({ id: 'pk-s-cc-name' })) === 0);
    check('input with <label> "Credit card number" is not sent', (await runsAfter({ id: 'card-id' })) === 0);
    check('aria-label="Trello card description" IS sent (not treated as sensitive)', (await runsAfter({ id: 'pk-s-trello' })) === 1);

    // The ways a site shows a password, or hides one, without a password box
    // that changes type under the script's eyes. Every name here says nothing.
    const secretWays = await page.evaluate(async () => {
      const text = 'Their is alot of things to do.';
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const home = document.body.appendChild(document.createElement('div'));
      // Each box has a text of its own unless told: the same text in a password
      // box is one of the signs, and would pass the other cases for free.
      const input = (attributes, root = home, value = `${text} Box ${attributes.name}.`) => {
        const node = document.createElement('input');
        for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
        node.value = value;
        return root === null ? node : root.appendChild(node);
      };
      // Checks sent and rewrites run once `node` is the field in use.
      const sent = async (node) => {
        document.activeElement?.blur();
        window.__pkSent.length = 0;
        node.focus();
        node.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        await wait(900);
        window.__pkInvoke('fix-grammar');
        await wait(300);
        return window.__pkSent.filter((t) => t === 'proofkey:check' || t === 'proofkey:run').length;
      };
      const out = {};

      out['CSS dots'] = await sent(input({ name: 'f1', style: '-webkit-text-security: disc' }));
      out['a font of dots'] = await sent(input({ name: 'f2', style: 'font-family: text-security-disc, sans-serif' }));
      const unmasked = input({ name: 'f3', style: '-webkit-text-security: disc' });
      unmasked.focus();
      unmasked.style.webkitTextSecurity = 'none';
      out['CSS dots taken away'] = await sent(unmasked);

      const hidden = input({ type: 'password', name: 'f4' }, home, text);
      const twin = input({ name: 'f5', style: 'display: none' }, home, text);
      hidden.style.display = 'none';
      twin.style.display = '';
      out['two boxes, one shown at a time'] = await sent(twin);
      hidden.remove();
      twin.remove();

      const before = input({ type: 'password', name: 'f6' });
      await wait(50);
      const after = input({ name: 'f6' }, null);
      before.replaceWith(after);
      out['another box in its place'] = await sent(after);

      const gone = input({ type: 'password', name: 'f10' }, home, text);
      await wait(50);
      const renamed = input({ name: 'f11' }, null, text);
      gone.replaceWith(renamed);
      out['another box with another name'] = await sent(renamed);

      const form = home.appendChild(document.createElement('form'));
      form.append(document.createElement('p'), input({ type: 'password', name: 'f7' }, null));
      await wait(50);
      const again = document.createElement('form');
      again.append(document.createElement('p'), input({ name: 'f7' }, null));
      form.replaceWith(again);
      out['the whole form drawn again'] = await sent(again.querySelector('input'));

      const shadow = home.appendChild(document.createElement('div')).attachShadow({ mode: 'open' });
      const user = input({ name: 'f8' }, shadow);
      const inside = input({ type: 'password', name: 'f9' }, shadow);
      user.focus();
      await wait(50);
      inside.type = 'text';
      out['shown in a shadow root, never focused'] = await sent(inside);

      // And what must still be checked.
      const plain = {};
      const page = home.appendChild(document.createElement('form'));
      const note = input({ name: 'g1' }, page);
      input({ type: 'password', name: 'g2' }, page);
      plain['a text box beside a password'] = await sent(note);
      const list = home.appendChild(document.createElement('div'));
      list.append(input({ type: 'password', name: 'g3' }, null));
      await wait(50);
      const comment = input({ name: 'g4' }, null);
      list.replaceChildren(document.createElement('p'), comment);
      list.querySelector('p').append('Signed in');
      comment.value = 'Their is alot to say here.';
      plain['a comment box drawn once signed in'] = await sent(comment);
      home.remove();
      return { out, plain };
    });
    for (const [how, count] of Object.entries(secretWays.out)) check(`a password by ${how} is not sent`, count === 0, `${count} sent`);
    for (const [how, count] of Object.entries(secretWays.plain)) check(`${how} IS checked`, count > 0, `${count} sent`);

    // A name is often short, or not English, and a label often only a
    // placeholder. The second list is what the wider net must not catch.
    const made = await page.evaluate(() => {
      const text = 'Their is alot of things to do.';
      const add = (tag, attributes) => {
        const node = Object.assign(document.createElement(tag), { value: text });
        for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
        document.body.append(node);
        return node.id;
      };
      const span = Object.assign(document.createElement('span'), { id: 'pk-by', textContent: 'Security code' });
      document.body.append(span);
      const list = (prefix, tag, all) =>
        all.map((attributes, i) => ({ what: JSON.stringify(attributes), id: add(tag, { id: `${prefix}-${i}`, ...attributes }) }));
      return {
        never: list('pk-n', 'input', [
          { name: 'pwd' }, { name: 'txtPwd' }, { name: 'user_pass' }, { name: 'userPIN' }, { name: 'mfa_code' },
          { name: 'verificationCode' }, { name: 'security-code' }, { name: 'card_no' }, { name: 'iban' }, { name: 'ssn' },
          { name: 'access_token' }, { name: 'privateKey' }, { 'aria-label': 'Recovery phrase' }, { placeholder: 'Card number' },
          { placeholder: 'Contraseña' }, { placeholder: 'Mot de passe' }, { 'aria-label': 'Kennwort' },
          { 'aria-label': 'Número de tarjeta' }, { 'aria-labelledby': 'pk-by' },
        ]),
        still: [
          ...list('pk-y', 'input', [
            { name: 'footprint' }, { name: 'hotproducts' }, { name: 'passenger_note' }, { name: 'spinTitle' }, { name: 'compass' },
            { placeholder: 'Pin a message to the channel' }, { 'aria-label': 'Boarding pass notes' },
          ]),
          ...list('pk-yt', 'textarea', [{ placeholder: 'Describe the problem. Never include a password or card number.' }]),
        ],
      };
    });
    for (const { what, id } of made.never) check(`${what} is not sent`, (await runsAfter({ id })) === 0);
    for (const { what, id } of made.still) check(`${what} IS sent (not treated as sensitive)`, (await runsAfter({ id })) === 1);

    // "Show password" turns the box into an ordinary text field with the
    // password still in it, and nothing else about it need say what it is.
    const shown = await page.evaluate(async () => {
      const node = Object.assign(document.createElement('input'), { id: 'pk-s-shown', type: 'password' });
      document.body.append(node);
      node.focus();
      node.value = 'Their is alot of things to do.';
      node.type = 'text';
      node.blur();
      window.__pkSent.length = 0;
      node.focus();
      node.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 900));
      return window.__pkSent.filter((t) => t === 'proofkey:check').length;
    });
    check('a password made visible by the page is skipped by live checking', shown === 0, `${shown} check(s)`);
    check('and is not sent by the shortcut', (await runsAfter({ id: 'pk-s-shown' })) === 0);

    const liveChecksOnCc = await page.evaluate(async () => {
      window.__pkSent.length = 0;
      const node = document.getElementById('pk-s-cc-aria');
      node.focus();
      node.dispatchEvent(new Event('focusin', { bubbles: true }));
      node.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 700));
      return window.__pkSent.filter((t) => t === 'proofkey:check').length;
    });
    check('aria-label="Credit card number" is skipped by live checking', liveChecksOnCc === 0, `${liveChecksOnCc} check(s)`);
  }

  // The badge's own display rule once beat the [hidden] attribute, so it stayed on screen after its field left the view.
  {
    console.log('\nbadge leaves with its field:');
    await page.goto(`${BASE}?field=plain`, { waitUntil: 'load' });
    await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
    await page.evaluate(paste, ['plain', 'The meating is thursday. Please dont be late. ']);
    await page.waitForTimeout(1500);
    const badgeState = () => page.evaluate(() => {
      const badge = document.getElementById('proofkey-root')?.shadowRoot?.querySelector('.pk-badge');
      return badge ? { hidden: badge.hidden, display: getComputedStyle(badge).display } : null;
    });
    const before = await badgeState();
    check('badge shown for a visible field', !!before && !before.hidden && before.display !== 'none', JSON.stringify(before));
    await page.evaluate(() => {
      const spacer = document.createElement('div');
      spacer.style.height = '5000px';
      document.body.prepend(spacer);
      window.dispatchEvent(new Event('scroll')); // the layout change alone fires nothing
    });
    await page.waitForTimeout(300);
    const after = await badgeState();
    // Must check computed `display` directly: negating `!hidden && display !== 'none'`
    // falsely passed on the old code because `hidden` was true while `display` stayed `flex`.
    check('badge is not displayed once the field is off screen', !!after && after.hidden && after.display === 'none', JSON.stringify(after));
  }

  }

  if (part('page')) {
  // A read-only selection shows its result in the panel; nothing is copied until asked.
  {
    console.log('\nread-only selection — shows the result, copies nothing:');
    await page.goto(`${BASE}?field=plain`, { waitUntil: 'load' });
    await page.waitForTimeout(300);
    await page.evaluate(async () => {
      await navigator.clipboard.writeText('sentinel');
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      const range = document.createRange();
      range.selectNodeContents(document.getElementById('readonly'));
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      window.__pkInvoke('fix-grammar');
    });
    await page.waitForTimeout(400);
    const ro = await page.evaluate(async () => {
      const shadow = document.getElementById('proofkey-root')?.shadowRoot;
      const toasts = [...(shadow?.querySelectorAll('.pk-toast') ?? [])].map((t) => t.textContent);
      const panel = shadow?.querySelector('.pk-result');
      const clip = await navigator.clipboard.readText().catch(() => '');
      return { toasts, clip, shown: !!panel && !panel.hidden, body: panel?.querySelector('.pk-result__body')?.textContent ?? null };
    });
    check(
      'read-only invoke shows the corrected text in a panel and leaves the clipboard alone',
      ro.shown && ro.body === 'There is a lot of things to do.' && ro.clip === 'sentinel' && !ro.toasts.some((t) => /Copied/.test(t)),
      JSON.stringify(ro),
    );
  }

  // An editor already focused before get-state resolves (such as an auto-focused
  // Lexical or Slate composer) must still attach live checking without a second focusin.
  {
    console.log('\nauto-focused editor before get-state resolves:');
    await page.goto(`${BASE}?field=lexical&delayState=200`, { waitUntil: 'load' });
    await page.waitForTimeout(1500);
    const state = await page.evaluate(probe, ['lexical', MIRRORED]);
    const checkCount = await page.evaluate(() => window.__pkSent.filter((t) => t === 'proofkey:check').length);
    check(
      'already-focused editor attaches once get-state resolves and shows live underlines',
      checkCount > 0 && state.highlightCounts > 0 && Number(state.badge?.text) > 0,
      JSON.stringify({ checkCount, highlights: state.highlightCounts, badge: state.badge?.text ?? null }),
    );
  }

  // A mention chip — a `contenteditable="false"` island, as Slack, Notion and
  // Lexical render one. Its text must reach the model (a flatten that drops it
  // makes the model fill the gap, and a fix spanning the gap deletes the chip),
  // but no write may land inside it or across it, and a whole-field rewrite on
  // a field holding one must refuse: a flat write would turn the chip into
  // plain text.
  {
    const chipState = (id) => page.evaluate((i) => {
      const el = document.querySelector(`#${i} [contenteditable="false"]`);
      return { present: !!el, text: el?.textContent ?? '', field: document.getElementById(i).textContent };
    }, id);
    const selectAllAndRun = async (id) => {
      await page.goto(`${BASE}?field=${id}`, { waitUntil: 'load' });
      await page.waitForTimeout(400);
      await page.evaluate((i) => {
        const field = document.getElementById(i);
        field.focus();
        const range = document.createRange();
        range.selectNodeContents(field);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        window.__pkInvoke('fix-grammar');
      }, id);
      await page.waitForTimeout(900);
    };

    console.log('\ncontenteditable — mention chip:');
    await selectAllAndRun('chip');
    const seen = await page.evaluate(() => window.__pkTexts.at(-1));
    check('what the model saw includes the chip text', typeof seen === 'string' && seen.includes('@Ana'), JSON.stringify(seen));
    const chip = await chipState('chip');
    check('a correction beside the chip keeps the chip element', chip.present && chip.text === '@Ana', JSON.stringify(chip));
    check('and the word beside it is corrected', chip.field.includes('the project to @Ana'), JSON.stringify(chip.field));

    console.log('contenteditable — a correction that would cross the chip:');
    await selectAllAndRun('chipcross');
    const crossed = await chipState('chipcross');
    check('a rewrite crossing the chip writes nothing',
      crossed.field === 'I talked to @Ana about the projet .', JSON.stringify(crossed.field));
    check('and the chip element is still there', crossed.present && crossed.text === '@Ana', JSON.stringify(crossed));
    check('and the apply is not reported as done',
      !(await page.evaluate(() => window.__pkSent.includes('proofkey:applied'))));

    console.log('contenteditable — whole-field rewrite on a field holding a chip:');
    await selectAllAndRun('chips');
    const whole = await chipState('chips');
    check('the whole-field rewrite refuses on a field with a chip',
      whole.present && whole.text === '@Ana' && whole.field.includes('alot'), JSON.stringify(whole));

    console.log('contenteditable — selection wholly inside a mention chip:');
    await page.goto(`${BASE}?field=chip`, { waitUntil: 'load' });
    await page.waitForTimeout(400);
    await page.evaluate(() => {
      const field = document.getElementById('chip');
      const island = field.querySelector('[contenteditable="false"]');
      field.focus();
      const range = document.createRange();
      range.selectNodeContents(island);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      window.__pkInvoke('fix-grammar');
    });
    await page.waitForTimeout(700);
    const chipOnly = await page.evaluate(() => ({
      sent: window.__pkTexts.at(-1),
      field: document.getElementById('chip').textContent,
      panel: document.getElementById('proofkey-root')?.shadowRoot?.querySelector('.pk-result__body')?.textContent ?? null,
    }));
    check('selecting @Ana sends only @Ana as readonly and leaves the field untouched',
      chipOnly.sent === '@Ana' && chipOnly.field.includes('projet') && chipOnly.panel === '@Ana',
      JSON.stringify(chipOnly));
  }

  // An insertion is a zero-width change: it touches no text node of its own,
  // but it lands inside one. Treating it as unwritable sent every multi-edit
  // fix with a missing word to the whole-field rewrite, which drops the bold.
  {
    console.log('\ncontenteditable — an insertion beside bold:');
    await page.goto(`${BASE}?field=insertbold`, { waitUntil: 'load' });
    await page.waitForTimeout(400);
    await page.evaluate(() => {
      const field = document.getElementById('insertbold');
      field.focus();
      const range = document.createRange();
      range.selectNodeContents(field);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      window.__pkInvoke('fix-grammar');
    });
    await page.waitForTimeout(900);
    const result = await page.evaluate(() => {
      const field = document.getElementById('insertbold');
      return { text: field.textContent, bold: field.querySelector('strong')?.textContent ?? null };
    });
    check('both corrections land, the insertion included',
      result.text === 'The report is done now', JSON.stringify(result));
    check('and the bold survives them', result.bold === 'report', JSON.stringify(result));
  }

  // Blank lines between blocks: an empty block's only <br> IS the line the
  // reader sees (Gmail's `<div><br></div>`, ProseMirror's break in an empty
  // paragraph). A trailing <br> after real text is only padding and adds
  // nothing. What the model receives is what the invoke path flattens, so
  // that — not innerText — is what is asserted here.
  {
    const flattenViaInvoke = async (id) => {
      await page.goto(`${BASE}?field=${id}`, { waitUntil: 'load' });
      await page.waitForTimeout(400);
      await page.evaluate((i) => {
        const field = document.getElementById(i);
        field.focus();
        const range = document.createRange();
        range.selectNodeContents(field);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        window.__pkInvoke('fix-grammar');
      }, id);
      await page.waitForTimeout(700);
      return page.evaluate(() => window.__pkTexts.at(-1));
    };

    console.log('\ncontenteditable — blank lines between blocks:');
    const blank = await flattenViaInvoke('blanklines');
    check('an empty <div> between two lines reads as a blank line', blank === 'a\n\nb', JSON.stringify(blank));
    const pmBlank = await flattenViaInvoke('pmblank');
    check('an empty ProseMirror paragraph reads as a blank line', pmBlank === 'a\n\nb', JSON.stringify(pmBlank));
    const trailing = await flattenViaInvoke('trailingbr');
    check('a trailing <br> after text adds no phantom newline', trailing === 'text', JSON.stringify(trailing));

    const flattenHtml = async (html) => {
      await page.goto(`${BASE}?field=plain`, { waitUntil: 'load' });
      await page.waitForTimeout(300);
      await page.evaluate((markup) => {
        const el = document.createElement('div');
        el.contentEditable = 'true';
        el.innerHTML = markup;
        document.body.append(el);
        el.focus();
        const sel = window.getSelection();
        sel.removeAllRanges();
        window.__pkInvoke('fix-grammar');
      }, html);
      await page.waitForTimeout(500);
      return page.evaluate(() => window.__pkTexts.at(-1));
    };
    check('<p>Hello</p>world flattens to "Hello\\nworld"', (await flattenHtml('<p>Hello</p>world')) === 'Hello\nworld', JSON.stringify(await flattenHtml('<p>Hello</p>world')));
    check('<p>Hello</p><b>world</b> flattens to "Hello\\nworld"', (await flattenHtml('<p>Hello</p><b>world</b>')) === 'Hello\nworld', JSON.stringify(await flattenHtml('<p>Hello</p><b>world</b>')));
    check('<p>Hello</p><br> flattens to "Hello\\n"', (await flattenHtml('<p>Hello</p><br>')) === 'Hello\n', JSON.stringify(await flattenHtml('<p>Hello</p><br>')));
    check('<p>Hello</p><span></span> flattens to "Hello"', (await flattenHtml('<p>Hello</p><span></span>')) === 'Hello', JSON.stringify(await flattenHtml('<p>Hello</p><span></span>')));
  }

  // Typing during the apply's settle window: the re-check after the frames
  // must notice the field moved and give up WITHOUT the whole-field rewrite,
  // which was computed from the text read before the wait and would wipe the
  // keystrokes.
  {
    console.log('\ncontenteditable — typing during the settle window:');
    await page.goto(`${BASE}?field=settle`, { waitUntil: 'load' });
    await page.waitForTimeout(400);
    await page.evaluate(() => {
      const field = document.getElementById('settle');
      field.focus();
      const range = document.createRange();
      range.selectNodeContents(field);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      // The user's keystrokes land while the apply is waiting out its two
      // settle frames — and they land in the selection the apply set, which
      // is the span it is about to write.
      requestAnimationFrame(() => {
        document.execCommand('insertText', false, 'the writer typed over it');
      });
      window.__pkInvoke('fix-grammar');
    });
    await page.waitForTimeout(1200);

    const after = await page.evaluate(() => ({
      text: document.getElementById('settle').textContent,
      applied: window.__pkSent.includes('proofkey:applied'),
    }));
    check('the text typed during the apply survives',
      after.text === 'the writer typed over it to do today.', JSON.stringify(after.text));
    check('no rewrite computed before the wait lands over it',
      !after.text.includes('There is'), JSON.stringify(after.text));
    check('the apply is not reported as done', !after.applied);
  }

  // Trusted keydown during settleSelected restores user caret before key lands.
  {
    console.log('\ncontenteditable — trusted keydown during settleSelected:');
    await page.goto(`${BASE}?field=settle`, { waitUntil: 'load' });
    await page.waitForTimeout(400);
    await page.evaluate(() => {
      const field = document.getElementById('settle');
      field.textContent = 'The meating is at noon.';
      field.focus();
      const range = document.createRange();
      range.selectNodeContents(field);
      range.collapse(false);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);

      const origRaf = window.requestAnimationFrame.bind(window);
      window.__pkSettleHold = null;
      window.requestAnimationFrame = (cb) => {
        const sel = window.getSelection();
        if (sel && sel.toString() === 'meating' && !window.__pkSettleHold) {
          window.__pkSettleHold = () => origRaf(cb);
          return 0;
        }
        return origRaf(cb);
      };
      window.__pkInvoke('fix-grammar');
    });
    await page.waitForFunction(() => typeof window.__pkSettleHold === 'function', { timeout: 5000 });
    await page.keyboard.type('X');
    await page.evaluate(() => {
      const fn = window.__pkSettleHold;
      window.__pkSettleHold = true;
      fn();
    });
    await page.waitForTimeout(400);
    const afterKey = await page.evaluate(() => ({
      text: document.getElementById('settle').textContent,
      applied: window.__pkSent.includes('proofkey:applied'),
    }));
    check('trusted keydown during settleSelected preserves "meating" and types at user caret',
      afterKey.text === 'The meating is at noon.X' && !afterKey.applied,
      JSON.stringify(afterKey));
  }

  // Trusted keydown during post-write settle() prevents stale fallback rewrite.
  {
    console.log('\ncontenteditable — trusted keydown during post-write settle():');
    await page.goto(`${BASE}?field=settle`, { waitUntil: 'load' });
    await page.waitForTimeout(400);
    await page.evaluate(() => {
      const field = document.getElementById('settle');
      field.textContent = 'The meating is at noon.';
      field.focus();
      const range = document.createRange();
      range.selectNodeContents(field);
      range.collapse(false);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);

      const origExec = document.execCommand.bind(document);
      let wroteEdit = false;
      document.execCommand = (cmd, showUI, value) => {
        const res = origExec(cmd, showUI, value);
        if (cmd === 'insertText' && value === 'meeting') wroteEdit = true;
        return res;
      };
      const origRaf = window.requestAnimationFrame.bind(window);
      window.__pkPostHold = null;
      window.requestAnimationFrame = (cb) => {
        if (wroteEdit && !window.__pkPostHold) {
          window.__pkPostHold = () => origRaf(cb);
          return 0;
        }
        return origRaf(cb);
      };
      window.__pkInvoke('fix-grammar');
    });
    await page.waitForFunction(() => typeof window.__pkPostHold === 'function', { timeout: 5000 });
    await page.keyboard.type('Z');
    await page.evaluate(() => {
      const fn = window.__pkPostHold;
      window.__pkPostHold = true;
      fn();
    });
    await page.waitForTimeout(400);
    const afterPost = await page.evaluate(() => ({
      text: document.getElementById('settle').textContent,
      applied: window.__pkSent.includes('proofkey:applied'),
    }));
    check('trusted keydown during post-write settle() is not overwritten by fallback rewrite',
      afterPost.text.includes('Z') && !afterPost.applied,
      JSON.stringify(afterPost));
  }

  // A bare modifier key (Shift) during post-write settle() is not user typing
  // and must not abort a legitimate fallback rewrite after a hostile surgical edit.
  {
    console.log('\ncontenteditable — bare Shift during post-write settle() allows fallback:');
    await page.goto(`${BASE}?field=settle`, { waitUntil: 'load' });
    await page.waitForTimeout(400);
    await page.evaluate(() => {
      const field = document.getElementById('settle');
      field.textContent = 'The meating is at noon.';
      field.focus();
      const range = document.createRange();
      range.selectNodeContents(field);
      range.collapse(false);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);

      const origExec = document.execCommand.bind(document);
      let sabotaged = false;
      document.execCommand = (cmd, showUI, value) => {
        if (cmd === 'insertText' && value === 'meeting' && !sabotaged) {
          sabotaged = true;
          field.textContent = 'The meatingmeeting is at noon.';
          return true;
        }
        return origExec(cmd, showUI, value);
      };
      const origRaf = window.requestAnimationFrame.bind(window);
      window.__pkShiftHold = null;
      window.requestAnimationFrame = (cb) => {
        if (sabotaged && !window.__pkShiftHold) {
          window.__pkShiftHold = () => origRaf(cb);
          return 0;
        }
        return origRaf(cb);
      };
      window.__pkInvoke('fix-grammar');
    });
    await page.waitForFunction(() => typeof window.__pkShiftHold === 'function', { timeout: 5000 });
    await page.keyboard.press('Shift');
    await page.evaluate(() => {
      const fn = window.__pkShiftHold;
      window.__pkShiftHold = true;
      fn();
    });
    await page.waitForTimeout(400);
    const afterShift = await page.evaluate(() => ({
      text: document.getElementById('settle').textContent,
      applied: window.__pkSent.includes('proofkey:applied'),
    }));
    check('bare Shift during post-write settle() does not block fallback recovery',
      afterShift.text === 'The meeting is at noon.' && afterShift.applied,
      JSON.stringify(afterShift));
  }

  // A compose frame nobody ever clicked into: its editable body is the frame's
  // activeElement from the start, so attaching on startup would send the whole
  // prefilled text — the quoted reply — with no keystroke of ours in it. The
  // frame is only worth attaching to once the document actually holds focus.
  {
    console.log('\ncompose frame never focused:');
    await page.goto(`${BASE}?field=plain`, { waitUntil: 'load' });
    await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
    await page.evaluate((src) => {
      const frame = document.createElement('iframe');
      frame.src = src;
      document.body.append(frame);
    }, `${BASE}?field=framebody`);
    await page.waitForTimeout(2500);

    const frameChecks = () => page.evaluate(() => {
      const sent = document.querySelector('iframe')?.contentWindow?.__pkSent ?? [];
      return sent.filter((type) => type === 'proofkey:check').length;
    });
    check('an unfocused frame sends no check request', (await frameChecks()) === 0, `${await frameChecks()} check(s)`);

    // The fixture can attach: focus arriving inside the frame (a click, in
    // real use) still starts live checking there.
    await page.evaluate(() => {
      const frame = document.querySelector('iframe');
      frame.contentDocument.body.dispatchEvent(new Event('focusin', { bubbles: true }));
    });
    await page.waitForTimeout(1800);
    check('and focus inside the frame attaches as usual', (await frameChecks()) > 0, `${await frameChecks()} check(s)`);
  }

  // A failing provider and more sentences than one request carries. The check
  // after a failure went on to schedule the next batch as if the first had
  // landed; the first was never cached, so the same batch went out again on
  // every debounce, a 429 asking for another 429 forever, with nobody typing.
  {
    console.log('\nfailing check with more sentences than one request carries:');
    await page.goto(`${BASE}?field=chat`, { waitUntil: 'load' });
    await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
    await page.evaluate(() => {
      const send = window.chrome.runtime.sendMessage;
      window.chrome.runtime.sendMessage = async (message) => {
        if (message.type !== 'proofkey:check') return send(message);
        window.__pkSent.push(message.type);
        return { ok: false, error: '429 rate limited' };
      };
      window.__pkSent.length = 0;
      const field = document.getElementById('chat');
      field.focus();
      field.value = Array.from({ length: 12 }, (_, i) => `This is sentence number ${i} here.`).join(' ');
      field.setSelectionRange(field.value.length, field.value.length);
      field.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste' }));
    });
    await page.waitForTimeout(3000);
    const failedChecks = await page.evaluate(() => window.__pkSent.filter((type) => type === 'proofkey:check').length);
    check('a failed check waits for the next edit', failedChecks === 1,
      `${failedChecks} check(s) in 3 s with nobody typing`);

    // Coming back to the page tries a server that was not there once more
    // (`tools/life-test.mjs`); a page script saying so must not.
    await page.evaluate(() => {
      const send = window.chrome.runtime.sendMessage;
      window.chrome.runtime.sendMessage = async (message) => {
        const answer = await send(message);
        return message.type === 'proofkey:check' ? { ok: false, error: 'Could not reach http://localhost:11434.' } : answer;
      };
    });
    await page.keyboard.type(' More of it.');
    await page.waitForTimeout(1500);
    const checksSent = () => page.evaluate(() => window.__pkSent.filter((type) => type === 'proofkey:check').length);
    const beforeScript = await checksSent();
    await page.evaluate(() => { window.dispatchEvent(new Event('focus')); });
    await page.waitForTimeout(900);
    const byScript = (await checksSent()) - beforeScript;
    check('and a page script cannot ask for a failed check to be sent again', beforeScript > 0 && byScript === 0, `${byScript} sent`);
  }

  // An extension update under a page the worker may not reach again (switched
  // on for this visit only): the old script has nothing behind it. It used to
  // keep a badge up whose retry could not work, and to keep taking the
  // shortcut from the page. `tools/life-test.mjs` has the pages it can reach.
  {
    console.log('\nscript left behind by an extension update:');
    await page.goto(`${BASE}?field=chat`, { waitUntil: 'load' });
    await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
    await page.evaluate(() => {
      window.chrome.runtime.id = undefined;
      window.chrome.runtime.sendMessage = async () => { throw new Error('Extension context invalidated.'); };
      window.__pkKeys = [];
      window.addEventListener('keydown', (event) => window.__pkKeys.push(event.code), true);
      document.getElementById('chat').focus();
    });
    await page.keyboard.type(' Their is more.');
    await page.waitForTimeout(1200);
    await page.keyboard.press('Alt+KeyG');
    await page.waitForTimeout(300);
    const left = await page.evaluate(() => {
      const shadow = document.getElementById('proofkey-root')?.shadowRoot;
      const badge = shadow?.querySelector('.pk-badge');
      return {
        badge: badge && !badge.hidden ? badge.title : null,
        toasts: [...(shadow?.querySelectorAll('.pk-toast__text') ?? [])].map((node) => node.textContent),
        keys: window.__pkKeys,
      };
    });
    check('it takes its badge down instead of offering a retry', left.badge === null, JSON.stringify(left.badge));
    check('it says once what to do', left.toasts.length === 1 && /was updated or switched off\. Reload this page/.test(left.toasts[0]), JSON.stringify(left.toasts));
    check('and the shortcut goes back to the page', left.keys.includes('KeyG'), left.keys.slice(-3).join());
  }

  // Edge's spellchecker swallows `click` on words it has flagged, while
  // pointerdown and pointerup still fire. Opening on pointerup keeps
  // underlines reachable there, while ignoring drags across the word.
  {
    console.log('\nrich — pointerup without click (Edge spellchecker):');
    await page.goto(`${BASE}?field=rich`, { waitUntil: 'load' });
    await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(600);

    const state = await page.evaluate(probe, ['rich', MIRRORED]);
    const rect = await firstUnderline(page, state);

    if (!rect) {
      check("an underline opens the card on pointerdown+pointerup with no click event (Edge's spellchecker swallows click)", false, 'no underline rect');
      check('a drag across an underline does not open the card', false, 'no underline rect');
    } else {
      const cx = rect.x + rect.w / 2;
      const cy = rect.y + rect.h / 2;

      await page.evaluate(({ x, y }) => {
        const target = document.elementFromPoint(x, y);
        const init = { bubbles: true, composed: true, clientX: x, clientY: y, button: 0, isPrimary: true, pointerId: 1 };
        target?.dispatchEvent(new PointerEvent('pointerdown', init));
        target?.dispatchEvent(new PointerEvent('pointerup', init));
      }, { x: cx, y: cy });
      await page.waitForTimeout(150);

      const opened = await page.evaluate(cardProbe);
      check(
        "an underline opens the card on pointerdown+pointerup with no click event (Edge's spellchecker swallows click)",
        !!opened,
        opened ? `"${opened.before}" -> "${opened.after}"` : 'card stayed closed',
      );

      if (opened) {
        await page.keyboard.press('Escape');
        await page.waitForTimeout(100);
      }

      // Drag starting on the underline and ending 40 px to the right, and a
      // reverse drag ending on the underline so the 4 px guard is exercised
      // even when the word is narrower than 40 px.
      await page.evaluate(({ x, y }) => {
        const atWord = document.elementFromPoint(x, y);
        const toRight = document.elementFromPoint(x + 40, y) ?? atWord;
        atWord?.dispatchEvent(new PointerEvent('pointerdown', {
          bubbles: true, composed: true, clientX: x, clientY: y, button: 0, isPrimary: true, pointerId: 1,
        }));
        toRight?.dispatchEvent(new PointerEvent('pointerup', {
          bubbles: true, composed: true, clientX: x + 40, clientY: y, button: 0, isPrimary: true, pointerId: 1,
        }));
      }, { x: cx, y: cy });
      await page.waitForTimeout(150);
      const afterDragRight = await page.evaluate(cardProbe);

      await page.evaluate(({ x, y }) => {
        const atWord = document.elementFromPoint(x, y);
        const toRight = document.elementFromPoint(x + 40, y) ?? atWord;
        toRight?.dispatchEvent(new PointerEvent('pointerdown', {
          bubbles: true, composed: true, clientX: x + 40, clientY: y, button: 0, isPrimary: true, pointerId: 1,
        }));
        atWord?.dispatchEvent(new PointerEvent('pointerup', {
          bubbles: true, composed: true, clientX: x, clientY: y, button: 0, isPrimary: true, pointerId: 1,
        }));
      }, { x: cx, y: cy });
      await page.waitForTimeout(150);
      const afterDragInto = await page.evaluate(cardProbe);

      check(
        'a drag across an underline does not open the card',
        !afterDragRight && !afterDragInto,
        afterDragRight || afterDragInto
          ? `card opened on drag: ${JSON.stringify(afterDragRight ?? afterDragInto)}`
          : 'card stayed closed',
      );

      // A drag elsewhere with the card open still closes it, as the click that
      // followed such a drag used to.
      await page.evaluate(({ x, y }) => {
        const target = document.elementFromPoint(x, y);
        const init = { bubbles: true, composed: true, clientX: x, clientY: y, button: 0, isPrimary: true, pointerId: 1 };
        target?.dispatchEvent(new PointerEvent('pointerdown', init));
        target?.dispatchEvent(new PointerEvent('pointerup', init));
      }, { x: cx, y: cy });
      await page.waitForTimeout(150);
      const reopened = !!(await page.evaluate(cardProbe));
      await page.evaluate(() => {
        const init = (x) => ({ bubbles: true, composed: true, clientX: x, clientY: 3, button: 0, isPrimary: true, pointerId: 1 });
        document.body.dispatchEvent(new PointerEvent('pointerdown', init(3)));
        document.body.dispatchEvent(new PointerEvent('pointerup', init(60)));
      });
      await page.waitForTimeout(150);
      check('a drag outside the underline closes an open card', reopened && !(await page.evaluate(cardProbe)), `reopened=${reopened}`);
    }
  }
  }

  // Sentence-start capitalisation: applied locally on top of the model's reply,
  // on by default, toggleable without reloading, and auto-fixed when automatic
  // correction is on. Reuses `#chat` ("this is a test…"), whose stub `correct()`
  // deliberately leaves "this" lowercase.
  if (part('capitalise')) {
    console.log('\nsentence-start capitalisation:');
    await page.goto(`${BASE}?field=chat`, { waitUntil: 'load' });
    await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(600);

    const onState = await page.evaluate(probe, ['chat', MIRRORED]);
    const firstMark = onState.marks[0];
    check('lowercase first word is underlined when enabled',
      firstMark?.text === 'this',
      firstMark ? `first mark: ${JSON.stringify(firstMark.text)}` : 'no marks');

    let openedCard = null;
    if (firstMark) {
      await page.mouse.click(firstMark.rect.x + firstMark.rect.w / 2, firstMark.rect.y + firstMark.rect.h / 2);
      await page.waitForTimeout(200);
      openedCard = await page.evaluate(() => {
        const shadow = document.getElementById('proofkey-root')?.shadowRoot;
        const card = shadow?.querySelector('.pk-card');
        if (!card || card.hidden) return null;
        return {
          before: shadow.querySelector('.pk-card__before')?.textContent,
          after: shadow.querySelector('.pk-card__after')?.textContent,
          category: shadow.querySelector('.pk-chip')?.textContent,
        };
      });
    }
    check('card offers the capitalised replacement as Capitalisation',
      openedCard?.before === 'this' && openedCard?.after === 'This' && openedCard?.category === 'Capitalisation',
      JSON.stringify(openedCard));

    // Toggling off in settings clears the cache and drops the underline without reload.
    await page.evaluate(() => {
      window.__pkState = { ...window.__pkState, capitaliseSentences: false };
      window.__pkFireStorageChange();
    });
    await page.waitForTimeout(1400);
    const toggledOff = await page.evaluate(probe, ['chat', MIRRORED]);
    check('toggling capitaliseSentences off removes the first-word underline without reload',
      !toggledOff.marks.some((m) => m.text === 'this') && toggledOff.marks.length > 0,
      JSON.stringify(toggledOff.marks.map((m) => m.text)));

    // Loading with capitaliseSentences false produces no first-word underline.
    await page.goto(`${BASE}?field=chat&nocap`, { waitUntil: 'load' });
    await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(600);
    const offState = await page.evaluate(probe, ['chat', MIRRORED]);
    check('with capitaliseSentences false, no underline on the lowercase first word',
      !offState.marks.some((m) => m.text === 'this') && offState.marks.length > 0,
      JSON.stringify(offState.marks.map((m) => m.text)));

    // With autoCorrect on and capitaliseSentences on, the field starts with a capital.
    await page.goto(`${BASE}?field=chat&auto`, { waitUntil: 'load' });
    await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(600);
    const autoOn = await page.evaluate(() => document.getElementById('chat').value);
    check('with autoCorrect on, the first word is capitalised in place',
      autoOn.startsWith('This is a test'),
      JSON.stringify(autoOn));

    // With autoCorrect on and capitaliseSentences off, the first word stays lowercase.
    await page.goto(`${BASE}?field=chat&auto&nocap`, { waitUntil: 'load' });
    await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(600);
    const autoOff = await page.evaluate(() => document.getElementById('chat').value);
    check('with autoCorrect on and capitaliseSentences off, the first word stays lowercase',
      autoOff.startsWith('this is a test') && autoOff.includes('correctly'),
      JSON.stringify(autoOff));
  }

  // A paragraph typed in lowercase is one segment to Intl.Segmenter until a
  // capital is written; when the first fix wrote one, the boundaries moved and
  // the fixes for the earlier sentences were lost (measured against a real model
  // 2026-11-29). Every fix the model returned has to end up in the field, and a
  // sentence left unchecked by a moved boundary has to be checked without typing.
  //
  // Automatic correction is switched on AFTER the check has cached the findings,
  // and one keystroke makes the pass that writes them. With `swallow`, the
  // field's `input` events are stopped after that keystroke, as a framework
  // editor that reconciles programmatic writes in its own code does (Lexical
  // fires none): then nothing but the pass itself can ask for the next check.
  // Without it every write reschedules a check and hides the gap.
  // The capital is ProofKey's own, not the model's, so nothing but these rules
  // stands between it and text that is right as it is.
  if (part('capitalise')) {
    console.log('\nsentence-start capitalisation, where it does not belong:');
    const offered = async (text, state = {}) => {
      await page.goto(`${BASE}?field=plain`, { waitUntil: 'load' });
      await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
      await page.evaluate((state) => {
        window.__pkState = { ...window.__pkState, ...state };
        window.__pkFireStorageChange();
      }, state);
      await page.click('#plain');
      await page.keyboard.press('Control+A');
      await page.keyboard.insertText(text);
      await page.waitForTimeout(1200);
      const { marks, badge } = await page.evaluate(probe, ['plain', MIRRORED]);
      return { words: marks.map((mark) => mark.text).join('|'), badge };
    };
    const says = async (name, text, words, state) => {
      const got = await offered(text, state);
      check(name, got.words === words, JSON.stringify(got));
    };
    await says('a sentence after a question still gets one', 'Are you coming? she asked me.', 'she');
    await says('not after a quoted question', '"Are you coming?" she asked me.', '');
    await says('and a typo there is fixed without one', '"Are you coming?" teh man asked.', 'teh');
    const card = await page.evaluate(async () => {
      const rect = [...document.getElementById('proofkey-root').shadowRoot.querySelectorAll('.pk-mark, .pk-underline')][0]?.getBoundingClientRect();
      return rect ? { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 } : null;
    });
    if (card) await page.mouse.click(card.x, card.y);
    else await page.keyboard.press('F8');
    await page.waitForTimeout(250);
    const opened = await page.evaluate(cardProbe);
    check('its card offers the word in lower case', opened?.after === 'the', JSON.stringify(opened));
    await says('not after "Inc."', 'We work with Acme Inc. and they pay on time.', '');
    await says('not on a word under "Never change these"', 'kubectl apply fails on staging', '', { neverFlag: ['kubectl'] });
    await says('though the rest of that sentence is checked', 'kubectl apply fails on teh server', 'teh', { neverFlag: ['kubectl'] });
    await says('nor on an allowed word with a comma after it', 'npm, as you know, is slow.', '', { dictionary: ['npm'] });

    await page.goto(`${BASE}?field=plain`, { waitUntil: 'load' });
    await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
    await page.click('#plain');
    await page.keyboard.press('Control+A');
    await page.keyboard.insertText('There is nothing wrong here.');
    await page.evaluate(() => window.__pkInvoke('fix-grammar'));
    await page.waitForTimeout(600);
    const notice = await page.evaluate(() => document.getElementById('proofkey-root').shadowRoot.textContent);
    check('an answer that changes nothing is not called Applied', /nothing was changed/.test(notice) && !/Applied\./.test(notice), notice.slice(-120));
  }

  if (part('autosplit')) {
    console.log('\nautomatic correction across moving sentence boundaries:');
    const writeCached = async (field, swallow) => {
      await page.goto(`${BASE}?field=${field}`, { waitUntil: 'load' });
      await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(2000);
      await page.evaluate(() => {
        window.__pkState = { ...window.__pkState, autoCorrect: true };
        window.__pkFireStorageChange();
      });
      await page.waitForTimeout(300);
      await page.keyboard.press('End');
      await page.keyboard.type(' ');
      if (swallow) {
        await page.evaluate((id) => {
          document.getElementById(id).addEventListener('input', (event) => event.stopImmediatePropagation(), true);
        }, field);
      }
      await page.waitForTimeout(2500);
      return page.evaluate((id) => ({ value: document.getElementById(id).value, checked: window.__pkChecked }), field);
    };

    const split = await writeCached('autosplit', true);
    check('every fix in a lowercase paragraph is written, not only the last sentence\'s',
      ['I think the meeting', 'We discussed the budget', "Let's meet tomorrow"].every((part) => split.value.includes(part)),
      JSON.stringify(split.value));

    const plain = await writeCached('autosplit', false);
    check('each sentence of a lowercase paragraph is sent once, on its own',
      plain.checked.length === 3 &&
        ['i think teh meeting went well.', 'we discused the budjet.', 'lets meet tomorow.'].every((sentence) => plain.checked.includes(sentence)),
      JSON.stringify(plain.checked));

    const abbrev = await writeCached('abbrev', true);
    check('the fixes around the new boundary are written',
      abbrev.value.includes('Dr. Jones') && abbrev.value.includes('meeting'), JSON.stringify(abbrev.value));
    check('a sentence left unchecked by a boundary the fix created is checked without typing',
      abbrev.checked.some((sentence) => sentence.trim() === 'Please ask Dr.'),
      JSON.stringify(abbrev.checked));

    // A fix that splits its sentence in two, with a later finding in the half
    // that became a sentence of its own. That finding was carried with the
    // first half, at an offset past its end, so it came back as an insertion
    // inside the new sentence. Once that sentence was checked on its own, the
    // same word was offered twice, and taking both wrote "ate an an apple".
    {
      await page.goto(`${BASE}?field=chat`, { waitUntil: 'load' });
      await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
      await page.evaluate(() => {
        const answers = {
          'so i went home i ate apple': 'So I went home. I ate an apple',
          'I ate apple': 'I ate an apple',
        };
        const send = window.chrome.runtime.sendMessage;
        window.chrome.runtime.sendMessage = async (message) => {
          if (message.type !== 'proofkey:check') return send(message);
          window.__pkSent.push(message.type);
          return { ok: true, value: { corrections: message.sentences.map((s) => answers[s] ?? s) } };
        };
        const field = document.getElementById('chat');
        field.focus();
        field.value = 'so i went home i ate apple';
        field.setSelectionRange(field.value.length, field.value.length);
        field.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste' }));
      });
      await page.waitForTimeout(1500);
      // "So", "I", then "home" → "home. I", which makes the split.
      const firstThree = await applyEachInTurn(page, ['chat', MIRRORED], 3);
      await page.waitForTimeout(1500);
      const afterSplit = await page.evaluate(probe, ['chat', MIRRORED]);
      check('a fix that splits a sentence carries nothing past the end of its half',
        firstThree.rounds === 3 && afterSplit.marks.length === 1,
        `${firstThree.rounds} applied, ${JSON.stringify(afterSplit.fieldText)}, ${afterSplit.marks.length} underline(s): ${JSON.stringify(afterSplit.marks.map((m) => m.text))}`);
      // The new sentence's own finding is the last underline: take it first, as
      // the reader does, and then whatever else is still offered.
      const last = afterSplit.marks.at(-1)?.rect;
      if (last) {
        await page.mouse.click(last.x + last.w / 2, last.y + last.h / 2);
        await page.waitForTimeout(200);
        const applyAt = await page.evaluate(() => {
          const shadow = document.getElementById('proofkey-root').shadowRoot;
          const card = shadow.querySelector('.pk-card');
          if (!card || card.hidden) return null;
          const button = shadow.querySelector('.pk-btn--primary').getBoundingClientRect();
          return { x: button.x + button.width / 2, y: button.y + button.height / 2 };
        });
        if (applyAt) await page.mouse.click(applyAt.x, applyAt.y);
        await page.waitForTimeout(300);
      }
      const rest = await applyEachInTurn(page, ['chat', MIRRORED], 4);
      check('and the word it was missing is written once',
        rest.state.fieldText === 'So I went home. I ate an apple', JSON.stringify(rest.state.fieldText));
    }
  }

  // The result of an action on text that cannot be written back (Translate or
  // Summarize on page prose) is shown in a panel next to the selection, where
  // it used to be copied silently and never seen.
  if (part('result')) {
    console.log('\nread-only selection — result panel:');
    await page.goto(`${BASE}?field=plain`, { waitUntil: 'load' });
    await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(400);

    const REPLY = 'Hola mundo.\nSegunda línea del resultado.';
    const select = () =>
      page.evaluate(async (reply) => {
        window.__pkRunReply = { text: reply, title: 'Translate to Spanish', notice: 'Via the test harness.' };
        await navigator.clipboard.writeText('sentinel');
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
        const p = document.getElementById('readonly');
        p.scrollIntoView({ block: 'center' });
        const range = document.createRange();
        range.selectNodeContents(p);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        window.__pkInvoke('translate');
      }, REPLY);

    const panelState = () =>
      page.evaluate(() => {
        const shadow = document.getElementById('proofkey-root')?.shadowRoot;
        const panel = shadow?.querySelector('.pk-result');
        if (!panel || panel.hidden) return { open: false };
        const box = panel.getBoundingClientRect();
        const body = panel.querySelector('.pk-result__body');
        const button = panel.querySelector('.pk-result__copy');
        const buttonBox = button.getBoundingClientRect();
        const closeBox = panel.querySelector('.pk-result__close').getBoundingClientRect();
        const sel = window.getSelection();
        const selBox = sel.rangeCount ? sel.getRangeAt(0).getBoundingClientRect() : null;
        const bodyStyle = getComputedStyle(body);
        return {
          open: true,
          role: panel.getAttribute('role'),
          label: panel.getAttribute('aria-label'),
          title: panel.querySelector('.pk-result__title')?.textContent,
          body: body.textContent,
          whiteSpace: bodyStyle.whiteSpace,
          dir: body.getAttribute('dir'),
          bodyHeight: body.getBoundingClientRect().height,
          lineHeight: parseFloat(bodyStyle.lineHeight),
          note: panel.querySelector('.pk-result__note')?.textContent ?? null,
          copyLabel: button.textContent,
          closeCentre: { x: closeBox.x + closeBox.width / 2, y: closeBox.y + closeBox.height / 2 },
          copyCentre: { x: buttonBox.x + buttonBox.width / 2, y: buttonBox.y + buttonBox.height / 2 },
          box: { x: box.x, y: box.y, w: box.width, h: box.height },
          sel: selBox ? { x: selBox.x, y: selBox.y, w: selBox.width, h: selBox.height } : null,
          vw: window.innerWidth,
          vh: window.innerHeight,
          focusInPanel: document.activeElement?.id === 'proofkey-root',
          panels: shadow.querySelectorAll('.pk-result').length,
        };
      });
    const clipboard = () => page.evaluate(() => navigator.clipboard.readText().catch(() => ''));

    await select();
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${SHOTS}result-light.png` });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.waitForTimeout(100);
    await page.screenshot({ path: `${SHOTS}result-dark.png` });
    await page.emulateMedia({ colorScheme: 'light' });

    let st = await panelState();
    check('the panel is open', st.open, JSON.stringify(st));
    if (st.open) {
      check('it is a dialog named by the action', st.role === 'dialog' && st.label === 'Translate to Spanish' && st.title === 'Translate to Spanish',
        JSON.stringify({ role: st.role, label: st.label, title: st.title }));
      check('it shows exactly the result text', st.body === REPLY, JSON.stringify(st.body));
      check('a newline in the result is kept', st.whiteSpace === 'pre-wrap' && st.bodyHeight >= st.lineHeight * 2 - 1,
        `white-space ${st.whiteSpace}, ${st.bodyHeight}px tall, line ${st.lineHeight}px`);
      check('the text direction follows the text', st.dir === 'auto');
      check('the note is shown', st.note === 'Via the test harness.', JSON.stringify(st.note));
      const b = st.box;
      check('it sits inside the viewport', b.x >= 0 && b.y >= 0 && b.x + b.w <= st.vw && b.y + b.h <= st.vh, JSON.stringify(b));
      const s2 = st.sel;
      const overlaps = s2 && b.x < s2.x + s2.w && s2.x < b.x + b.w && b.y < s2.y + s2.h && s2.y < b.y + b.h;
      check('it does not cover the selection', !!s2 && !overlaps, JSON.stringify({ panel: b, selection: s2 }));
      check('it does not take the focus from the page', !st.focusInPanel);
      check('nothing was copied before Copy', (await clipboard()) === 'sentinel');

      // Scrolling moves it with the selection.
      const delta = await page.evaluate(async () => {
        const read = () => {
          const shadow = document.getElementById('proofkey-root').shadowRoot;
          const panel = shadow.querySelector('.pk-result').getBoundingClientRect();
          const sel = window.getSelection().getRangeAt(0).getBoundingClientRect();
          return { panel: panel.top, sel: sel.top };
        };
        const before = read();
        window.scrollBy(0, -40);
        await new Promise((resolve) => setTimeout(resolve, 150));
        const after = read();
        return { panel: after.panel - before.panel, sel: after.sel - before.sel };
      });
      check('scrolling the page carries the panel with the selection',
        Math.abs(delta.sel) > 10 && Math.abs(delta.panel - delta.sel) < 1.5, JSON.stringify(delta));

      st = await panelState();
      await page.mouse.click(st.copyCentre.x, st.copyCentre.y);
      await page.waitForTimeout(300);
      st = await panelState();
      check('Copy puts the result on the clipboard', (await clipboard()) === REPLY, JSON.stringify(await clipboard()));
      check('the button then reads Copied and the panel stays open', st.open && st.copyLabel === 'Copied', JSON.stringify(st.copyLabel));
      await page.waitForTimeout(1700);
      st = await panelState();
      check('the button goes back to Copy after a moment', st.open && st.copyLabel === 'Copy', JSON.stringify(st.copyLabel));

      // As on the suggestion card: an input method's own Escape is not the
      // panel's, and the repeats of a held one are not the page's.
      await page.evaluate(() => {
        window.__pkEscapes = 0;
        window.addEventListener('keydown', (event) => { if (event.key === 'Escape') window.__pkEscapes++; });
        document.body.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 229, isComposing: true, bubbles: true, cancelable: true, composed: true }));
      });
      check('Escape during a composition leaves the panel open and reaches the page',
        (await panelState()).open && (await page.evaluate(() => window.__pkEscapes)) === 1);
      if (!(await panelState()).open) {
        await select();
        await page.waitForTimeout(400);
      }
      await page.evaluate(() => { window.__pkEscapes = 0; });
      await page.keyboard.down('Escape');
      await page.keyboard.down('Escape');
      await page.keyboard.up('Escape');
      await page.waitForTimeout(150);
      check('Escape closes it', !(await panelState()).open);
      check('and held down, its repeats do not reach the page', (await page.evaluate(() => window.__pkEscapes)) === 0);
      await page.keyboard.press('Escape');
      check('a fresh Escape does', (await page.evaluate(() => window.__pkEscapes)) === 1);
    }

    // Reopened: a pointer press outside closes it, one inside does not.
    await select();
    await page.waitForTimeout(400);
    st = await panelState();
    check('a second run replaces the panel, never stacks one', st.open && st.panels === 1, `${st.panels} panel(s)`);
    if (st.open) {
      await page.mouse.move(st.box.x + 20, st.box.y + 20);
      await page.mouse.down();
      await page.mouse.up();
      await page.waitForTimeout(100);
      check('a press inside the panel keeps it open', (await panelState()).open);
      const outside = { x: st.box.x > 40 ? 10 : st.vw - 10, y: 10 };
      await page.mouse.click(outside.x, outside.y);
      await page.waitForTimeout(150);
      check('a press outside closes it', !(await panelState()).open);
    }

    await select();
    await page.waitForTimeout(400);
    st = await panelState();
    if (st.open) {
      await page.mouse.click(st.closeCentre.x, st.closeCentre.y);
      await page.waitForTimeout(150);
      check('the close button closes it', !(await panelState()).open);
    }

    // When the selection has gone from the page there is nowhere to anchor it:
    // the result is copied, as it was before the panel existed.
    await page.evaluate(() => {
      window.__pkRunBefore = () => { document.getElementById('readonly').hidden = true; };
    });
    await select();
    await page.waitForTimeout(500);
    const gone = await page.evaluate(async () => {
      const shadow = document.getElementById('proofkey-root').shadowRoot;
      const toasts = [...shadow.querySelectorAll('.pk-toast')].map((t) => t.textContent);
      const panel = shadow.querySelector('.pk-result');
      document.getElementById('readonly').hidden = false;
      window.__pkRunBefore = null;
      return { toasts, shown: !!panel && !panel.hidden, clip: await navigator.clipboard.readText().catch(() => '') };
    });
    check('with the selection gone the result is copied instead',
      !gone.shown && gone.clip === REPLY && gone.toasts.some((t) => /Copied/.test(t)), JSON.stringify(gone));

    // A composer the page draws again while the request is out: the old field
    // still held the text it was read with, so the rewrite went into a field
    // nobody can see, "Applied." was said over the untouched one, and the
    // result was gone.
    await page.goto(`${BASE}?field=plain`, { waitUntil: 'load' });
    await page.waitForTimeout(400);
    await page.evaluate(async () => {
      await navigator.clipboard.writeText('');
      window.__pkRunReply = { text: 'The rewritten message.' };
      window.__pkRunBefore = () => {
        const old = document.getElementById('single');
        const fresh = old.cloneNode();
        fresh.value = old.value;
        old.replaceWith(fresh);
      };
      document.getElementById('single').focus();
      window.__pkSent.length = 0;
      window.__pkInvoke('fix-grammar');
    });
    await page.waitForTimeout(700);
    const redrawn = await page.evaluate(async () => {
      window.__pkRunReply = null;
      window.__pkRunBefore = null;
      const toasts = [...document.getElementById('proofkey-root').shadowRoot.querySelectorAll('.pk-toast')].map((t) => t.textContent);
      return { toasts, counted: window.__pkSent.includes('proofkey:applied'), clip: await navigator.clipboard.readText().catch(() => '') };
    });
    check('a field replaced while the request was out is not called applied',
      !redrawn.counted && !redrawn.toasts.some((t) => t.startsWith('Applied')), JSON.stringify(redrawn));
    check('and the result is on the clipboard', redrawn.clip === 'The rewritten message.', JSON.stringify(redrawn));

    // The user goes on to another field while the provider answers. The write
    // needs the focus and kept it, so the next words went into the field left
    // behind. Rich editors write over several frames, plain fields at once.
    for (const [field, id] of [['chat', 'chat'], ['rich', 'rich']]) {
      for (const other of ['textarea', 'div']) {
        await page.goto(`${BASE}?field=${field}`, { waitUntil: 'load' });
        await page.waitForTimeout(400);
        await page.evaluate(([own, tag]) => {
          const second = document.createElement(tag);
          second.id = 'second';
          if (tag === 'div') second.contentEditable = 'true';
          second.style.cssText = 'display:block;width:300px;height:60px';
          document.body.prepend(second);
          window.__pkRunReply = { text: 'The rewritten message.' };
          window.__pkRunBefore = () => new Promise((resolve) => setTimeout(resolve, 400));
          document.getElementById(own).focus();
          window.__pkInvoke('fix-grammar');
        }, [id, other]);
        await page.locator('#second').click();
        await page.keyboard.type('hello wrld');
        await page.keyboard.press('ArrowLeft');
        await page.waitForTimeout(900);
        await page.keyboard.type('o');
        const moved = await page.evaluate((own) => {
          const text = (el) => el.value ?? el.innerText;
          return { first: text(document.getElementById(own)).trim(), second: text(document.getElementById('second')), focus: document.activeElement.id };
        }, id);
        check(`${id}: rewritten while the user types in another ${other}, which keeps the focus and the caret`,
          moved.first === 'The rewritten message.' && moved.second === 'hello wrlod' && moved.focus === 'second', JSON.stringify(moved));
      }
    }
    // The same, with the key pressed while the write is under way: its frames
    // are made slow here. A letter goes where the user is typing and the write
    // gives up; Shift alone stops nothing, and must not send the write there.
    for (const key of ['x', 'Shift']) {
      await page.goto(`${BASE}?field=rich`, { waitUntil: 'load' });
      await page.waitForTimeout(400);
      const untouched = await page.evaluate(() => {
        const second = document.createElement('textarea');
        second.id = 'second';
        second.style.cssText = 'display:block;width:300px;height:60px';
        document.body.prepend(second);
        window.__pkRunReply = { text: 'The rewritten message.' };
        window.__pkRunBefore = () => new Promise((resolve) => setTimeout(resolve, 400));
        document.getElementById('rich').focus();
        window.__pkInvoke('fix-grammar');
        return document.getElementById('rich').innerText.trim();
      });
      await page.locator('#second').click();
      await page.keyboard.type('hello');
      await page.evaluate(() => {
        const frame = window.requestAnimationFrame.bind(window);
        window.requestAnimationFrame = (callback) => frame(() => setTimeout(() => callback(performance.now()), 200));
      });
      await page.waitForFunction(() => document.activeElement?.id === 'rich', null, { timeout: 3000 }).catch(() => {});
      const during = await page.evaluate(() => document.activeElement?.id);
      await page.keyboard.press(key);
      await page.waitForTimeout(2000);
      const after = await page.evaluate(() => ({
        first: document.getElementById('rich').innerText.trim(),
        second: document.getElementById('second').value,
        focus: document.activeElement.id,
      }));
      check(`${key} pressed in another field during the write ${key === 'x' ? 'is typed there' : 'leaves the write where it was'}`,
        during === 'rich' && after.focus === 'second' && after.second === (key === 'x' ? 'hellox' : 'hello') &&
          after.first === (key === 'x' ? untouched : 'The rewritten message.'), JSON.stringify({ during, ...after }));
    }
    await page.evaluate(() => { window.__pkRunReply = null; window.__pkRunBefore = null; });
  }

  // UX & coordination checks for auto-correction, pause timings, suggestion
  // interaction, and full-text shortcut execution.
  if (part('ux')) {
    console.log('\nux — finished sentence checks on the first pause (no settle wait):');
    {
      await page.goto(`${BASE}?field=chat`, { waitUntil: 'load' });
      await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
      await page.evaluate(() => {
        window.__pkState = { ...window.__pkState, debounceMs: 120, settleMs: 2500 };
        window.__pkFireStorageChange();
        window.__pkChecked.length = 0;
        const field = document.getElementById('chat');
        field.focus();
        field.value = 'I went to teh meating.';
        field.setSelectionRange(field.value.length, field.value.length);
        field.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
      });
      // Well past debounceMs (120ms) and well before settleMs (2500ms).
      await page.waitForTimeout(450);
      const checked = await page.evaluate(() => [...window.__pkChecked]);
      check(
        'a sentence ending with a period checks on the ordinary pause, not settle',
        checked.includes('I went to teh meating.'),
        JSON.stringify(checked),
      );
    }

    console.log('\nux — auto-correct stands down while a suggestion card is open:');
    {
      await page.goto(`${BASE}?field=plain`, { waitUntil: 'load' });
      await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(600);
      // Open a suggestion card on sentence 1 (which stays cached), then turn
      // autoCorrect on and add an unchecked sentence with a typo after it.
      // When that new sentence is checked while the card is still open,
      // auto-correct must stand down instead of rewriting behind the card.
      const before = await page.evaluate(probe, ['plain', MIRRORED]);
      const rect = before.marks[0]?.rect;
      check('suggestion underline present to open card', !!rect);
      if (rect) {
        await page.mouse.click(rect.x + rect.w / 2, rect.y + rect.h / 2);
        await page.waitForTimeout(200);
        await page.evaluate(() => {
          window.__pkState = { ...window.__pkState, autoCorrect: true };
          window.__pkFireStorageChange();
          const field = document.getElementById('plain');
          field.focus();
          field.value = `${field.value} The meating is on thursday.`;
          field.setSelectionRange(field.value.length, field.value.length);
          field.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
        });
        const expected = await page.inputValue('#plain');
        await page.waitForTimeout(900);
        const afterVal = await page.inputValue('#plain');
        const stillOpen = await page.evaluate(cardProbe);
        check(
          'open suggestion card prevents auto-correct from rewriting underneath it',
          afterVal === expected && stillOpen !== null,
          `changed=${afterVal !== expected}, cardOpen=${stillOpen !== null}`,
        );
      }
    }

    console.log('\nux — suggestion card navigation and waiting badge click:');
    {
      await page.goto(`${BASE}?field=plain`, { waitUntil: 'load' });
      await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(600);
      const before = await page.evaluate(probe, ['plain', MIRRORED]);
      const rect = before.marks[0]?.rect;
      if (rect) {
        await page.mouse.click(rect.x + rect.w / 2, rect.y + rect.h / 2);
        await page.waitForTimeout(200);
        const firstCard = await page.evaluate(() => {
          const shadow = document.getElementById('proofkey-root')?.shadowRoot;
          return {
            before: shadow?.querySelector('.pk-card__before')?.textContent,
            pager: shadow?.querySelector('.pk-card__pager')?.textContent ?? null,
            hasNext: !!shadow?.querySelector('.pk-card__nav--next'),
          };
        });
        check(
          'card shows suggestion position when multiple suggestions exist',
          !!firstCard.pager && firstCard.pager.includes('1 / ') && firstCard.hasNext,
          JSON.stringify(firstCard),
        );
        await page.evaluate(() => {
          document.getElementById('proofkey-root')?.shadowRoot?.querySelector('.pk-card__nav--next')?.click();
        });
        await page.waitForTimeout(150);
        const secondCard = await page.evaluate(() => {
          const shadow = document.getElementById('proofkey-root')?.shadowRoot;
          return {
            before: shadow?.querySelector('.pk-card__before')?.textContent,
            pager: shadow?.querySelector('.pk-card__pager')?.textContent ?? null,
          };
        });
        check(
          'clicking next steps to the second suggestion without hunting for underlines',
          secondCard.before !== firstCard.before && !!secondCard.pager?.includes('2 / '),
          JSON.stringify(secondCard),
        );
      }

      // Clicking a "waiting" badge runs the settle check immediately instead of waiting out settleMs.
      await page.goto(`${BASE}?field=chat`, { waitUntil: 'load' });
      await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
      await page.evaluate(() => {
        window.__pkState = { ...window.__pkState, debounceMs: 100, settleMs: 5000 };
        window.__pkFireStorageChange();
        window.__pkChecked.length = 0;
        const field = document.getElementById('chat');
        field.focus();
        field.value = 'we need to check teh meating soon';
        field.setSelectionRange(field.value.length, field.value.length);
        field.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
      });
      await page.waitForTimeout(300);
      const waitingBadge = await page.evaluate(() =>
        document.getElementById('proofkey-root')?.shadowRoot?.querySelector('.pk-badge')?.className ?? '',
      );
      check('unterminated sentence sits on waiting badge before settle', waitingBadge.includes('pk-badge--waiting'), waitingBadge);
      // A check spends the user's key, so a page script's `.click()` on the
      // badge must not start one; the user's click does.
      const checkedBefore = await page.evaluate(() => window.__pkChecked.length);
      await page.evaluate(() => {
        document.getElementById('proofkey-root')?.shadowRoot?.querySelector('.pk-badge')?.click();
      });
      await page.waitForTimeout(300);
      const scripted = await page.evaluate(() => window.__pkChecked.length) - checkedBefore;
      check('a page script clicking the waiting badge starts no check', scripted === 0, `${scripted} sentence(s) checked`);
      await page.locator('#proofkey-root .pk-badge').click();
      await page.waitForTimeout(300);
      const afterClick = await page.evaluate(probe, ['chat', MIRRORED]);
      check('clicking the waiting badge checks immediately', afterClick.marks.length > 0, `${afterClick.marks.length} mark(s)`);
    }

    console.log('\nux — shortcut (Ctrl+Shift+K) coordinates with live + auto-correct:');
    {
      await page.goto(`${BASE}?field=chat&auto`, { waitUntil: 'load' });
      await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(600);

      // Paste new text with typos, then IMMEDIATELY invoke the full-text shortcut
      // with a slow run reply so live auto-correct would otherwise race and modify
      // the field mid-flight, causing invoke() to fail with "The text changed".
      await page.evaluate(() => {
        window.__pkSent.length = 0;
        window.__pkChecked.length = 0;
        window.__pkRunBefore = () => new Promise((resolve) => setTimeout(resolve, 650));
        const field = document.getElementById('chat');
        field.focus();
        field.value = 'The meating is on thursday. Also we should of finished the projet.';
        field.setSelectionRange(field.value.length, field.value.length);
        field.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste' }));
        window.__pkInvoke('fix-grammar');
      });
      await page.waitForTimeout(1200);

      const res = await page.evaluate(() => {
        const shadow = document.getElementById('proofkey-root')?.shadowRoot;
        const badge = shadow?.querySelector('.pk-badge');
        const toasts = [...(shadow?.querySelectorAll('.pk-toast') ?? [])].map((t) => t.textContent);
        const fixedMarks = [...(shadow?.querySelectorAll('.pk-fixed') ?? [])].map((m) => m.textContent);
        const checks = window.__pkSent.filter((t) => t === 'proofkey:check').length;
        window.__pkRunBefore = null;
        return {
          value: document.getElementById('chat').value,
          badgeText: badge?.textContent ?? null,
          badgeClass: badge?.className ?? '',
          toasts,
          fixedMarks,
          checks,
        };
      });
      check(
        'shortcut succeeds without live auto-correct racing and aborting it',
        res.value === 'The meeting is on Thursday. Also we should have finished the project.' &&
          res.toasts.some((t) => /Applied/.test(t)),
        JSON.stringify({ value: res.value, toasts: res.toasts }),
      );
      check(
        'no redundant live check was sent during or right after fix-grammar shortcut',
        res.checks === 0,
        `${res.checks} live check(s)`,
      );
      check(
        'badge settles cleanly on ✓ right after the shortcut rewrite',
        res.badgeText === '✓' && res.badgeClass.includes('pk-badge--clean'),
        JSON.stringify({ badgeText: res.badgeText, badgeClass: res.badgeClass }),
      );
      check(
        'corrected words receive a transient in-place highlight flash',
        res.fixedMarks.length > 0,
        JSON.stringify(res.fixedMarks),
      );
    }

    console.log('\nux — Ctrl+Shift+K on part of a sentence leaves the rest of it checked:');
    {
      await page.goto(`${BASE}?field=chat`, { waitUntil: 'load' });
      await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(400);
      // Only the second half is selected and rewritten. The sentence it sits in
      // used to be recorded clean as a whole, so the error in the half nobody
      // selected was never underlined.
      await page.evaluate(() => {
        const field = document.getElementById('chat');
        field.focus();
        field.value = 'The meating ran long and we should of finished the projet.';
        field.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste' }));
        field.setSelectionRange(field.value.indexOf('we should'), field.value.length);
        window.__pkInvoke('fix-grammar');
      });
      await page.waitForTimeout(1500);
      const partial = await page.evaluate(probe, ['chat', MIRRORED]);
      check('the selected half is rewritten',
        partial.fieldText === 'The meating ran long and we should have finished the project.', JSON.stringify(partial.fieldText));
      check('and the error in the half nobody selected is still underlined',
        partial.marks.some((mark) => mark.text === 'meating'), JSON.stringify(partial.marks.map((m) => m.text)));
    }

    console.log('\nux — auto-correct does not re-check its own edits and flashes fixed words:');
    {
      await page.goto(`${BASE}?field=chat&auto`, { waitUntil: 'load' });
      await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(500);
      await page.evaluate(() => {
        window.__pkSent.length = 0;
        const field = document.getElementById('chat');
        field.focus();
        field.value = 'The meating is on thursday.';
        field.setSelectionRange(field.value.length, field.value.length);
        field.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste' }));
      });
      await page.waitForTimeout(900);
      const after = await page.evaluate(() => {
        const shadow = document.getElementById('proofkey-root')?.shadowRoot;
        return {
          value: document.getElementById('chat').value,
          checks: window.__pkSent.filter((t) => t === 'proofkey:check').length,
          toast: shadow?.querySelector('.pk-toast__text')?.textContent ?? '',
          fixedMarks: [...(shadow?.querySelectorAll('.pk-fixed') ?? [])].map((m) => m.textContent),
        };
      });
      check('auto-correct fixed both words', after.value === 'The meeting is on Thursday.', JSON.stringify(after.value));
      check('only one check request was needed (own writes did not re-trigger checking)', after.checks === 1, `${after.checks} check(s)`);
      check('toast previews what changed in reading order',
        after.toast.startsWith('Corrected 2 words') && after.toast.includes('meating') && after.toast.includes('Thursday'),
        JSON.stringify(after.toast));
      check('fixed words flash gently in place', after.fixedMarks.length === 2, JSON.stringify(after.fixedMarks));
    }
  }


  // Apply all: every suggestion on screen written in one click, from what is
  // already cached. It has to earn the same text as applying them one by one,
  // send no check for its own writes, and leave an Undo that puts back the exact
  // text and its underlines — again without asking the model.
  if (part('apply-all')) {
    const openCard = async (id) => {
      const state = await page.evaluate(probe, [id, MIRRORED]);
      const rect = await firstUnderline(page, state);
      if (rect) {
        await page.mouse.click(rect.x + rect.w / 2, rect.y + rect.h / 2);
        await page.waitForTimeout(200);
      }
      return { state, rect };
    };
    const cardState = () => page.evaluate(() => {
      const shadow = document.getElementById('proofkey-root')?.shadowRoot;
      const card = shadow?.querySelector('.pk-card');
      const button = shadow?.querySelector('.pk-card .pk-btn--apply-all');
      const rect = button?.getBoundingClientRect();
      return {
        open: !!card && !card.hidden,
        text: button?.textContent ?? null,
        at: rect ? { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 } : null,
      };
    });
    const afterState = (id) => page.evaluate((fieldId) => {
      const shadow = document.getElementById('proofkey-root')?.shadowRoot;
      const field = document.getElementById(fieldId);
      const badge = shadow?.querySelector('.pk-badge');
      return {
        value: field.value ?? field.innerText,
        badgeText: badge?.textContent ?? null,
        badgeClass: badge?.className ?? '',
        checks: window.__pkSent.filter((t) => t === 'proofkey:check').length,
        fixedMarks: [...(shadow?.querySelectorAll('.pk-fixed') ?? [])].map((m) => m.textContent),
        toast: shadow?.querySelector('.pk-toast__text')?.textContent ?? '',
        undo: [...(shadow?.querySelectorAll('.pk-toast__action') ?? [])].some((b) => b.textContent === 'Undo'),
      };
    }, id);

    console.log('\napply all — not offered for a single suggestion:');
    {
      await page.goto(`${BASE}?field=chat`, { waitUntil: 'load' });
      await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
      await page.evaluate(paste, ['chat', 'The meating is at noon.']);
      await page.waitForTimeout(900);
      const { state, rect } = await openCard('chat');
      const card = await cardState();
      check('one suggestion underlined', underlineCount(state) === 1, `${underlineCount(state)} underline(s)`);
      check('card opens on it', !!rect && card.open, JSON.stringify(card));
      check('no Apply all button with one suggestion', card.open && card.text === null, JSON.stringify(card.text));
    }

    console.log('\napply all — textarea, then Undo:');
    {
      const TEXT = 'The meating is on thursday. Also we should of finished the projet.';
      await page.goto(`${BASE}?field=chat`, { waitUntil: 'load' });
      await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
      await page.evaluate(paste, ['chat', TEXT]);
      await page.waitForTimeout(900);
      const expected = await page.evaluate((text) => window.__pkCorrect(text), TEXT);
      const { state } = await openCard('chat');
      const n = underlineCount(state);
      const card = await cardState();
      check('several suggestions underlined', n >= 2, `${n} underline(s)`);
      check('card offers Apply all (N)', card.text === `Apply all (${n})`, JSON.stringify(card.text));

      if (card.at) {
        await page.evaluate(() => { window.__pkSent.length = 0; });
        await page.mouse.click(card.at.x, card.at.y);
        await page.waitForTimeout(600);
        const after = await afterState('chat');
        const probed = await page.evaluate(probe, ['chat', MIRRORED]);
        check('every suggestion is written', after.value === expected, JSON.stringify({ got: after.value, expected }));
        check('no underline is left', underlineCount(probed) === 0, `${underlineCount(probed)} underline(s)`);
        check('badge reads ✓',
          after.badgeText === '✓' && after.badgeClass.includes('pk-badge--clean'),
          JSON.stringify({ badgeText: after.badgeText, badgeClass: after.badgeClass }));
        check('no check request is sent for its own writes', after.checks === 0, `${after.checks} check(s)`);
        check('fixed words flash in place', after.fixedMarks.length > 0, JSON.stringify(after.fixedMarks));
        check('toast says how many and offers Undo',
          after.toast === `Applied ${n} suggestions` && after.undo,
          JSON.stringify({ toast: after.toast, undo: after.undo }));

        await page.locator('#proofkey-root .pk-toast__action', { hasText: 'Undo' }).click();
        await page.waitForTimeout(600);
        const undone = await afterState('chat');
        const reprobed = await page.evaluate(probe, ['chat', MIRRORED]);
        check('Undo restores the exact original text', undone.value === TEXT, JSON.stringify(undone.value));
        check('and its underlines, from cache', underlineCount(reprobed) === n, `${underlineCount(reprobed)} of ${n} underline(s)`);
        check('still without a check request', undone.checks === 0, `${undone.checks} check(s)`);
      }
    }

    console.log('\napply all — Undo of a deletion checks surrounding context:');
    {
      const TEXT = 'This is is fine. The meating is here.';
      const installDeletionStub = () => page.evaluate(() => {
        const origSend = window.chrome.runtime.sendMessage;
        window.chrome.runtime.sendMessage = async (message) => {
          if (message.type === 'proofkey:check') {
            window.__pkSent.push(message.type);
            return {
              ok: true,
              value: {
                corrections: message.sentences.map((s) =>
                  s.replace(/\bis is\b/g, 'is').replace(/\bmeating\b/g, 'meeting')),
              },
            };
          }
          return origSend(message);
        };
      });

      await page.goto(`${BASE}?field=chat`, { waitUntil: 'load' });
      await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
      await installDeletionStub();
      await page.evaluate(paste, ['chat', TEXT]);
      await page.waitForTimeout(900);
      await openCard('chat');
      const card1 = await cardState();
      check('Apply all (2) offered with deletion + spelling fix', card1.text === 'Apply all (2)', JSON.stringify(card1.text));
      if (card1.at) {
        await page.mouse.click(card1.at.x, card1.at.y);
        await page.waitForTimeout(600);
        check('both fixes applied', (await afterState('chat')).value === 'This is fine. The meeting is here.');
        await page.locator('#proofkey-root .pk-toast__action', { hasText: 'Undo' }).click();
        await page.waitForTimeout(600);
        check('Undo without editing restores both fixes cleanly', (await afterState('chat')).value === TEXT, JSON.stringify((await afterState('chat')).value));
      }

      await page.goto(`${BASE}?field=chat`, { waitUntil: 'load' });
      await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
      await installDeletionStub();
      await page.evaluate(paste, ['chat', TEXT]);
      await page.waitForTimeout(900);
      await openCard('chat');
      const card2 = await cardState();
      if (card2.at) {
        await page.mouse.click(card2.at.x, card2.at.y);
        await page.waitForTimeout(600);
        await page.evaluate(paste, ['chat', 'Today This is fine. The meeting is here.']);
        await page.waitForTimeout(100);
        await page.locator('#proofkey-root .pk-toast__action', { hasText: 'Undo' }).click();
        await page.waitForTimeout(600);
        const refused = await afterState('chat');
        check('Undo after prepending text refuses to corrupt the deletion offset',
          refused.value === 'Today This is fine. The meeting is here.',
          JSON.stringify(refused.value));
        check('and tells the user to use Ctrl+Z',
          refused.toast === 'The text has changed since — use Ctrl+Z to undo.',
          JSON.stringify(refused.toast));
      }
    }

    console.log('\napply all — rich text keeps its formatting:');
    {
      await page.goto(`${BASE}?field=rich`, { waitUntil: 'load' });
      await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(600);
      // `#rich` wraps its HTML source across a newline before "to do.", which
      // `flatten` keeps as a line break, so `capitaliseSentences` adds a 4th
      // suggestion ("to" -> "To") that `innerText` (which collapses source
      // whitespace) does not show to `__pkCorrect`.
      const expected = await page.evaluate(() =>
        window.__pkCorrect(document.getElementById('rich').innerText).replace('more to do.', 'more To do.'));
      const { state } = await openCard('rich');
      const n = underlineCount(state);
      const card = await cardState();
      check('card offers Apply all (N) on rich text', n >= 2 && card.text === `Apply all (${n})`,
        JSON.stringify({ n, text: card.text }));
      if (card.at) {
        await page.evaluate(() => { window.__pkSent.length = 0; });
        await page.mouse.click(card.at.x, card.at.y);
        await page.waitForTimeout(600);
        const after = await afterState('rich');
        const probed = await page.evaluate(probe, ['rich', MIRRORED]);
        check('every suggestion is written', after.value.trim() === expected.trim(),
          JSON.stringify({ got: after.value, expected }));
        check('bold survives', probed.hasStrong);
        check('no highlight is left', probed.highlightCounts === 0, `${probed.highlightCounts} highlight(s)`);
        check('badge reads ✓',
          after.badgeText === '✓' && after.badgeClass.includes('pk-badge--clean'),
          JSON.stringify({ badgeText: after.badgeText, badgeClass: after.badgeClass }));
        check('no check request is sent for its own writes', after.checks === 0, `${after.checks} check(s)`);
      }
    }
  }

  // Where a toast lands. It used to sit in the viewport's bottom-right corner,
  // which is exactly where WhatsApp Web, Gmail, Slack, ChatGPT, Messenger and
  // Telegram put their Send button, and "Applied." turned up there the moment a
  // fix finished: over the very button the user was about to press. It now
  // hangs off the field being written in, and only falls back to the corner
  // when no field has focus.
  // F8 and Shift+F8 walk the suggestions without the mouse. The caret stays in
  // the field; Ctrl+Enter applies the one shown.
  if (part('review-keys')) {
    const TEXT = 'The meating is on thursday. Also we should of finished the projet.';
    const state = (id = 'chat') => page.evaluate((fieldId) => {
      const shadow = document.getElementById('proofkey-root')?.shadowRoot;
      const card = shadow?.querySelector('.pk-card');
      const field = document.getElementById(fieldId);
      return {
        open: !!card && !card.hidden,
        before: card?.querySelector('.pk-card__before')?.textContent ?? null,
        pager: card?.querySelector('.pk-card__pager')?.textContent ?? null,
        said: shadow?.querySelector('[role="status"].pk-said')?.textContent ?? '',
        focused: document.activeElement === field,
        value: field.value ?? field.innerText,
        f8: window.__pkF8 ?? 0,
        checks: window.__pkSent.filter((type) => type === 'proofkey:check').length,
      };
    }, id);
    const press = async (key, id) => {
      await page.keyboard.press(key);
      await page.waitForTimeout(150);
      return state(id);
    };
    const load = async (id, text) => {
      await page.goto(`${BASE}?field=${id}`, { waitUntil: 'load' });
      await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
      await page.evaluate(paste, [id, text]);
      await page.waitForTimeout(900);
      await page.evaluate(() => {
        window.__pkF8 = 0;
        window.addEventListener('keydown', (event) => { if (event.key === 'F8') window.__pkF8++; });
      });
    };

    console.log('\nreview keys — F8 walks the suggestions of a textarea:');
    await load('chat', TEXT);
    const checksBefore = (await state()).checks;
    const first = await press('F8');
    const total = Number(first.pager?.split('/')[1] ?? 0);
    check('F8 opens the first suggestion', first.open && first.pager === `1 / ${total}` && total >= 3, JSON.stringify(first));
    check('the caret stays in the field', first.focused);
    check('the page does not get the key', first.f8 === 0, `${first.f8} seen`);
    check('a screen reader is told what it says', first.said.includes('meating') && first.said.includes(`1 of ${total}`), first.said);
    const second = await press('F8');
    check('F8 again goes to the next', second.pager === `2 / ${total}` && second.before !== first.before, JSON.stringify(second.pager));
    const back = await press('Shift+F8');
    check('Shift+F8 goes back', back.pager === `1 / ${total}`, JSON.stringify(back.pager));
    const round = await press('Shift+F8');
    check('and round from the first to the last', round.pager === `${total} / ${total}`, JSON.stringify(round.pager));
    await press('F8');
    const applied = await press('Control+Enter');
    check('Ctrl+Enter applies the one shown', !applied.open && applied.value.startsWith('The meeting'), JSON.stringify(applied.value));
    const after = await press('F8');
    check('F8 then goes on to the one after it', after.open && after.before === second.before, JSON.stringify([after.before, second.before]));
    await press('Escape');
    const skipped = await press('F8');
    check('Escape skips one', skipped.open && skipped.before !== after.before, JSON.stringify([skipped.before, after.before]));
    check('and walking sends no request', skipped.checks === checksBefore, `${skipped.checks - checksBefore} sent`);

    // A page script's keypress is not the user's, as for every other key here.
    await press('Escape');
    await page.evaluate(() => document.getElementById('chat').dispatchEvent(
      new KeyboardEvent('keydown', { key: 'F8', code: 'F8', bubbles: true, cancelable: true, composed: true })));
    await page.waitForTimeout(150);
    check('a page script\'s F8 opens nothing', !(await state()).open);

    console.log('\nreview keys — IME composition and held Escape guard:');
    {
      await load('chat', TEXT);
      await page.evaluate(() => {
        window.__pkEscapes = 0;
        window.addEventListener('keydown', (event) => {
          if (event.key === 'Escape') window.__pkEscapes++;
        });
      });
      await press('F8');
      check('card opens for Escape guard tests', (await state()).open);

      // Escape during IME composition leaves card open and reaches the page.
      await page.evaluate(() => {
        window.__pkEscapes = 0;
        document.getElementById('chat').dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 229, isComposing: true, bubbles: true, cancelable: true, composed: true }),
        );
      });
      await page.waitForTimeout(150);
      const duringIme = await page.evaluate(() => ({
        open: !document.getElementById('proofkey-root')?.shadowRoot?.querySelector('.pk-card')?.hidden,
        escapes: window.__pkEscapes,
      }));
      check('Escape during IME composition leaves card open and reaches the page',
        duringIme.open && duringIme.escapes === 1,
        JSON.stringify(duringIme));

      // Trusted Escape closes card; held repeat Escape is swallowed; fresh non-repeat Escape reaches the page.
      await page.evaluate(() => { window.__pkEscapes = 0; });
      await page.keyboard.down('Escape');
      await page.keyboard.down('Escape');
      await page.keyboard.up('Escape');
      await page.waitForTimeout(100);
      const afterRepeat = await page.evaluate(() => ({
        open: !document.getElementById('proofkey-root')?.shadowRoot?.querySelector('.pk-card')?.hidden,
        escapes: window.__pkEscapes,
      }));
      check('held Escape repeat after closing card is swallowed',
        !afterRepeat.open && afterRepeat.escapes === 0,
        JSON.stringify(afterRepeat));

      await page.keyboard.press('Escape');
      await page.waitForTimeout(100);
      const afterFresh = await page.evaluate(() => window.__pkEscapes);
      check('fresh non-repeat Escape reaches the page', afterFresh === 1, `${afterFresh}`);
    }

    console.log('\nreview keys — F8 is the page\'s when there is nothing to review:');
    await load('chat', 'Everything is fine here.');
    const clean = await press('F8');
    check('no card, and the page gets the key', !clean.open && clean.f8 === 1, JSON.stringify(clean));

    console.log('\nreview keys — a suggestion scrolled out of sight is brought into it:');
    for (const id of ['chat', 'rich']) {
      await load(id, `The meating is at noon. ${'Then we eat lunch together. '.repeat(120)}`);
      await page.evaluate((fieldId) => {
        const field = document.getElementById(fieldId);
        field.style.cssText += ';height:120px;overflow:auto;display:block';
        field.scrollTop = field.scrollHeight;
      }, id);
      await page.waitForTimeout(150);
      const scrolled = await page.evaluate((fieldId) => document.getElementById(fieldId).scrollTop, id);
      const shown = await press('F8', id);
      const place = await page.evaluate((fieldId) => {
        const field = document.getElementById(fieldId);
        const card = document.getElementById('proofkey-root').shadowRoot.querySelector('.pk-card').getBoundingClientRect();
        const box = field.getBoundingClientRect();
        return { scrollTop: field.scrollTop, cardTop: card.top, cardBottom: card.bottom, top: box.top, bottom: box.bottom };
      }, id);
      check(`${id}: the field scrolls back to it`, scrolled > 100 && shown.before === 'meating' && place.scrollTop < 40, JSON.stringify([scrolled, shown.before, place]));
      check(`${id}: and the card is beside it`, shown.open && place.cardTop < place.bottom + 8 && place.cardBottom > place.top - 8, JSON.stringify(place));
    }
  }

  if (part('toast-placement')) {
    console.log('\ntoast placement:');
    await page.setViewportSize({ width: 700, height: 820 });
    const fmt = (r) => r ? `${Math.round(r.x)},${Math.round(r.y)} ${Math.round(r.w)}x${Math.round(r.h)}` : 'none';
    const overlap = (a, b) => a.x < b.right && b.x < a.right && a.y < b.bottom && b.y < a.bottom;
    const near = (a, b) => Math.abs(a - b) <= 1;

    // A page laid out by the test, with one field focused and a fix run on it.
    // `style` positions the field; `extra` adds whatever else the case needs.
    const showOn = async ({ style, dir = 'ltr', extra = '', pageStyle = '' }) => {
      await page.goto(`${BASE}?field=plain`, { waitUntil: 'load' });
      await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(300);
      await page.evaluate(({ style, dir, extra, pageStyle }) => {
        if (pageStyle) document.body.setAttribute('style', pageStyle);
        const wrap = document.createElement('div');
        wrap.innerHTML = `<textarea id="pk-place" dir="${dir}" style="${style}">Their is a problem here.</textarea>${extra}`;
        document.body.append(wrap);
        const field = document.getElementById('pk-place');
        // A field placed further down a long page is brought into view first,
        // as someone writing in it would have it.
        field.scrollIntoView({ block: 'center' });
        field.focus();
        field.setSelectionRange(field.value.length, field.value.length);
      }, { style, dir, extra, pageStyle });
      await page.evaluate(() => window.__pkInvoke('fix-grammar'));
      await page.waitForTimeout(500);
      return measure();
    };
    const measure = () => page.evaluate(() => {
      const toast = document.getElementById('proofkey-root')?.shadowRoot?.querySelector('.pk-toast');
      const field = document.getElementById('pk-place');
      const send = document.getElementById('pk-send');
      const b = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom };
      };
      return {
        toast: b(toast),
        text: toast?.textContent ?? '',
        field: b(field),
        send: b(send),
        vw: document.documentElement.clientWidth,
        vh: document.documentElement.clientHeight,
      };
    });

    // (1) WhatsApp's layout: a composer along the bottom, Send at its right.
    {
      const m = await showOn({
        style: 'position:fixed;left:10px;bottom:10px;width:calc(100% - 100px);height:44px;margin:0;box-sizing:border-box;',
        extra: '<button id="pk-send" style="position:fixed;right:10px;bottom:10px;width:70px;height:44px;">Send</button>',
      });
      await page.screenshot({ path: `${SHOTS}toast-placement-composer.png` });
      check('a toast is shown after a fix in a bottom composer', !!m.toast, JSON.stringify(m.text));
      if (m.toast) {
        check('it does not cover the Send button', !overlap(m.toast, m.send), `toast ${fmt(m.toast)}, send ${fmt(m.send)}`);
        check('nor the field being written in', !overlap(m.toast, m.field), `toast ${fmt(m.toast)}, field ${fmt(m.field)}`);
        check('it sits above the field', m.toast.bottom <= m.field.y, `toast bottom ${Math.round(m.toast.bottom)}, field top ${Math.round(m.field.y)}`);
      }
    }

    // (1b) The same composer grows upward as the user keeps typing lines right
    // after the fix: the toast has to move up with the field's top.
    {
      const m = await showOn({
        style: 'position:fixed;left:10px;bottom:10px;width:calc(100% - 100px);height:44px;margin:0;box-sizing:border-box;',
        extra: '<button id="pk-send" style="position:fixed;right:10px;bottom:10px;width:70px;height:44px;">Send</button>',
      });
      check('a toast is shown over the composer before it grows', !!m.toast, JSON.stringify(m.text));
      if (m.toast) {
        await page.evaluate(() => { document.getElementById('pk-place').style.height = '104px'; });
        await page.waitForTimeout(200);
        const grown = await measure();
        check('the composer really grew upward', grown.field.y <= m.field.y - 55,
          `field top ${Math.round(m.field.y)} -> ${Math.round(grown.field.y)}`);
        check('and the toast stays clear above its new top', !!grown.toast && grown.toast.bottom <= grown.field.y,
          grown.toast ? `toast bottom ${Math.round(grown.toast.bottom)}, field top ${Math.round(grown.field.y)}` : 'toast gone');
      }
    }

    // (2) A field along the top of the viewport: no room above, so below it.
    {
      const m = await showOn({ style: 'position:fixed;left:30px;top:6px;width:400px;height:44px;margin:0;' });
      check('a toast is shown for a field at the top', !!m.toast, JSON.stringify(m.text));
      if (m.toast) {
        check('it sits just below the field', m.toast.y >= m.field.bottom && m.toast.y <= m.field.bottom + 9,
          `toast top ${Math.round(m.toast.y)}, field bottom ${Math.round(m.field.bottom)}`);
        check('aligned to the field\'s left edge', near(m.toast.x, m.field.x), `toast x ${Math.round(m.toast.x)}, field x ${Math.round(m.field.x)}`);
      }
    }

    // (3) A right-to-left field: the toast starts where the text does.
    {
      const m = await showOn({ dir: 'rtl', style: 'position:fixed;left:60px;top:400px;width:420px;height:60px;margin:0;' });
      check('a toast is shown for an RTL field', !!m.toast, JSON.stringify(m.text));
      if (m.toast) {
        check('its right edge lines up with the field\'s right edge', near(m.toast.right, m.field.right),
          `toast right ${Math.round(m.toast.right)}, field right ${Math.round(m.field.right)}`);
        check('and it sits above the field', m.toast.bottom <= m.field.y, `toast bottom ${Math.round(m.toast.bottom)}, field top ${Math.round(m.field.y)}`);
      }
    }

    // (4) Nothing focused: the corner, exactly as before.
    {
      await page.goto(`${BASE}?field=plain`, { waitUntil: 'load' });
      await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(300);
      await page.evaluate(() => { document.activeElement?.blur(); });
      await page.evaluate(() => window.__pkToggleLive(false));
      await page.waitForTimeout(400);
      const m = await measure();
      check('with no field focused a toast is shown', !!m.toast, JSON.stringify(m.text));
      if (m.toast) {
        check('in the bottom-right corner, 20 px in', near(m.toast.right, m.vw - 20) && near(m.toast.bottom, m.vh - 20),
          `toast ${fmt(m.toast)}, viewport ${m.vw}x${m.vh}`);
      }
    }

    // (5) The page scrolls under a toast: it moves with the field.
    {
      const first = await showOn({
        pageStyle: 'min-height:3000px;',
        style: 'position:absolute;left:40px;top:1200px;width:420px;height:60px;margin:0;',
      });
      check('a toast is shown over a field mid-page', !!first.toast, JSON.stringify(first.text));
      if (first.toast) {
        check('above the field to begin with', near(first.toast.bottom, first.field.y - 8),
          `toast bottom ${Math.round(first.toast.bottom)}, field top ${Math.round(first.field.y)}`);
        await page.mouse.move(5, 5);
        await page.mouse.wheel(0, 120);
        await page.waitForTimeout(300);
        const moved = await measure();
        check('the page really scrolled', Math.abs(moved.field.y - first.field.y) > 50,
          `field top ${Math.round(first.field.y)} -> ${Math.round(moved.field.y)}`);
        check('and the toast followed the field', !!moved.toast && near(moved.toast.bottom, moved.field.y - 8),
          moved.toast ? `toast bottom ${Math.round(moved.toast.bottom)}, field top ${Math.round(moved.field.y)}` : 'toast gone');
      }
    }

    // (6) Gmail's and Outlook's shape: the composer is a frame on another
    // origin along the bottom, Send beside it. Focus inside it leaves this
    // document's activeElement on the <iframe>, which is no text field, and the
    // offer to allow the frame's origin went to the corner: onto Send.
    {
      await page.goto(`${BASE}?field=plain`, { waitUntil: 'load' });
      await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(300);
      await page.evaluate(() => {
        window.__pkFrameNeeded = true;
        const wrap = document.createElement('div');
        wrap.innerHTML =
          `<iframe id="pk-place" src="http://composer.mail-frame.localhost:${location.port}/tools/no-such-page" `
          + 'style="position:fixed;left:10px;bottom:10px;width:calc(100% - 100px);height:60px;margin:0;border:1px solid #999;box-sizing:border-box;"></iframe>'
          + '<button id="pk-send" style="position:fixed;right:10px;bottom:10px;width:70px;height:44px;">Send</button>';
        document.body.append(wrap);
        document.getElementById('pk-place').focus();
      });
      await page.waitForTimeout(500);
      const m = await measure();
      await page.screenshot({ path: `${SHOTS}toast-placement-frame-composer.png` });
      check('the frame offer is shown for a frame composer at the bottom', /Allow composer\.mail-frame\.localhost/.test(m.text), JSON.stringify(m.text));
      if (m.toast) {
        check('it does not cover the Send button beside the frame', !overlap(m.toast, m.send), `toast ${fmt(m.toast)}, send ${fmt(m.send)}`);
        check('it sits above the frame', m.toast.bottom <= m.field.y, `toast bottom ${Math.round(m.toast.bottom)}, frame top ${Math.round(m.field.y)}`);
        check('aligned to the frame\'s left edge', near(m.toast.x, m.field.x), `toast x ${Math.round(m.toast.x)}, frame x ${Math.round(m.field.x)}`);
      }
      await page.evaluate(() => { window.__pkFrameNeeded = false; });
    }

    // (7) A frame that fills the viewport (a page that is one editor frame):
    // no room above or below it, and pinned to the top it covered the frame's
    // own toolbar. The corner, as with nothing focused.
    {
      await page.goto(`${BASE}?field=plain`, { waitUntil: 'load' });
      await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(300);
      await page.evaluate(() => {
        window.__pkFrameNeeded = true;
        const wrap = document.createElement('div');
        wrap.innerHTML =
          `<iframe id="pk-place" src="http://composer.mail-frame.localhost:${location.port}/tools/no-such-page" `
          + 'style="position:fixed;left:0;top:0;width:100%;height:100%;margin:0;border:0;"></iframe>';
        document.body.append(wrap);
        document.getElementById('pk-place').focus();
      });
      await page.waitForTimeout(500);
      const m = await measure();
      check('the frame offer is shown for a frame filling the viewport', /Allow composer\.mail-frame\.localhost/.test(m.text), JSON.stringify(m.text));
      if (m.toast) {
        check('in the bottom-right corner, 20 px in', near(m.toast.right, m.vw - 20) && near(m.toast.bottom, m.vh - 20),
          `toast ${fmt(m.toast)}, viewport ${m.vw}x${m.vh}`);
      }
      await page.evaluate(() => { window.__pkFrameNeeded = false; });
    }

    // (8) Cross-origin iframe nested inside a same-origin iframe: focus inside
    // the inner frame must trigger proofkey:frame-offer for the inner origin.
    {
      await page.goto(`${BASE}?field=plain`, { waitUntil: 'load' });
      await page.waitForSelector('#pk-harness-ready', { timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(300);
      await page.evaluate(() => {
        window.__pkFrameNeeded = true;
        window.__pkOfferedOrigins = [];
        const origSend = window.chrome.runtime.sendMessage;
        window.chrome.runtime.sendMessage = async (message) => {
          if (message.type === 'proofkey:frame-offer') window.__pkOfferedOrigins.push(message.origin);
          return origSend(message);
        };
        const outer = document.createElement('iframe');
        outer.id = 'pk-outer-frame';
        outer.style.cssText = 'position:fixed;left:10px;bottom:10px;width:480px;height:120px;';
        document.body.append(outer);
        const doc = outer.contentDocument;
        doc.open();
        doc.write(`<iframe id="pk-inner-frame" src="http://composer.mail-frame.localhost:${location.port}/tools/no-such-page" style="width:100%;height:100%;border:0;"></iframe>`);
        doc.close();
        doc.getElementById('pk-inner-frame').focus();
      });
      await page.waitForTimeout(500);
      const nested = await page.evaluate(() => ({
        origins: window.__pkOfferedOrigins,
        text: document.getElementById('proofkey-root')?.shadowRoot?.querySelector('.pk-toast__text')?.textContent ?? '',
      }));
      check('nested cross-origin iframe inside same-origin iframe triggers frame-offer for inner origin',
        nested.origins.some((o) => o.includes('composer.mail-frame.localhost')) && nested.text.includes('composer.mail-frame.localhost'),
        JSON.stringify(nested));
      await page.evaluate(() => { window.__pkFrameNeeded = false; });
    }
  }


  check('no uncaught page exceptions', pageErrors.length === 0, pageErrors.join('; ') || 'clean');

  await browser.close();
  console.log(failures === 0 ? '\nAll render checks passed.' : `\n${failures} check(s) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

(process.argv.includes('--parts') ? runParts() : run()).catch((error) => {
  console.error(error);
  process.exit(1);
});
