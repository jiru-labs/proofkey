/**
 * Checks how a failed request is turned into the sentence the user reads:
 *
 *     node --experimental-strip-types tools/errors-check.ts
 *
 * `extractErrorMessage` is the seam between a provider's rejection and the
 * error text in the toast or the options page. When it misses, the user is told
 * `429 request failed` and has to guess which of rate limit, daily quota, dead
 * key or wrong model id they are looking at.
 *
 * It missed for two years' worth of Google traffic. Gemini's OpenAI-compatible
 * endpoint wraps the error in a JSON **array** where every other provider sends
 * the object bare, and an array passes `typeof === 'object'`, so every lookup
 * fell through to the status-code fallback. Confirmed against the live endpoint
 * on 2026-08-18; the array case below is that bug, pinned.
 *
 * Chrome makes the fallback worse than it looks: `response.statusText` is always
 * empty over HTTP/2, which every hosted provider speaks, so the fallback that
 * reads `400 Bad Request` under Node reads `400 request failed` in the
 * extension. That is the string a user actually reports.
 */

import { postJson, ProviderError } from '../src/core/providers/request.ts';
import type { Connection } from '../src/core/types.ts';

let failures = 0;

function check(name: string, ok: boolean, detail = ''): void {
  if (!ok) failures++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

const connection = { label: 'Test connection' } as Connection;

/** Sends `body` back as the response to the next request, then reads the error. */
async function messageFor(
  body: string,
  init: ResponseInit,
): Promise<{ message: string; status: number | undefined }> {
  globalThis.fetch = (async () => new Response(body, init)) as typeof fetch;
  try {
    await postJson(connection, 'https://example.test/v1/chat/completions', {}, {});
    return { message: '(no error thrown)', status: undefined };
  } catch (error) {
    const err = error as ProviderError;
    return { message: err.message, status: err.status };
  }
}

async function equal(name: string, body: string, init: ResponseInit, expected: string) {
  const { message } = await messageFor(body, init);
  check(name, message === expected, message === expected ? '' : `got "${message}"`);
}

const rateLimited = { status: 429 } satisfies ResponseInit;

console.log('\nextractErrorMessage — the shapes providers actually send:');

await equal(
  'Gemini wraps the error object in an array',
  '[{"error": {"code": 429, "message": "Quota exceeded for quota metric X"}}]',
  rateLimited,
  'Quota exceeded for quota metric X',
);
await equal(
  'a bare error object is read the same way',
  '{"error": {"code": 429, "message": "Rate limit reached"}}',
  rateLimited,
  'Rate limit reached',
);
await equal(
  'an error given as a plain string',
  '{"error": "Rate limit reached"}',
  rateLimited,
  'Rate limit reached',
);
await equal(
  'a top-level message field',
  '{"message": "Too many requests"}',
  rateLimited,
  'Too many requests',
);
await equal(
  'Ollama and llama.cpp report on `detail`',
  '{"detail": "model is loading"}',
  { status: 503 },
  'model is loading',
);
await equal(
  'a body that is not JSON at all is passed through',
  'upstream connect error',
  { status: 502 },
  'upstream connect error',
);

console.log('\nWhat the user sees when the provider explains nothing:');

await equal(
  'an empty body over HTTP/2, where statusText is blank',
  '',
  { status: 429, statusText: '' },
  '429 request failed',
);
await equal(
  'an empty array is not mistaken for a message',
  '[]',
  { status: 429, statusText: '' },
  '429 request failed',
);
await equal(
  'statusText is used when the transport supplies one',
  '',
  { status: 429, statusText: 'Too Many Requests' },
  '429 Too Many Requests',
);

console.log('\nThe status code reaches the error object:');

const { status } = await messageFor('[{"error": {"message": "nope"}}]', rateLimited);
check('a 429 arrives as 429', status === 429, status === 429 ? '' : `got ${String(status)}`);

console.log('\nAPI key redaction and empty JSON error fallback:');
const secretConn = { label: 'Secret', apiKey: 'sk-super-secret-123456' } as Connection;
globalThis.fetch = (async () =>
  new Response('{"error": {"message": "Invalid key sk-super-secret-123456 on request"}}', { status: 401 })) as typeof fetch;
try {
  await postJson(secretConn, 'https://example.test/v1/chat/completions', {}, {});
  check('redacts apiKey from error message', false, 'no error thrown');
} catch (error) {
  const msg = (error as ProviderError).message;
  check('redacts apiKey from error message', !msg.includes('sk-super-secret-123456') && msg.includes('[redacted]'), msg);
}

{
  const queryKey = 'sk-proj-ABC+DEF/GHI=';
  const queryConn = { label: 'QuerySecret', apiKey: queryKey, authStyle: 'query', authQueryParam: 'key' } as Connection;
  const encoded = encodeURIComponent(queryKey);
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({ error: { message: `Request to https://example.test/v1?key=${encoded} failed` } }),
      { status: 400 },
    )) as typeof fetch;
  try {
    await postJson(queryConn, 'https://example.test/v1/chat/completions', {}, {});
    check('redacts percent-encoded query-auth apiKey from error message', false, 'no error thrown');
  } catch (error) {
    const msg = (error as ProviderError).message;
    check(
      'redacts percent-encoded query-auth apiKey from error message',
      !msg.includes(encoded) && !msg.includes('ABC') && msg.includes('[redacted]'),
      msg,
    );
  }
}

