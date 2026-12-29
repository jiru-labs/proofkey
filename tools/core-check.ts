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
import { complete as anthropicComplete, listModels as anthropicList } from '../src/core/providers/anthropic.ts';
import { complete as chatComplete, listModels as chatList, warmUp } from '../src/core/providers/chatCompletions.ts';
import { originPattern, runCompletion, validateConnection } from '../src/core/providers/index.ts';
import { buildHeaders, buildUrl, getJson, postJson, ProviderError } from '../src/core/providers/request.ts';
import { complete as responsesComplete } from '../src/core/providers/responses.ts';
import { sessionHeaders } from '../src/core/providers/session.ts';
import { parseStringRecord } from '../src/options/dom.ts';
import { continuesSentence, isSentenceComplete, segment, sentenceAt, sentenceKey } from '../src/core/sentences.ts';
import {
  adoptMovedModel,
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
import { collectSentenceChecks, mapWithConcurrency, readBatchCheck, readSingleCheck, stripNumbering } from '../src/core/concurrency.ts';
import type { Connection, PresetId, Settings } from '../src/core/types.ts';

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
  check(
    'sentenceKey distinguishes internal whitespace changes',
    sentenceKey('I saw teh cat.') !== sentenceKey('I saw  teh cat.'),
  );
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
  check('domain at end of sentence splits before lowercase next sentence', segment('Visit example.com. we left.').length === 2, texts('Visit example.com. we left.').join(' | '));
  check('decimal at end of sentence splits before lowercase next sentence', segment('I paid $3.50. we left.').length === 2, texts('I paid $3.50. we left.').join(' | '));
  check('URL at end of sentence splits before lowercase next sentence', segment('See https://example.com. it works.').length === 2, texts('See https://example.com. it works.').join(' | '));
  for (const t of ['We work with Acme Inc. and they pay on time.', 'Acme Ltd. is hiring this month.', 'See sec. two for more.']) {
    check(`an abbreviation does not end it: ${JSON.stringify(t)}`, segment(t).length === 1, texts(t).join(' | '));
  }
  for (const [t, goesOn] of [
    ['"Are you coming?" she asked me.', true], ['“Stop!” he shouted at us.', true], ['« Tu viens ? » dit-elle.', true],
    ['Really? we should go.', false], ['Stop! he is here.', false], ['She said "hello?"\nwe left then.', false], ['It works. we left.', false],
  ] as const) {
    const last = segment(t).at(-1)!;
    check(`${JSON.stringify(last.text)} ${goesOn ? 'goes on from the quote before it' : 'starts a sentence'}: ${JSON.stringify(t)}`,
      segment(t).length === 2 && continuesSentence(t, last.start) === goesOn, texts(t).join(' | '));
  }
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
    'Visit example.com.',
    'I paid $3.50.',
  ]) {
    check(`complete: ${JSON.stringify(done)}`, isSentenceComplete(done));
  }
  for (const incomplete of [
    'I went to the store',
    'Ask Dr.',
    'See e.g.',
    'See i.e.',
    'At 3 p.m.',
    'At 9 a.m.',
    'In the U.S.',
    'In the U.S.A.',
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
  check('originMatchPattern rejects a URL with a path', originMatchPattern('https://github.com/jiru-labs/proofkey') === null, String(originMatchPattern('https://github.com/jiru-labs/proofkey')));
  check('originMatchPattern rejects a URL with a query', originMatchPattern('https://github.com/?tab=1') === null, String(originMatchPattern('https://github.com/?tab=1')));
  check('originMatchPattern rejects a URL with a hash', originMatchPattern('https://github.com/#top') === null, String(originMatchPattern('https://github.com/#top')));
  check('originMatchPattern accepts a bare origin', originMatchPattern('https://github.com') === 'https://github.com/*', String(originMatchPattern('https://github.com')));
  check('originMatchPattern accepts a bare origin with a trailing slash', originMatchPattern('https://github.com/') === 'https://github.com/*', String(originMatchPattern('https://github.com/')));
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
    'senderOrigin rejects sandboxed opaque iframe even when sender.url is populated',
    senderOrigin({ url: 'https://embed.test/widget', origin: 'null', tab: { url: 'https://host.test/' } }) === null,
    String(senderOrigin({ url: 'https://embed.test/widget', origin: 'null', tab: { url: 'https://host.test/' } })),
  );
  check(
    'senderOrigin rejects sandboxed opaque iframe when sender.url is omitted',
    senderOrigin({ origin: 'null', tab: { url: 'https://host.test/' } }) === null,
    String(senderOrigin({ origin: 'null', tab: { url: 'https://host.test/' } })),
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
  // The moved model is the old server's default. A connection pointed at another
  // server meanwhile keeps the model it had, on Save and in the worker alike.
  const repointed = structuredClone(base);
  repointed.connections[0]!.baseUrl = 'https://my-proxy.test/v1';
  const renamed = structuredClone(base);
  renamed.connections[0]!.label = 'Work';
  const repointedStored = structuredClone(repointed);
  const movedConn = { ...base.connections[0]!, model: 'new-model' };
  mergeOnSave(repointed, structuredClone(base), stored);
  mergeOnSave(renamed, structuredClone(base), stored);
  check('mergeOnSave leaves the model of a connection repointed on the page alone', repointed.connections[0]!.model === 'old-model', repointed.connections[0]!.model);
  check('and still takes the moved model when only the name was edited', renamed.connections[0]!.model === 'new-model', renamed.connections[0]!.model);
  const adopt = (settings: Settings): string => {
    const kept = adoptMovedModel(settings, 'old-model', movedConn);
    return `${kept} ${settings.connections[0]!.model}`;
  };
  check('a moved model is stored on the connection the request used', adopt(structuredClone(base)) === 'true new-model');
  check('not on one repointed while the request was out', adopt(repointedStored) === 'false old-model', adopt(repointedStored));
  const pasted = normalizeSettings({ connections: [makeConn({ id: 'c1', model: ' some/model\t' })], activeConnectionId: 'c1' }, {});
  check('a model id stored with stray spaces is read without them', pasted.connections[0]!.model === 'some/model', JSON.stringify(pasted.connections[0]!.model));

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
  // Another tab deleted the connection this one had active, and put a third in use.
  const actThree = structuredClone(actBase);
  actThree.connections.push(makeConn({ id: 'c3' }));
  const actMoved = structuredClone(actThree);
  actMoved.connections.shift();
  actMoved.activeConnectionId = 'c3';
  const actStale = structuredClone(actThree);
  actStale.profile.styleGuide = 'Keep it short.';
  mergeOnSave(actStale, actThree, actMoved);
  check('mergeOnSave follows the connection put in use when the old one was deleted elsewhere', actStale.activeConnectionId === 'c3', actStale.activeConnectionId);
  // Nothing stored to follow: the edit deleted the one the other tab put in use.
  const actNone = structuredClone(actThree);
  actNone.connections.pop();
  mergeOnSave(actNone, actThree, actMoved);
  check('mergeOnSave always leaves a connection in use that exists', actNone.activeConnectionId === 'c2', actNone.activeConnectionId);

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

  // Refused legacy chords (e.g. Ctrl+Alt+KeyV / Ctrl+KeyV) must be dropped by shortcutBindings.
  const legacyShortcuts = defaultSettings();
  legacyShortcuts.connections = [makeConn({ id: 'c1' })];
  legacyShortcuts.activeConnectionId = 'c1';
  legacyShortcuts.builtInOverrides = {
    'fix-grammar': { shortcut: 'Ctrl+Alt+KeyV' },
    'improve-writing': { shortcut: 'Ctrl+KeyV' },
    translate: { shortcut: 'Alt+Shift+KeyR' },
  };
  const validLegacyBindings = shortcutBindings(legacyShortcuts);
  check(
    'shortcutBindings drops legacy refused chords while keeping valid chords',
    validLegacyBindings.length === 1 && validLegacyBindings[0]?.actionId === 'translate',
    JSON.stringify(validLegacyBindings),
  );

  // Concurrent Settings tabs saving must not lose providers, keys, edits, or deletions.
  {
    const cA = makeConn({ id: 'ca', label: 'A', apiKey: 'sk-a' });
    const cB = makeConn({ id: 'cb', label: 'B', apiKey: 'sk-b' });
    const tabLoaded = { ...defaultSettings(), connections: [structuredClone(cA), structuredClone(cB)], activeConnectionId: 'ca' };

    // Case 1: Tab B adds a provider + API key and saves; Tab A changes an unrelated setting and saves.
    const tabAEdited1 = structuredClone(tabLoaded);
    tabAEdited1.profile.styleGuide = 'Keep it concise.';
    const tabBStored1 = structuredClone(tabLoaded);
    const cC = makeConn({ id: 'cc', label: 'C', apiKey: 'sk-c' });
    tabBStored1.connections.push(structuredClone(cC));
    mergeOnSave(tabAEdited1, tabLoaded, tabBStored1);
    check(
      'mergeOnSave keeps provider+key added by Tab B alongside Tab A unrelated edit',
      tabAEdited1.profile.styleGuide === 'Keep it concise.' &&
        tabAEdited1.connections.some((c) => c.id === 'cc' && c.apiKey === 'sk-c'),
      JSON.stringify(tabAEdited1.connections.map((c) => [c.id, c.apiKey])),
    );

    // Case 2: Tab A deletes a provider that was in loaded -> deletion is NOT resurrected.
    const tabAEdited2 = structuredClone(tabLoaded);
    tabAEdited2.connections = [structuredClone(cA)];
    mergeOnSave(tabAEdited2, tabLoaded, structuredClone(tabLoaded));
    check(
      'mergeOnSave keeps Tab A deletion of a loaded provider',
      tabAEdited2.connections.length === 1 && tabAEdited2.connections[0]?.id === 'ca',
      JSON.stringify(tabAEdited2.connections.map((c) => c.id)),
    );

    // Case 3: Tab B deletes a provider that Tab A did not touch -> deletion is kept; if Tab A edited it, Tab A edit is kept.
    const tabAEdited3 = structuredClone(tabLoaded);
    const tabBStored3 = structuredClone(tabLoaded);
    tabBStored3.connections = [structuredClone(cA)];
    mergeOnSave(tabAEdited3, tabLoaded, tabBStored3);
    check(
      'mergeOnSave keeps Tab B deletion when Tab A did not touch the provider',
      tabAEdited3.connections.length === 1 && tabAEdited3.connections[0]?.id === 'ca',
      JSON.stringify(tabAEdited3.connections.map((c) => c.id)),
    );

    const tabAEdited3b = structuredClone(tabLoaded);
    tabAEdited3b.connections[1]!.label = 'Edited B';
    mergeOnSave(tabAEdited3b, tabLoaded, tabBStored3);
    check(
      'mergeOnSave keeps Tab A edited provider even if Tab B deleted it',
      tabAEdited3b.connections.some((c) => c.id === 'cb' && c.label === 'Edited B'),
      JSON.stringify(tabAEdited3b.connections.map((c) => [c.id, c.label])),
    );

    // Case 4: Tab B edits a provider/key that Tab A did not touch -> Tab B edit survives; fallbackConnectionIds 3-way merged.
    const tabAEdited4 = structuredClone(tabLoaded);
    tabAEdited4.fallbackConnectionIds = ['cb'];
    const tabBStored4 = structuredClone(tabLoaded);
    tabBStored4.connections[0]!.apiKey = 'sk-a-updated';
    tabBStored4.connections.push(structuredClone(cC));
    tabBStored4.fallbackConnectionIds = ['cc'];
    mergeOnSave(tabAEdited4, tabLoaded, tabBStored4);
    check(
      'mergeOnSave updates untouched provider with Tab B edit and 3-way merges fallbackConnectionIds',
      tabAEdited4.connections[0]?.apiKey === 'sk-a-updated' &&
        tabAEdited4.fallbackConnectionIds.includes('cb') &&
        tabAEdited4.fallbackConnectionIds.includes('cc'),
      JSON.stringify({ key: tabAEdited4.connections[0]?.apiKey, fallbacks: tabAEdited4.fallbackConnectionIds }),
    );

    // Case 5: Import (preserveFrameOrigins: true) replaces the provider list without re-adding old stored providers.
    const imported = structuredClone(tabLoaded);
    imported.connections = [structuredClone(cC)];
    imported.activeConnectionId = 'cc';
    imported.fallbackConnectionIds = [];
    mergeOnSave(imported, tabLoaded, tabBStored1, { preserveFrameOrigins: true });
    check(
      'mergeOnSave with preserveFrameOrigins replaces provider list without re-adding old stored providers',
      imported.connections.length === 1 && imported.connections[0]?.id === 'cc',
      JSON.stringify(imported.connections.map((c) => c.id)),
    );
  }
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

  // Stopped for another reason, the partial text is just as much half the
  // user's text. A content filter and a full context window each say so.
  // Claude's refusal already failed with partial text (control).
  const stopped: [string, () => Promise<unknown>, unknown, RegExp][] = [
    ['chatCompletions finish_reason=content_filter', () => chatComplete(makeConn(), { systemPrompt: 's', userText: 'u' }),
      { choices: [{ message: { content: cut }, finish_reason: 'content_filter' }] }, /^The provider's content filter stopped the reply; ProofKey left your text as it was\.$/],
    ['responses status=incomplete content_filter', () => responsesComplete(makeConn({ transport: 'openai_responses' }), { systemPrompt: 's', userText: 'u' }),
      { status: 'incomplete', incomplete_details: { reason: 'content_filter' }, output: [{ type: 'message', content: [{ type: 'output_text', text: cut }] }] }, /^The provider's content filter stopped the reply; ProofKey left your text as it was\.$/],
    ['responses status=incomplete, another reason', () => responsesComplete(makeConn({ transport: 'openai_responses' }), { systemPrompt: 's', userText: 'u' }),
      { status: 'incomplete', incomplete_details: { reason: 'something_new' }, output: [{ type: 'message', content: [{ type: 'output_text', text: cut }] }] }, /stopped|output token limit/],
    ['anthropic stop_reason=model_context_window_exceeded', () => anthropicComplete(makeConn({ transport: 'anthropic_messages' }), { systemPrompt: 's', userText: 'u' }),
      { content: [{ type: 'text', text: cut }], stop_reason: 'model_context_window_exceeded' }, /^The text was too long for the model's context window; ProofKey left your text as it was\. Select less text, or pick a model with a larger window\.$/],
    ['anthropic stop_reason=model_context_window_exceeded, no text', () => anthropicComplete(makeConn({ transport: 'anthropic_messages' }), { systemPrompt: 's', userText: 'u' }),
      { content: [], stop_reason: 'model_context_window_exceeded' }, /^The text was too long for the model's context window/],
    ['anthropic stop_reason=refusal', () => anthropicComplete(makeConn({ transport: 'anthropic_messages' }), { systemPrompt: 's', userText: 'u' }),
      { content: [{ type: 'text', text: cut }], stop_reason: 'refusal' }, /declined/],
  ];
  // The provider broke down part way and says so in an HTTP 200. OpenRouter
  // documents both shapes: the partial text with `finish_reason: "error"`, and
  // a body holding only `error` when no provider answered at all. DeepSeek and
  // Mistral document their own names for a reply that stopped early.
  const chat = () => chatComplete(makeConn({ apiKey: 'sk-secret-123456' }), { systemPrompt: 's', userText: 'u' });
  const broken = (finish_reason: string, extra: object = {}) => ({ choices: [{ message: { content: cut }, finish_reason, ...extra }] });
  stopped.push(
    ['chatCompletions finish_reason=error, OpenRouter', chat,
      broken('error', { error: { code: 502, message: 'Provider disconnected mid-stream, key sk-secret-123456' } }), /^Provider disconnected mid-stream, key \[redacted\]$/],
    ['chatCompletions finish_reason=error, no reason given', chat, broken('error'), /stopped before the reply was finished/],
    ['chatCompletions error beside finish_reason=stop', chat,
      broken('stop', { error: { code: 502, message: 'Provider disconnected' } }), /^Provider disconnected$/],
    ['chatCompletions finish_reason=insufficient_system_resource, DeepSeek', chat, broken('insufficient_system_resource'), /stopped before the reply was finished/],
    ['chatCompletions finish_reason=aborted, DeepSeek', chat, broken('aborted'), /stopped before the reply was finished/],
    ['chatCompletions finish_reason=network_error, Z.ai', chat, broken('network_error'), /stopped before the reply was finished/],
    ['chatCompletions finish_reason=sensitive, Z.ai', chat, broken('sensitive'), /content filter stopped the reply/],
    ['chatCompletions finish_reason=model_context_window_exceeded, Z.ai', chat, broken('model_context_window_exceeded'), /too long for the model's context window/],
    ['chatCompletions finish_reason=model_length, Mistral', chat, broken('model_length'), /too long for the model's context window/],
    ['chatCompletions 200 holding only an error', chat,
      { id: 'gen-1', error: { code: 429, message: 'Rate limit exceeded' } }, /^Rate limit exceeded$/],
    ['chatCompletions 200 with an error and empty choices', chat,
      { error: { code: 429, message: 'Rate limit exceeded' }, choices: [{ message: { content: '' }, finish_reason: 'error' }] }, /^Rate limit exceeded$/],
    ['anthropic 200 holding only an error', () => anthropicComplete(makeConn({ transport: 'anthropic_messages' }), { systemPrompt: 's', userText: 'u' }),
      { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }, /^Overloaded$/],
    ['responses 200 holding only an error', () => responsesComplete(makeConn({ transport: 'openai_responses' }), { systemPrompt: 's', userText: 'u' }),
      { error: { code: 'server_error', message: 'Upstream failed' } }, /^Upstream failed$/],
    ['responses status=cancelled', () => responsesComplete(makeConn({ transport: 'openai_responses' }), { systemPrompt: 's', userText: 'u' }),
      { status: 'cancelled', error: null, output: [{ type: 'message', content: [{ type: 'output_text', text: cut }] }] }, /stopped before the reply was finished/],
  );
  for (const [name, call, reply, words] of stopped) {
    globalThis.fetch = (async () => new Response(JSON.stringify(reply), { status: 200 })) as typeof fetch;
    const outcome = await call().then(
      (r) => `resolved ${JSON.stringify((r as { text: string }).text)}`,
      (err: unknown) => (err instanceof ProviderError && words.test(err.message) ? 'rejected' : `wrong error ${String(err)}`),
    );
    check(`${name} with partial text rejects, saying why`, outcome === 'rejected', outcome);
  }

  // Finished replies stay replies, whatever word the server uses for it
  // (Together says `eos`, many local servers nothing), `error: null` included.
  for (const finish_reason of ['stop', 'eos', 'end_turn', null, undefined]) {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: null, choices: [{ message: { content: cut }, error: null, finish_reason }] }), { status: 200 })) as typeof fetch;
    const whole = await chatComplete(makeConn(), { systemPrompt: 's', userText: 'u' }).then((r) => r.text, String);
    check(`chatCompletions finish_reason=${finish_reason} is a whole reply`, whole === cut, whole);
  }

  // Inline reasoning some endpoints put in `content` (DeepSeek-R1 on Together)
  // is not the correction.
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ choices: [{ message: { content: '<think>\nThe user wants grammar fixed. "Their is" should be "There is".\n</think>\n\nThere is a problem.' }, finish_reason: 'stop' }] }), { status: 200 })) as typeof fetch;
  const thought = await chatComplete(makeConn(), { systemPrompt: 's', userText: 'Their is a problem.' });
  check('chatCompletions drops an inline <think> block from content', thought.text === 'There is a problem.', JSON.stringify(thought.text));
}

