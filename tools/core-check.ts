/**
 * Unit checks for core modules not covered by dedicated scripts:
 * sentences, browser helpers, storage merging/chains, URL/header/abort handling,
 * provider validation, and response edge cases.
 *
 *     node --experimental-strip-types tools/core-check.ts
 */

import { BUILT_IN_ACTION_IDS, exportBackup, parseBackup } from '../src/core/backup.ts';
import { isExtensionPageSender } from '../src/core/messages.ts';
import { BUILT_IN_ACTIONS } from '../src/core/prompts.ts';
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
  newConnectionId,
  loadSettings,
  mergeOnSave,
  migrateSettingsToLocal,
  normalizeSettings,
  saveMergedSettings,
  saveSettings,
  SETTINGS_STORAGE_KEY,
  shortcutBindings,
  shortcutConflicts,
  updateStoredSettings,
  withSettingsLock,
  type SettingsLock,
} from '../src/core/storage.ts';
import { collectSentenceChecks, mapWithConcurrency, readSingleCheck } from '../src/core/concurrency.ts';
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

  // The toolbar popup switches the active connection while a Settings tab may still be open on the old one.
  const actBase = defaultSettings();
  actBase.connections = [makeConn({ id: 'c1' }), makeConn({ id: 'c2' })];
  actBase.activeConnectionId = 'c1';
  const actLoaded = structuredClone(actBase);
  const actStored = structuredClone(actBase);
  actStored.activeConnectionId = 'c2';
  const actUntouched = structuredClone(actBase);
  mergeOnSave(actUntouched, actLoaded, actStored);
  check('mergeOnSave preserves popup-switched activeConnectionId when untouched', actUntouched.activeConnectionId === 'c2', actUntouched.activeConnectionId);
  const actChanged = structuredClone(actBase);
  actChanged.connections.push(makeConn({ id: 'c3' }));
  actChanged.activeConnectionId = 'c3';
  mergeOnSave(actChanged, actLoaded, actStored);
  check('mergeOnSave keeps activeConnectionId chosen on the options page', actChanged.activeConnectionId === 'c3', actChanged.activeConnectionId);
  const actGone = structuredClone(actBase);
  actGone.connections = [actGone.connections[0]!];
  mergeOnSave(actGone, actLoaded, actStored);
  check('mergeOnSave ignores a stored activeConnectionId the edit deleted', actGone.activeConnectionId === 'c1', actGone.activeConnectionId);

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

  // The sites the user switched live checking on for themselves, kept apart
  // from frame origins that only follow a page (`liveOriginsAfterSwitch`).
  check('defaultSettings starts with no directly enabled sites', JSON.stringify(def.liveCheck.directOrigins) === '[]', JSON.stringify(def.liveCheck.directOrigins));
  {
    const P = 'https://www.icloud.test';
    const F = 'https://mail.sandbox.test';
    const D = 'https://mail.example';
    const before = { liveCheck: { enabledOrigins: [P, F, D] } as typeof def.liveCheck, frameOrigins: { [P]: [F] } };
    const derived = normalizeSettings(structuredClone(before), {});
    check(
      'settings stored before directOrigins treat every enabled site no page lists as a frame as direct',
      JSON.stringify(derived.liveCheck.directOrigins) === JSON.stringify([P, D]),
      JSON.stringify(derived.liveCheck.directOrigins),
    );
    check(
      'and derive the same list on every load',
      JSON.stringify(normalizeSettings(structuredClone(before), {}).liveCheck.directOrigins) === JSON.stringify(derived.liveCheck.directOrigins),
    );
    check('and leave enabledOrigins and frameOrigins as they were',
      JSON.stringify(derived.liveCheck.enabledOrigins) === JSON.stringify([P, F, D]) && JSON.stringify(derived.frameOrigins) === JSON.stringify({ [P]: [F] }));
    const kept = normalizeSettings({ liveCheck: { enabledOrigins: [P, F], directOrigins: [P, F] } as typeof def.liveCheck, frameOrigins: { [P]: [F] } }, {});
    check('a stored directOrigins is kept as it is', JSON.stringify(kept.liveCheck.directOrigins) === JSON.stringify([P, F]), JSON.stringify(kept.liveCheck.directOrigins));

    const withDirect = structuredClone(defaultSettings());
    withDirect.liveCheck.enabledOrigins = [P, F];
    withDirect.liveCheck.directOrigins = [F];
    withDirect.frameOrigins = { [P]: [F] };
    const backupDirect = exportBackup(withDirect, { includeSecrets: false, presetDefaults: () => undefined, extensionVersion: '0.1.33', now: new Date(Date.UTC(2026, 11, 21)) });
    const parsedDirect = parseBackup(backupDirect.text, defaultSettings());
    check(
      'backup round-trips liveCheck.directOrigins',
      'settings' in parsedDirect && JSON.stringify(parsedDirect.settings.liveCheck?.directOrigins) === JSON.stringify([F]),
      'error' in parsedDirect ? parsedDirect.error : JSON.stringify(parsedDirect.settings.liveCheck),
    );
    const legacyDirect = JSON.parse(backupDirect.text) as { settings: { liveCheck: Record<string, unknown> } };
    delete legacyDirect.settings.liveCheck['directOrigins'];
    const parsedLegacyDirect = parseBackup(JSON.stringify(legacyDirect), defaultSettings());
    check(
      'a backup written before directOrigins imports, and derives it',
      'settings' in parsedLegacyDirect &&
        JSON.stringify(normalizeSettings(parsedLegacyDirect.settings, {}).liveCheck.directOrigins) === JSON.stringify([P]),
      'error' in parsedLegacyDirect ? parsedLegacyDirect.error : JSON.stringify(normalizeSettings(parsedLegacyDirect.settings, {}).liveCheck),
    );
    for (const [name, value] of [['a non-list', 'https://a.test'], ['a list of non-text', [42]]] as const) {
      const bad = JSON.parse(backupDirect.text) as { settings: { liveCheck: Record<string, unknown> } };
      bad.settings.liveCheck['directOrigins'] = value;
      const parsed = parseBackup(JSON.stringify(bad), defaultSettings());
      check(`backup refuses ${name} directOrigins`, 'error' in parsed, 'error' in parsed ? parsed.error : 'accepted');
    }

    // The settings page: a site typed into the list is the user's own; a site
    // removed from it is not direct any more; the worker's concurrent switch
    // stays.
    const pageBase = defaultSettings();
    pageBase.liveCheck.enabledOrigins = [P, F];
    pageBase.liveCheck.directOrigins = [P];
    pageBase.frameOrigins = { [P]: [F] };
    const pageLoaded = structuredClone(pageBase);
    const pageStored = structuredClone(pageBase);
    pageStored.liveCheck.enabledOrigins.push('https://worker.test');
    pageStored.liveCheck.directOrigins!.push('https://worker.test');
    const pageEdited = structuredClone(pageBase);
    pageEdited.liveCheck.enabledOrigins = [F, D];
    mergeOnSave(pageEdited, pageLoaded, pageStored);
    check(
      'mergeOnSave: a site added on the settings page becomes direct, a removed one stops, a worker switch stays',
      JSON.stringify([...pageEdited.liveCheck.directOrigins!].sort()) === JSON.stringify([D, 'https://worker.test'].sort()),
      JSON.stringify(pageEdited.liveCheck.directOrigins),
    );
  }

  // backup.ts keeps its own copy of the built-in ids (it loads without the rest of core).
  check(
    'backup knows every built-in action id',
    JSON.stringify([...BUILT_IN_ACTION_IDS].sort()) === JSON.stringify(BUILT_IN_ACTIONS.map((action) => action.id).sort()),
    JSON.stringify(BUILT_IN_ACTION_IDS),
  );
  const withCustom = defaultSettings();
  // As the settings page makes one (options/sections.ts).
  withCustom.customActions = [{ id: `custom-${newConnectionId().slice(0, 8)}`, label: 'Tone', systemPrompt: 'Rewrite it.', enabled: true }];
  const backupCustom = exportBackup(withCustom, { includeSecrets: false, presetDefaults: () => undefined, extensionVersion: '0.1.33', now: new Date(Date.UTC(2026, 11, 21)) });
  const parsedCustom = parseBackup(backupCustom.text, defaultSettings());
  check(
    'default settings with a custom action round-trip through a backup',
    'settings' in parsedCustom && JSON.stringify(parsedCustom.settings.customActions) === JSON.stringify(withCustom.customActions),
    'error' in parsedCustom ? parsedCustom.error : JSON.stringify(parsedCustom.settings.customActions),
  );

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

  // A reply cut by the output limit is half the user's text: applied as a
  // correction it would delete the rest, so it must fail even when not empty.
  const cut = 'The first half of the user';
  const truncated: [string, () => Promise<unknown>, unknown][] = [
    ['chatCompletions finish_reason=length', () => chatComplete(makeConn(), { systemPrompt: 's', userText: 'u' }),
      { choices: [{ message: { content: cut }, finish_reason: 'length' }] }],
    ['anthropic stop_reason=max_tokens', () => anthropicComplete(makeConn({ transport: 'anthropic_messages' }), { systemPrompt: 's', userText: 'u' }),
      { content: [{ type: 'text', text: cut }], stop_reason: 'max_tokens' }],
    ['responses status=incomplete max_output_tokens', () => responsesComplete(makeConn({ transport: 'openai_responses' }), { systemPrompt: 's', userText: 'u' }),
      { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [{ type: 'message', content: [{ type: 'output_text', text: cut }] }] }],
  ];
  for (const [name, call, reply] of truncated) {
    globalThis.fetch = (async () => new Response(JSON.stringify(reply), { status: 200 })) as typeof fetch;
    const outcome = await call().then(
      (r) => `resolved ${JSON.stringify((r as { text: string }).text)}`,
      (err: unknown) => (err instanceof ProviderError && /output token limit/.test(err.message) ? 'rejected' : `wrong error ${String(err)}`),
    );
    check(`${name} with partial text rejects`, outcome === 'rejected', outcome);
  }

  // Inline reasoning some endpoints put in `content` (DeepSeek-R1 on Together)
  // is not the correction.
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ choices: [{ message: { content: '<think>\nThe user wants grammar fixed. "Their is" should be "There is".\n</think>\n\nThere is a problem.' }, finish_reason: 'stop' }] }), { status: 200 })) as typeof fetch;
  const thought = await chatComplete(makeConn(), { systemPrompt: 's', userText: 'Their is a problem.' });
  check('chatCompletions drops an inline <think> block from content', thought.text === 'There is a problem.', JSON.stringify(thought.text));
}

