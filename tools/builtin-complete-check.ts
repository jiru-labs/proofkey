/**
 * Drives the built-in model's `complete()` against a stand-in `LanguageModel`,
 * since no browser in CI or here runs Gemini Nano:
 *
 *     node --import ./tools/ts-loader.mjs --experimental-strip-types tools/builtin-complete-check.ts
 *
 * What it holds: the session is created greedy (temperature 0, topK 1, as
 * measured) with the system prompt and the documented languages, and asked the
 * user's text; it is destroyed exactly once whatever happens; a model not ready
 * fails before a session is created; a cancel stays a cancel; an empty reply
 * is an error, not an empty edit.
 */

import { BUILTIN_LANGUAGES, BUILTIN_MODEL, complete } from '../src/core/providers/chromeBuiltin.ts';
import { builtinProblem } from '../src/core/providers/builtinProblem.ts';
import { runCompletion } from '../src/core/providers/index.ts';
import { ProviderError } from '../src/core/providers/request.ts';
import { connectionFromPreset } from '../src/core/storage.ts';

let failures = 0;
function check(name: string, ok: boolean, detail = ''): void {
  if (!ok) failures++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

type Options = Record<string, unknown> & { signal?: AbortSignal };

interface Stub {
  availability: string | (() => Promise<string>);
  create?: (options: Options) => Promise<void>;
  prompt?: (input: string, options?: { signal?: AbortSignal }) => Promise<string>;
}

interface Seen {
  availabilityOptions: unknown[];
  createOptions: Options[];
  prompts: { input: string; signal?: AbortSignal }[];
  destroyed: number;
}

function install(stub: Stub): Seen {
  const seen: Seen = { availabilityOptions: [], createOptions: [], prompts: [], destroyed: 0 };
  (globalThis as { LanguageModel?: unknown }).LanguageModel = {
    availability: async (options: unknown) => {
      seen.availabilityOptions.push(options);
      return typeof stub.availability === 'function' ? stub.availability() : stub.availability;
    },
    create: async (options: Options) => {
      seen.createOptions.push(options);
      await stub.create?.(options);
      return {
        prompt: async (input: string, options?: { signal?: AbortSignal }) => {
          seen.prompts.push({ input, signal: options?.signal });
          return stub.prompt ? stub.prompt(input, options) : 'Corrected text.';
        },
        destroy: () => {
          seen.destroyed++;
        },
      };
    },
  };
  return seen;
}

const connection = connectionFromPreset('chrome-builtin');
const REQUEST = { systemPrompt: 'You fix grammar.', userText: 'i has a apple' };

async function outcome(signal?: AbortSignal): Promise<{ text?: string; model?: string; error?: unknown }> {
  try {
    const result = await complete(connection, { ...REQUEST, signal });
    return { text: result.text, model: result.model };
  } catch (error) {
    return { error };
  }
}
const describe = (error: unknown) => (error instanceof Error ? `${error.name}: ${error.message}` : String(error));
const languages = (list: unknown) =>
  JSON.stringify(list) === JSON.stringify([{ type: 'text', languages: BUILTIN_LANGUAGES }]);

console.log('\nbuilt-in model: a request that answers');
{
  const seen = install({ availability: 'available' });
  const result = await outcome();
  check('returns the reply and the built-in model id', result.text === 'Corrected text.' && result.model === BUILTIN_MODEL, JSON.stringify(result));
  const options = seen.createOptions[0] ?? {};
  check('creates one session', seen.createOptions.length === 1);
  check(
    'the session gets the system prompt, and only that, as its initial prompt',
    JSON.stringify(options['initialPrompts']) === JSON.stringify([{ role: 'system', content: REQUEST.systemPrompt }]),
    JSON.stringify(options['initialPrompts']),
  );
  check('greedy: temperature 0 and topK 1', options['temperature'] === 0 && options['topK'] === 1, `${options['temperature']}/${options['topK']}`);
  check('expected input languages are the documented ones', languages(options['expectedInputs']), JSON.stringify(options['expectedInputs']));
  check('expected output languages are the documented ones', languages(options['expectedOutputs']), JSON.stringify(options['expectedOutputs']));
  check(
    'availability is asked with the same languages the session is created with',
    seen.availabilityOptions.length === 1 &&
      languages((seen.availabilityOptions[0] as Options)['expectedInputs']) &&
      languages((seen.availabilityOptions[0] as Options)['expectedOutputs']),
    JSON.stringify(seen.availabilityOptions),
  );
  check('create gets a signal (the timeout)', options.signal instanceof AbortSignal);
  check('prompt gets the user text, once, with a signal', seen.prompts.length === 1 && seen.prompts[0]!.input === REQUEST.userText && seen.prompts[0]!.signal instanceof AbortSignal, JSON.stringify(seen.prompts.map((p) => p.input)));
  check('the session is destroyed exactly once', seen.destroyed === 1, String(seen.destroyed));
}

console.log('\nbuilt-in model: through the provider chain');
{
  const seen = install({ availability: 'available' });
  const result = await runCompletion([connection], REQUEST).then((r) => r.text, describe);
  check('runCompletion routes the chrome-builtin preset here', result === 'Corrected text.' && seen.prompts.length === 1, result);
}

console.log('\nbuilt-in model: not ready');
for (const state of ['downloadable', 'downloading', 'unavailable'] as const) {
  const seen = install({ availability: state });
  const result = await outcome();
  check(
    `'${state}' → ProviderError with what to do, and no session created`,
    result.error instanceof ProviderError &&
      result.error.message === builtinProblem(state) &&
      seen.createOptions.length === 0 &&
      seen.destroyed === 0,
    `${describe(result.error)}; create=${seen.createOptions.length}`,
  );
}
{
  const seen = install({ availability: async () => { throw new Error('availability broke'); } });
  const result = await outcome();
  check('availability() throwing reads as unavailable; no session created', result.error instanceof ProviderError && seen.createOptions.length === 0, describe(result.error));
}
{
  delete (globalThis as { LanguageModel?: unknown }).LanguageModel;
  const result = await outcome();
  check('no LanguageModel at all → ProviderError', result.error instanceof ProviderError && result.error.message === builtinProblem('no-api'), describe(result.error));
}

console.log('\nbuilt-in model: failures');
{
  const seen = install({ availability: 'available', prompt: async () => { throw new Error('model crashed'); } });
  const result = await outcome();
  check('prompt throwing → ProviderError carrying the cause', result.error instanceof ProviderError && /model crashed/.test((result.error as Error).message), describe(result.error));
  check('the session is still destroyed exactly once', seen.destroyed === 1, String(seen.destroyed));
}
{
  const seen = install({ availability: 'available', prompt: async () => '  \n ' });
  const result = await outcome();
  check('an empty reply → ProviderError, not an empty edit', result.error instanceof ProviderError && /empty/i.test((result.error as Error).message), describe(result.error));
  check('and the session is destroyed exactly once', seen.destroyed === 1, String(seen.destroyed));
}
{
  const seen = install({ availability: 'available', create: async () => { throw new Error('no memory'); } });
  const result = await outcome();
  check('create throwing → ProviderError carrying the cause', result.error instanceof ProviderError && /no memory/.test((result.error as Error).message), describe(result.error));
  check('nothing to destroy', seen.destroyed === 0 && seen.prompts.length === 0, `${seen.destroyed}/${seen.prompts.length}`);
}

console.log('\nbuilt-in model: the caller cancels');
{
  const controller = new AbortController();
  const seen = install({
    availability: 'available',
    prompt: (_input, options) =>
      new Promise<string>((_resolve, reject) => {
        const signal = options!.signal!;
        signal.addEventListener('abort', () => reject(signal.reason));
        controller.abort();
      }),
  });
  const result = await outcome(controller.signal);
  check(
    'a cancel during prompt stays an AbortError, not a ProviderError',
    !(result.error instanceof ProviderError) && result.error instanceof DOMException && result.error.name === 'AbortError',
    describe(result.error),
  );
  check('and the session is destroyed exactly once', seen.destroyed === 1, String(seen.destroyed));
}
{
  const controller = new AbortController();
  const seen = install({
    availability: 'available',
    create: async (options) => {
      controller.abort();
      throw options.signal!.reason;
    },
  });
  const result = await outcome(controller.signal);
  check(
    'a cancel while the session starts stays an AbortError',
    !(result.error instanceof ProviderError) && result.error instanceof DOMException && result.error.name === 'AbortError',
    describe(result.error),
  );
  check('no prompt, nothing to destroy', seen.prompts.length === 0 && seen.destroyed === 0);
}
{
  const controller = new AbortController();
  install({
    availability: 'available',
    prompt: (_input, options) =>
      new Promise<string>((_resolve, reject) => {
        const signal = options!.signal!;
        signal.addEventListener('abort', () => reject(signal.reason));
        controller.abort();
      }),
  });
  let backupCalled = false;
  globalThis.fetch = (async () => {
    backupCalled = true;
    return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
  }) as typeof fetch;
  const backup = { ...connectionFromPreset('custom'), baseUrl: 'https://backup.invalid/v1', model: 'm' };
  const result = await runCompletion([connection, backup], { ...REQUEST, signal: controller.signal }).then((r) => r.text, (e: unknown) => e);
  check(
    'a cancel on the built-in model does not fall through to the backup',
    result instanceof DOMException && result.name === 'AbortError' && !backupCalled,
    `${describe(result)}; backup=${backupCalled}`,
  );
}

delete (globalThis as { LanguageModel?: unknown }).LanguageModel;

if (failures) {
  console.log(`\n${failures} built-in complete check(s) FAILED`);
  process.exit(1);
}
console.log('\nBuilt-in complete checks passed.');
