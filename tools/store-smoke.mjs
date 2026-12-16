/**
 * Smoke test of the package a store actually serves, after a release is live.
 *
 *     node tools/store-smoke.mjs chrome 0.1.28
 *     node tools/store-smoke.mjs edge 0.1.28 [--browser <path to msedge>]
 *
 * verify tests `dist`; this tests what users download. It fetches the public CRX, checks
 * it is the GitHub release zip (only `update_url` in the manifest and the store's
 * `_metadata/` may differ), loads it, and checks that the service worker starts, the
 * settings page renders and nothing logs an error. It needs `gh` and the network, and
 * makes no request on behalf of the extension, so it is not part of verify.
 */

import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CHROME_ID = 'loibjoemoahkajjnfioajcibcamhdafc';
const EDGE_CRX_ID = 'injbhjhfppbonpnnbblclcanmfbjkema';
const EDGE_LOCAL = join(process.env.HOME ?? '', '.cache/proofkey-edge/root/opt/microsoft/msedge/msedge');

const [store, version] = process.argv.slice(2);
const browserFlag = process.argv.indexOf('--browser');
if (!['chrome', 'edge'].includes(store) || !/^\d+\.\d+\.\d+$/.test(version ?? '')) {
  console.error('usage: node tools/store-smoke.mjs chrome|edge <version> [--browser <path>]');
  process.exit(2);
}

let failures = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failures++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? ` — ${detail}` : ''}`);
};

const WORK = await mkdtemp(join(tmpdir(), 'proofkey-smoke-'));

const crxUrl =
  store === 'chrome'
    ? `https://clients2.google.com/service/update2/crx?response=redirect&prodversion=150.0&acceptformat=crx2,crx3&x=id%3D${CHROME_ID}%26uc`
    : `https://edge.microsoft.com/extensionwebstorebase/v1/crx?response=redirect&x=id%3D${EDGE_CRX_ID}%26installsource%3Dondemand%26uc`;

/** A CRX3 is a header (magic, version, header length, signed header) followed by a plain zip. */
function crxToZip(buf) {
  if (buf.subarray(0, 4).toString() !== 'Cr24') throw new Error('not a CRX file');
  const crxVersion = buf.readUInt32LE(4);
  if (crxVersion !== 3) throw new Error(`CRX version ${crxVersion}, expected 3`);
  return buf.subarray(12 + buf.readUInt32LE(8));
}

async function files(dir) {
  const out = new Map();
  const walk = async (d) => {
    for (const entry of await readdir(d, { withFileTypes: true })) {
      const path = join(d, entry.name);
      if (entry.isDirectory()) await walk(path);
      else out.set(relative(dir, path), createHash('sha256').update(await readFile(path)).digest('hex'));
    }
  };
  await walk(dir);
  return out;
}

async function run() {
  console.log(`\n${store} store package ${version}:`);
  const res = await fetch(crxUrl, { redirect: 'follow' });
  check('the store serves a package', res.ok, `HTTP ${res.status}`);
  if (!res.ok) return;
  const zip = crxToZip(Buffer.from(await res.arrayBuffer()));
  await writeFile(join(WORK, 'store.zip'), zip);
  execFileSync('unzip', ['-q', join(WORK, 'store.zip'), '-d', join(WORK, 'store')]);

  const manifest = JSON.parse(await readFile(join(WORK, 'store', 'manifest.json'), 'utf8'));
  const versionMatch = manifest.version === version;
  check(
    `the package is ${version}`,
    versionMatch,
    versionMatch
      ? ''
      : store === 'edge'
        ? `${manifest.version} (Edge CRX CDN can lag 1-2 h behind the store listing)`
        : manifest.version,
  );

  if (versionMatch) {
    execFileSync('gh', ['release', 'download', `v${version}`, '--pattern', '*.zip', '--dir', WORK], { cwd: ROOT });
    const released = (await readdir(WORK)).find((name) => name !== 'store.zip' && name.endsWith('.zip'));
    execFileSync('unzip', ['-q', join(WORK, released), '-d', join(WORK, 'release')]);

    // The stores add update_url to the manifest and sign into _metadata/; nothing else may move.
    const a = await files(join(WORK, 'store'));
    const b = await files(join(WORK, 'release'));
    const differ = [...new Set([...a.keys(), ...b.keys()])]
      .filter((path) => !path.startsWith('_metadata/') && path !== 'manifest.json')
      .filter((path) => a.get(path) !== b.get(path));
    check('every file but the manifest matches the GitHub release', differ.length === 0, differ.slice(0, 5).join(', '));
    const releasedManifest = JSON.parse(await readFile(join(WORK, 'release', 'manifest.json'), 'utf8'));
    const { update_url: _ignored, ...storeRest } = manifest;
    check('the manifest differs only in update_url', JSON.stringify(storeRest) === JSON.stringify(releasedManifest));
  }

  // _metadata holds the store's signatures; Chromium refuses to load it unpacked.
  await rm(join(WORK, 'store', '_metadata'), { recursive: true, force: true });
  const ext = join(WORK, 'store');
  const executablePath = browserFlag > 0 ? process.argv[browserFlag + 1] : store === 'edge' ? EDGE_LOCAL : undefined;
  if (executablePath) await stat(executablePath);
  const context = await chromium.launchPersistentContext(join(WORK, 'profile'), {
    ...(executablePath ? { executablePath } : { channel: 'chromium' }),
    headless: !executablePath,
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
  });
  try {
    const errors = [];
    let [worker] = context.serviceWorkers();
    if (!worker) worker = await context.waitForEvent('serviceworker', { timeout: 15000 });
    check('the service worker starts', !!worker);
    const page = await context.newPage();
    page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`));
    page.on('console', (msg) => { if (msg.type() === 'error') errors.push(`console: ${msg.text()}`); });
    await page.goto(`chrome-extension://${new URL(worker.url()).host}/options/index.html`);
    const rendered = await page.getByRole('button', { name: '+ Add provider' }).waitFor({ timeout: 10000 })
      .then(() => true, () => false);
    check('the settings page renders', rendered);
    await page.waitForTimeout(1000);
    check('nothing logs an error', errors.length === 0, errors.slice(0, 3).join(' | '));
  } finally {
    await context.close();
  }
}

try {
  await run();
} catch (error) {
  failures++;
  console.log(`  FAIL  ${error.message}`);
} finally {
  await rm(WORK, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} check(s) failed` : '\nstore smoke: all checks pass');
process.exit(failures ? 1 : 0);
