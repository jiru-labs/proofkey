/**
 * Unit checks for core modules not covered by dedicated scripts:
 * sentences, browser helpers, storage merging/chains, URL/header/abort handling,
 * provider validation, and response edge cases.
 *
 *     node --experimental-strip-types tools/core-check.ts
 */

import { exportBackup, parseBackup } from '../src/core/backup.ts';
import { httpOrigin, isInjectableUrl, normalizeOrigin, originMatchPattern, senderOrigin } from '../src/core/browser.ts';
import { getPreset, keepLoadedBody, liveModel, replacementModel } from '../src/core/presets.ts';
import { complete as anthropicComplete } from '../src/core/providers/anthropic.ts';
import { complete as chatComplete, warmUp } from '../src/core/providers/chatCompletions.ts';
import { originPattern, runCompletion, validateConnection } from '../src/core/providers/index.ts';
import { buildHeaders, buildUrl, getJson, postJson, ProviderError } from '../src/core/providers/request.ts';
import { complete as responsesComplete } from '../src/core/providers/responses.ts';
import { sessionHeaders } from '../src/core/providers/session.ts';
import { parseStringRecord } from '../src/options/dom.ts';
import { isSentenceComplete, segment, sentenceAt, sentenceKey } from '../src/core/sentences.ts';
import {
  connectionChain,
  connectionFromPreset,
  defaultSettings,
  mergeOnSave,
  migrateSettingsToLocal,
  normalizeSettings,
  SETTINGS_STORAGE_KEY,
  shortcutBindings,
  shortcutConflicts,
} from '../src/core/storage.ts';
import type { Connection, PresetId } from '../src/core/types.ts';