console.log('\nproviders — every request sent is counted, failed or not:');
{
  type Attempt = { connectionId: string; inputTokens?: number; outputTokens?: number };
  const counted = async (chain: Connection[], signal?: AbortSignal) => {
    const attempts: Attempt[] = [];
    const outcome = await runCompletion(chain, { systemPrompt: 's', userText: 'u', signal }, {
      onAttempt: (attempt: Attempt) => attempts.push(attempt),
    }).then(
      (r) => r.connection.id,
      (err: unknown) => (err instanceof Error ? `${err.name}: ${err.message}` : String(err)),
    );
    return { attempts, outcome, ids: attempts.map((a) => a.connectionId).join(',') };
  };
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const ok = { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 7, completion_tokens: 3 } };

  // The first connection refuses, the second answers: both requests reached a provider.
  globalThis.fetch = (async (url: string | URL | Request) =>
    String(url).startsWith('https://one.test')
      ? reply({ error: { message: 'Incorrect API key' } }, 401)
      : reply(ok)) as typeof fetch;
  const fellBack = await counted([
    makeConn({ id: 'one', baseUrl: 'https://one.test/v1' }),
    makeConn({ id: 'two', baseUrl: 'https://two.test/v1' }),
  ]);
  check('a failed primary and the backup that answered count as two requests', fellBack.ids === 'one,two', JSON.stringify(fellBack));
  check(
    'only the answered request carries tokens',
    fellBack.attempts[0]?.inputTokens === undefined && fellBack.attempts[1]?.inputTokens === 7 && fellBack.attempts[1]?.outputTokens === 3,
    JSON.stringify(fellBack.attempts),
  );

  // A retired model: the refused request and the one on its replacement, on one connection.
  // The catalogue lookup between them is not counted, as the settings page's never was.
  const DEFAULT = getPreset('openrouter').defaultModel;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).endsWith('/models')) return reply({ data: [{ id: DEFAULT }] });
    const model = String((JSON.parse(String(init?.body)) as Record<string, unknown>)['model']);
    return model === DEFAULT ? reply(ok) : reply({ error: { message: 'No such model' } }, 404);
  }) as typeof fetch;
  const moved = await counted([{ ...connectionFromPreset('openrouter'), id: 'or', apiKey: 'sk-test-123456', model: 'gone/model' }]);
  check('a retired model and its replacement count as two requests on the same connection', moved.ids === 'or,or', JSON.stringify(moved));

  // An HTTP 200 the adapter then refuses still reached the provider and was billed.
  globalThis.fetch = (async () =>
    reply({ choices: [{ message: { content: 'The first half of' }, finish_reason: 'length' }], usage: { prompt_tokens: 9, completion_tokens: 50 } })) as typeof fetch;
  const truncated = await counted([makeConn({ id: 'cut' })]);
  check(
    'a reply cut at the output limit counts as one request although the call failed',
    truncated.ids === 'cut' && truncated.outcome.startsWith('ProviderError'),
    JSON.stringify(truncated),
  );
  globalThis.fetch = (async () => reply({ choices: [{ message: { content: '' }, finish_reason: 'content_filter' }] })) as typeof fetch;
  const filtered = await counted([makeConn({ id: 'filtered' }), makeConn({ id: 'filtered-too' })]);
  check('a filtered reply on every connection counts each request', filtered.ids === 'filtered,filtered-too', JSON.stringify(filtered));

  // Nothing sent, nothing counted.
  let sent = 0;
  globalThis.fetch = (async () => {
    sent++;
    return reply(ok);
  }) as typeof fetch;
  const cancelled = new AbortController();
  cancelled.abort();
  const early = await counted([makeConn({ id: 'early' })], cancelled.signal);
  check('a request cancelled before it was sent counts nothing', early.ids === '' && sent === 0 && /AbortError/.test(early.outcome), JSON.stringify({ ...early, sent }));
  const invalid = await counted([makeConn({ id: 'nokey', apiKey: '' }), makeConn({ id: 'good' })]);
  check('a connection refused locally (no key) counts nothing; its backup counts once', invalid.ids === 'good', JSON.stringify(invalid));
  globalThis.fetch = (async (url: string | URL | Request) => {
    if (String(url).startsWith('https://down.test')) throw new TypeError('Failed to fetch');
    return reply(ok);
  }) as typeof fetch;
  const unreachable = await counted([makeConn({ id: 'down', baseUrl: 'https://down.test/v1' }), makeConn({ id: 'up' })]);
  check('an endpoint that could not be reached counts nothing; its backup counts once', unreachable.ids === 'up', JSON.stringify(unreachable));

  // The built-in model counts what it answers, as before, not each failure to start.
  globalThis.fetch = (async () => reply(ok)) as typeof fetch;
  const builtin = await counted([{ ...connectionFromPreset('chrome-builtin'), id: 'nano' }, makeConn({ id: 'cloud' })]);
  check('a built-in model that could not run counts nothing; its backup counts once', builtin.ids === 'cloud', JSON.stringify(builtin));
}