console.log('\nproviders — the key goes where its auth style says, and nowhere else:');
{
  const KEY = 'sk-only-here-123456';
  const carries = (headers: Record<string, string>) => Object.values(headers).some((value) => value.includes(KEY));
  const base = 'https://api.example.test/v1';

  const custom = buildHeaders(makeConn({ apiKey: KEY, authStyle: 'header', authHeaderName: 'api-key' }), {});
  check('a custom header carries the bare key under its own name, with no Authorization',
    custom['api-key'] === KEY && !Object.keys(custom).some((k) => k.toLowerCase() === 'authorization'), JSON.stringify(custom));
  check('a custom header style with no header name sends no key at all',
    !carries(buildHeaders(makeConn({ apiKey: KEY, authStyle: 'header', authHeaderName: '' }), {})));
  check('query auth puts no key in a header', !carries(buildHeaders(makeConn({ apiKey: KEY, authStyle: 'query', authQueryParam: 'key' }), {})));
  check('auth style none sends a stored key nowhere',
    !carries(buildHeaders(makeConn({ apiKey: KEY, authStyle: 'none' }), {})) &&
      !buildUrl(makeConn({ apiKey: KEY, authStyle: 'none', authQueryParam: 'key' }), '/models').includes(KEY));
  const xApi = buildHeaders(makeConn({ apiKey: KEY, authStyle: 'x-api-key' }), {});
  check('x-api-key sends the key there and not as a Bearer', xApi['x-api-key'] === KEY && !('authorization' in xApi), JSON.stringify(xApi));
  check('a bearer key is trimmed', buildHeaders(makeConn({ apiKey: `  ${KEY}\n` }), {})['authorization'] === `Bearer ${KEY}`);
  check('a bearer key never goes into the URL, even with a query parameter name stored',
    !buildUrl(makeConn({ apiKey: KEY, authStyle: 'bearer', authQueryParam: 'key', baseUrl: base }), '/chat/completions').includes(KEY));
  const overridden = buildHeaders(makeConn({ apiKey: KEY, extraHeaders: { 'Anthropic-Version': '2099-01-01' } }), { 'anthropic-version': '2023-06-01' });
  check("the user's extra header replaces a transport header of the same name, whatever its case",
    Object.keys(overridden).filter((k) => k.toLowerCase() === 'anthropic-version').length === 1 && overridden['Anthropic-Version'] === '2099-01-01',
    JSON.stringify(overridden));

  // Azure's Target URI carries its own api-version; the preset's default must not replace it.
  const pasted = new URL(buildUrl(makeConn({ baseUrl: `${base}?api-version=2025-04-01`, extraQuery: { 'api-version': '2024-02-01', team: 'x' } }), '/chat/completions'));
  check('a query parameter pasted into the base URL wins over extraQuery', pasted.searchParams.getAll('api-version').join() === '2025-04-01', pasted.href);
  check('and the other extraQuery parameters are still added', pasted.searchParams.get('team') === 'x', pasted.href);
  const joined = buildUrl(makeConn({ baseUrl: `${base}///` }), '//models?limit=5');
  check('base and path join with one slash, and a query in the path is kept', joined === `${base}/models?limit=5`, joined);

  // A failure that never reached the server names the origin only: the path and
  // query, where query auth puts the key, stay out of the message.
  globalThis.fetch = (async () => {
    throw new TypeError('Failed to fetch');
  }) as typeof fetch;
  const queryConn = makeConn({ apiKey: KEY, authStyle: 'query', authQueryParam: 'key', baseUrl: 'https://gw.example.test:8443/v1' });
  let unreachable: ProviderError | undefined;
  try {
    await postJson(queryConn, buildUrl(queryConn, '/chat/completions'), {}, {});
  } catch (error) {
    unreachable = error as ProviderError;
  }
  check('an unreachable query-auth endpoint is named by origin, without the key',
    !!unreachable && unreachable.message.includes('https://gw.example.test:8443') && !unreachable.message.includes(KEY) && !unreachable.message.includes('/chat/completions'),
    unreachable?.message);
  check('and is marked as not sent', unreachable?.notSent === true);

  globalThis.fetch = (async () => {
    throw new DOMException('The operation timed out.', 'TimeoutError');
  }) as typeof fetch;
  let timedOut: ProviderError | undefined;
  try {
    await postJson(makeConn(), `${base}/chat/completions`, {}, {});
  } catch (error) {
    timedOut = error as ProviderError;
  }
  check('a timed-out request says so and counts as sent', timedOut?.message === 'The request timed out after 60 seconds.' && timedOut.notSent === false,
    JSON.stringify({ message: timedOut?.message, notSent: timedOut?.notSent }));

  let contentTypes: string[] = [];
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    contentTypes = Object.entries(init?.headers as Record<string, string>).filter(([k]) => k.toLowerCase() === 'content-type').map(([, v]) => v);
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  await postJson(makeConn(), `${base}/x`, { 'Content-Type': 'application/vnd.test+json' }, {});
  check("postJson keeps the caller's Content-Type and adds no second one", contentTypes.join() === 'application/vnd.test+json', JSON.stringify(contentTypes));
  await postJson(makeConn(), `${base}/x`, {}, {});
  check('and sends application/json when the caller gave none', contentTypes.join() === 'application/json', JSON.stringify(contentTypes));

  // A key shorter than 6 characters is not redacted: it would blank common words.
  globalThis.fetch = (async () => new Response(JSON.stringify({ error: { message: 'bad key abcde here' } }), { status: 401 })) as typeof fetch;
  let shortKey = '';
  try {
    await postJson(makeConn({ apiKey: 'abcde' }), `${base}/x`, {}, {});
  } catch (error) {
    shortKey = (error as Error).message;
  }
  check('a key under 6 characters is left in the message as is', shortKey === 'bad key abcde here', shortKey);

  // Host access is asked for the endpoint's origin, nothing wider.
  check('originPattern is the origin of the base URL, port kept, path and query dropped',
    originPattern(makeConn({ baseUrl: '  https://gw.example.test:8443/v1/openai?api-version=1  ' })) === 'https://gw.example.test:8443/*',
    String(originPattern(makeConn({ baseUrl: '  https://gw.example.test:8443/v1/openai?api-version=1  ' }))));
  check('originPattern allows plain http for a local server', originPattern(makeConn({ baseUrl: 'http://localhost:11434/v1' })) === 'http://localhost:11434/*');
  check('originPattern asks for nothing on the built-in model, whatever its base URL',
    originPattern({ ...connectionFromPreset('chrome-builtin'), baseUrl: 'https://example.test' }) === null);
  check('originPattern asks for nothing when the base URL is not a URL', originPattern(makeConn({ baseUrl: 'not a url' })) === null);
}

