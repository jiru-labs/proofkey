/**
 * Whether text a person typed ends up checked without them doing anything
 * about it, in the situations a day of browsing puts a page through: a tab
 * left inside the pause, an extension update under an open page, a worker the
 * browser had put to sleep, a provider that was down for a minute.
 *
 *     npm run build && npm run test:life
 *     npm run test:life -- --ext <dir>    # another build (a release's unpacked zip)
 *     npm run test:life -- --from <dir>   # update cases start from that build
 *     npm run test:life -- update         # only the situations whose name says so
 *
 * Why the other browser tests cannot stand in for it: Playwright attaches to
 * the service worker, and a worker with a debugger on it is never put to
 * sleep, and they keep one page in front from start to finish. Here the
 * browser is started bare and only the pages are attached to. Each situation
 * has a browser, a profile and a stub provider of its own, so they run side by
 * side; nothing leaves this computer.
 */

import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const argv = process.argv.slice(2);
const option = (name) => {
  const at = argv.indexOf(name);
  return at < 0 ? undefined : resolve(argv.splice(at, 2)[1] ?? '');
};
const EXT_DIR = option('--ext') ?? join(ROOT, 'dist');
const FROM_DIR = option('--from') ?? EXT_DIR;
const ONLY = argv[0];
/** Browsers at once. Each is about 400 MB with its page and worker. */
const SIDE_BY_SIDE = 4;

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(probe, ms, every = 150) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value || Date.now() > end) return value;
    await sleep(every);
  }
}

/** One CDP connection to one target. */
async function attach(url) {
  const socket = new WebSocket(url);
  await new Promise((done, fail) => { socket.onopen = done; socket.onerror = () => fail(new Error(`cannot attach to ${url}`)); });
  const waiting = new Map();
  let id = 0;
  socket.onmessage = ({ data }) => {
    const reply = JSON.parse(data);
    waiting.get(reply.id)?.(reply);
    waiting.delete(reply.id);
  };
  socket.onclose = () => {
    for (const done of waiting.values()) done({ error: { message: 'socket closed' } });
    waiting.clear();
  };
  const send = (method, params = {}) => new Promise((done, fail) => {
    waiting.set(++id, (reply) => (reply.error ? fail(new Error(`${method}: ${reply.error.message}`)) : done(reply.result)));
    socket.send(JSON.stringify({ id, method, params }));
  });
  const run = async (expression) => {
    const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  };
  return { send, run, close: () => socket.close() };
}

/** A provider on this computer. `answer` may be swapped by a situation; "teh" is the one mistake it knows. */
async function startProvider() {
  const seen = [];
  const provider = { seen, holdMs: 0, status: () => 200 };
  const server = createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => (raw += chunk));
    request.on('end', async () => {
      if (request.method !== 'POST') {
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end(`<!doctype html><title>${request.url}</title><textarea id="field" rows="6" cols="80"></textarea>`);
        return;
      }
      const body = JSON.parse(raw);
      const text = body.messages.at(-1).content;
      // The one-token request that has a local model loaded is not a check.
      const warm = body.max_tokens === 1;
      if (!warm) seen.push({ text, model: body.model });
      const status = provider.status(request);
      if (!warm) await sleep(provider.holdMs);
      // As when nothing listens there: no answer at all.
      if (status === 0) return void request.socket.destroy();
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(status === 200
        ? { model: body.model, choices: [{ message: { content: text.replaceAll('teh', 'the') }, finish_reason: 'stop' }] }
        : { error: { message: `stub says ${status}` } }));
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  provider.origin = `http://127.0.0.1:${server.address().port}`;
  provider.stop = () => { server.closeAllConnections(); server.close(); };
  return provider;
}

const settingsFor = (origin) => ({
  schemaVersion: 1,
  apiKeysLocal: true,
  activeConnectionId: 'stub',
  connections: [{
    id: 'stub', label: 'Stub', presetId: 'custom', transport: 'chat_completions', baseUrl: `${origin}/v1`, apiKey: '', model: 'stub-1',
    authStyle: 'bearer', extraHeaders: {}, extraBody: {}, extraQuery: {}, maxOutputTokens: 2048, thinking: 'off',
  }],
  fallbackConnectionIds: [],
  builtInOverrides: { 'fix-grammar': { shortcut: 'Alt+KeyG' } },
  liveCheck: {
    enabledOrigins: [origin], directOrigins: [origin], blockedOrigins: [], debounceMs: 1000, minChars: 4,
    maxSentencesPerRequest: 8, dictionary: [], autoCorrect: false, capitaliseSentences: false,
  },
  shortcutOrigins: [origin],
});