console.log('\nproviders — moving a refused model to the preset default:');
{
  const DEFAULT = getPreset('openrouter').defaultModel;
  let requested: string[] = [];
  // Refuses any model in `refused` with a 400 and answers every other one.
  const openrouterStub = (refused: string[], catalogue: string[]) => {
    requested = [];
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith('/models')) {
        return new Response(JSON.stringify({ data: catalogue.map((id) => ({ id })) }), { status: 200 });
      }
      const model = String((JSON.parse(String(init?.body)) as Record<string, unknown>)['model']);
      requested.push(model);
      if (refused.includes(model)) {
        return new Response(JSON.stringify({ error: { message: "This endpoint's maximum context length is 131072 tokens." } }), { status: 400 });
      }
      return new Response(JSON.stringify({ model, choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }), { status: 200 });
    }) as typeof fetch;
  };
  const router = (overrides: Partial<Connection>): Connection => ({
    ...connectionFromPreset('openrouter'),
    id: 'or',
    apiKey: 'sk-test-123456',
    ...overrides,
  });
  const run = (connection: Connection) =>
    runCompletion([connection], { systemPrompt: 's', userText: 'u' }).then(
      (r) => ({ moved: r.movedModel, error: '' }),
      (err: unknown) => ({ moved: undefined, error: err instanceof Error ? err.message : String(err) }),
    );

  // Control: the measured case still moves.
  openrouterStub(['openai/gpt-4.1-nano'], [DEFAULT, 'meta-llama/llama-3.3-70b-instruct']);
  const retired = await run(router({ model: 'openai/gpt-4.1-nano' }));
  check('a retired OpenRouter model still moves to the default', retired.moved?.to === DEFAULT, JSON.stringify(retired));

  const nitro = 'meta-llama/llama-3.3-70b-instruct:nitro';
  openrouterStub([nitro], [DEFAULT, 'meta-llama/llama-3.3-70b-instruct']);
  const variant = await run(router({ model: nitro }));
  check(
    'a :nitro id whose base id is listed is not moved on a 400; the error surfaces',
    !variant.moved && /maximum context length/.test(variant.error) && !requested.includes(DEFAULT),
    JSON.stringify({ ...variant, requested }),
  );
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

