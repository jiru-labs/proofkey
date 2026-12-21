/**
 * Checks the offscreen document that holds the in-browser model, against a
 * stand-in engine (`tools/offscreen-fake-engine.mjs`): there is no GPU here.
 *
 *     node --import ./tools/ts-loader.mjs --experimental-strip-types tools/offscreen-check.ts
 *
 * Each scenario loads its own copy of the document, as the browser does each
 * time it creates one.
 */

import { pathToFileURL } from 'node:url';
import type { InBrowserState } from '../src/core/providers/inBrowserModel.ts';

let failures = 0;
function check(name: string, ok: boolean, detail = ''): void {
  if (!ok) failures++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

interface Fake {
  engines: number;
  generations: string[];
  interrupts: number;
  chunks: number;
  chunkMs: number;
  createErrors: string[];
  inCache: boolean;
  lose(): void;
}

const ENGINE = pathToFileURL(new URL('./offscreen-fake-engine.mjs', import.meta.url).pathname).href;
let listener: ((message: unknown, sender: unknown, reply: (value: unknown) => void) => boolean) | undefined;
let persisted = 0;

(globalThis as any).window = { close() {} };
Object.defineProperty(globalThis, 'navigator', {
  value: {
    gpu: { requestAdapter: async () => ({}) },
    storage: {
      persist: async () => {
        persisted++;
        return true;
      },
    },
  },
  configurable: true,
});
(globalThis as any).chrome = {
  runtime: {
    id: 'ext',
    getURL: (path: string) => (path === 'offscreen/test-engine.js' ? ENGINE : `chrome-extension://ext/${path}`),
    onMessage: { addListener: (fn: typeof listener) => (listener = fn) },
  },
};
// The probe for the stand-in engine, and nothing else, is fetched.
globalThis.fetch = (async () => new Response('', { status: 200 })) as typeof fetch;

let copies = 0;
async function freshDocument(): Promise<Fake> {
  const { CreateMLCEngine } = await import(ENGINE);
  void CreateMLCEngine;
  const fake = (globalThis as any).__fake as Fake;
  Object.assign(fake, { engines: 0, generations: [], interrupts: 0, chunks: 1, chunkMs: 0, createErrors: [], inCache: true, lose: () => {} });
  persisted = 0;
  await import(`../src/offscreen/offscreen.ts?copy=${++copies}`);
  return fake;
}

type Reply = { ok: boolean; value?: unknown; error?: string };
const ask = (message: Record<string, unknown>): Promise<Reply> =>
  new Promise((resolve) => listener!({ target: 'proofkey-offscreen', ...message }, { id: 'ext', origin: 'chrome-extension://ext' }, resolve as (v: unknown) => void));
const complete = (userText: string, id?: string) =>
  ask({ op: 'complete', systemPrompt: 's', userText, maxTokens: 64, ...(id ? { id } : {}) });
const status = async () => (await ask({ op: 'status' })).value as InBrowserState;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

console.log('a GPU reset (WebGPU device lost) while the model is loaded:');
{
  const fake = await freshDocument();
  const first = await complete('one');
  fake.lose();
  const second = await complete('two');
  check('the next request reloads the model and answers', second.ok && second.value === 'ok from engine 2', JSON.stringify({ first, second }));
  check('loading it once from the cache', fake.engines === 2, String(fake.engines));
  const third = await complete('three');
  check('and the reloaded model keeps answering', third.ok && third.value === 'ok from engine 2', JSON.stringify(third));
}
{
  const fake = await freshDocument();
  await complete('one');
  fake.lose();
  fake.createErrors = ['DeviceLostError'];
  const failed = await complete('two');
  check(
    'a reload that fails too says what happened and what to do',
    !failed.ok && /stopped \(the GPU was reset\)\. Try again; if it keeps failing, restart the browser\./.test(failed.error ?? ''),
    JSON.stringify(failed),
  );
  const after = await status();
  check('and the model is not reported ready', after.kind !== 'ready', JSON.stringify(after));
  const again = await complete('three');
  check('trying again loads it afresh', again.ok && again.value === 'ok from engine 2', JSON.stringify(again));
  check('after which it is ready again', (await status()).kind === 'ready');
}

console.log('\na live check the worker cancelled:');
{
  const fake = await freshDocument();
  fake.chunks = 20;
  fake.chunkMs = 10;
  const running = complete('running', 'r1');
  const queued = complete('queued', 'q1');
  await sleep(30);
  await ask({ op: 'cancel', id: 'q1' });
  const [ran, dropped] = await Promise.all([running, queued]);
  check('one cancelled while queued is never generated', !fake.generations.includes('queued'), JSON.stringify(fake.generations));
  check('and its request fails', !dropped.ok, JSON.stringify(dropped));
  check('the one running meanwhile is untouched', ran.ok && fake.interrupts === 0, JSON.stringify({ ran, interrupts: fake.interrupts }));
}
{
  const fake = await freshDocument();
  fake.chunks = 100;
  fake.chunkMs = 10; // a second of generation
  const running = complete('long', 'r2');
  const next = complete('next', 'n2');
  await sleep(50);
  fake.chunks = 1; // the next reply is quick; the running one took its 100 when it started
  const cancelledAt = Date.now();
  await ask({ op: 'cancel', id: 'r2' });
  const stopped = await running;
  const answered = await next;
  const waited = Date.now() - cancelledAt;
  check('one cancelled while running is interrupted', fake.interrupts === 1 && !stopped.ok, JSON.stringify({ stopped, interrupts: fake.interrupts }));
  check('and the next request starts promptly', answered.ok && waited < 300, `${waited} ms, ${JSON.stringify(answered)}`);
  await ask({ op: 'cancel', id: 'gone' });
  check('a cancel for a request already over interrupts nothing', fake.interrupts === 1, String(fake.interrupts));
}

console.log('\nthe worker\'s side, end to end:');
{
  // The worker's relay, talking to this document as Chrome would.
  const runtime = (globalThis as any).chrome.runtime;
  runtime.ContextType = { OFFSCREEN_DOCUMENT: 'OFFSCREEN_DOCUMENT' };
  runtime.getContexts = async () => [{}];
  runtime.sendMessage = (message: Record<string, unknown>) =>
    new Promise((resolve) => listener!(message, { id: 'ext', origin: 'chrome-extension://ext' }, resolve as (v: unknown) => void));
  const { complete: relay } = await import('../src/core/providers/inBrowser.ts');
  const { connectionFromPreset } = await import('../src/core/storage.ts');
  const connection = connectionFromPreset('in-browser');
  const fake = await freshDocument();
  fake.chunks = 100;
  fake.chunkMs = 10;
  const superseded = new AbortController();
  const first = relay(connection, { systemPrompt: 's', userText: 'superseded', signal: superseded.signal, liveCheck: true }).catch((e: unknown) => e);
  await sleep(50);
  fake.chunks = 1;
  superseded.abort();
  const cancelledAt = Date.now();
  await first;
  const second = await relay(connection, { systemPrompt: 's', userText: 'newer', liveCheck: true }).catch((e: unknown) => e);
  const waited = Date.now() - cancelledAt;
  check('a live check the worker gave up on is stopped in the document', fake.interrupts === 1, String(fake.interrupts));
  check('so the newer check answers promptly', (second as { text?: string }).text === 'ok from engine 1' && waited < 300, `${waited} ms, ${JSON.stringify(second)}`);
}

console.log('\nkeeping the downloaded model:');
{
  const fake = await freshDocument();
  fake.inCache = false;
  check('not downloaded yet', (await status()).kind === 'not-downloaded');
  await ask({ op: 'download' });
  for (let i = 0; i < 50 && (await status()).kind !== 'ready'; i++) await sleep(10);
  await sleep(10);
  check('a finished download asks the browser to keep the files once', persisted === 1, String(persisted));
  await ask({ op: 'download' });
  await complete('one');
  await sleep(10);
  check('and not again', persisted === 1, String(persisted));
}
{
  const fake = await freshDocument();
  fake.createErrors = ['IntegrityError'];
  fake.inCache = false;
  await ask({ op: 'download' });
  for (let i = 0; i < 50 && (await status()).kind === 'downloading'; i++) await sleep(10);
  check('a failed download asks nothing', persisted === 0, String(persisted));
}

console.log(failures === 0 ? '\nOffscreen checks passed.' : `\n${failures} offscreen check(s) FAILED.`);
process.exit(failures === 0 ? 0 : 1);
