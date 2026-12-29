/**
 * Holds the in-browser model: WebLLM running Qwen3.5 4B on WebGPU.
 *
 * An offscreen document rather than the service worker, for three reasons:
 *
 *   - It is a document, the context the model was measured in
 *     (`tools/webllm-probe.html`, a page, in the user's Brave on an RX 6600).
 *     WebGPU in an extension service worker has not been measured in Brave.
 *   - The first download took 535 s there. A service worker is stopped after
 *     5 minutes on one event; an offscreen document is not.
 *   - The model stays loaded between requests without the worker being kept
 *     alive, and is unloaded after `IN_BROWSER_IDLE_MS` so it does not hold
 *     ~4 GB of GPU memory for the whole browser session.
 *
 * Only `chrome.runtime` exists here — an offscreen document has no
 * `chrome.storage` — so everything goes through messages addressed with
 * `target: 'proofkey-offscreen'`, and every other message is left alone.
 *
 * Network: nothing but the model's files from the pinned Hugging Face
 * revision, and only when the user clicks "Download model". A request to check
 * text never starts a download; it answers that the model is not there.
 */

import {
  IN_BROWSER_IDLE_MS,
  IN_BROWSER_INTEGRITY,
  IN_BROWSER_MODEL,
  IN_BROWSER_MODEL_LIB,
  IN_BROWSER_MODEL_URL,
  IN_BROWSER_NETWORK_RETRIES,
  IN_BROWSER_NOT_DOWNLOADED,
  IN_BROWSER_STILL_DOWNLOADING,
  IN_BROWSER_VRAM_MB,
  interruptedDownload,
  isNetworkError,
  stripThinking,
  type InBrowserState,
  type OffscreenRequest,
} from '../core/providers/inBrowserModel';
import { isExtensionPageSender } from '../core/messages';
import { formatCheckPayload } from '../core/prompts';
import { mayClose } from './idle';

interface Engine {
  chat: { completions: { create(request: unknown): Promise<any> } };
  interruptGenerate?(): void | Promise<void>;
  unload(): Promise<void>;
}

interface WebLLM {
  CreateMLCEngine(
    model: string,
    config: { appConfig: unknown; initProgressCallback?: (report: { progress: number; text: string }) => void },
  ): Promise<Engine>;
  hasModelInCache(model: string, appConfig: unknown): Promise<boolean>;
  deleteModelAllInfoInCache(model: string, appConfig: unknown): Promise<void>;
}

/**
 * WebLLM, loaded on first use so the 6 MB bundle is parsed only by someone who
 * chose this model.
 *
 * `test:ext` cannot run a model — its Chromium has no GPU — so its copy of the
 * extension carries `offscreen/test-engine.js`, a stand-in with the same three
 * functions. A released build has no such file, and the probe for it is a
 * request to the extension's own package.
 */
let webllm: Promise<WebLLM> | null = null;
function loadWebLLM(): Promise<WebLLM> {
  webllm ??= (async () => {
    const stand = chrome.runtime.getURL('offscreen/test-engine.js');
    const exists = await fetch(stand, { method: 'HEAD' }).then((r) => r.ok, () => false);
    if (exists) return (await import(/* @vite-ignore */ stand)) as WebLLM;
    return (await import('@mlc-ai/web-llm')) as unknown as WebLLM;
  })().catch((err) => {
    // Do not permanently cache a failed dynamic import.
    webllm = null;
    throw err;
  });
  return webllm;
}

function appConfig(): unknown {
  return {
    model_list: [
      {
        model: IN_BROWSER_MODEL_URL,
        model_id: IN_BROWSER_MODEL,
        model_lib: chrome.runtime.getURL(IN_BROWSER_MODEL_LIB),
        vram_required_MB: IN_BROWSER_VRAM_MB,
        low_resource_required: false,
        // As WebLLM's own record for this build.
        overrides: { context_window_size: 4096, max_history_size: 1 },
        integrity: IN_BROWSER_INTEGRITY,
      },
    ],
  };
}