/** `dir` with the stub's host allowed outright: the real grant needs a click on the browser's own dialog. */
async function install(dir, to, bump) {
  await cp(dir, to, { recursive: true, force: true });
  const path = join(to, 'manifest.json');
  const manifest = JSON.parse(await readFile(path, 'utf8'));
  manifest.host_permissions = ['http://127.0.0.1/*'];
  if (bump) manifest.version = `${manifest.version}.1`;
  await writeFile(path, JSON.stringify(manifest));
}

async function openBrowser(fromDir) {
  const work = await mkdtemp(join(tmpdir(), 'proofkey-life-'));
  const ext = join(work, 'ext');
  const profile = join(work, 'profile');
  await install(fromDir, ext);
  const provider = await startProvider();
  let complaint = '';
  // No sandbox, as Playwright starts it for the other tests: Ubuntu, GitHub's
  // runners included, does not let a browser outside its packages have one.
  const launch = () => {
    const started = spawn(process.env.PROOFKEY_BROWSER ?? chromium.executablePath(), [
      '--headless=new', '--no-sandbox', `--user-data-dir=${profile}`, '--remote-debugging-port=0', '--enable-unsafe-extension-debugging',
      `--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--no-first-run', '--no-default-browser-check', 'about:blank',
    ], {
      // Wrapper scripts such as /usr/bin/brave-origin-stable run the browser as a child instead of exec'ing it;
      // its own process group lets quit() stop and wait for the browser itself, not only the shell.
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'ignore', 'pipe'],
      // It leaves the folder of its single-instance socket behind when told to quit: in here, it goes with the rest.
      env: { ...process.env, TMPDIR: work },
    });
    started.stderr.on('data', (chunk) => (complaint = (complaint + chunk).slice(-400)));
    return started;
  };
  let child = launch();
  let root;
  const groupAlive = (pid) => {
    try { process.kill(-pid, 0); return true; } catch (error) { return error?.code !== 'ESRCH'; }
  };
  const signalGroup = (pid, sig) => {
    if (process.platform !== 'win32' && pid) {
      try { process.kill(-pid, sig); } catch { /* already gone */ }
    } else {
      child.kill(sig);
    }
  };
  const quit = async () => {
    const pid = child.pid;
    const exited = child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve()
      : new Promise((done) => child.once('exit', done));
    let asked = false;
    if (root) {
      const closing = root;
      root = undefined;
      asked = true;
      await Promise.race([closing.send('Browser.close').catch(() => {}), sleep(500)]);
      closing.close();
    }
    if (process.platform !== 'win32' && pid) {
      const gone = asked && await until(() => !groupAlive(pid), 3000, 50);
      if (!gone) {
        signalGroup(pid, 'SIGTERM');
        if (!(await until(() => !groupAlive(pid), 5000, 50))) signalGroup(pid, 'SIGKILL');
      }
      await Promise.race([exited, sleep(1000)]);
    } else {
      const gone = asked && await Promise.race([exited.then(() => true), sleep(3000).then(() => false)]);
      if (!gone) {
        signalGroup(pid, 'SIGTERM');
        await Promise.race([exited, sleep(5000)]);
      }
    }
  };
  const stop = async () => {
    provider.stop();
    await quit();
    await rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  };

  const portFile = join(profile, 'DevToolsActivePort');
  /** Where the browser listens: it writes the port it took, and the path of its own target. */
  const address = async () => {
    const lines = await until(async () => {
      const [port, path] = (await readFile(portFile, 'utf8').catch(() => '')).trim().split('\n');
      return path && { port, path };
    }, 15_000);
    if (!lines) throw new Error(`the browser did not start: ${complaint.trim()}`);
    return lines;
  };

  try {
    const { port, path: browserPath } = await address();
    let http = `http://127.0.0.1:${port}/json`;
    const targets = async () => (await fetch(`${http}/list`)).json();
    // Only the browser target: attaching to the worker would keep it awake.
    root = await attach(`ws://127.0.0.1:${port}${browserPath}`);

    const first = await until(async () => (await targets()).find((t) => t.url.endsWith('/options/index.html')), 15_000);
    if (!first) throw new Error('the settings page did not open on install');
    const extensionId = new URL(first.url).host;
    const page = async (target) => {
      const cdp = await attach(target.webSocketDebuggerUrl);
      return { ...cdp, front: () => fetch(`${http}/activate/${target.id}`) };
    };
    const settings = await page(first);
    await until(() => settings.run('typeof chrome === "object" && !!chrome.storage?.local && document.readyState === "complete"'), 5000);
    const save = (value, keys = {}) => settings.run(
      `chrome.storage.local.set(${JSON.stringify({ 'proofkey:apiKeys': keys, 'proofkey:settings': value })}).then(() => true)`);
    await save(settingsFor(provider.origin));
    // The registration follows the stored sites; a page opened before it has no script.
    await sleep(800);

    const open = async (path = '/page') => {
      const target = await (await fetch(`${http}/new?${encodeURIComponent(provider.origin + path)}`, { method: 'PUT' })).json();
      const tab = await page(target);
      const ready = () => until(() => tab.run('document.readyState === "complete" && !!document.getElementById("field") && !!document.getElementById("proofkey-root")').catch(() => false), 5000);
      await ready();
      return Object.assign(tab, {
        ready,
        focus: () => tab.run('document.getElementById("field").focus()'),
        type: (text) => tab.send('Input.insertText', { text }),
        value: () => tab.run('document.getElementById("field").value'),
        /** What the user sees: the badge, and how many words are underlined. */
        sees: () => tab.run(`(() => {
          const shadow = document.getElementById('proofkey-root')?.shadowRoot;
          const badge = shadow?.querySelector('.pk-badge');
          return {
            badge: badge && !badge.hidden ? badge.className.match(/pk-badge--(\\w+)/)?.[1] : 'none',
            says: badge?.title ?? '',
            underlined: [...(shadow?.querySelectorAll('.pk-u') ?? [])].map((mark) => mark.textContent),
          };
        })()`),
      });
    };
    const update = async (toDir) => {
      await install(toDir, ext, true);
      await root.send('Extensions.loadUnpacked', { path: ext });
      await sleep(2500);
    };
    /** Closes the browser and opens it again on the same profile, as at the start of a day. */
    const restart = async () => {
      await quit();
      await rm(portFile, { force: true });
      child = launch();
      const next = await address();
      http = `http://127.0.0.1:${next.port}/json`;
      root = await attach(`ws://127.0.0.1:${next.port}${next.path}`);
      await until(async () => (await targets().catch(() => [])).length > 0, 10_000);
      await sleep(1500);
    };
    const workerAwake = async () => (await targets()).some((t) => t.type === 'service_worker' && t.url.includes(extensionId));
    return { provider, settings, save, open, update, restart, workerAwake, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

/** Every "teh" in the field underlined, and nothing still pending. */
async function checked(tab, words, ms = 9000) {
  const good = await until(async () => {
    const now = await tab.sees();
    return now.badge === 'issues' && now.underlined.length === words && now;
  }, ms);
  return { ok: Boolean(good), detail: JSON.stringify(good || await tab.sees()) };
}

const SITUATIONS = {
  'typing and pausing': async (b) => {
    const tab = await b.open();
    await tab.focus();
    await tab.type('I saw teh cat. ');
    return checked(tab, 1);
  },
  'a local model that takes 40 s to answer': async (b) => {
    b.provider.holdMs = 40_000;
    const tab = await b.open();
    await tab.focus();
    await tab.type('I saw teh cat. ');
    return checked(tab, 1, 55_000);
  },
  'typing after the browser put the worker to sleep': async (b) => {
    const tab = await b.open();
    await tab.focus();
    b.settings.close();
    const slept = await until(async () => !(await b.workerAwake()), 50_000, 1000);
    if (!slept) return { ok: false, detail: 'the worker never went to sleep, so this proved nothing' };
    await tab.type('I saw teh cat. ');
    return checked(tab, 1);
  },
  'switching tabs right after typing, and coming back': async (b) => {
    const tab = await b.open();
    await tab.focus();
    await tab.type('The sky is blue. ');
    await until(async () => (await tab.sees()).badge === 'clean', 6000);
    await tab.type('I saw teh cat. ');
    await b.settings.front();
    if (!(await until(() => tab.run('document.hidden'), 900, 50))) return { ok: false, detail: 'the tab never went to the background' };
    await sleep(2500);
    const sentWhileAway = b.provider.seen.length;
    await tab.front();
    const result = await checked(tab, 1);
    return { ok: result.ok && sentWhileAway === 1, detail: `${result.detail}, ${sentWhileAway} request(s) by the time of coming back` };
  },
  'a wrong key, fixed in settings, and back to the page': async (b) => {
    b.provider.status = (request) => (request.headers.authorization === 'Bearer good-key' ? 200 : 401);
    await b.save(settingsFor(b.provider.origin), { stub: 'wrong-key' });
    const tab = await b.open();
    await tab.focus();
    await tab.type('I saw teh cat. ');
    if (!(await until(async () => (await tab.sees()).badge === 'error', 6000))) return { ok: false, detail: 'the wrong key was not reported' };
    await b.settings.front();
    await sleep(300);
    // As Save does: the key record first, then the settings.
    await b.save({ ...settingsFor(b.provider.origin), savedAgain: true }, { stub: 'good-key' });
    await sleep(500);
    await tab.front();
    return checked(tab, 1);
  },
  'changing the model while a check is out': async (b) => {
    b.provider.holdMs = 2500;
    const tab = await b.open();
    await tab.focus();
    await tab.type('I saw teh cat. ');
    await until(() => b.provider.seen.length > 0, 5000);
    const next = settingsFor(b.provider.origin);
    next.connections[0].model = 'stub-2';
    await b.save(next);
    const result = await until(async () => b.provider.seen.at(-1).model === 'stub-2', 9000);
    const after = await checked(tab, 1);
    return { ok: Boolean(result) && after.ok, detail: `asked ${b.provider.seen.map((r) => r.model).join(', ')}` };
  },
  'a provider down for a moment': async (b) => {
    let down = true;
    b.provider.status = () => (down ? 503 : 200);
    const tab = await b.open();
    await tab.focus();
    await tab.type('I saw teh cat. ');
    await until(async () => (await tab.sees()).badge === 'error', 6000);
    down = false;
    await tab.type('She ate teh apple. ');
    return checked(tab, 2);
  },
  'a local server started only after the first check failed': async (b) => {
    let running = false;
    b.provider.status = () => (running ? 200 : 0);
    const tab = await b.open();
    await tab.focus();
    await tab.type('I saw teh cat. ');
    if (!(await until(async () => (await tab.sees()).badge === 'error', 6000))) return { ok: false, detail: 'the failure was not reported' };
    await b.settings.front();
    await sleep(500);
    running = true;
    await tab.front();
    return checked(tab, 1);
  },
  'coming back to a check the provider refused costs nothing more': async (b) => {
    b.provider.status = () => 500;
    const tab = await b.open();
    await tab.focus();
    await tab.type('I saw teh cat. ');
    if (!(await until(async () => (await tab.sees()).badge === 'error', 6000))) return { ok: false, detail: 'the failure was not reported' };
    const sent = b.provider.seen.length;
    for (let visit = 0; visit < 2; visit++) {
      await b.settings.front();
      await sleep(400);
      await tab.front();
      await sleep(1500);
    }
    const more = b.provider.seen.length - sent;
    return { ok: more === 0, detail: `${more} more request(s) after coming back twice` };
  },
  'restarting the browser': async (b) => {
    await b.restart();
    const tab = await b.open();
    await tab.focus();
    await tab.type('I saw teh cat. ');
    return checked(tab, 1);
  },
  'a composer the page draws again while a check is out': async (b) => {
    b.provider.holdMs = 1500;
    const tab = await b.open();
    // Whoever is typing has the focus. Edge started bare does not give it to the page, and then no focus event fires.
    await tab.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await tab.focus();
    await tab.type('I saw teh cat. ');
    await until(() => b.provider.seen.length > 0, 5000);
    await tab.run(`(() => {
      const old = document.getElementById('field');
      const fresh = old.cloneNode();
      fresh.value = old.value;
      old.replaceWith(fresh);
      fresh.focus();
    })()`);
    return checked(tab, 1);
  },
  'reloading the page': async (b) => {
    const tab = await b.open();
    await tab.send('Page.reload');
    await sleep(1000);
    await tab.ready();
    await tab.focus();
    await tab.type('I saw teh cat. ');
    return checked(tab, 1);
  },
  'going to another page and back': async (b) => {
    const tab = await b.open();
    await tab.focus();
    await tab.type('I saw teh cat. ');
    await checked(tab, 1);
    await tab.run(`void (location.href = '/other')`);
    await sleep(1500);
    await tab.run('void history.back()');
    await sleep(1500);
    await tab.focus();
    await tab.type('She ate teh apple. ');
    // Restored whole, or loaded again with what the browser kept of the field.
    return checked(tab, (await tab.value()).split('teh').length - 1);
  },
  'an extension update under the page being typed in': async (b, to) => {
    const tab = await b.open();
    await tab.focus();
    await tab.type('I saw teh cat. ');
    await checked(tab, 1);
    await b.update(to);
    await tab.front();
    await tab.type('She ate teh apple. ');
    return checked(tab, 2);
  },
  'an extension update while the tab is in the background': async (b, to) => {
    const tab = await b.open();
    await tab.focus();
    await tab.type('I saw teh cat. ');
    await checked(tab, 1);
    const other = await b.open('/other');
    await b.update(to);
    const asked = b.provider.seen.length;
    await tab.front();
    await sleep(300);
    await tab.type('She ate teh apple. ');
    const result = await checked(tab, 2);
    other.close();
    return { ok: result.ok && asked === 1, detail: `${result.detail}, ${asked - 1} request(s) sent by the update itself` };
  },
  'the shortcut after an extension update': async (b, to) => {
    const tab = await b.open();
    await tab.focus();
    await tab.type('I saw teh cat. ');
    await checked(tab, 1);
    await b.update(to);
    await tab.front();
    const key = { modifiers: 1, key: 'g', code: 'KeyG', windowsVirtualKeyCode: 71 };
    await tab.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key });
    await tab.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
    const fixed = await until(async () => (await tab.value()).includes('the cat'), 6000);
    return { ok: Boolean(fixed), detail: JSON.stringify(await tab.value()) };
  },
};

const names = Object.keys(SITUATIONS).filter((name) => !ONLY || name.includes(ONLY));
if (names.length === 0) {
  console.error(`No situation has "${ONLY}" in its name.`);
  process.exit(2);
}
const version = JSON.parse(await readFile(join(EXT_DIR, 'manifest.json'), 'utf8')).version;
console.log(`\ntyped text that gets checked on its own (${version}${FROM_DIR === EXT_DIR ? '' : ', updates from another build'}):`);

let passed = 0;
// The two that wait on a clock go first, so nothing is left waiting for them alone.
const queue = [...names].sort((a, b) => Number(/40 s|sleep/.test(b)) - Number(/40 s|sleep/.test(a)));
await Promise.all(Array.from({ length: SIDE_BY_SIDE }, async () => {
  for (let name = queue.shift(); name; name = queue.shift()) {
    const started = Date.now();
    let browser;
    let result;
    try {
      browser = await openBrowser(name.includes('update') ? FROM_DIR : EXT_DIR);
      result = await SITUATIONS[name](browser, EXT_DIR);
    } catch (error) {
      result = { ok: false, detail: error.message };
    } finally {
      await browser?.stop();
    }
    if (result.ok) passed++;
    console.log(`  ${result.ok ? 'PASS' : 'FAIL'}  ${name} (${Math.round((Date.now() - started) / 1000)} s)${result.ok ? '' : ` — ${result.detail}`}`);
  }
}));

console.log(`\nlife: ${passed} of ${names.length} situations`);
process.exit(passed === names.length ? 0 : 1);