let failures = 0;
function check(name: string, ok: boolean, detail = ''): void {
  if (!ok) failures++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

function makeConn(overrides: Partial<Connection> = {}): Connection {
  return {
    ...connectionFromPreset('openai'),
    apiKey: 'sk-test-123456',
    ...overrides,
  };
}

console.log('\nsentences:');
{
  const s = segment('First sentence. Second sentence.');
  check('segments two sentences', s.length === 2, String(s.length));
  // Caret right at the boundary between sentence 0 and sentence 1 belongs to sentence 1.
  check(
    'sentenceAt boundary selects the sentence starting at caret, not the finished one',
    sentenceAt(s, s[1]!.start) === 1,
    `got ${sentenceAt(s, s[1]!.start)} (s0=[${s[0]!.start},${s[0]!.end}], s1=[${s[1]!.start},${s[1]!.end}])`,
  );
  check('sentenceAt end of text selects the last sentence', sentenceAt(s, s[1]!.end) === 1);
  check('sentenceKey ignores trailing whitespace', sentenceKey('Hello.  ') === sentenceKey('Hello.'));
}

console.log('\nsentences: boundary after a period does not depend on the next capital:');
{
  const bounds = (t: string) => segment(t).map((x) => [x.start, x.end]);
  const texts = (t: string) => segment(t).map((x) => x.text);
  const lower = 'i think it went well. we discussed the budget.';
  const upper = 'i think it went well. We discussed the budget.';
  check('lowercase after a period still splits', segment(lower).length === 2, String(segment(lower).length));
  check(
    'a capital after the period gives the same boundaries as lowercase',
    JSON.stringify(bounds(lower)) === JSON.stringify(bounds(upper)),
    `${JSON.stringify(bounds(lower))} vs ${JSON.stringify(bounds(upper))}`,
  );
  const noSplit = [
    'See e.g. this one', 'about approx. ten items', 'Mr. smith came', 'by j. smith today',
    'wait... maybe later', 'wait… maybe later', 'it weighs 3.5 kg', 'example.com is down',
    'the U.S. army left', 'p.ej. esto', 'and so on etc. and more',
  ];
  for (const t of noSplit) check(`no extra split: ${t}`, segment(t).length === 1, texts(t).join(' | '));
  const spanish = segment('hola. ¿qué tal?');
  check('opening punctuation before the lowercase word still splits', spanish.length === 2, texts('hola. ¿qué tal?').join(' | '));
  check('a quote before the lowercase word still splits', segment('he left. "we stay" she said').length === 2);
  const roundTrip = [
    lower, upper, 'no terminal punctuation here', 'ends with a dot.', 'ends with a dot and spaces.   ',
    'two.  spaces then more', 'newline.\nnext line here', '  leading space. and more', 'a. b. c. dd. ee.',
    '这是第一句。 这是第二句。', 'hola. ¿qué tal? bien. y tú',
  ];
  for (const t of roundTrip) {
    const parts = segment(t);
    const contiguous = parts.every((x, i) => x.text === t.slice(x.start, x.end) && (i === 0 || x.start === parts[i - 1]!.end));
    const covers = parts.length === 0 || parts[parts.length - 1]!.end === t.length || !t.slice(parts[parts.length - 1]!.end).trim();
    check(`pieces are exact slices: ${JSON.stringify(t)}`, contiguous && covers, texts(t).join(' | '));
  }
  check(
    'whitespace after the period stays with the earlier piece',
    texts('went well.  we stay')[0] === 'went well.  ',
    JSON.stringify(texts('went well.  we stay')),
  );
  check('a trailing period at the very end adds no piece', segment('went well.').length === 1);
  check('text with no punctuation is one piece', segment('no punctuation at all').length === 1);
  {
    const cjk = '这是第一句。这是第二句。 and more. 日本語です。次の文。';
    const raw = [...new Intl.Segmenter(undefined, { granularity: 'sentence' }).segment(cjk)].map((x) => x.segment);
    check('CJK text is unchanged', JSON.stringify(texts(cjk)) === JSON.stringify(raw), texts(cjk).join(' | '));
  }
  check('sentenceKey of a piece is stable whether or not the next word is capitalised',
    sentenceKey(segment(lower)[0]!.text) === sentenceKey(segment(upper)[0]!.text));
}

console.log('\nsentences: complete sentence detection:');
{
  for (const done of [
    'I went to the store.',
    'Really?',
    'Look out!',
    'She said "hello."',
    'Wait for me.  ',
    '这是第一句。',
    '¿Qué tal?',
    'Finished (finally)!',
  ]) {
    check(`complete: ${JSON.stringify(done)}`, isSentenceComplete(done));
  }
  for (const incomplete of [
    'I went to the store',
    'Ask Dr.',
    'See e.g.',
    'By J.',
    'Wait...',
    'Wait…',
    'Version 3.',
    '',
    '   ',
  ]) {
    check(`incomplete: ${JSON.stringify(incomplete)}`, !isSentenceComplete(incomplete));
  }
}

console.log('\nbrowser:');
{
  check('normalizeOrigin accepts IPv6 loopback', normalizeOrigin('http://[::1]:8000') === 'http://[::1]:8000', String(normalizeOrigin('http://[::1]:8000')));
  check('normalizeOrigin rejects mailto:', normalizeOrigin('mailto:a@b.com') === null, String(normalizeOrigin('mailto:a@b.com')));
  check('isInjectableUrl rejects Chrome Web Store (legacy)', !isInjectableUrl('https://chrome.google.com/webstore/detail/abc'));
  check('isInjectableUrl rejects Edge Add-ons', !isInjectableUrl('https://microsoftedge.microsoft.com/addons/detail/abc'));
  check('isInjectableUrl rejects chrome://', !isInjectableUrl('chrome://settings'));
  check('isInjectableUrl allows https://', isInjectableUrl('https://mail.google.com'));
  check('originMatchPattern rejects file://', originMatchPattern('file:///tmp/a.html') === null);
  check('httpOrigin rejects about:srcdoc', httpOrigin('about:srcdoc') === null);
  check('httpOrigin rejects "null"', httpOrigin('null') === null);
  check(
    'senderOrigin uses sender.url for normal pages',
    senderOrigin({ url: 'https://a.test/page', origin: 'https://a.test', tab: { url: 'https://a.test/page' } }) === 'https://a.test',
  );
  check(
    'senderOrigin keeps cross-origin iframe on its own origin',
    senderOrigin({ url: 'https://frame.test/ed', origin: 'https://frame.test', tab: { url: 'https://host.test/' } }) === 'https://frame.test',
  );
  check(
    'senderOrigin resolves about:srcdoc via inherited sender.origin (TinyMCE shape)',
    senderOrigin({ url: 'about:srcdoc', origin: 'https://host.test', tab: { url: 'https://host.test/post' } }) === 'https://host.test',
  );
  check(
    'senderOrigin rejects sandboxed about:srcdoc with opaque origin instead of leaking tab url',
    senderOrigin({ url: 'about:srcdoc', origin: 'null', tab: { url: 'https://host.test/post' } }) === null,
  );
  check(
    'senderOrigin falls back to tab.url only when sender.url is absent',
    senderOrigin({ tab: { url: 'https://host.test/post' } }) === 'https://host.test',
  );
}

console.log('\nstorage & presets:');
{
  check('getPreset falls back to custom, not chrome-builtin', getPreset('unknown-preset' as PresetId).id === 'custom', getPreset('unknown-preset' as PresetId).id);

  const repointedGemini = makeConn({ presetId: 'gemini', baseUrl: 'https://my-proxy.test/v1', model: 'gemini-2.5-flash' });
  check(
    'liveModel respects baseUrl guard for repointed connections',
    liveModel(repointedGemini, '2026-12-15') === 'gemini-2.5-flash',
    liveModel(repointedGemini, '2026-12-15'),
  );
  const openaiOld = makeConn({ presetId: 'openai', model: 'old-model' });
  check(
    'replacementModel returns null when defaultModel is not in available list',
    replacementModel(openaiOld, ['some-other-model']) === null,
    String(replacementModel(openaiOld, ['some-other-model'])),
  );
  check(
    'replacementModel returns defaultModel when stored model is missing and defaultModel is listed',
    replacementModel(openaiOld, [getPreset('openai').defaultModel]) === getPreset('openai').defaultModel,
    String(replacementModel(openaiOld, [getPreset('openai').defaultModel])),
  );

  const opencodeGo = makeConn({ presetId: 'opencode-go', baseUrl: 'https://opencode.ai/zen/go/v1' });
  const goHeaders = await sessionHeaders(opencodeGo);
  check(
    'sessionHeaders returns x-opencode-session for opencode-go preset',
    typeof goHeaders['x-opencode-session'] === 'string' && goHeaders['x-opencode-session'].length > 0,
    JSON.stringify(goHeaders),
  );

  const normalizedEmpty = normalizeSettings({ connections: [], activeConnectionId: 'stale-id' }, {});
  check(
    'normalizeSettings resets activeConnectionId when connections is empty',
    normalizedEmpty.activeConnectionId === normalizedEmpty.connections[0]!.id,
    normalizedEmpty.activeConnectionId,
  );

  const c1 = makeConn({ id: 'c1' });
  const c2 = makeConn({ id: 'c2' });
  const dedupChain = connectionChain({ ...defaultSettings(), connections: [c1, c2], activeConnectionId: 'c1', fallbackConnectionIds: ['c2', 'c2'] });
  check('connectionChain deduplicates fallbackConnectionIds', dedupChain.length === 2, String(dedupChain.length));

  // mergeOnSave must preserve worker-written autoCorrect and moved model when untouched on options page.
  const base = defaultSettings();
  base.connections = [makeConn({ id: 'c1', model: 'old-model' })];
  base.activeConnectionId = 'c1';
  const loaded = structuredClone(base);
  const edited = structuredClone(base);
  const stored = structuredClone(base);
  stored.liveCheck.autoCorrect = true;
  stored.connections[0]!.model = 'new-model';
  stored.liveCheck.enabledOrigins = ['https://a.test', 'https://b.test'];
  loaded.liveCheck.enabledOrigins = ['https://a.test'];
  edited.liveCheck.enabledOrigins = []; // user removed a.test
  mergeOnSave(edited, loaded, stored);
  check('mergeOnSave keeps removals while preserving concurrent additions', JSON.stringify(edited.liveCheck.enabledOrigins) === '["https://b.test"]', JSON.stringify(edited.liveCheck.enabledOrigins));
  check('mergeOnSave preserves worker-enabled autoCorrect when untouched', edited.liveCheck.autoCorrect === true, String(edited.liveCheck.autoCorrect));
  check('mergeOnSave preserves worker-moved model when untouched', edited.connections[0]!.model === 'new-model', edited.connections[0]!.model);

  // capitaliseSentences defaults to true, missing key reads as on, mergeOnSave preserves untouched value, and backups validate it.
  const def = defaultSettings();
  check('defaultSettings sets liveCheck.capitaliseSentences to true', def.liveCheck.capitaliseSentences === true, String(def.liveCheck.capitaliseSentences));
  const legacyNorm = normalizeSettings({ liveCheck: { enabledOrigins: ['https://a.test'] } as typeof def.liveCheck }, {});
  check('normalizeSettings defaults missing capitaliseSentences to true', legacyNorm.liveCheck.capitaliseSentences === true, String(legacyNorm.liveCheck.capitaliseSentences));
  const offNorm = normalizeSettings({ liveCheck: { capitaliseSentences: false } as typeof def.liveCheck }, {});
  check('normalizeSettings keeps explicit capitaliseSentences: false', offNorm.liveCheck.capitaliseSentences === false, String(offNorm.liveCheck.capitaliseSentences));

  const capBase = defaultSettings();
  const capLoaded = structuredClone(capBase);
  const capEdited = structuredClone(capBase);
  const capStored = structuredClone(capBase);
  capStored.liveCheck.capitaliseSentences = false;
  mergeOnSave(capEdited, capLoaded, capStored);
  check('mergeOnSave preserves worker-written capitaliseSentences when untouched', capEdited.liveCheck.capitaliseSentences === false, String(capEdited.liveCheck.capitaliseSentences));

  const exportedOff = structuredClone(defaultSettings());
  exportedOff.liveCheck.capitaliseSentences = false;
  const backupOff = exportBackup(exportedOff, { includeSecrets: false, presetDefaults: () => undefined, extensionVersion: '0.1.29', now: new Date(Date.UTC(2026, 10, 29)) });
  const parsedOff = parseBackup(backupOff.text, defaultSettings());
  check('backup round-trips capitaliseSentences: false', 'settings' in parsedOff && parsedOff.settings.liveCheck?.capitaliseSentences === false, 'error' in parsedOff ? parsedOff.error : JSON.stringify(parsedOff.settings.liveCheck));

  const legacyEnvelope = JSON.parse(backupOff.text) as { settings: { liveCheck: Record<string, unknown> } };
  delete legacyEnvelope.settings.liveCheck['capitaliseSentences'];
  const parsedLegacy = parseBackup(JSON.stringify(legacyEnvelope), defaultSettings());
  check(
    'importing a 0.1.28 backup without capitaliseSentences succeeds and leaves it on',
    'settings' in parsedLegacy && normalizeSettings(parsedLegacy.settings, {}).liveCheck.capitaliseSentences === true,
    'error' in parsedLegacy ? parsedLegacy.error : JSON.stringify(normalizeSettings(parsedLegacy.settings, {}).liveCheck),
  );

  const badCapEnvelope = JSON.parse(backupOff.text) as { settings: { liveCheck: Record<string, unknown> } };
  badCapEnvelope.settings.liveCheck['capitaliseSentences'] = 'yes';
  const parsedBad = parseBackup(JSON.stringify(badCapEnvelope), defaultSettings());
  check('backup refuses non-boolean capitaliseSentences', 'error' in parsedBad, 'error' in parsedBad ? parsedBad.error : 'accepted');

  const withShortcuts = defaultSettings();
  withShortcuts.connections = [makeConn({ id: 'c1' })];
  withShortcuts.activeConnectionId = 'c1';
  withShortcuts.builtInOverrides = {
    'fix-grammar': { shortcut: 'Alt+Shift+KeyG' },
    'improve-writing': { shortcut: 'Alt+Shift+KeyG' },
  };
  check('shortcutConflicts detects duplicate chords', shortcutConflicts(withShortcuts).get('Alt+Shift+KeyG')?.length === 2);
  check('shortcutBindings deduplicates conflicting chords', shortcutBindings(withShortcuts).length === 1);
}

console.log('\nproviders — URL, headers, validation, abort:');
{
  check('validateConnection rejects file:// URL', validateConnection(makeConn({ baseUrl: 'file:///etc/passwd' })) !== null);
  check('validateConnection rejects chrome-extension:// URL', validateConnection(makeConn({ baseUrl: 'chrome-extension://abc/v1' })) !== null);
  check('originPattern rejects file:// URL', originPattern(makeConn({ baseUrl: 'file:///tmp/x' })) === null);

  const qUrl = buildUrl(
    makeConn({ baseUrl: '  https://api.example.test/v1?api-version=2024  ', authStyle: 'query', authQueryParam: 'key', apiKey: '  abc  ' }),
    '/chat/completions',
  );
  check(
    'buildUrl trims baseUrl, preserves query string, appends path to pathname, trims query apiKey',
    qUrl === 'https://api.example.test/v1/chat/completions?api-version=2024&key=abc',
    qUrl,
  );

  const emptyKeyUrl = buildUrl(
    makeConn({ baseUrl: 'https://api.example.test/v1', authStyle: 'query', authQueryParam: 'key', apiKey: '   ' }),
    '/models',
  );
  check('buildUrl omits empty query apiKey', emptyKeyUrl === 'https://api.example.test/v1/models', emptyKeyUrl);

  const mergedHeaders = buildHeaders(
    makeConn({ apiKey: 'sk-1', extraHeaders: { Authorization: 'Bearer custom' } }),
    {},
  );
  const authKeys = Object.keys(mergedHeaders).filter((k) => k.toLowerCase() === 'authorization');
  check('buildHeaders overrides case-insensitively instead of duplicating Authorization', authKeys.length === 1 && mergedHeaders[authKeys[0]!] === 'Bearer custom', JSON.stringify(mergedHeaders));

  let seenGetContentType: string | undefined;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const h = init?.headers as Record<string, string>;
    seenGetContentType = Object.entries(h).find(([k]) => k.toLowerCase() === 'content-type')?.[1];
    return new Response(JSON.stringify({ data: [] }), { status: 200 });
  }) as typeof fetch;
  await getJson(makeConn(), 'https://api.example.test/v1/models', buildHeaders(makeConn(), {}));
  check('getJson does not send Content-Type header', seenGetContentType === undefined, String(seenGetContentType));

  // Caller abort must NOT be swallowed into ProviderError or trigger fallback providers.
  let fetchCalls = 0;
  const controller = new AbortController();
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    fetchCalls++;
    if (init?.signal?.aborted) {
      throw init.signal.reason ?? new DOMException('Aborted', 'AbortError');
    }
    return await new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal!.reason ?? new DOMException('Aborted', 'AbortError')));
      controller.abort();
    });
  }) as typeof fetch;
  let abortedCleanly = false;
  try {
    await runCompletion([makeConn({ id: 'p1', label: 'Primary' }), makeConn({ id: 'p2', label: 'Backup' })], {
      systemPrompt: 's',
      userText: 'u',
      signal: controller.signal,
    });
  } catch (err) {
    abortedCleanly = !(err instanceof ProviderError) && err instanceof DOMException && err.name === 'AbortError';
  }
  check('caller abort rethrows AbortError without hitting fallback', abortedCleanly && fetchCalls === 1, `aborted=${abortedCleanly}, calls=${fetchCalls}`);

  // extraBody cannot force stream: true.
  let sentBody: Record<string, unknown> = {};
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 });
  }) as typeof fetch;
  await chatComplete(makeConn({ extraBody: { stream: true } }), { systemPrompt: 's', userText: 'u' });
  check('chatCompletions forces stream: false even if extraBody has stream: true', sentBody['stream'] === false, String(sentBody['stream']));

  // Ollama unloads a model after 5 idle minutes, so its preset asks to keep it loaded.
  const sentKeepAlive = async (conn: Connection): Promise<unknown> => {
    sentBody = {};
    await chatComplete(conn, { systemPrompt: 's', userText: 'u' });
    return sentBody['keep_alive'];
  };
  const ollama = (overrides: Partial<Connection> = {}): Connection => ({
    ...connectionFromPreset('ollama'),
    ...overrides,
  });
  check('Ollama at its default URL asks to stay loaded for 30m', (await sentKeepAlive(ollama())) === '30m');
  check(
    'Ollama repointed at another URL sends no keep_alive',
    (await sentKeepAlive(ollama({ baseUrl: 'http://10.0.0.5:8080/v1' }))) === undefined,
  );
  check(
    'Ollama at 127.0.0.1 instead of localhost still asks to stay loaded',
    (await sentKeepAlive(ollama({ baseUrl: 'http://127.0.0.1:11434/v1' }))) === '30m',
  );
  check(
    'Ollama on another loopback port still asks to stay loaded',
    (await sentKeepAlive(ollama({ baseUrl: 'http://[::1]:11500/v1' }))) === '30m',
  );
  check('a non-Ollama preset sends no keep_alive', (await sentKeepAlive(makeConn())) === undefined);
  check(
    "the user's Extra body keep_alive wins over the preset",
    (await sentKeepAlive(ollama({ extraBody: { keep_alive: '5m' } }))) === '5m',
  );
  check('keepLoadedBody is undefined off the preset endpoint', keepLoadedBody(makeConn()) === undefined);

  // warmUp: one token, same endpoint, keep_alive included.
  let warmUrl = '';
  let warmCalls = 0;
  sentBody = {};
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    warmCalls++;
    warmUrl = String(url);
    sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(JSON.stringify({ choices: [{ message: { content: '' }, finish_reason: 'length' }] }), { status: 200 });
  }) as typeof fetch;
  await warmUp(ollama());
  check('warmUp posts to /chat/completions', warmCalls === 1 && warmUrl.endsWith('/chat/completions'), warmUrl);
  check('warmUp asks for one token and keeps the model loaded', sentBody['max_tokens'] === 1 && sentBody['keep_alive'] === '30m', JSON.stringify(sentBody));
  check('warmUp never streams', sentBody['stream'] === false);

  // Non-JSON 200 response reports clear non-JSON error instead of "empty response".
  globalThis.fetch = (async () => new Response('<html>login</html>', { status: 200 })) as typeof fetch;
  let nonJsonMsg = '';
  try {
    await chatComplete(makeConn(), { systemPrompt: 's', userText: 'u' });
  } catch (err) {
    nonJsonMsg = err instanceof Error ? err.message : String(err);
  }
  check('non-JSON 200 response mentions JSON instead of empty', /json/i.test(nonJsonMsg), nonJsonMsg);

  // Refusals in chatCompletions and responses are surfaced.
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ choices: [{ message: { content: '', refusal: 'Policy refusal' }, finish_reason: 'stop' }] }), { status: 200 })) as typeof fetch;
  let refusalMsg = '';
  try {
    await chatComplete(makeConn(), { systemPrompt: 's', userText: 'u' });
  } catch (err) {
    refusalMsg = err instanceof Error ? err.message : String(err);
  }
  check('chatCompletions surfaces message.refusal', /Policy refusal/.test(refusalMsg), refusalMsg);

  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ status: 'failed', error: { message: 'Upstream failure' }, output: [] }), { status: 200 })) as typeof fetch;
  let respFailedMsg = '';
  try {
    await responsesComplete(makeConn({ transport: 'openai_responses' }), { systemPrompt: 's', userText: 'u' });
  } catch (err) {
    respFailedMsg = err instanceof Error ? err.message : String(err);
  }
  check('responses surfaces status=failed error message', /Upstream failure/.test(respFailedMsg), respFailedMsg);

  // Anthropic refusal & max_tokens check.
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ stop_reason: 'refusal', content: [] }), { status: 200 })) as typeof fetch;
  let anthRefusal = '';
  try {
    await anthropicComplete(makeConn({ transport: 'anthropic_messages' }), { systemPrompt: 's', userText: 'u' });
  } catch (err) {
    anthRefusal = err instanceof Error ? err.message : String(err);
  }
  check('anthropic surfaces refusal', /declined/i.test(anthRefusal), anthRefusal);

  // postJson readBody failure is wrapped cleanly in ProviderError (not raw error) unless caller aborted.
  globalThis.fetch = (async () => ({
    ok: true,
    status: 200,
    statusText: 'OK',
    text: async () => {
      throw new DOMException('Timed out', 'TimeoutError');
    },
  })) as unknown as typeof fetch;
  let readTimeoutOk = false;
  try {
    await postJson(makeConn(), 'https://api.example.test/v1/chat/completions', {}, {});
  } catch (err) {
    readTimeoutOk = err instanceof ProviderError && /timed out/i.test(err.message);
  }
  check('postJson wraps readBody TimeoutError in ProviderError', readTimeoutOk);
}