let engine: Engine | null = null;
let loading: Promise<Engine> | null = null;
let progress: { fraction: number; text: string } | null = null;
let lastError: string | null = null;
/** Set while the user's "Download model" is running, as against a load from the cache. */
let downloading = false;
/** Cached once a WebGPU adapter succeeds, avoiding repeated GPU IPC calls during 1s download polls. */
let gpuAvailable = false;
let idle: ReturnType<typeof setTimeout> | undefined;
/** Set once the browser has been asked to keep the downloaded files (`navigator.storage.persist`). */
let persistAsked = false;
/** Requests waiting in the queue, by id, and the one generating now. */
const queued = new Set<string>();
const cancelled = new Set<string>();
/** `chained`: a live check, which extends the conversation and so is never interrupted (`cancel`). */
let generating: { id: string; engine: Engine; stop: boolean; chained: boolean } | null = null;
/** Bumped by every touch(): an idle task from an older touch has been superseded. */
let touchGen = 0;
/**
 * Live checks run as one continuing conversation: the system prompt, every
 * earlier check and its reply, then the new sentence. WebLLM only reuses what it
 * already computed for a conversation when the new request extends the last one
 * exactly. Sent fresh each time, the ~1,800-character check prompt was computed
 * again on every check: measured in Brave on an RX 6600, 2026-10-08, 3.7 s of
 * GPU per check before the first token, against 0.29 s chained — and typing
 * over those 3.7 s stuttered, 33 to 121 of 462 keystrokes taking over 100 ms
 * to paint, against none chained. The model shares the GPU with the page's
 * compositor, and WebLLM cannot stop that stretch once it has started.
 * Quality held: 258/280 chained against 260/280 fresh on the 14 live-check
 * fixtures (Qwen3.5 4B, llama.cpp, 20 runs), no false alarms either way.
 * Reset when the prompt changes, when it grows past `CHAIN_MAX_CHARS`, after
 * anything but a completed live check, and whenever the engine is loaded again.
 */
const CHAIN_MAX_CHARS = 6000;
let chain: { system: string; turns: { role: 'user' | 'assistant'; content: string }[] } | null = null;

/**
 * Starting the conversation costs the full read of the check prompt, so it is
 * done when nobody is typing: on `warm` (a page with live checking loaded, or a
 * field took focus), right after a quick action while its result is being read,
 * and `PRIME_QUIET_MS` after the last check once the conversation outgrew
 * `CHAIN_MAX_CHARS`. The first turn is a neutral sentence; what follows are the
 * user's own.
 */
const PRIME_QUIET_MS = 4000;
const PRIMER = formatCheckPayload(['Hello, this is a short note.']);
let liveSystem: string | null = null;
let primeTimer: ReturnType<typeof setTimeout> | undefined;

/** One request at a time, so a check arriving mid-prime extends the conversation instead of resetting it. */
let queue: Promise<unknown> = Promise.resolve();
let queueSeq = 0;
function serial<T>(task: () => Promise<T>): Promise<T> {
  queueSeq++;
  clearTimeout(primeTimer);
  const run = queue.then(task, task);
  queue = run.catch(() => undefined);
  return run;
}

function needsPrime(): boolean {
  if (!engine || !liveSystem) return false;
  const length = chain?.turns.reduce((sum, turn) => sum + turn.content.length, 0) ?? 0;
  return !chain || chain.system !== liveSystem || length + liveSystem.length > CHAIN_MAX_CHARS;
}

function prime(): Promise<unknown> {
  if (!needsPrime()) return Promise.resolve();
  return complete({ target: 'proofkey-offscreen', op: 'complete', systemPrompt: liveSystem!, userText: PRIMER, maxTokens: 64, liveCheck: true });
}

function primeAfter(delay: number, seq: number): void {
  if (seq !== queueSeq) return;
  clearTimeout(primeTimer);
  if (!needsPrime()) return;
  primeTimer = setTimeout(() => void serial(prime).catch(() => undefined), delay);
}

async function warm(systemPrompt: string): Promise<void> {
  liveSystem = systemPrompt;
  try {
    if (!engine) {
      if (downloading || coolingDown() || (await webgpuProblem())) return;
      const lib = await loadWebLLM();
      if (!loading && !(await lib.hasModelInCache(IN_BROWSER_MODEL, appConfig()))) return;
      try {
        await startEngine();
      } catch (error) {
        throw lostModel(error) ? await reloadFailed(error) : error;
      }
    }
    await prime();
  } finally {
    touch();
  }
}

function chainFor(request: Extract<OffscreenRequest, { op: 'complete' }>): typeof chain {
  if (!request.liveCheck) return null;
  liveSystem = request.systemPrompt;
  const turnsChars = chain?.turns.reduce((sum, turn) => sum + turn.content.length, 0) ?? 0;
  const totalChars = turnsChars + request.systemPrompt.length + request.userText.length;
  if (!chain || chain.system !== request.systemPrompt || totalChars > CHAIN_MAX_CHARS) {
    return { system: request.systemPrompt, turns: [] };
  }
  return chain;
}

