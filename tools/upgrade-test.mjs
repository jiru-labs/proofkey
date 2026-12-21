/**
 * Updates a real published release to the build in `dist`, in one profile, and
 * checks that what its user had set up is still there.
 *
 *     npm run build && npm run test:upgrade            # the latest GitHub release
 *     npm run build && npm run test:upgrade -- v0.1.26
 *     npm run build && npm run test:upgrade -- --self  # dist -> dist+1 (catches self-breakage before release)
 *
 * The extension test seeds storage by hand in the shape an earlier version is
 * believed to leave. This does not believe anything: the old release is set up
 * through its own settings page — a provider with a key and an extra header, a
 * second one ticked as Backup, a writing rule — and saved by its own code. Then
 * the files are swapped for `dist` under the same path, so the extension keeps
 * its id and profile, exactly as a store update does. Run it before a release
 * that touches storage; it needs `gh` and the network, so it is not in verify.
 *
 * The only stand-in is `permissions.request`, answered yes: Save asks for the
 * provider's site from a click, and that dialog never resolves headless.
 */

import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DIST = `${ROOT}dist`;
const WORK = await mkdtemp(join(tmpdir(), 'proofkey-upgrade-'));
const EXT = join(WORK, 'ext');
const PROFILE = join(WORK, 'profile');

let failures = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failures++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? ` — ${detail}` : ''}`);
};

const gh = (...args) => execFileSync('gh', args, { cwd: ROOT, encoding: 'utf8' }).trim();
const selfMode = process.argv[2] === '--self';
const tag = selfMode ? 'dist (self)' : (process.argv[2] ?? gh('release', 'view', '--json', 'tagName', '--jq', '.tagName'));

/** The release's own zip, unpacked: what the store hands an installed user. */
async function fetchRelease() {
  if (selfMode) {
    await cp(DIST, join(WORK, 'old'), { recursive: true });
    return join(WORK, 'old');
  }
  gh('release', 'download', tag, '--pattern', '*.zip', '--dir', WORK);
  const zip = execFileSync('sh', ['-c', `ls "${WORK}"/*.zip`], { encoding: 'utf8' }).trim();
  execFileSync('unzip', ['-q', zip, '-d', join(WORK, 'old')]);
  return join(WORK, 'old');
}

/**
 * `dist` with a version above the old one: Chromium only treats changed files
 * under the same path as an update — `onInstalled` with reason `update` — when
 * the version moved, and `main` keeps the released version until release time.
 */
async function newBuild(oldVersion) {
  const dir = join(WORK, 'new');
  await cp(DIST, dir, { recursive: true });
  const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'));
  if (manifest.version === oldVersion) {
    const parts = oldVersion.split('.').map(Number);
    parts[parts.length - 1] += 1;
    manifest.version = parts.join('.');
    await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  }
  return dir;
}

async function launch(from) {
  if (from) {
    await rm(EXT, { recursive: true, force: true });
    await cp(from, EXT, { recursive: true });
  }
  const context = await chromium.launchPersistentContext(PROFILE, {
    channel: 'chromium',
    headless: true,
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
  });
  let [worker] = context.serviceWorkers();
  if (!worker) worker = await context.waitForEvent('serviceworker');
  const page = await context.newPage();
  const optionsUrl = `chrome-extension://${new URL(worker.url()).host}/options/index.html`;
  // Restarting a persistent profile with an unpacked extension can trigger a
  // same-URL navigation while Chromium finishes settling the extension tab.
  try {
    await page.goto(optionsUrl);
  } catch (error) {
    if (!String(error).includes('is interrupted by another navigation')) throw error;
    await page.waitForLoadState('domcontentloaded');
    if (page.url() !== optionsUrl) await page.goto(optionsUrl);
  }
  await page.getByRole('button', { name: '+ Add provider' }).waitFor();
  return { context, page };
}

const storage = (page) =>
  page.evaluate(async () => ({ sync: await chrome.storage.sync.get(null), local: await chrome.storage.local.get(null) }));