{
  // 0.1.27 saved whatever the user typed in these fields, numbers included, and import
  // now coerces them; the settings page must accept the same values instead of a red box.
  const numbers = parseStringRecord('{"X-Org": 1, "X-Debug": true, "X-Name": "a"}');
  check('extra headers: numbers and booleans are accepted as text',
    JSON.stringify(numbers) === '{"X-Org":"1","X-Debug":"true","X-Name":"a"}', JSON.stringify(numbers));
  check('extra headers: a nested object is still refused', parseStringRecord('{"X-Org": {"a": 1}}') === null);
  check('extra headers: null is still refused', parseStringRecord('{"X-Org": null}') === null);
}

console.log('\nmigrateSettingsToLocal (sync cleanup):');
{
  const prevChrome = (globalThis as { chrome?: unknown }).chrome;
  const makeArea = () => {
    const store = new Map<string, unknown>();
    let gets = 0;
    let removes = 0;
    let failRemove = false;
    return {
      store,
      get gets() { return gets; },
      get removes() { return removes; },
      setFailRemove(v: boolean) { failRemove = v; },
      api: {
        async get(keys?: string | string[] | null) {
          gets++;
          const out: Record<string, unknown> = {};
          if (keys == null) {
            for (const [k, v] of store) out[k] = v;
            return out;
          }
          for (const k of Array.isArray(keys) ? keys : [keys]) {
            if (store.has(k)) out[k] = store.get(k);
          }
          return out;
        },
        async set(items: Record<string, unknown>) {
          for (const [k, v] of Object.entries(items)) store.set(k, v);
        },
        async remove(keys: string | string[]) {
          removes++;
          if (failRemove) throw new Error('sync unavailable');
          for (const k of Array.isArray(keys) ? keys : [keys]) store.delete(k);
        },
      },
    };
  };

  try {
    // 1. Pre-0.1.27 user: settings move to local, keys stripped from sync during
    // the update session (so an outgoing cached 0.1.26 worker cannot wipe keys),
    // and sync is removed on the next browser session.
    const local1 = makeArea();
    const sync1 = makeArea();
    const session1 = makeArea();
    const seeded = { ...defaultSettings(), connections: [makeConn({ apiKey: 'sk-old-sync' })] };
    sync1.store.set(SETTINGS_STORAGE_KEY, seeded);
    (globalThis as { chrome?: unknown }).chrome = { storage: { local: local1.api, sync: sync1.api, session: session1.api } };
    const moved = await migrateSettingsToLocal();
    check('sync -> local: settings moved to local', moved?.connections?.length === 1 && local1.store.has(SETTINGS_STORAGE_KEY));
    const syncInUpdateSession = sync1.store.get(SETTINGS_STORAGE_KEY) as { connections?: Array<{ apiKey?: string }> } | undefined;
    check('sync -> local: keys stripped from sync during update session, copy kept until next session',
      Boolean(syncInUpdateSession) && !JSON.stringify(syncInUpdateSession).includes('sk-old-sync'),
      JSON.stringify(syncInUpdateSession));
    await migrateSettingsToLocal();
    check('sync -> local: same session does not delete sync yet', sync1.store.has(SETTINGS_STORAGE_KEY));

    // Next browser session (fresh chrome.storage.session): old sync copy is removed once.
    const session1Next = makeArea();
    (globalThis as { chrome?: unknown }).chrome = { storage: { local: local1.api, sync: sync1.api, session: session1Next.api } };
    await migrateSettingsToLocal();
    check('sync -> local: next session removes synced copy', !sync1.store.has(SETTINGS_STORAGE_KEY), JSON.stringify(sync1.store.get(SETTINGS_STORAGE_KEY)));
    const syncGetsAfter = sync1.gets;
    const syncRemovesAfter = sync1.removes;
    await migrateSettingsToLocal();
    check('sync -> local: subsequent reads do not touch sync', sync1.gets === syncGetsAfter && sync1.removes === syncRemovesAfter, `gets=${sync1.gets - syncGetsAfter} removes=${sync1.removes - syncRemovesAfter}`);

    // 2. 0.1.27..0.1.32 user: local already exists, leftover sync copy is removed immediately.
    const local2 = makeArea();
    const sync2 = makeArea();
    const session2 = makeArea();
    const localSettings = { ...defaultSettings(), apiKeysLocal: true, connections: [makeConn({ apiKey: '' })] };
    local2.store.set(SETTINGS_STORAGE_KEY, localSettings);
    sync2.store.set(SETTINGS_STORAGE_KEY, { ...defaultSettings(), activeConnectionId: 'stale-id' });
    (globalThis as { chrome?: unknown }).chrome = { storage: { local: local2.api, sync: sync2.api, session: session2.api } };
    const kept = await migrateSettingsToLocal();
    check('already local: local settings stay intact', kept?.activeConnectionId === localSettings.activeConnectionId);
    check('already local: leftover sync copy removed', !sync2.store.has(SETTINGS_STORAGE_KEY));
    const gets2 = sync2.gets;
    const removes2 = sync2.removes;
    await migrateSettingsToLocal();
    check('already local: subsequent reads do not touch sync again', sync2.gets === gets2 && sync2.removes === removes2, `gets=${sync2.gets - gets2} removes=${sync2.removes - removes2}`);

    // 3. Transient sync.remove failure must not break loading local settings, and retries next time.
    const local3 = makeArea();
    const sync3 = makeArea();
    const session3 = makeArea();
    local3.store.set(SETTINGS_STORAGE_KEY, localSettings);
    sync3.store.set(SETTINGS_STORAGE_KEY, { ...defaultSettings(), activeConnectionId: 'stale-id' });
    sync3.setFailRemove(true);
    (globalThis as { chrome?: unknown }).chrome = { storage: { local: local3.api, sync: sync3.api, session: session3.api } };
    const resilient = await migrateSettingsToLocal();
    check('sync.remove failure: local settings still returned', resilient?.activeConnectionId === localSettings.activeConnectionId);
    sync3.setFailRemove(false);
    await migrateSettingsToLocal();
    check('sync.remove failure: retries and removes sync copy on next read', !sync3.store.has(SETTINGS_STORAGE_KEY));
  } finally {
    if (prevChrome === undefined) delete (globalThis as { chrome?: unknown }).chrome;
    else (globalThis as { chrome?: unknown }).chrome = prevChrome;
  }
}

console.log(failures === 0 ? '\nCore checks passed.' : `\n${failures} core check(s) FAILED.`);
process.exit(failures === 0 ? 0 : 1);
