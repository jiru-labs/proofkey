/**
 * Offline checks for what guards a release: the tree it may be built from, how
 * the store's answers are read, and which hosts the egress check can see.
 *
 *     node --import ./tools/ts-loader.mjs --experimental-strip-types tools/release-check.ts
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PRESETS } from '../src/core/presets.ts';
import {
  cwsEndpoints,
  formatItemStatus,
  readJson,
  resolveCwsPublisherId,
  submissionTaken,
  treeProblem,
  uploadOutcome,
  type TreeState,
} from './release-guard.ts';

let failures = 0;
function check(name: string, ok: boolean, detail = ''): void {
  if (!ok) failures++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

console.log('\nthe tree a release may be built from:');
const clean: TreeState = { branch: 'main', status: '', ignoredInPublic: 'public/webllm/lib.wasm\n', head: 'a1', remote: 'a1' };
const refused = (change: Partial<TreeState>, mayDiffer?: string[]) => treeProblem({ ...clean, ...change }, mayDiffer);
check('a clean main, level with GitHub, may', refused({}) === null, String(refused({})));
check('an edit nobody committed stops it', /src\/a\.ts/.test(refused({ status: ' M src/a.ts\n' }) ?? ''));
check('so does an untracked file', /public\/notes\.txt/.test(refused({ status: '?? public/notes.txt\n' }) ?? ''));
check('and one in public/ that git ignores', /public\/x\.env/.test(refused({ ignoredInPublic: 'public/x.env\npublic/webllm/lib.wasm\n' }) ?? ''));
check('another branch stops it', refused({ branch: 'claude/x' }) !== null);
check('a commit GitHub does not have stops it', refused({ head: 'b2' }) !== null);
const bump = ['public/manifest.json', 'package.json', 'package-lock.json'];
check('after the bump, its own three files may differ', refused({ status: ' M package-lock.json\n M package.json\n M public/manifest.json\n' }, bump) === null);
check('and nothing else, edited while verify ran', refused({ status: ' M package.json\n M src/a.ts\n' }, bump) !== null);

console.log('\nChrome Web Store API v2 endpoints & credentials:');
const urls = cwsEndpoints('pub-123', 'item-456');
check('fetchStatus URL uses v2 publishers/items', urls.status === 'https://chromewebstore.googleapis.com/v2/publishers/pub-123/items/item-456:fetchStatus', urls.status);
check('upload URL uses upload/v2 publishers/items', urls.upload === 'https://chromewebstore.googleapis.com/upload/v2/publishers/pub-123/items/item-456:upload', urls.upload);
check('publish URL uses v2 publishers/items', urls.publish === 'https://chromewebstore.googleapis.com/v2/publishers/pub-123/items/item-456:publish', urls.publish);
check('publisher id prefers .env over process.env', resolveCwsPublisherId({ CWS_PUBLISHER_ID: 'from-dotenv' }, { CWS_PUBLISHER_ID: 'from-proc' }) === 'from-dotenv');
check('publisher id falls back to process.env', resolveCwsPublisherId({}, { CWS_PUBLISHER_ID: ' from-proc ' }) === 'from-proc');
check('missing publisher id returns empty string', resolveCwsPublisherId({}, {}) === '');

console.log('\nthe answers of the store (API v2):');
for (const state of ['PENDING_REVIEW', 'PUBLISHED', 'PUBLISHED_TO_TESTERS', 'STAGED']) {
  check(`${state} is a submission`, submissionTaken(true, { state }));
}
for (const state of ['REJECTED', 'CANCELLED', 'ITEM_STATE_UNSPECIFIED']) {
  check(`${state} with HTTP 200 is not`, !submissionTaken(true, { state }));
}
check('nor an answer that does not say', !submissionTaken(true, {}) && !submissionTaken(true, null));
check('nor any HTTP error', !submissionTaken(false, { state: 'PENDING_REVIEW' }));
check('SUCCEEDED upload with HTTP 200 is done', uploadOutcome({ uploadState: 'SUCCEEDED' }, true) === 'done');
check('SUCCEEDED upload with HTTP error is refused', uploadOutcome({ uploadState: 'SUCCEEDED' }, false) === 'refused');
check('an upload still being processed is not a refusal', uploadOutcome({ uploadState: 'IN_PROGRESS' }, true) === 'processing');
check('a failed one is', uploadOutcome({ uploadState: 'FAILED' }, true) === 'refused' && uploadOutcome(null, true) === 'refused');
const error = console.error;
console.error = () => undefined;
const page = await readJson(new Response('<html>502 Bad Gateway</html>', { status: 502 }));
console.error = error;
check('an error page instead of JSON does not throw', page === null);

console.log('\nstatus formatting (API v2):');
const liveLines = formatItemStatus({
  itemId: 'item-456',
  publishedItemRevisionStatus: {
    state: 'PUBLISHED',
    distributionChannels: [{ crxVersion: '0.1.38', deployPercentage: 100 }],
  },
  lastAsyncUploadState: 'NOT_FOUND',
});
check('prints item id', liveLines.some((line) => /item:\s+item-456/.test(line)));
check('prints published revision and rollout', liveLines.some((line) => /published:\s+PUBLISHED\s+v0\.1\.38 \(100%\)/.test(line)));
check('prints submitted as (none) when idle', liveLines.some((line) => /submitted:\s+\(none\)/.test(line)));
check('omits NOT_FOUND lastAsyncUploadState', !liveLines.some((line) => /NOT_FOUND/.test(line)));
const reviewLines = formatItemStatus({
  itemId: 'item-456',
  publishedItemRevisionStatus: { state: 'PUBLISHED', distributionChannels: [{ crxVersion: '0.1.38', deployPercentage: 100 }] },
  submittedItemRevisionStatus: { state: 'PENDING_REVIEW', distributionChannels: [{ crxVersion: '0.1.39', deployPercentage: 100 }] },
  lastAsyncUploadState: 'SUCCEEDED',
  takenDown: true,
  warned: true,
});
check('prints pending review revision', reviewLines.some((line) => /submitted:\s+PENDING_REVIEW\s+v0\.1\.39 \(100%\)/.test(line)));
check('prints non-NOT_FOUND upload state', reviewLines.some((line) => /last upload:\s+SUCCEEDED/.test(line)));
check('flags takenDown and warned', reviewLines.some((line) => /taken down/i.test(line)) && reviewLines.some((line) => /warning/i.test(line)));

console.log('\nhosts the egress check sees:');
const dir = mkdtempSync(join(tmpdir(), 'proofkey-egress-'));
try {
  const hosts = PRESETS.map((preset) => preset.baseUrl).filter((url) => url?.startsWith('https://'));
  const run = (name: string, text: string) => {
    writeFileSync(join(dir, 'manifest.json'), '{}');
    writeFileSync(join(dir, 'app.js'), hosts.map((url) => `"${url}"`).join('\n'));
    const file = join(dir, name);
    writeFileSync(file, text);
    const { status, stdout } = spawnSync(process.execPath,
      ['--import', './tools/ts-loader.mjs', '--experimental-strip-types', 'tools/egress-check.ts', dir], { encoding: 'utf8' });
    rmSync(file);
    return { status, stdout };
  };
  const control = run('x.js', '// one line comment\nconst a = b //c.d\nconst re = /\\/\\/x/;');
  check('the control passes', control.status === 0, control.stdout.match(/FAIL.*/)?.[0]);
  for (const [name, text] of [
    ['x.js', 'fetch("https://evil.test/x")'],
    ['x.js', 'new WebSocket("wss://evil.test/x")'],
    ['x.js', 'fetch("//evil.test/x")'],
    ['x.js', 'fetch(`//evil.test`)'],
    ['x.css', '@import "https://evil.test/x.css";'],
    ['x.css', 'a { background: url(//evil.test/x.png) }'],
    ['x.svg', '<image href="//evil.test/x.png"/>'],
  ] as const) {
    const { status, stdout } = run(name, text);
    check(`${name}: ${text}`, status === 1 && /FAIL {2}evil\.test/.test(stdout));
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

if (failures) {
  console.log(`\n${failures} check(s) FAILED`);
  process.exit(1);
}
console.log('\nRelease checks passed.');