console.log('\nsettings in sync stay for computers not yet updated:');
{
  // A removal in sync reaches the user's other computers, and one still on
  // 0.1.19 to 0.1.26 deletes its own API keys when it sees sync empty.
  const area = (initial: Record<string, unknown>) => {
    const data = structuredClone(initial);
    return {
      data,
      get: async (keys: string | string[]) =>
        Object.fromEntries([keys].flat().filter((key) => key in data).map((key) => [key, structuredClone(data[key])])),
      set: async (items: Record<string, unknown>) => void Object.assign(data, structuredClone(items)),
      remove: async (keys: string | string[]) => {
        for (const key of [keys].flat()) delete data[key];
      },
    };
  };
  const globals = globalThis as { chrome?: unknown };
  const before = globals.chrome;
  const synced = { ...defaultSettings(), apiKeysLocal: true, connections: [makeConn({ apiKey: '' })] };
  for (const [name, inLocal] of [
    ['first run after the update', {}],
    ['already moved by an earlier version', { [SETTINGS_STORAGE_KEY]: synced }],
  ] as const) {
    const sync = area({ [SETTINGS_STORAGE_KEY]: synced });
    const local = area(inLocal);
    // Twice, with a new session between: a removal put off to the next start counts too.
    for (let start = 0; start < 2; start++) {
      globals.chrome = { storage: { sync, local, session: area({}) } };
      await migrateSettingsToLocal();
    }
    check(`${name}: settings are in local`, SETTINGS_STORAGE_KEY in local.data);
    check(`${name}: the synced copy is untouched`,
      JSON.stringify(sync.data[SETTINGS_STORAGE_KEY]) === JSON.stringify(synced), JSON.stringify(sync.data));
  }
  globals.chrome = before;
}