// The message is cut to 500 characters for the toast. A key the cut runs
// through is no longer whole, so it has to be redacted before the cut.
{
  const key = 'sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  const straddling = { label: 'Secret', apiKey: key } as Connection;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ error: { message: `${'E'.repeat(480)} key=${key}` } }), { status: 401 })) as typeof fetch;
  let msg = '(no error thrown)';
  try {
    await postJson(straddling, 'https://example.test/v1/chat/completions', {}, {});
  } catch (error) {
    msg = (error as ProviderError).message;
  }
  let longest = 0;
  for (let n = key.length; n > 0; n--) {
    if (msg.includes(key.slice(0, n))) {
      longest = n;
      break;
    }
  }
  check('a key cut in half by the length cap is not left partly visible', longest <= 5, `${longest} characters of the key: …${msg.slice(-30)}`);
  check('…and the message is still capped', msg.length <= 500, String(msg.length));
}

await equal(
  'empty JSON error string falls back to HTTP status',
  '{"error": ""}',
  { status: 500, statusText: 'Internal Server Error' },
  '500 Internal Server Error',
);

// The toast offers "Open settings" only when the settings page fixes the
// failure. The sentences below are the real ones, built by the functions that
// say them, so rewording one that loses the button fails here.
console.log('\nWhich failures offer "Open settings":');
{
  // The modules below import without file extensions, as the bundler does.
  await import(new URL('./ts-loader.mjs', import.meta.url).href);
  const { failureNeedsSettings } = await import('../src/core/messages.ts');
  const { builtinProblem } = await import('../src/core/providers/builtinProblem.ts');
  const { runCompletion, validateConnection } = await import('../src/core/providers/index.ts');
  const inBrowser = await import('../src/core/providers/inBrowserModel.ts') as Record<string, unknown>;
  const { connectionFromPreset } = await import('../src/core/storage.ts');

  const fixedInSettings: [string, string | null | undefined][] = [];
  for (const state of ['no-api', 'unavailable', 'downloadable', 'downloading'] as const) {
    fixedInSettings.push([`built-in model: ${state}`, builtinProblem(state)]);
  }
  fixedInSettings.push(['in-browser model not downloaded', inBrowser['IN_BROWSER_NOT_DOWNLOADED'] as string | undefined]);
  fixedInSettings.push(['in-browser model still downloading', inBrowser['IN_BROWSER_STILL_DOWNLOADING'] as string | undefined]);

  const withModel = (patch: Partial<Connection>): Connection => ({ ...connectionFromPreset('openai'), apiKey: 'sk-x', ...patch });
  const invalid: [string, Partial<Connection>][] = [
    ['no base URL', { baseUrl: '' }],
    ['a base URL without http', { baseUrl: 'ftp://example.test' }],
    ['a base URL that is not a URL', { baseUrl: 'not a url' }],
    ['no model', { model: '' }],
    ['no API key', { apiKey: '' }],
    ['custom header auth with no header name', { authStyle: 'header', authHeaderName: '' }],
    ['query auth with no parameter name', { authStyle: 'query', authQueryParam: '' }],
  ];
  for (const [name, patch] of invalid) fixedInSettings.push([name, validateConnection(withModel(patch))]);

  async function thrown(run: () => Promise<unknown>): Promise<string | undefined> {
    try {
      await run();
    } catch (error) {
      return (error as Error).message;
    }
    return undefined;
  }
  fixedInSettings.push(['no provider configured', await thrown(() => runCompletion([], { systemPrompt: '', userText: 'x' }))]);
  fixedInSettings.push([
    'every provider failed for want of a model',
    await thrown(() =>
      runCompletion([withModel({ label: 'A', model: '' }), withModel({ label: 'B', model: '' })], { systemPrompt: '', userText: 'x' })),
  ]);
  globalThis.fetch = (async () => {
    throw new TypeError('Failed to fetch');
  }) as typeof fetch;
  fixedInSettings.push([
    'an endpoint ProofKey has no access to',
    await thrown(() => postJson(withModel({}), 'http://127.0.0.1:1/v1/chat/completions', {}, {})),
  ]);

  // Said where a browser API or the worker is needed to reach them, so copied:
  // the first from chromeTranslator.ts, the second from background/index.ts.
  fixedInSettings.push([
    'no built-in translator',
    "This browser's built-in translator is not available. Add a provider with an API key in settings, or use Google Chrome.",
  ]);
  fixedInSettings.push(['an action that needs a language', '"Translate" needs a language. Set one under Profile in the options page.']);
  fixedInSettings.push([
    'an action not offered on the built-in model',
    '"Shorten" is not offered on Chrome\'s built-in model: measured on it, it did not do what its prompt promises. Fix grammar and Translate work there; for the rest, add a provider with an API key in settings.',
  ]);
  fixedInSettings.push([
    'an action not offered on the in-browser model',
    '"Shorten" is not offered on the in-browser model: measured on it, it did not do what its prompt promises. Fix grammar, bullet points and Translate work there; for the rest, add a provider with an API key in settings.',
  ]);
  // From chromeBuiltin.ts, when the API is missing but the state reads ready.
  fixedInSettings.push(['no built-in model API', 'No built-in model.']);
  // The key's sentence among a provider's own failure, which earns no button by itself.
  globalThis.fetch = (async () => new Response('{}', { status: 429 })) as typeof fetch;
  fixedInSettings.push([
    'no API key, beside a provider\'s 429',
    await thrown(() =>
      runCompletion([withModel({ label: 'A', apiKey: '' }), withModel({ label: 'B' })], { systemPrompt: '', userText: 'x' })),
  ]);

  for (const [name, message] of fixedInSettings) {
    check(`"Open settings" for ${name}`, typeof message === 'string' && failureNeedsSettings(message), String(message));
  }

  const notSettings = [
    '429 request failed',
    'Incorrect API key provided: sk-x***. You can find your API key at https://platform.openai.com/account/api-keys.',
    'The in-browser model returned an empty reply.',
    'The request timed out after 60 seconds.',
    // A provider's own words can name a built-in model or a key requirement;
    // ProofKey's settings fix neither.
    'gpt-x is not a built-in model on this deployment. Deploy it first.',
    'This endpoint requires an API key.',
    'Every provider failed.\nAzure: The route requires an API key in the api-key header.\nGroq: 429 request failed',
    // ProofKey's own built-in model failures that settings do not fix, from chromeBuiltin.ts.
    'The built-in model returned an empty reply.',
    'The built-in model did not answer within 60s.',
    'Chrome could not start its built-in model: NotSupportedError: The device is busy.',
    'The built-in model failed: UnknownError: Other generic failures occurred.',
  ];
  // A provider's own words can say "settings" about its own site: OpenRouter's
  // 404 for a model no endpoint serves under the account's data policy ends in
  // a link to its settings page, and ProofKey's settings do not fix that.
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        error: {
          message: 'No endpoints found matching your data policy (Free model training). Configure: https://openrouter.ai/settings/privacy',
          code: 404,
        },
      }),
      { status: 404 },
    )) as typeof fetch;
  const dataPolicy = await thrown(() => postJson(withModel({}), 'https://openrouter.ai/api/v1/chat/completions', {}, {}));
  notSettings.push(String(dataPolicy));
  notSettings.push(`Every provider failed.\nOpenRouter: ${dataPolicy}\nGroq: 429 request failed`);
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ error: { message: 'This model requires an API key.' } }), { status: 401 })) as typeof fetch;
  notSettings.push(String(await thrown(() => postJson(withModel({}), 'https://example.test/v1/chat/completions', {}, {}))));

  for (const message of notSettings) {
    check(`no button for "${message.slice(0, 40)}…"`, !failureNeedsSettings(message), message);
  }
}