console.log('\nproviders — what the adapters send and accept:');
{
  let sent: Record<string, unknown> = {};
  const answering = (reply: unknown) => {
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      sent = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(JSON.stringify(reply), { status: 200 });
    }) as typeof fetch;
  };
  const req = { systemPrompt: 's', userText: 'u' };
  const anthropicOk = { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 11, output_tokens: 2 } };
  answering(anthropicOk);
  const claude = await anthropicComplete(makeConn({ transport: 'anthropic_messages' }), req);
  check('anthropic sends no temperature unless one is set', !('temperature' in sent), JSON.stringify(sent));
  check('anthropic reads its token usage', claude.inputTokens === 11 && claude.outputTokens === 2, JSON.stringify(claude));
  await anthropicComplete(makeConn({ transport: 'anthropic_messages', temperature: 0.2 }), req);
  check('anthropic sends a temperature the user set', sent['temperature'] === 0.2, JSON.stringify(sent));

  answering({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] });
  await chatComplete(makeConn(), req);
  check('chatCompletions sends no temperature unless one is set', !('temperature' in sent), JSON.stringify(sent));
  await chatComplete(makeConn({ temperature: 0 }), req);
  check('chatCompletions sends a temperature of 0', sent['temperature'] === 0, JSON.stringify(sent));
  answering({ choices: [{ message: { content: [{ type: 'text', text: 'Hello ' }, 'there', { type: 'image' }] }, finish_reason: 'stop' }] });
  const parts = await chatComplete(makeConn(), req);
  check('chatCompletions joins content given as a list of parts', parts.text === 'Hello there', JSON.stringify(parts.text));

  const rejection = async (run: () => Promise<unknown>) =>
    run().then((r) => `resolved ${JSON.stringify(r)}`, (error: unknown) => (error instanceof ProviderError ? error.message : `wrong error ${String(error)}`));
  // A web app that serves its page for every path (Open WebUI does) answers
  // `/models` with HTML and a 200: that is a wrong base URL, not an empty catalogue.
  for (const [name, list] of [['chatCompletions', chatList], ['anthropic', anthropicList]] as const) {
    const serving = (body: string) => { globalThis.fetch = (async () => new Response(body, { status: 200 })) as typeof fetch; };
    serving('<!doctype html><title>App</title>');
    const page = await rejection(() => list(makeConn()));
    check(`${name}: a page instead of the model list says to check the base URL`, /did not return JSON.*base URL/.test(page), page);
    serving(JSON.stringify({ error: { message: 'Upstream is down' } }));
    const failed = await rejection(() => list(makeConn()));
    check(`${name}: a model list that is only an error gives its reason`, failed === 'Upstream is down', failed);
    serving(JSON.stringify({ object: 'list', data: [] }));
    const none = await rejection(() => list(makeConn()));
    check(`${name}: an empty model list is still an empty list`, none === 'resolved []', none);
    // An empty list, as Go servers write it.
    serving(JSON.stringify({ object: 'list', data: null }));
    const nil = await rejection(() => list(makeConn()));
    check(`${name}: and so is a null one`, nil === 'resolved []', nil);
    for (const body of ['', 'null']) {
      serving(body);
      const nothing = await rejection(() => list(makeConn()));
      check(`${name}: a 200 holding ${body || 'nothing'} is no model list either`, /did not return JSON.*base URL/.test(nothing), nothing);
    }
    // Together AI answers `GET /v1/models` with the bare list.
    serving(JSON.stringify([{ id: 'meta-llama/Llama-3.3-70B' }]));
    const bare = await rejection(() => list(makeConn()));
    check(`${name}: a list with no envelope is read`, bare === 'resolved ["meta-llama/Llama-3.3-70B"]', bare);
  }
  answering({ choices: [] });
  check('chatCompletions with no choices fails, saying so', (await rejection(() => chatComplete(makeConn(), req))) === 'The endpoint returned no choices.');
  answering({ choices: [{ message: { content: '  ' }, finish_reason: 'length' }] });
  check('chatCompletions empty at the output limit says to raise it',
    /output token limit before producing any text/.test(await rejection(() => chatComplete(makeConn(), req))));
  globalThis.fetch = (async () => new Response('<html>proxy</html>', { status: 200 })) as typeof fetch;
  check('anthropic: a 200 that is not JSON says so',
    (await rejection(() => anthropicComplete(makeConn({ transport: 'anthropic_messages' }), req))) === 'Anthropic did not return JSON.');

  answering({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }], usage: { input_tokens: 5, output_tokens: 1 } });
  const responses = await responsesComplete(makeConn({ transport: 'openai_responses' }), req);
  check('responses reads its token usage', responses.inputTokens === 5 && responses.outputTokens === 1, JSON.stringify(responses));
  check('responses sends no temperature unless one is set', !('temperature' in sent), JSON.stringify(sent));
}