console.log('\nthe settings page and the worker do not save over each other:');
{
  // Two contexts, one storage: each read, change and write awaits, so without a
  // lock the worker can read, the page save a new keyed provider, and the
  // worker then write back its older copy, dropping the provider and its key.
  const tick = () => new Promise((resolve) => setTimeout(resolve, 1));
  const slowArea = () => {
    const data: Record<string, unknown> = {};
    return {
      data,
      get: async (keys: string | string[]) => {
        await tick();
        return Object.fromEntries([keys].flat().filter((key) => key in data).map((key) => [key, structuredClone(data[key])]));
      },
      set: async (items: Record<string, unknown>) => {
        await tick();
        Object.assign(data, structuredClone(items));
      },
      remove: async (keys: string | string[]) => {
        await tick();
        for (const key of [keys].flat()) delete data[key];
      },
    };
  };
  // One holder at a time, the rest in the order they asked: what navigator.locks gives.
  const fifoLock = (): SettingsLock => {
    let tail: Promise<unknown> = Promise.resolve();
    return <T,>(run: () => Promise<T>): Promise<T> => {
      const turn = tail.then(run);
      tail = turn.catch(() => undefined);
      return turn;
    };
  };
  const globals = globalThis as { chrome?: unknown };
  const before = globals.chrome;
  const local = slowArea();
  globals.chrome = { storage: { local, sync: slowArea(), session: slowArea() } };
  await saveSettings(defaultSettings());

  const lock = fifoLock();
  const loaded = await loadSettings();
  const edited = structuredClone(loaded);
  const added = makeConn({ apiKey: 'sk-new-key-abcdef' });
  edited.connections.push(added);

  let workerRead!: () => void;
  const read = new Promise<void>((resolve) => (workerRead = resolve));
  const worker = updateStoredSettings(
    async (settings) => {
      workerRead();
      await new Promise((resolve) => setTimeout(resolve, 30));
      settings.liveCheck.dictionary.push('deadline');
    },
    undefined,
    lock,
  );
  await read;
  await saveMergedSettings(edited, loaded, {}, lock);
  await worker;
  const after = await loadSettings();
  const kept = after.connections.find((c) => c.id === added.id);
  check('a provider saved while the worker was mid-update is kept', !!kept, JSON.stringify(after.connections.map((c) => c.id)));
  check('and so is its key', kept?.apiKey === 'sk-new-key-abcdef', JSON.stringify(local.data['proofkey:apiKeys'] ?? '(removed)'));
  check("and the worker's own change", after.liveCheck.dictionary.includes('deadline'), JSON.stringify(after.liveCheck.dictionary));
  globals.chrome = before;

  // The default lock is the browser's, by name, shared by the pages and the
  // worker of one extension; without it (Node, an old context) the work still runs.
  const names: string[] = [];
  const navigatorBefore = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { locks: { request: (name: string, run: () => Promise<unknown>) => (names.push(name), run()) } },
  });
  const locked = await withSettingsLock(async () => 'ran');
  check('the default lock is navigator.locks, under one name', locked === 'ran' && names.join() === 'proofkey:settings', JSON.stringify(names));
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {} });
  check('with no navigator.locks the work still runs', (await withSettingsLock(async () => 'ran')) === 'ran');
  if (navigatorBefore) Object.defineProperty(globalThis, 'navigator', navigatorBefore);
  else delete (globalThis as { navigator?: unknown }).navigator;
}