// An HTTP 200 can carry the provider's own words too: a refusal, or a
// Responses call that failed. A key echoed there is redacted like one in an
// error status, and before the cut, so no part of it stays on screen.
console.log('\nAPI key redaction in a 200 reply\'s own words:');
{
  await import(new URL('./ts-loader.mjs', import.meta.url).href);
  const chat = await import('../src/core/providers/chatCompletions.ts');
  const responses = await import('../src/core/providers/responses.ts');
  const { connectionFromPreset } = await import('../src/core/storage.ts');
  const key = 'sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  const conn: Connection = { ...connectionFromPreset('openai'), apiKey: key, model: 'gpt-x' };
  // The key starts 10 characters before the 300-character cut.
  const words = `${'w'.repeat(290)}${key} and more`;
  const longestPart = (msg: string): number => {
    for (let n = key.length; n > 0; n--) if (msg.includes(key.slice(0, n))) return n;
    return 0;
  };
  const cases: [string, unknown, (c: Connection) => Promise<unknown>][] = [
    ['a chat refusal', { choices: [{ message: { content: '', refusal: words }, finish_reason: 'stop' }] }, (c) => chat.complete(c, { systemPrompt: 's', userText: 'u' })],
    ['a Responses refusal', { status: 'completed', output: [{ type: 'message', content: [{ type: 'refusal', refusal: words }] }] }, (c) => responses.complete(c, { systemPrompt: 's', userText: 'u' })],
    ['a failed Responses call', { status: 'failed', error: { message: words } }, (c) => responses.complete(c, { systemPrompt: 's', userText: 'u' })],
  ];
  for (const [name, body, run] of cases) {
    globalThis.fetch = (async () => new Response(JSON.stringify(body), { status: 200 })) as typeof fetch;
    let msg = '(no error thrown)';
    try {
      await run(conn);
    } catch (error) {
      msg = (error as Error).message;
    }
    check(`${name} shows no part of the key`, longestPart(msg) <= 5 && msg.startsWith(msg.includes('declined') ? 'The model declined' : 'w'), `${longestPart(msg)} characters of the key: …${msg.slice(-40)}`);
  }
}

console.log(failures ? `\n${failures} check(s) failed.\n` : '\nError checks passed.\n');
process.exit(failures ? 1 : 0);