console.log('\nproviders — the fallback chain, past the first failure:');
{
  const ok = { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] };
  globalThis.fetch = (async () => new Response(JSON.stringify(ok), { status: 200 })) as typeof fetch;
  const survived = await runCompletion([makeConn({ id: 'only' })], { systemPrompt: 's', userText: 'u' }, {
    onAttempt: () => {
      throw new Error('counter broke');
    },
  }).then((r) => r.text, (error: unknown) => `rejected: ${String(error)}`);
  check('a usage counter that throws does not cost the user the reply', survived === 'ok', survived);

  globalThis.fetch = (async (url: string | URL | Request) =>
    new Response(JSON.stringify({ error: { message: `refused by ${new URL(String(url)).host}` } }), { status: 403 })) as typeof fetch;
  const both = await runCompletion(
    [makeConn({ id: 'a', label: 'First', baseUrl: 'https://one.test/v1' }), makeConn({ id: 'b', label: 'Second', baseUrl: 'https://two.test/v1' })],
    { systemPrompt: 's', userText: 'u' },
  ).then(() => undefined, (error: unknown) => error as ProviderError);
  check('every provider failing lists each by label, in order',
    both?.message === 'Every provider failed.\nFirst: refused by one.test\nSecond: refused by two.test', JSON.stringify(both?.message));
  check('and the error is labelled with the first', both?.connectionLabel === 'First', String(both?.connectionLabel));

  // A model refused as gone, and a catalogue that cannot be read: the user sees the refusal, not the lookup's failure.
  const DEFAULT = getPreset('openrouter').defaultModel;
  let attempts = 0;
  const gone = (catalogue: () => Response, onDefault: () => Response) => {
    attempts = 0;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith('/models')) return catalogue();
      const model = String((JSON.parse(String(init?.body)) as Record<string, unknown>)['model']);
      return model === DEFAULT ? onDefault() : new Response(JSON.stringify({ error: { message: 'old/model is not a valid model ID' } }), { status: 400 });
    }) as typeof fetch;
  };
  const router = { ...connectionFromPreset('openrouter'), id: 'or', apiKey: 'sk-test-123456', model: 'old/model' };
  const runRouter = () =>
    runCompletion([router], { systemPrompt: 's', userText: 'u' }, { onAttempt: () => attempts++ })
      .then((r) => `moved to ${r.connection.model}`, (error: unknown) => (error as Error).message);
  gone(() => new Response('{"error":{"message":"catalogue down"}}', { status: 500 }), () => new Response(JSON.stringify(ok), { status: 200 }));
  const unlisted = await runRouter();
  check('a catalogue that fails leaves the model as it was and reports the refusal',
    unlisted === 'old/model is not a valid model ID' && attempts === 1, JSON.stringify({ unlisted, attempts }));
  gone(() => new Response(JSON.stringify({ data: [{ id: DEFAULT }] }), { status: 200 }),
    () => new Response(JSON.stringify({ error: { message: 'Insufficient credits' } }), { status: 402 }));
  const replacementFailed = await runRouter();
  check('a replacement that fails too reports its own reason, and both requests count',
    replacementFailed === 'Insufficient credits' && attempts === 2, JSON.stringify({ replacementFailed, attempts }));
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

  // An in-flight POST aborted via AbortController counts 1 attempt on that
  // connection and throws AbortError without falling back; pre-send with the
  // same controller still counts 0; on-device abort still counts 0.
  const inFlightController = new AbortController();
  let inFlightCalls = 0;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    inFlightCalls++;
    return await new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal!.reason ?? new DOMException('Aborted', 'AbortError')));
      inFlightController.abort();
    });
  }) as typeof fetch;
  const inFlight = await counted([makeConn({ id: 'inflight' }), makeConn({ id: 'backup' })], inFlightController.signal);
  check(
    'an in-flight POST aborted via AbortController counts 1 attempt on that connection and does not fall back',
    inFlight.ids === 'inflight' && inFlightCalls === 1 && /AbortError/.test(inFlight.outcome),
    JSON.stringify({ ...inFlight, inFlightCalls }),
  );
  // Reusing the already-aborted controller for a pre-send call must still count 0.
  const reusedAborted = await counted([makeConn({ id: 'reused' })], inFlightController.signal);
  check(
    'reusing that aborted AbortController pre-send still counts 0',
    reusedAborted.ids === '' && /AbortError/.test(reusedAborted.outcome),
    JSON.stringify(reusedAborted),
  );
  // On-device abort counts 0 even if LanguageModel rejects with AbortError.
  const nanoController = new AbortController();
  const globalsBefore = (globalThis as { LanguageModel?: unknown }).LanguageModel;
  (globalThis as { LanguageModel?: unknown }).LanguageModel = {
    availability: async () => 'available',
    create: async () => ({
      prompt: async () => {
        nanoController.abort();
        throw new DOMException('Cancelled', 'AbortError');
      },
      destroy: () => {},
    }),
  };
  const onDeviceAbort = await counted([{ ...connectionFromPreset('chrome-builtin'), id: 'nano-abort' }], nanoController.signal);
  (globalThis as { LanguageModel?: unknown }).LanguageModel = globalsBefore;
  check(
    'an on-device AbortError counts 0 attempts',
    onDeviceAbort.ids === '' && /AbortError/.test(onDeviceAbort.outcome),
    JSON.stringify(onDeviceAbort),
  );
  globalThis.fetch = (async () => reply(ok)) as typeof fetch;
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
  const CONTEXT_LENGTH = { error: { message: "This endpoint's maximum context length is 131072 tokens." } };
  let requested: string[] = [];
  let listed = 0;
  // Refuses each model in `refused` with its status and body, answers every other one.
  const stub = (refused: Record<string, [number, unknown]>, catalogue: string[]) => {
    requested = [];
    listed = 0;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes('/models')) {
        listed++;
        return new Response(JSON.stringify({ data: catalogue.map((id) => ({ id })) }), { status: 200 });
      }
      const model = String((JSON.parse(String(init?.body)) as Record<string, unknown>)['model']);
      requested.push(model);
      const refusal = refused[model];
      if (refusal) return new Response(JSON.stringify(refusal[1]), { status: refusal[0] });
      const reply = String(url).endsWith('/messages')
        ? { model, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }
        : String(url).endsWith('/responses')
          ? { model, status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }] }
          : { model, choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] };
      return new Response(JSON.stringify(reply), { status: 200 });
    }) as typeof fetch;
  };
  // A routing variant is refused for its context length while its base id is listed.
  const openrouterStub = (refused: string[], catalogue: string[]) =>
    stub(Object.fromEntries(refused.map((id) => [id, [400, CONTEXT_LENGTH]])), catalogue);
  const router = (overrides: Partial<Connection>): Connection => ({
    ...connectionFromPreset('openrouter'),
    id: 'or',
    apiKey: 'sk-test-123456',
    ...overrides,
  });
  const run = async (connection: Connection) => {
    let attempts = 0;
    return runCompletion([connection], { systemPrompt: 's', userText: 'u' }, { onAttempt: () => attempts++ }).then(
      (r) => ({ moved: r.movedModel, model: r.connection.model, error: '', attempts }),
      (err: unknown) => ({ moved: undefined, model: connection.model, error: err instanceof Error ? err.message : String(err), attempts }),
    );
  };

  // Control: the measured case still moves. OpenRouter's answer to a retired id,
  // measured 2026-11-04: HTTP 400, "<id> is not a valid model ID".
  stub({ 'openai/gpt-4.1-nano': [400, { error: { message: 'openai/gpt-4.1-nano is not a valid model ID', code: 400 } }] }, [DEFAULT, 'meta-llama/llama-3.3-70b-instruct']);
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

  // An OpenRouter preset (`@preset/…`) is the user's own routing, never in the
  // catalogue: refused for any reason, it must not be swapped for a paid default.
  for (const [why, body] of [
    ['for its context length', CONTEXT_LENGTH],
    ['as not a valid model', { error: { message: '@preset/zdr-only is not a valid model ID', code: 400 } }],
  ] as const) {
    stub({ '@preset/zdr-only': [400, body] }, [DEFAULT]);
    const preset = await run(router({ model: '@preset/zdr-only' }));
    check(
      `an OpenRouter @preset refused ${why} keeps its model, one request, no catalogue lookup`,
      !preset.moved && preset.model === '@preset/zdr-only' && preset.attempts === 1 && listed === 0 && requested.join() === '@preset/zdr-only',
      JSON.stringify({ ...preset, requested, listed }),
    );
  }
  stub({ 'gpt-4o': [400, { error: { message: 'gpt-4o is not a valid model ID', code: 400 } }] }, [DEFAULT]);
  const bare = await run(router({ model: 'gpt-4o' }));
  check('an id OpenRouter\'s vendor/model catalogue cannot list is not moved', !bare.moved && bare.attempts === 1, JSON.stringify({ ...bare, requested }));

  // A 400 that says nothing about the model is about something else.
  stub({ 'vendor/unlisted': [400, CONTEXT_LENGTH] }, [DEFAULT]);
  const tooLong = await run(router({ model: 'vendor/unlisted' }));
  check(
    'a context-length 400 on an id the catalogue does not list moves nothing',
    !tooLong.moved && tooLong.attempts === 1 && listed === 0 && /maximum context length/.test(tooLong.error),
    JSON.stringify({ ...tooLong, requested, listed }),
  );

  // The other measured and documented answers to a model that is gone still move.
  const goGone = { error: { type: 'server_error', message: 'Upstream request failed: Model is unavailable.' } };
  stub({ 'kimi-k2': [400, goGone] }, ['kimi-k2.5', getPreset('opencode-go').defaultModel]);
  const go = await run({ ...connectionFromPreset('opencode-go'), id: 'go', apiKey: 'sk-test-123456', model: 'kimi-k2' });
  check('OpenCode Go\'s measured 400 "Model is unavailable" still moves', go.moved?.to === getPreset('opencode-go').defaultModel, JSON.stringify({ ...go, requested }));

  const openaiGone = { error: { message: 'The model `gpt-4.1-nano-x` does not exist or you do not have access to it.', type: 'invalid_request_error', code: 'model_not_found' } };
  for (const status of [404, 400]) {
    stub({ 'gpt-4.1-nano-x': [status, openaiGone] }, [getPreset('openai').defaultModel]);
    const openai = await run({ ...connectionFromPreset('openai'), id: 'oa', apiKey: 'sk-test-123456', model: 'gpt-4.1-nano-x' });
    check(`OpenAI's model_not_found (HTTP ${status}) moves`, openai.moved?.to === getPreset('openai').defaultModel, JSON.stringify({ ...openai, requested }));
  }
  stub({ 'gpt-4.1-nano-x': [400, { error: { message: 'Invalid value for temperature.', type: 'invalid_request_error', code: 'invalid_value' } }] }, [getPreset('openai').defaultModel]);
  const badParam = await run({ ...connectionFromPreset('openai'), id: 'oa', apiKey: 'sk-test-123456', model: 'gpt-4.1-nano-x' });
  check('OpenAI\'s 400 for a bad parameter moves nothing', !badParam.moved && badParam.attempts === 1 && listed === 0, JSON.stringify({ ...badParam, requested, listed }));

  stub({ 'claude-gone': [400, { type: 'error', error: { type: 'not_found_error', message: 'model: claude-gone' } }] }, [getPreset('anthropic').defaultModel]);
  const claude = await run({ ...connectionFromPreset('anthropic'), id: 'an', apiKey: 'sk-test-123456', model: 'claude-gone' });
  check('Anthropic\'s not_found_error moves', claude.moved?.to === getPreset('anthropic').defaultModel, JSON.stringify({ ...claude, requested }));

  // Each preset with a default to move to, by its provider's own words for a
  // model that is gone (sources in the commit message):
  const others: [string, PresetId, number, unknown][] = [
    // Groq, a decommissioned id: 400 (mem0ai/mem0#4694).
    ['Groq\'s model_decommissioned', 'groq', 400, { error: { message: 'The model `llama3-70b-8192` has been decommissioned and is no longer supported.', type: 'invalid_request_error', code: 'model_decommissioned' } }],
    // Groq, an unknown id: 404 with OpenAI's wording (continuedev/continue#10166).
    ['Groq\'s unknown model (404)', 'groq', 404, { error: { message: 'The model `gpt-oss-120b` does not exist or you do not have access to it.', type: 'invalid_request_error', code: 'model_not_found' } }],
    // Mistral: 400, code 1500, type invalid_model, "Invalid model: <name>", at the top level (docs.mistral.ai error glossary).
    ['Mistral\'s "Invalid model"', 'mistral', 400, { object: 'error', message: 'Invalid model: gone-model', type: 'invalid_model', param: null, code: '1500' }],
    // DeepSeek: "Model Not Exist" (forum.cursor.com/t/59554); its error-code page lists invalid parameters as 422.
    ['DeepSeek\'s "Model Not Exist" (400)', 'deepseek', 400, { error: { message: 'Model Not Exist', type: 'invalid_request_error', param: null, code: 'invalid_request_error' } }],
    ['DeepSeek\'s "Model Not Exist" (422)', 'deepseek', 422, { error: { message: 'Model Not Exist', type: 'invalid_request_error', param: null, code: 'invalid_request_error' } }],
    // xAI: 404 for a model not found (docs.x.ai debugging page; its body is not documented, and any 404 counts).
    ['xAI\'s 404', 'xai', 404, { error: 'The model gone-model was not found.' }],
    // Ollama: 404 "model '<name>' not found" (ollama server/routes.go).
    ['Ollama\'s 404', 'ollama', 404, { error: { message: "model 'gone-model' not found", type: 'api_error' } }],
  ];
  for (const [name, presetId, status, body] of others) {
    const goneModel = presetId === 'groq' ? 'gone/model' : 'gone-model';
    stub({ [goneModel]: [status, body] }, [getPreset(presetId).defaultModel]);
    const outcome = await run({ ...connectionFromPreset(presetId), id: presetId, apiKey: 'sk-test-123456', model: goneModel });
    check(`${name} moves`, outcome.moved?.to === getPreset(presetId).defaultModel, JSON.stringify({ ...outcome, requested }));
  }
  stub({ 'mistral-large': [400, { object: 'error', message: 'Prompt contains 40000 tokens, too large for model with 32768 maximum context length', type: 'invalid_request_error', param: null, code: '3051' }] }, [getPreset('mistral').defaultModel]);
  const mistralLong = await run({ ...connectionFromPreset('mistral'), id: 'mi', apiKey: 'sk-test-123456', model: 'mistral-large' });
  check('Mistral\'s 400 for a long text moves nothing', !mistralLong.moved && listed === 0, JSON.stringify({ ...mistralLong, listed }));

  stub({ 'gemini-gone': [404, [{ error: { code: 404, status: 'NOT_FOUND', message: 'models/gemini-gone is not found for API version v1main' } }]] }, [`models/${getPreset('gemini').defaultModel}`]);
  const gemini = await run({ ...connectionFromPreset('gemini'), id: 'ge', apiKey: 'sk-test-123456', model: 'gemini-gone' });
  check('Gemini\'s measured 404 moves', gemini.moved?.to === getPreset('gemini').defaultModel, JSON.stringify({ ...gemini, requested }));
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