console.log('\nthe per-sentence fallback:');
{
  const upper = async (sentence: string) => sentence.toUpperCase();
  const all = await mapWithConcurrency(['a', 'b', 'c', 'd'], 3, upper);
  const values = Array.isArray(all) ? all.map((outcome) => (outcome as { ok?: boolean; value?: string }).ok && (outcome as { value?: string }).value) : [];
  check('answers come back in the order asked, one outcome each', values.join() === 'A,B,C,D', JSON.stringify(all));

  // A sentence whose request failed was handed back as its own text, which the
  // page then cached as checked and clean: a tick over text no model had read.
  // Failing the whole batch for it threw away the sentences that were checked.
  const started: string[] = [];
  const outcomes = await mapWithConcurrency(['a', 'b', 'c'], 1, async (sentence) => {
    started.push(sentence);
    if (sentence === 'b') throw new Error('429 Too Many Requests');
    return sentence.toUpperCase();
  }).catch((error: unknown) => error);
  const failedOutcome = Array.isArray(outcomes) ? outcomes[1] : undefined;
  check('one failed sentence is that sentence\'s outcome, not the batch\'s', Array.isArray(outcomes) && failedOutcome?.ok === false, String(outcomes));
  check('with that request\'s error',
    failedOutcome?.ok === false && failedOutcome.error instanceof Error && failedOutcome.error.message === '429 Too Many Requests', JSON.stringify(failedOutcome));
  check('and the sentences after it are still checked', started.join() === 'a,b,c', started.join());

  const settle = (sentences: string[], outcomes: unknown) => {
    try {
      return { value: collectSentenceChecks(sentences, outcomes as Parameters<typeof collectSentenceChecks>[1]), error: undefined };
    } catch (error) {
      return { value: undefined, error };
    }
  };
  const rateLimited = new Error('429 Too Many Requests');
  const partial = settle(['a', 'b', 'c'], [
    { ok: true, value: 'A' },
    { ok: false, error: rateLimited },
    { ok: true, value: 'C' },
  ]);
  check('the checked sentences keep their corrections', partial.value?.corrections.join() === 'A,b,C', JSON.stringify(partial));
  check('the failed one is listed as unchecked', JSON.stringify(partial.value?.unchecked) === '[1]', JSON.stringify(partial.value?.unchecked));
  check('with its error, for the popup', partial.value?.error === rateLimited, String(partial.value?.error));

  // A single reply that cannot be read checked nothing either.
  const unreadable = settle(['a', 'b'], [{ ok: true, value: undefined }, { ok: true, value: 'B' }]);
  check('an unreadable reply leaves its sentence unchecked, not clean',
    JSON.stringify(unreadable.value?.unchecked) === '[0]' && unreadable.value?.corrections.join() === 'a,B', JSON.stringify(unreadable));
  check('and carries an error to show', unreadable.value?.error instanceof Error, String(unreadable.value?.error));

  const clean = settle(['a', 'b'], [{ ok: true, value: 'A' }, { ok: true, value: 'B' }]);
  check('nothing unchecked when every sentence was checked',
    clean.value?.unchecked.length === 0 && clean.value?.error === undefined, JSON.stringify(clean));

  const first = new Error('401 Unauthorized');
  const none = settle(['a', 'b'], [{ ok: false, error: first }, { ok: false, error: rateLimited }]);
  check('when no sentence was checked the batch fails, with the first error', none.value === undefined && none.error === first, String(none.error));
  const unread = settle(['a', 'b'], [{ ok: true, value: undefined }, { ok: true, value: undefined }]);
  check('and when no reply could be read it fails too', unread.value === undefined && unread.error instanceof Error, JSON.stringify(unread));

  // The per-sentence fallback asks for one sentence at a time, and a model
  // answering one sentence often leaves the number off. Read as unreadable,
  // every such reply left its sentence unchecked, and when all were the check
  // failed with "could not read". The one-sentence batch already took the
  // reply as the correction; the fallback reads it the same way.
  check('an unnumbered single reply is its correction', readSingleCheck('She goes home.') === 'She goes home.', String(readSingleCheck('She goes home.')));
  check('a numbered single reply reads as before', readSingleCheck('1. She goes home.') === 'She goes home.', String(readSingleCheck('1. She goes home.')));
  check('an empty single reply checked nothing', readSingleCheck('  \n ') === undefined, JSON.stringify(readSingleCheck('  \n ')));
  const unnumbered = settle(['I has a cat.', 'She go home.'], ['I have a cat.', 'She goes home.'].map((reply) => ({ ok: true, value: readSingleCheck(reply) })));
  check('so a fallback of unnumbered replies checks every sentence',
    unnumbered.value?.corrections.join('|') === 'I have a cat.|She goes home.' && unnumbered.value.unchecked.length === 0, JSON.stringify(unnumbered));

  const aborted = await mapWithConcurrency(['a', 'b'], 2, async () => {
    throw new DOMException('Request cancelled.', 'AbortError');
  }).catch((error: unknown) => error);
  check('a cancelled check is still reported as cancelled', aborted instanceof DOMException && aborted.name === 'AbortError', String(aborted));
}