function startEngine(): Promise<Engine> {
  loading ??= (async () => {
    progress = { fraction: 0, text: 'Starting…' };
    lastError = null;
    try {
      // Inside, so that a failed import clears `loading` too: kept, it answered
      // Ready and failed every request until the browser was restarted.
      const lib = await loadWebLLM();
      // One dropped connection used to end a 2.4 GB download: seen in the
      // user's Brave on Windows, 2026-10-04, at 71%, as "Failed to execute
      // 'add' on 'Cache': Cache.add() encountered a network error". WebLLM
      // keeps every file it finished, so trying again carries on from there.
      for (let attempt = 0; ; attempt++) {
        try {
          const created = await lib.CreateMLCEngine(IN_BROWSER_MODEL, {
            appConfig: appConfig(),
            initProgressCallback: (report) => {
              progress = { fraction: report.progress, text: report.text };
            },
          });
          engine = created;
          reloadFailedAt = null;
          return created;
        } catch (error) {
          if (!isNetworkError(error) || attempt >= IN_BROWSER_NETWORK_RETRIES.length) throw error;
          await new Promise((resolve) => setTimeout(resolve, IN_BROWSER_NETWORK_RETRIES[attempt]));
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      lastError = isNetworkError(error) ? interruptedDownload(message) : message;
      throw error;
    } finally {
      progress = null;
      loading = null;
    }
  })();
  return loading;
}

async function webgpuProblem(): Promise<string | null> {
  if (gpuAvailable) return null;
  const gpu = (navigator as Navigator & { gpu?: { requestAdapter(o?: unknown): Promise<unknown> } }).gpu;
  if (!gpu) return 'WebGPU is not available in this browser.';
  const adapter = await gpu.requestAdapter({ powerPreference: 'high-performance' }).catch(() => null);
  if (adapter) {
    gpuAvailable = true;
    return null;
  }
  return 'WebGPU found no usable GPU (it may be blocklisted or switched off).';
}

/**
 * After a GPU reset WebGPU drops the device, and WebLLM's `device.lost` handler
 * unloads the model: from then on every request throws `ModelNotLoadedError`
 * (`DeviceLostError` if it happens while loading). Without this the engine was
 * kept, every check failed with WebLLM's words, and the card said Ready.
 */
const GPU_RESET = 'The in-browser model stopped (the GPU was reset). Try again; if it keeps failing, restart the browser.';
function lostModel(error: unknown): boolean {
  const name = (error as { name?: unknown } | null)?.name;
  return name === 'ModelNotLoadedError' || name === 'DeviceLostError';
}

/**
 * When loading the model after a GPU reset failed. Live checks arrive
 * on every pause in typing, and each one used to load the ~2.4 GB model again
 * on a GPU that had just refused it; until `RELOAD_COOLDOWN_MS` has passed they
 * answer with `GPU_RESET` instead. A quick action, the settings card's test and
 * the user's own retry still load it: someone asked for those.
 */
const RELOAD_COOLDOWN_MS = 60_000;
let reloadFailedAt: number | null = null;
function coolingDown(): boolean {
  return reloadFailedAt !== null && Date.now() - reloadFailedAt < RELOAD_COOLDOWN_MS;
}

/** A load after a GPU reset failed: what the next live checks and the card say. */
async function reloadFailed(error: unknown): Promise<Error> {
  if (!lostModel(error)) return error instanceof Error ? error : new Error(String(error));
  reloadFailedAt = Date.now();
  await dropEngine();
  lastError = GPU_RESET;
  return new Error(GPU_RESET);
}

/** Drops an engine that can no longer answer, so the next request loads the model again. */
async function dropEngine(): Promise<void> {
  const held = engine;
  engine = null;
  chain = null;
  await held?.unload().catch(() => undefined);
}

/**
 * Asks the browser once to keep the model's files when it runs short of disk:
 * otherwise they are the first thing evicted, and the next check finds the
 * model gone and 2.4 GB to fetch again. Chrome decides without asking the user;
 * the answer changes nothing here, so it is not read.
 */
function askToPersist(): void {
  if (persistAsked) return;
  persistAsked = true;
  try {
    void navigator.storage?.persist?.().catch(() => undefined);
  } catch {
    // Not offered here: the files stay as evictable as before.
  }
}

async function status(): Promise<InBrowserState> {
  if (!engine && !loading) {
    const problem = await webgpuProblem();
    if (problem) return { kind: 'no-webgpu', reason: problem };
  }
  if (engine) return { kind: 'ready' };
  if (downloading && loading) return { kind: 'downloading', fraction: progress?.fraction ?? 0, text: progress?.text ?? '' };
  if (loading) return { kind: 'ready' };
  if (lastError) return { kind: 'error', message: lastError };
  const lib = await loadWebLLM();
  return (await lib.hasModelInCache(IN_BROWSER_MODEL, appConfig())) ? { kind: 'ready' } : { kind: 'not-downloaded' };
}

function touch(): void {
  const gen = ++touchGen;
  clearTimeout(idle);
  idle = setTimeout(() => {
    // Read once this task is queued, not when it starts: a request queued behind it
    // in the meantime runs after it, and closing would strand that one too.
    let seqAtStart = 0;
    void serial(async () => {
      // A task queued ahead of this one may have used the engine and re-armed the timer;
      // a generation, not a clock, because a timer can fire a millisecond early.
      if (loading || downloading || gen !== touchGen) return;
      const held = engine;
      engine = null;
      chain = null;
      await held?.unload();
      // Close the idle offscreen document so the renderer process and parsed
      // 6 MB WebLLM bundle do not stay resident until browser exit.
      if (mayClose({ seqAtStart, seqNow: queueSeq, engine: !!engine, loading: !!loading, downloading })) {
        window.close();
      }
    }).catch(() => undefined);
    seqAtStart = queueSeq;
  }, IN_BROWSER_IDLE_MS);
}

async function loadEngine(): Promise<Engine> {
  if (engine) return engine;
  // A download can run for minutes; a request waiting on it would outlive the
  // worker's 60 s timeout and say nothing useful.
  if (downloading) throw new Error(IN_BROWSER_STILL_DOWNLOADING);
  if (!loading) {
    const lib = await loadWebLLM();
    if (!(await lib.hasModelInCache(IN_BROWSER_MODEL, appConfig()))) {
      throw new Error(IN_BROWSER_NOT_DOWNLOADED);
    }
  }
  return startEngine();
}

async function generate(
  current: Engine,
  request: Extract<OffscreenRequest, { op: 'complete' }>,
  conversation: typeof chain,
): Promise<{ content: string; finish: string | null }> {
  let content = '';
  let finish: string | null = null;
  // Streamed, though nothing reads it as it comes: the path that was measured.
  const stream = await current.chat.completions.create({
    messages: [
      { role: 'system', content: request.systemPrompt },
      ...(conversation?.turns ?? []),
      { role: 'user', content: request.userText },
    ],
    // Greedy, as measured: 13.0/14 on all 10 runs.
    temperature: 0,
    max_tokens: request.maxTokens,
    extra_body: { enable_thinking: false },
    stream: true,
  });
  for await (const chunk of stream as AsyncIterable<any>) {
    content += chunk?.choices?.[0]?.delta?.content ?? '';
    finish = chunk?.choices?.[0]?.finish_reason ?? finish;
    // WebLLM clears the interrupt when generation starts, so one that came
    // before that is said again. The stream is never left early: WebLLM frees
    // the model for the next request only at its end.
    if (generating?.stop && !finish) interrupt(current);
  }
  return { content, finish };
}

/** Never throws: a failed interrupt only means the reply runs to its end, as before. */
function interrupt(target: Engine): void {
  try {
    void Promise.resolve(target.interruptGenerate?.()).catch(() => undefined);
  } catch {
    // As above.
  }
}

function cancelledError(): Error {
  return new DOMException('Request cancelled.', 'AbortError');
}

async function complete(request: Extract<OffscreenRequest, { op: 'complete' }>): Promise<string> {
  try {
    let current: Engine;
    try {
      // Superseded while it waited: it never reaches the GPU.
      if (request.id && cancelled.has(request.id)) throw cancelledError();
      if (request.liveCheck && !engine && !loading && coolingDown()) throw new Error(GPU_RESET);
      // Still `queued` while the model loads, so a cancel that comes meanwhile is kept.
      try {
        current = await loadEngine();
      } catch (error) {
        throw lostModel(error) ? await reloadFailed(error) : error;
      }
      touch();
      if (request.id && cancelled.has(request.id)) throw cancelledError();
    } finally {
      if (request.id) {
        queued.delete(request.id);
        cancelled.delete(request.id);
      }
    }
    let conversation = chainFor(request);
    // Whatever happens below, the engine's conversation is no longer the chain's
    // until this request completes as a live check.
    chain = null;
    let reply: { content: string; finish: string | null };
    try {
      try {
        generating = request.id ? { id: request.id, engine: current, stop: false, chained: conversation !== null } : null;
        reply = await generate(current, request, conversation);
      } catch (error) {
        if (!lostModel(error)) throw error;
        // Once: load the model again from the browser's cache and repeat the request.
        await dropEngine();
        try {
          current = await loadEngine();
        } catch (again) {
          if (again instanceof Error && (again.message === IN_BROWSER_NOT_DOWNLOADED || again.message === IN_BROWSER_STILL_DOWNLOADING)) {
            throw again;
          }
          throw await reloadFailed(again);
        }
        // A new engine has computed nothing: a live check starts the conversation again.
        conversation = conversation && { system: conversation.system, turns: [] };
        generating = request.id
          ? { id: request.id, engine: current, stop: generating?.stop ?? false, chained: conversation !== null }
          : null;
        try {
          reply = await generate(current, request, conversation);
        } catch (again) {
          // Anything else is this request's own failure, in its own words.
          if (!lostModel(again)) throw again;
          throw await reloadFailed(again);
        }
      }
    } finally {
      generating = null;
    }
    const { content, finish } = reply;
    if (finish === 'abort') throw cancelledError();
    // A cut reply is the first part of the text: applied, it would drop the rest.
    // Its card has no "Max output tokens" field, so the way out is less text.
    if (finish === 'length') {
      throw new Error('The in-browser model hit its output token limit before it finished. Try a shorter text.');
    }
    const text = stripThinking(content, request.userText);
    if (!text.trim()) throw new Error('The in-browser model returned an empty reply.');
    if (conversation && finish === 'stop' && current === engine) {
      conversation.turns.push({ role: 'user', content: request.userText }, { role: 'assistant', content });
      chain = conversation;
    }
    return text;
  } finally {
    touch();
  }
}

/**
 * The worker stopped waiting for request `id`. Still queued or loading the
 * model, it is dropped before it generates; generating, WebLLM is told to stop
 * after the token it is on, so the next request does not wait for a reply nobody
 * reads.
 *
 * Except a live check that is generating: it runs to its end. Stopped, it left
 * WebLLM's conversation ending in a cut reply the chain does not hold, so the
 * next check no longer extended it and WebLLM started over — the full read of
 * the check prompt (3.7 s of GPU, see `chain`) to save the rest of a short reply.
 */
function cancel(id: string): void {
  if (generating?.id === id) {
    if (generating.chained) return;
    generating.stop = true;
    interrupt(generating.engine);
  } else if (queued.has(id)) {
    cancelled.add(id);
  }
}

async function handle(request: OffscreenRequest): Promise<unknown> {
  switch (request.op) {
    case 'status':
      try {
        return await status();
      } finally {
        touch();
      }
    case 'download': {
      const problem = await webgpuProblem();
      if (problem) {
        touch();
        throw new Error(problem);
      }
      // Not awaited: the page asking polls `status` for progress.
      if (!engine && !loading) {
        downloading = true;
        startEngine()
          .then(() => {
            askToPersist();
          }, () => undefined)
          .finally(() => {
            downloading = false;
            touch();
          });
      }
      return status();
    }
    case 'delete':
      return serial(async () => {
        clearTimeout(idle);
        clearTimeout(primeTimer);
        if (loading) await loading.catch(() => undefined);
        const held = engine;
        engine = null;
        chain = null;
        await held?.unload();
        lastError = null;
        try {
          const lib = await loadWebLLM();
          await lib.deleteModelAllInfoInCache(IN_BROWSER_MODEL, appConfig());
          return await status();
        } finally {
          touch();
        }
      });
    case 'complete': {
      if (request.id) queued.add(request.id);
      const run = serial(() => complete(request));
      const seq = queueSeq;
      return run.then((text) => {
        primeAfter(request.liveCheck ? PRIME_QUIET_MS : 0, seq);
        return text;
      });
    }
    case 'warm':
      return serial(() => warm(request.systemPrompt));
    case 'cancel':
      // Not queued: it has to reach the request ahead of it.
      cancel(request.id);
      return undefined;
  }
}

chrome.runtime.onMessage.addListener((message: OffscreenRequest, sender, sendResponse) => {
  // Only the service worker and ProofKey's own pages may control the model:
  // the same origin test the worker applies, since a content script's sender
  // need not carry a tab.
  if (message?.target !== 'proofkey-offscreen') return false;
  if (!isExtensionPageSender(sender, chrome.runtime.id, chrome.runtime.getURL(''))) return false;
  handle(message).then(
    (value) => sendResponse({ ok: true, value }),
    (error: unknown) => sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }),
  );
  return true;
});