const NAME_FIELD = 'input[placeholder="Work key, Local Ollama…"]';

/** Adds a provider card and fills it the way a user would. */
async function addProvider(page, { label, preset, key, model }) {
  await page.getByRole('button', { name: '+ Add provider' }).click();
  const card = page.locator(NAME_FIELD).last().locator('xpath=ancestor::*[.//button[normalize-space()="Make active"]][1]');
  await card.locator(NAME_FIELD).fill(label);
  const select = card.locator('select').first();
  const value = await select.locator('option').evaluateAll(
    (options, name) => options.find((o) => o.textContent.trim().startsWith(name))?.value,
    preset,
  );
  await select.selectOption(value);
  await card.locator('input[type=password]').fill(key);
  await card.locator('input[placeholder="model name"]').fill(model);
  return card;
}

async function save(page) {
  await page.evaluate(() => { chrome.permissions.request = async () => true; });
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByText('Unsaved changes').waitFor({ state: 'hidden' }).catch(() => {});
  await page.waitForTimeout(500);
}

const rulesField = (page) => page.locator('section.card', { hasText: 'Your writing rules' }).locator('textarea').first();

/**
 * Verifies an in-place extension update while a tab stays open: the old content
 * script is orphaned with `#proofkey-root` left in the DOM, and clicking the
 * toolbar action again must replace the orphan and answer from the new worker.
 */