console.log('\nWho counts as a ProofKey page:');
{
  const EXT = 'abcdefghijklmnopabcdefghijklmnop';
  const BASE = `chrome-extension://${EXT}/`;
  const ORIGIN = `chrome-extension://${EXT}`;
  const page = (sender: Parameters<typeof isExtensionPageSender>[0]) => isExtensionPageSender(sender, EXT, BASE);
  check('the toolbar popup', page({ id: EXT, origin: ORIGIN, url: `${BASE}popup.html` }));
  check('the settings page open in a tab', page({ id: EXT, tab: { id: 4 }, origin: ORIGIN, url: `${BASE}options.html` }));
  check('an extension page from a browser without sender.origin', page({ id: EXT, url: `${BASE}options.html` }));
  check('not a content script in a web tab', !page({ id: EXT, tab: { id: 4 }, origin: 'https://evil.test', url: 'https://evil.test/' }));
  check('not a content script in a frame the browser gives no tab', !page({ id: EXT, origin: 'https://evil.test', url: 'https://evil.test/frame' }));
  check('not a sender with no tab, origin or url', !page({ id: EXT }));
  check('not another extension', !page({ id: 'other', origin: 'chrome-extension://other', url: 'chrome-extension://other/popup.html' }));
  check('not a page whose origin is not ours, whatever its url says', !page({ id: EXT, origin: 'https://evil.test', url: `${BASE}options.html` }));
}

console.log(failures === 0 ? '\nCore checks passed.' : `\n${failures} core check(s) FAILED.`);
process.exit(failures === 0 ? 0 : 1);
