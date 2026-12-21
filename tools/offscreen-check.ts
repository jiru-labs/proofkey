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
  loads: number;
  createMs: number;
  generations: string[];
  lengths: number[];
  interrupts: number;
  chunks: number;
  chunkMs: number;
  createErrors: string[];
  generateErrors: [string, string][];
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
  Object.assign(fake, {
    engines: 0,
    loads: 0,
    createMs: 0,
    generations: [],
    lengths: [],
    interrupts: 0,
    chunks: 1,
    chunkMs: 0,
    createErrors: [],
    generateErrors: [],
    inCache: true,
    lose: () => {},
  });
  persisted = 0;
  await import(`../src/offscreen/offscreen.ts?copy=${++copies}`);
  return fake;
}

type Reply = { ok: boolean; value?: unknown; error?: string };
const ask = (message: Record<string, unknown>): Promise<Reply> =>
  new Promise((resolve) => listener!({ target: 'proofkey-offscreen', ...message }, { id: 'ext', origin: 'chrome-extension://ext' }, resolve as (v: unknown) => void));
const complete = (userText: string, id?: string) =>
  ask({ op: 'complete', systemPrompt: 's', userText, maxTokens: 64, ...(id ? { id } : {}) });
const live = (userText: string, id?: string) =>
  ask({ op: 'complete', systemPrompt: 's', userText, maxTokens: 64, liveCheck: true, ...(id ? { id } : {}) });
const GPU_RESET = /stopped \(the GPU was reset\)/;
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
{
  const fake = await freshDocument();
  await live('one');
  fake.lose();
  fake.createErrors = ['DeviceLostError'];
  const failed = await live('two');
  check('a live check whose reload fails says the GPU was reset', !failed.ok && GPU_RESET.test(failed.error ?? ''), JSON.stringify(failed));
  const loads = fake.loads;
  const next = await live('three');
  check(
    'the next live check within a minute does not load the model again',
    fake.loads === loads && !next.ok && GPU_RESET.test(next.error ?? ''),
    JSON.stringify({ loads: fake.loads, before: loads, next }),
  );
  await ask({ op: 'warm', systemPrompt: 's' });
  check('nor does a page warming it', fake.loads === loads, `${fake.loads} loads, ${loads} before`);
  const asked = await complete('four');
  check('a quick action still tries, and loads it', asked.ok && fake.loads === loads + 1, JSON.stringify({ asked, loads: fake.loads }));
}
{
  const fake = await freshDocument();
  await live('one');
  fake.lose();
  fake.createErrors = ['DeviceLostError'];
  await live('two');
  const now = Date.now;
  Date.now = () => now() + 61_000;
  try {
    const later = await live('three');
    check('a minute later a live check loads the model again', later.ok && fake.engines === 2, JSON.stringify({ later, engines: fake.engines }));
  } finally {
    Date.now = now;
  }
}
{
  const fake = await freshDocument();
  await complete('one');
  fake.lose();
  fake.generateErrors = [['Error', 'Prompt tokens exceed the context window.']];
  const failed = await complete('two');
  check(
    'an error on the second attempt that is not the GPU keeps its own words',
    !failed.ok && failed.error === 'Prompt tokens exceed the context window.',
    JSON.stringify(failed),
  );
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
{
  const fake = await freshDocument();
  await live('A', 'a');
  fake.chunks = 100;
  fake.chunkMs = 2;
  const superseded = live('B', 'b');
  await sleep(30);
  fake.chunks = 1;
  await ask({ op: 'cancel', id: 'b' });
  await superseded;
  const next = await live('C', 'c');
  check('a live check cancelled while running is not interrupted', fake.interrupts === 0, String(fake.interrupts));
  check(
    'so the next one still extends the conversation (system, A, reply, B, reply, C)',
    next.ok && fake.lengths.at(-1) === 6,
    JSON.stringify({ lengths: fake.lengths, next }),
  );
}
{
  const fake = await freshDocument();
  fake.createMs = 50;
  const loading = complete('slow', 'l1');
  await sleep(10);
  await ask({ op: 'cancel', id: 'l1' });
  const dropped = await loading;
  check(
    'one cancelled while the model loads is never generated',
    !dropped.ok && /cancelled/i.test(dropped.error ?? '') && !fake.generations.includes('slow'),
    JSON.stringify({ dropped, generations: fake.generations }),
  );
  const after = await complete('after');
  check('and the model it loaded serves the next request', after.ok && fake.loads === 1, JSON.stringify({ after, loads: fake.loads }));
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
  const first = relay(connection, { systemPrompt: 's', userText: 'superseded', signal: superseded.signal }).catch((e: unknown) => e);
  await sleep(50);
  fake.chunks = 1;
  superseded.abort();
  const cancelledAt = Date.now();
  await first;
  const second = await relay(connection, { systemPrompt: 's', userText: 'newer' }).catch((e: unknown) => e);
  const waited = Date.now() - cancelledAt;
  check('a request the worker gave up on is stopped in the document', fake.interrupts === 1, String(fake.interrupts));
  check('so the next one answers promptly', (second as { text?: string }).text === 'ok from engine 1' && waited < 300, `${waited} ms, ${JSON.stringify(second)}`);

  const chained = await freshDocument();
  await relay(connection, { systemPrompt: 's', userText: 'first', liveCheck: true });
  chained.chunks = 50;
  chained.chunkMs = 2;
  const older = new AbortController();
  const stale = relay(connection, { systemPrompt: 's', userText: 'older', signal: older.signal, liveCheck: true }).catch((e: unknown) => e);
  await sleep(20);
  chained.chunks = 1;
  older.abort();
  await stale;
  const newer = await relay(connection, { systemPrompt: 's', userText: 'newer', liveCheck: true }).catch((e: unknown) => e);
  check(
    'a live check the worker gave up on runs on, and the newer one extends the conversation',
    chained.interrupts === 0 && (newer as { text?: string }).text === 'ok from engine 1' && chained.lengths.at(-1) === 6,
    JSON.stringify({ interrupts: chained.interrupts, lengths: chained.lengths, newer }),
  );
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