async function testLiveInPlaceUpdate(oldDir, oldVersion, freshDir) {
  const extLive = join(WORK, 'ext-live');
  const profileLive = join(WORK, 'profile-live');
  const oldHasPopup = Boolean(JSON.parse(await readFile(join(oldDir, 'manifest.json'), 'utf8')).action?.default_popup);
  const freshVersion = JSON.parse(await readFile(join(freshDir, 'manifest.json'), 'utf8')).version;

  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><textarea>Hello world.</textarea>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;
  let context;

  try {
    await cp(oldDir, extLive, { recursive: true });
    context = await chromium.launchPersistentContext(profileLive, {
      channel: 'chromium',
      headless: true,
      args: [
        // Exposes the CDP Extensions domain so the toolbar button can be clicked for real.
        '--enable-unsafe-extension-debugging',
        `--disable-extensions-except=${extLive}`,
        `--load-extension=${extLive}`,
      ],
    });
    let [worker] = context.serviceWorkers();
    if (!worker) worker = await context.waitForEvent('serviceworker');
    const extId = new URL(worker.url()).host;

    const pageErrors = [];
    const workerErrors = [];
    const watchWorker = (w) => {
      w.on('console', (msg) => {
        if (msg.type() === 'error') workerErrors.push(msg.text());
      });
    };
    watchWorker(worker);

    const page = await context.newPage();
    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') pageErrors.push(msg.text());
    });
    // First install opens options/index.html asynchronously; wait for it to
    // appear before activating our tab so it cannot steal focus from the click.
    const optionsUrl = `chrome-extension://${extId}/options/index.html`;
    const optionsDeadline = Date.now() + 2000;
    while (Date.now() < optionsDeadline && !context.pages().some((p) => p.url() === optionsUrl)) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await page.goto(url);

    // Extensions.triggerAction is only exposed on the browser target and requires
    // the tab target id rather than the page target id.
    const browserCdp = await context.browser().newBrowserCDPSession();
    const { targetInfos } = await browserCdp.send('Target.getTargets', { filter: [{ type: 'tab' }] });
    const tabTarget = targetInfos.find((t) => t.type === 'tab' && t.url === url);
    if (!tabTarget) throw new Error(`no tab target found for ${url}`);

    const triggerAction = async () => {
      // First install opens the options page in front; keep the test tab active for the click.
      await page.bringToFront();
      await browserCdp.send('Extensions.triggerAction', { id: extId, targetId: tabTarget.targetId });
    };

    const pingTab = (w, id) =>
      w.evaluate(async (targetTabId) => {
        try {
          const pong = await chrome.tabs.sendMessage(targetTabId, { type: 'proofkey:ping' });
          return { ok: Boolean(pong), pong };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      }, id);

    await triggerAction();

    // Read tabId while activeTab exposes tab.url; reload revokes activeTab so
    // tab.url becomes undefined afterwards, while the numeric tabId stays fixed.
    const tabId = await worker.evaluate(async (targetUrl) => {
      const [tab] = (await chrome.tabs.query({})).filter((t) => t.url === targetUrl);
      return tab?.id ?? null;
    }, url);
    if (tabId === null) throw new Error(`no tab id found for ${url}`);

    if (oldHasPopup) {
      // From 0.1.33 the toolbar button opens the popup instead of toggling the
      // site directly; switch live checking on through the popup UI so the tab
      // holds a live content script before the in-place reload.
      const popupPage = await context.newPage();
      await popupPage.goto(`chrome-extension://${extId}/popup/index.html?tabId=${tabId}`);
      const liveToggle = popupPage.locator('#pk-live-toggle');
      await liveToggle.waitFor({ timeout: 3000 });
      await liveToggle.check();
      await page.locator('#proofkey-root').waitFor({ state: 'attached', timeout: 3000 }).catch(() => {});
      await popupPage.close();
    } else {
      await page.locator('#proofkey-root').waitFor({ state: 'attached', timeout: 2000 }).catch(() => {});
    }

    const beforeRoots = await page.evaluate(() => document.querySelectorAll('#proofkey-root').length);
    const beforePing = await pingTab(worker, tabId);
    check(`${oldVersion} mounted #proofkey-root after clicking the action`, beforeRoots === 1, `roots=${beforeRoots}`);
    check(`${oldVersion} worker ping reaches the tab`, beforePing.ok, JSON.stringify(beforePing));

    // Swap the extension files under the running profile, then reload in place.
    // Calling chrome.runtime.reload() leaves an unpacked extension disabled in
    // Chromium; CDP Extensions.loadUnpacked reloads it under the same id.
    for (const entry of await readdir(extLive)) {
      await rm(join(extLive, entry), { recursive: true, force: true });
    }
    await cp(freshDir, extLive, { recursive: true });
    const reloaded = await browserCdp.send('Extensions.loadUnpacked', { path: extLive });
    if (reloaded.id !== extId) throw new Error(`extension id changed across reload: ${extId} -> ${reloaded.id}`);

    let newWorker = null;
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      for (const candidate of context.serviceWorkers()) {
        const version = await candidate.evaluate(() => chrome.runtime.getManifest().version).catch(() => null);
        if (version === freshVersion) {
          newWorker = candidate;
          break;
        }
      }
      if (newWorker) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (!newWorker) throw new Error(`service worker did not reload to ${freshVersion}`);
    watchWorker(newWorker);

    const orphanPing = await pingTab(newWorker, tabId);
    const orphanRoots = await page.evaluate(() => {
      const roots = document.querySelectorAll('#proofkey-root');
      window.__proofkeyOrphanRoot = roots[0] ?? null;
      return roots.length;
    });
    check('after in-place update, the old content script is orphaned', !orphanPing.ok, JSON.stringify(orphanPing));
    check('the orphaned #proofkey-root stays in the page', orphanRoots === 1, `roots=${orphanRoots}`);

    await triggerAction();
    await page.waitForFunction(
      () => {
        const root = document.getElementById('proofkey-root');
        return Boolean(root && root !== window.__proofkeyOrphanRoot && root.shadowRoot);
      },
      { timeout: 3000 },
    ).catch(() => {});

    const afterPing = await pingTab(newWorker, tabId);
    const afterState = await page.evaluate(() => {
      const roots = [...document.querySelectorAll('#proofkey-root')];
      return {
        count: roots.length,
        replaced: roots.length === 1 && roots[0] !== window.__proofkeyOrphanRoot,
        hasShadow: Boolean(roots[0]?.shadowRoot),
      };
    });
    const diagnostics = () => JSON.stringify({ ping: afterPing, ...afterState, pageErrors, workerErrors });

    check('after clicking the action again, the new worker ping reaches the tab', afterPing.ok, diagnostics());
    check(
      'exactly one #proofkey-root exists and it replaced the orphan',
      afterState.count === 1 && afterState.replaced,
      diagnostics(),
    );
    check(
      'its shadow root mounted cleanly with no errors',
      afterState.replaced && afterState.hasShadow && pageErrors.length === 0 && workerErrors.length === 0,
      diagnostics(),
    );
  } finally {
    await context?.close().catch(() => {});
    await new Promise((resolve) => server.close(resolve));
  }
}