console.log('\nAPI keys across the move from sync, and on every save:');
{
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
  const KEYS = 'proofkey:apiKeys';
  const globals = globalThis as { chrome?: unknown };
  const before = globals.chrome;
  const install = (syncData: Record<string, unknown>, localData: Record<string, unknown> = {}) => {
    const sync = area(syncData);
    const local = area(localData);
    globals.chrome = { storage: { sync, local, session: area({}) } };
    return { sync, local };
  };
  const stored = (data: Record<string, unknown>) => data[SETTINGS_STORAGE_KEY] as { apiKeysLocal?: boolean; connections: Connection[] } | undefined;

  // 0.1.18 and older kept the key in sync itself, with no apiKeysLocal mark.
  const old = { ...defaultSettings(), connections: [makeConn({ id: 'c1', apiKey: 'sk-from-sync-123456' })], activeConnectionId: 'c1' };
  delete (old as { apiKeysLocal?: boolean }).apiKeysLocal;
  const moved = install({ [SETTINGS_STORAGE_KEY]: old });
  await migrateSettingsToLocal();
  check('a key kept in sync by 0.1.18 moves to this computer\'s own record',
    JSON.stringify(moved.local.data[KEYS]) === '{"c1":"sk-from-sync-123456"}', JSON.stringify(moved.local.data[KEYS]));
  check('the settings copied to local carry no key, and the mark',
    stored(moved.local.data)?.connections[0]?.apiKey === '' && stored(moved.local.data)?.apiKeysLocal === true);
  check('sync is rewritten without the key, so it stops travelling',
    stored(moved.sync.data)?.connections[0]?.apiKey === '' && !JSON.stringify(moved.sync.data).includes('sk-from-sync-123456'),
    JSON.stringify(stored(moved.sync.data)?.connections.map((c) => c.apiKey)));
  check('and the next load finds the key', (await loadSettings()).connections[0]?.apiKey === 'sk-from-sync-123456');

  // Since 0.1.19 sync holds no key; the one this computer already has is kept.
  const marked = { ...defaultSettings(), apiKeysLocal: true, connections: [makeConn({ id: 'c1', apiKey: '' })], activeConnectionId: 'c1' };
  const kept = install({ [SETTINGS_STORAGE_KEY]: marked }, { [KEYS]: { c1: 'sk-this-computer-1234' } });
  const keptSync = JSON.stringify(kept.sync.data);
  check('with the mark, this computer\'s own key is kept', (await loadSettings()).connections[0]?.apiKey === 'sk-this-computer-1234');
  check('and sync, holding no key, is not written', JSON.stringify(kept.sync.data) === keptSync);

  // Without the mark an empty key in sync is one the user cleared.
  const cleared = { ...old, connections: [makeConn({ id: 'c1', apiKey: '' })] };
  const gone = install({ [SETTINGS_STORAGE_KEY]: cleared }, { [KEYS]: { c1: 'sk-stale-key-123456' } });
  check('without the mark, a key cleared in sync stays cleared', (await loadSettings()).connections[0]?.apiKey === '' && !(KEYS in gone.local.data),
    JSON.stringify(gone.local.data[KEYS]));

  const fresh = install({});
  const first = await loadSettings();
  // Connection ids are random, so they are left out of the comparison.
  const withoutIds = (s: typeof first) => JSON.stringify({ ...s, activeConnectionId: '', connections: s.connections.map((c) => ({ ...c, id: '' })) });
  check('nothing stored anywhere: the defaults, and nothing written',
    withoutIds(first) === withoutIds(defaultSettings()) && Object.keys(fresh.local.data).length === 0 && Object.keys(fresh.sync.data).length === 0,
    JSON.stringify({ local: Object.keys(fresh.local.data), sync: Object.keys(fresh.sync.data), presets: first.connections.map((c) => c.presetId) }));

  // Every save keeps the keys apart from the settings record.
  const saving = install({});
  const toSave = { ...defaultSettings(), connections: [makeConn({ id: 'k1', apiKey: 'sk-saved-key-123456' }), makeConn({ id: 'k2', apiKey: '' })], activeConnectionId: 'k1' };
  await saveSettings(toSave);
  check('saveSettings writes no key into the settings record',
    !JSON.stringify(saving.local.data[SETTINGS_STORAGE_KEY]).includes('sk-saved-key-123456') && stored(saving.local.data)?.apiKeysLocal === true);
  check('only connections with a key get an entry in the key record', JSON.stringify(saving.local.data[KEYS]) === '{"k1":"sk-saved-key-123456"}', JSON.stringify(saving.local.data[KEYS]));
  check("the caller's settings keep their key", toSave.connections[0]!.apiKey === 'sk-saved-key-123456');
  check('nothing is written to sync on save', Object.keys(saving.sync.data).length === 0);
  toSave.connections[0]!.apiKey = '';
  await saveSettings(toSave);
  check('saving with every key cleared removes the key record', !(KEYS in saving.local.data), JSON.stringify(saving.local.data[KEYS]));

  // A save that fails, or a settings tab closed half-way, leaves what was there.
  const cut = install({});
  const standing = { ...defaultSettings(), connections: [makeConn({ id: 'k1', baseUrl: 'https://old.example/v1', apiKey: 'sk-old-key-123456' })], activeConnectionId: 'k1' };
  await saveSettings(standing);
  const write = cut.local.set.bind(cut.local);
  cut.local.set = async (items: Record<string, unknown>) => {
    if (SETTINGS_STORAGE_KEY in items) throw new Error('write failed');
    return write(items);
  };
  await saveSettings({ ...standing, connections: [makeConn({ id: 'k1', baseUrl: 'https://new.example/v1', apiKey: 'sk-new-key-123456' })] }).catch(() => undefined);
  cut.local.set = write;
  const afterCut = (await loadSettings()).connections[0]!;
  check('a save that fails leaves the old provider with its own key',
    afterCut.baseUrl === 'https://old.example/v1' && afterCut.apiKey === 'sk-old-key-123456', `${afterCut.baseUrl} ${afterCut.apiKey}`);

  // migrateConnection drops out-of-range / NaN temperature while preserving valid values.
  const tempSettings = {
    ...defaultSettings(),
    apiKeysLocal: true,
    connections: [
      makeConn({ id: 't-high', temperature: 3 }),
      makeConn({ id: 't-low', temperature: -0.5 }),
      makeConn({ id: 't-nan', temperature: Number.NaN }),
      makeConn({ id: 't-zero', temperature: 0 }),
      makeConn({ id: 't-mid', temperature: 0.7 }),
      makeConn({ id: 't-two', temperature: 2 }),
    ],
    activeConnectionId: 't-zero',
  };
  install({}, { [SETTINGS_STORAGE_KEY]: tempSettings });
  const tempLoaded = await loadSettings();
  const byTempId = new Map(tempLoaded.connections.map((c) => [c.id, c]));
  check('loadSettings drops stored temperature: 3', !('temperature' in byTempId.get('t-high')!), JSON.stringify(byTempId.get('t-high')));
  check('loadSettings drops stored temperature: -0.5', !('temperature' in byTempId.get('t-low')!), JSON.stringify(byTempId.get('t-low')));
  check('loadSettings drops stored temperature: NaN', !('temperature' in byTempId.get('t-nan')!), JSON.stringify(byTempId.get('t-nan')));
  check('loadSettings preserves stored temperature: 0', byTempId.get('t-zero')?.temperature === 0, String(byTempId.get('t-zero')?.temperature));
  check('loadSettings preserves stored temperature: 0.7', byTempId.get('t-mid')?.temperature === 0.7, String(byTempId.get('t-mid')?.temperature));
  check('loadSettings preserves stored temperature: 2', byTempId.get('t-two')?.temperature === 2, String(byTempId.get('t-two')?.temperature));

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

  // First-ever Save on an empty profile: `loadSettings()` fabricates a fresh
  // default connection with a new random UUID every time nothing is stored yet.
  // Merging against that fabricated copy used to duplicate the default provider.
  const freshLocal = slowArea();
  globals.chrome = { storage: { local: freshLocal, sync: slowArea(), session: slowArea() } };
  const firstLoaded = await loadSettings();
  const firstEdited = structuredClone(firstLoaded);
  firstEdited.connections[0]!.apiKey = 'sk-first-install-key';
  await saveMergedSettings(firstEdited, firstLoaded, {}, lock);
  const firstAfter = await loadSettings();
  check(
    'first-install saveMergedSettings keeps a single provider (no phantom default duplicate)',
    firstAfter.connections.length === 1 && firstAfter.connections[0]!.id === firstEdited.connections[0]!.id && firstAfter.connections[0]!.apiKey === 'sk-first-install-key',
    JSON.stringify(firstAfter.connections.map((c) => ({ id: c.id, preset: c.presetId, key: c.apiKey }))),
  );

  // Nothing saved yet, the settings page open, and the worker writes first (live
  // checking switched on from the toolbar): it stores a default provider of its
  // own, with another id. That one is not a provider added in another tab.
  globals.chrome = { storage: { local: slowArea(), sync: slowArea(), session: slowArea() } };
  const openLoaded = await loadSettings();
  const openEdited = structuredClone(openLoaded);
  await updateStoredSettings((settings) => { settings.liveCheck.enabledOrigins = ['https://a.test']; }, undefined, lock);
  const mine = openEdited.connections[0]!;
  Object.assign(mine, { ...connectionFromPreset('openai'), id: mine.id, apiKey: 'sk-first-choice-key' });
  await saveMergedSettings(openEdited, openLoaded, {}, lock);
  const openAfter = await loadSettings();
  check(
    'a first Save after the worker wrote keeps the provider set up here, alone and in use',
    openAfter.connections.length === 1 && openAfter.connections[0]!.presetId === 'openai' &&
      openAfter.connections[0]!.apiKey === 'sk-first-choice-key' && openAfter.activeConnectionId === mine.id,
    JSON.stringify({ active: openAfter.activeConnectionId, connections: openAfter.connections.map((c) => [c.id, c.presetId]) }),
  );
  check('and the site switched on meanwhile', openAfter.liveCheck.enabledOrigins.includes('https://a.test'), JSON.stringify(openAfter.liveCheck.enabledOrigins));

  // Two settings pages open before the first Save, each setting up its own: both stay.
  globals.chrome = { storage: { local: slowArea(), sync: slowArea(), session: slowArea() } };
  const pages = [await loadSettings(), await loadSettings()];
  for (const [index, key] of ['sk-page-one-key', 'sk-page-two-key'].entries()) {
    const page = structuredClone(pages[index]!);
    Object.assign(page.connections[0]!, { ...connectionFromPreset('openai'), id: page.connections[0]!.id, apiKey: key });
    await saveMergedSettings(page, pages[index]!, {}, lock);
  }
  const pageKeys = (await loadSettings()).connections.map((c) => c.apiKey).sort();
  check('providers set up in two pages before any Save are both kept', JSON.stringify(pageKeys) === '["sk-page-one-key","sk-page-two-key"]', JSON.stringify(pageKeys.length));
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

  // An empty correction is a deletion to the page: the whole sentence underlined,
  // and one click away from gone. A one-sentence batch has nothing to fall back
  // to, so a blank or bare "1." reply leaves its sentence unchecked, as the
  // fallback's do; in a longer batch a blank line means the numbers no longer
  // say which sentence a line is about, so the batch goes one at a time.
  for (const [name, reply] of [['an empty', ''], ['a blank', ' \n '], ['a bare "1."', '1.'], ['a "1." with spaces', '1.   ']] as const) {
    const read = readBatchCheck(reply, 1);
    check(`${name} one-sentence batch reply checked nothing`, read !== null && read.length === 1 && read[0] === undefined, JSON.stringify(read));
  }
  const emptyBatch = settle(['She go home.'], (readBatchCheck('1.', 1) ?? []).map((value) => ({ ok: true, value })));
  check('so the batch fails rather than delete the sentence', emptyBatch.value === undefined && emptyBatch.error instanceof Error, JSON.stringify(emptyBatch));
  check('a one-sentence reply still reads, numbered or not',
    readBatchCheck('1. She goes home.', 1)?.[0] === 'She goes home.' && readBatchCheck('She goes home.', 1)?.[0] === 'She goes home.',
    JSON.stringify([readBatchCheck('1. She goes home.', 1), readBatchCheck('She goes home.', 1)]));
  check('a blank line in a longer batch falls back to one sentence at a time',
    readBatchCheck('1. I have a cat. She goes home.\n2.', 2) === null, JSON.stringify(readBatchCheck('1. I have a cat. She goes home.\n2.', 2)));
  check('a full numbered batch reads as before',
    readBatchCheck('1. I have a cat.\n2. She goes home.', 2)?.join('|') === 'I have a cat.|She goes home.', JSON.stringify(readBatchCheck('1. I have a cat.\n2. She goes home.', 2)));
  check('readBatchCheck keeps a decimal starting with 3.5 intact',
    readBatchCheck('3.5 kg is too much.', 1)?.[0] === '3.5 kg is too much.', JSON.stringify(readBatchCheck('3.5 kg is too much.', 1)));
  check('readBatchCheck keeps a decimal starting with 1.5 intact',
    readBatchCheck('1.5 hours is enough.', 1)?.[0] === '1.5 hours is enough.', JSON.stringify(readBatchCheck('1.5 hours is enough.', 1)));
  check('readBatchCheck keeps a year starting with 2024. intact',
    readBatchCheck('2024. It was a good year.', 1)?.[0] === '2024. It was a good year.', JSON.stringify(readBatchCheck('2024. It was a good year.', 1)));
  check('stripNumbering keeps a decimal intact',
    stripNumbering('3.5 kg is too much.') === '3.5 kg is too much.', JSON.stringify(stripNumbering('3.5 kg is too much.')));
  check('stripNumbering still strips a leading "1. "',
    stripNumbering('1. Fixed.') === 'Fixed.', JSON.stringify(stripNumbering('1. Fixed.')));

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
