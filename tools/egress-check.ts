/**
 * Holds the built extension to the promise "no request leaves for anywhere but
 * the provider the user picked": every `http(s)://host`, `ws(s)://host` and
 * quoted `//host` written in dist/**\/*.{js,html,json,css,svg} must be a host
 * this file says why it is there.
 *
 *     npm run build && node --import ./tools/ts-loader.mjs --experimental-strip-types tools/egress-check.ts [distDir]
 *
 * The directory defaults to `dist/` (or `$PROOFKEY_DIST`). It runs inside
 * `npm run verify` right after the build, not in `npm test`: verify runs the
 * Node checks before it builds, so from there it would read the previous build,
 * and in CI there is none yet. A missing or empty directory fails, never passes.
 *
 * A literal is not a request, so this over-reports on purpose: placeholder text
 * and documentation links have to be listed too, each with its reason, and a new
 * host anywhere in the bundle stops the build until someone says why it is
 * there. What it cannot see is a host assembled at run time from parts; the
 * provider requests are built that way from the user's own base URL, which is
 * the point.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { LOCAL_SERVERS } from '../src/core/localServers.ts';
import { PRESETS } from '../src/core/presets.ts';

let failures = 0;
function check(name: string, ok: boolean, detail = ''): void {
  if (!ok) failures++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

const distDir = resolve(process.argv[2] ?? process.env['PROOFKEY_DIST'] ?? 'dist');

/** Host (lowercase, no port) → why it may appear in the bundle. */
const allowed = new Map<string, string>();
function allow(host: string, why: string): void {
  const key = host.toLowerCase();
  if (!allowed.has(key)) allowed.set(key, why);
}
function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

for (const preset of PRESETS) {
  const base = preset.baseUrl && hostOf(preset.baseUrl);
  if (base) allow(base, `${preset.id} preset base URL (the provider the user picks)`);
  const docs = preset.docsUrl && hostOf(preset.docsUrl);
  if (docs) allow(docs, `${preset.id} preset docs link (opened by the user, not fetched)`);
}
for (const server of LOCAL_SERVERS) {
  const host = hostOf(server.baseUrl);
  if (host) allow(host, `local server probe (${server.label}), loopback, only on a click`);
}

// The in-browser model's one download (model weights) and its project links.
allow('huggingface.co', 'in-browser model weights download (WebLLM model list), and HF router preset');
allow('github.com', 'links: WebLLM docs, Ollama FAQ, new-issue link; placeholder in options');
// WebLLM's default model-library prefix. Unused: ProofKey ships model_lib
// locally (public/webllm), so nothing is fetched from here.
allow('raw.githubusercontent.com', "WebLLM's default model_lib prefix, unused (model_lib is bundled)");
// Text inside WebLLM's WebGPUNotAvailableError message, not a request.
allow('webgpureport.org', 'WebLLM error message text, not fetched');
// The store update URL is compared against, and the review link it maps to.
allow('clients2.google.com', 'Chrome Web Store update_url, compared against, not fetched');
allow('edge.microsoft.com', 'Edge Add-ons update_url, compared against, not fetched');
allow('chromewebstore.google.com', 'store review link opened by the user; pages ProofKey never injects into');
allow('chrome.google.com', 'legacy Web Store pattern ProofKey never injects into, not fetched');
allow('microsoftedge.microsoft.com', 'Edge Add-ons review link opened by the user; pages ProofKey never injects into');
// Example text in the options page's inputs; never requested.
allow('api.example.com', 'options placeholder (reserved example domain)');
allow('bank.example.com', 'options placeholder (reserved example domain)');
allow('mail.google.com', 'options placeholder for site lists, not fetched');
allow('www.notion.so', 'options placeholder for site lists, not fetched');
// XML namespace identifiers: names, never dereferenced.
allow('www.w3.org', 'XML/SVG/XHTML namespace URI, not a request');

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...filesUnder(path));
    else if (/\.(js|mjs|html|json|css|svg)$/.test(name)) out.push(path);
  }
  return out;
}

console.log(`\negress: hosts written in ${relative(process.cwd(), distDir) || distDir}`);

if (!existsSync(distDir) || !statSync(distDir).isDirectory()) {
  check(`${distDir} exists`, false, 'no build to check: run `npm run build` first');
  process.exit(1);
}
const files = filesUnder(distDir);
check('the build has JavaScript to check', files.some((f) => f.endsWith('.js')), `${files.length} file(s)`);

const manifestPath = join(distDir, 'manifest.json');
if (existsSync(manifestPath)) {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { update_url?: string };
  const host = manifest.update_url && hostOf(manifest.update_url);
  if (host) allow(host, 'manifest update_url');
} else {
  check('dist/manifest.json exists', false);
}

// Slashes may be escaped in minified strings or JSON (`https:\/\/`), and dots
// in regular expressions (`/^https:\/\/chrome\.google\.com/`). The host must
// start with a letter, digit or `[`: `https://*/*` (host permissions),
// `https://${…}` and `https://<resource>…` (hint text) carry no host.
const URL_RE = /https?:\\?\/\\?\/(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9](?:[A-Za-z0-9-]|\\?\.)*)/g;
const HOSTS = [
  URL_RE,
  new RegExp(URL_RE.source.replace('https?', 'wss?'), 'g'),
  // `//host/path` takes the page's own scheme. Only as a whole string, attribute
  // or url(): anywhere else two slashes are a comment.
  /["'`(]\\?\/\\?\/([A-Za-z0-9](?:[A-Za-z0-9-]|\\?\.)*\.[A-Za-z]{2,})(?=["'`)/:?#\\])/g,
];
const found = new Map<string, Set<string>>();
for (const file of files) {
  const text = readFileSync(file, 'utf8');
  for (const match of HOSTS.flatMap((re) => [...text.matchAll(re)])) {
    const host = match[1]!.replace(/\\/g, '').toLowerCase().replace(/\.+$/, '');
    if (!host) continue;
    const rel = relative(distDir, file);
    if (!found.has(host)) found.set(host, new Set());
    found.get(host)!.add(rel);
  }
}

check('found at least the preset hosts', found.size >= 10, `${found.size} host(s)`);
for (const host of [...found.keys()].sort()) {
  const where = [...found.get(host)!].sort().join(', ');
  const why = allowed.get(host);
  check(host, !!why, why ? `${why} [${where}]` : `NOT ALLOWLISTED, in ${where}: a new destination must be justified here`);
}

const absent = [...allowed.keys()].filter((h) => !found.has(h));
if (absent.length) console.log(`  info  allowlisted, not in this build: ${absent.sort().join(', ')}`);

if (failures) {
  console.log(`\n${failures} egress check(s) FAILED`);
  process.exit(1);
}
console.log('\nEgress checks passed.');