async function run() {
  console.log(`\nset up ${tag} through its own settings page:`);
  const old = await fetchRelease();
  const oldVersion = JSON.parse(await readFile(join(old, 'manifest.json'), 'utf8')).version;
  let { context, page } = await launch(old);

  const work = await addProvider(page, { label: 'Work key', preset: 'OpenAI', key: 'sk-upgrade-work-0001', model: 'gpt-4.1-mini' });
  await work.locator('details').evaluateAll((all) => all.forEach((d) => { d.open = true; }));
  await work.locator('textarea:visible').first().fill('{"X-Org-Secret":"header-secret-42"}');
  await work.getByRole('button', { name: 'Make active' }).click();
  const spare = await addProvider(page, { label: 'Spare', preset: 'Mistral', key: 'sk-upgrade-spare-0002', model: 'mistral-small-latest' });
  await spare.locator('input[data-backup]').check();
  await rulesField(page).fill('We write "e-mail", never "email". UPGRADE-MARKER');
  // The rest of what a user sets up over time, each through its own control.
  // An older release may lack a control (0.1.26: no name hook on actions, no dictionary
  // field): set up what it has, and check only that the update kept what it saved.
  await page.getByRole('button', { name: '+ Add action' }).click();
  const actionName = page.locator('[data-action-name-for]');
  const actionLabel = (await actionName.count()) ? 'Upgrade action' : 'My action';
  if (actionLabel === 'Upgrade action') await actionName.last().fill(actionLabel);
  await page.locator('textarea[placeholder^="https://mail.google.com"]').fill('https://upgrade-on.example');
  await page.locator('textarea[placeholder="https://bank.example.com"]').fill('https://upgrade-off.example');
  const liveModel = page.locator('select', { has: page.locator('option', { hasText: 'Same as the active provider' }) });
  await liveModel.selectOption({ label: 'Spare — mistral-small-latest' });
  await page.getByLabel('Correct spelling automatically').check();
  const dictionaryField = page.locator('textarea[placeholder^="Words you clicked"]');
  const hasDictionary = (await dictionaryField.count()) > 0;
  if (hasDictionary) await dictionaryField.fill('Upgradeword');
  await save(page);

  const before = await storage(page);
  const was = before.sync['proofkey:settings'] ?? before.local['proofkey:settings'];
  check(`${oldVersion} saved the setup`, JSON.stringify(was ?? {}).includes('UPGRADE-MARKER')
    && was.connections.some((c) => c.label === 'Spare') && was.fallbackConnectionIds?.length === 1);
  const spareId = was?.connections?.find((c) => c.label === 'Spare')?.id;
  const live = was?.liveCheck ?? {};
  check(`${oldVersion} saved the action, sites, live provider, auto-correct${hasDictionary ? ' and dictionary' : ''}`,
    was?.customActions?.some((a) => a.label === actionLabel)
      && live.enabledOrigins?.includes('https://upgrade-on.example') && live.blockedOrigins?.includes('https://upgrade-off.example')
      && live.connectionId === spareId && live.autoCorrect === true && (!hasDictionary || live.dictionary?.includes('Upgradeword')),
    JSON.stringify({ actions: was?.customActions?.map((a) => a.label), live }));
  await context.close();

  const fresh = await newBuild(oldVersion);
  console.log(`\nupdate to dist in the same profile:`);
  ({ context, page } = await launch(fresh));
  await page.waitForTimeout(1500);
  const after = await storage(page);
  const now = after.local['proofkey:settings'];
  const byLabel = (label) => now?.connections?.find((c) => c.label === label);
  const keys = after.local['proofkey:apiKeys'] ?? {};

  check('settings are in storage.local', now?.connections?.length === was.connections.length, JSON.stringify(Object.keys(after.local)));
  check('the same provider is active', now?.activeConnectionId === was.activeConnectionId);
  check('the backup is still the backup', now?.fallbackConnectionIds?.[0] === byLabel('Spare')?.id && now.fallbackConnectionIds.length === 1,
    JSON.stringify(now?.fallbackConnectionIds));
  check('both keys kept, in the key record and not in the settings',
    keys[byLabel('Work key')?.id] === 'sk-upgrade-work-0001' && keys[byLabel('Spare')?.id] === 'sk-upgrade-spare-0002'
      && !JSON.stringify(now).includes('sk-upgrade'));
  check('the extra header kept', byLabel('Work key')?.extraHeaders?.['X-Org-Secret'] === 'header-secret-42',
    JSON.stringify(byLabel('Work key')?.extraHeaders));
  check('the writing rules kept', JSON.stringify(now).includes('UPGRADE-MARKER'));
  const wasAction = was.customActions?.find((a) => a.label === actionLabel);
  check('the custom action kept, same id', now?.customActions?.some((a) => a.id === wasAction?.id && a.label === actionLabel),
    JSON.stringify(now?.customActions));
  check('the sites switched on and the never-run list kept',
    now?.liveCheck?.enabledOrigins?.includes('https://upgrade-on.example') && now?.liveCheck?.blockedOrigins?.includes('https://upgrade-off.example'),
    JSON.stringify({ on: now?.liveCheck?.enabledOrigins, off: now?.liveCheck?.blockedOrigins }));
  check('live checking still pinned to the spare', now?.liveCheck?.connectionId === byLabel('Spare')?.id, String(now?.liveCheck?.connectionId));
  check('auto-correct still on', now?.liveCheck?.autoCorrect === true, String(now?.liveCheck?.autoCorrect));
  if (hasDictionary) check('the dictionary word kept', now?.liveCheck?.dictionary?.includes('Upgradeword'), JSON.stringify(now?.liveCheck?.dictionary));
  check('sync left as it was, for computers not yet updated', JSON.stringify(after.sync['proofkey:settings']) === JSON.stringify(before.sync['proofkey:settings']));
  check('no key in sync', !JSON.stringify(after.sync).includes('sk-upgrade'));

  await page.reload();
  await page.getByRole('button', { name: '+ Add provider' }).waitFor();
  await page.waitForTimeout(500);
  // A card other than the active one is drawn folded: its name and badge, no fields.
  const { values, text } = await page.evaluate(() => ({
    values: [...document.querySelectorAll('input, textarea')].map((e) => e.value),
    text: document.body.innerText,
  }));
  check('the page shows the active provider with its key', values.includes('Work key') && values.includes('sk-upgrade-work-0001'));
  check('and the spare, marked Backup', /Spare\s*Backup/.test(text), text.match(/Spare.{0,40}/s)?.[0]);
  check('the page shows the writing rules', values.some((v) => v.includes('UPGRADE-MARKER')));

  await rulesField(page).fill('Edited after the update. AFTER-MARKER');
  await save(page);
  await context.close();
  ({ context, page } = await launch());
  await page.waitForTimeout(1500);
  const again = await storage(page);
  check('an edit after the update survives a restart, not overwritten from sync',
    JSON.stringify(again.local['proofkey:settings']).includes('AFTER-MARKER'));
  check('and it is not written to sync', !JSON.stringify(again.sync).includes('AFTER-MARKER'));
  await context.close();

  console.log('\ntab open across an in-place update:');
  await testLiveInPlaceUpdate(old, oldVersion, fresh);
}

try {
  await run();
} catch (error) {
  failures++;
  console.log(`  FAIL  ${error.message.split('\n')[0]}`);
} finally {
  await rm(WORK, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} check(s) failed` : '\nupgrade: all checks pass');
process.exit(failures ? 1 : 0);
