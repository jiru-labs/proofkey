/**
 * Checks the settings file that Export writes and Import reads:
 *
 *     node --experimental-strip-types tools/backup-check.ts
 *
 * 1. Without the box ticked, no API key and no header, query or body value the
 *    user added leaves in the file; the preset's own values stay.
 * 2. With it ticked, they all do.
 * 3. A file round-trips to the same settings.
 * 4. Anything that is not our file, or comes from a newer version, or has the
 *    wrong shape, is refused with a reason instead of half-applied.
 */

import type { Connection, Settings } from '../src/core/types.ts';
import { carriedKeys, exportBackup, parseBackup, type BackupOptions } from '../src/core/backup.ts';

let failures = 0;
function check(name: string, ok: boolean, detail = ''): void {
  if (!ok) failures++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

const PRESET_DEFAULTS: Record<string, Pick<Connection, 'extraHeaders' | 'extraQuery' | 'extraBody'>> = {
  openrouter: { extraHeaders: { 'X-Title': 'ProofKey' }, extraQuery: {}, extraBody: {} },
  ollama: { extraHeaders: {}, extraQuery: {}, extraBody: { reasoning_effort: 'none' } },
  custom: { extraHeaders: {}, extraQuery: {}, extraBody: {} },
  'azure-openai': { extraHeaders: {}, extraQuery: { 'api-version': '2024-10-21' }, extraBody: {} },
};

function connection(id: string, presetId: string, extra: Partial<Connection> = {}): Connection {
  return {
    id,
    label: id,
    presetId: presetId as Connection['presetId'],
    transport: 'chat_completions',
    baseUrl: 'https://example.test/v1',
    apiKey: '',
    model: 'm',
    authStyle: 'bearer' as Connection['authStyle'],
    extraHeaders: { ...PRESET_DEFAULTS[presetId]!.extraHeaders },
    extraQuery: { ...PRESET_DEFAULTS[presetId]!.extraQuery },
    extraBody: { ...PRESET_DEFAULTS[presetId]!.extraBody },
    maxOutputTokens: 2048,
    thinking: 'off',
    ...extra,
  };
}

const defaults = {
  schemaVersion: 1,
  connections: [],
  activeConnectionId: '',
  fallbackConnectionIds: [],
  customActions: [],
  builtInOverrides: {},
  defaultActionId: 'fix',
  profile: { name: '' },
  liveCheck: { enabledOrigins: [], directOrigins: [], blockedOrigins: [], debounceMs: 1000, minChars: 12, maxSentencesPerRequest: 8, dictionary: [], autoCorrect: false, capitaliseSentences: true },
  shortcutOrigins: [],
  frameOrigins: {},
} as unknown as Settings;

const settings = {
  ...defaults,
  apiKeysLocal: true,
  connections: [
    connection('a', 'openrouter', {
      apiKey: 'sk-or-v1-secret',
      extraHeaders: { 'X-Title': 'ProofKey', 'cf-aig-authorization': 'Bearer gateway-secret' },
      extraQuery: { token: 'query-secret' },
    }),
    connection('b', 'ollama', { extraBody: { reasoning_effort: 'none', api_key: 'body-secret' } }),
  ],
  activeConnectionId: 'a',
  liveCheck: { ...defaults.liveCheck, enabledOrigins: ['https://mail.example'], directOrigins: ['https://mail.example'], dictionary: ['ProofKey'], connectionId: 'a' },
} as Settings;

const options = (includeSecrets: boolean): BackupOptions => ({
  includeSecrets,
  presetDefaults: (id) => PRESET_DEFAULTS[id],
  extensionVersion: '9.9.9',
  now: new Date(Date.UTC(2026, 10, 22)),
});

const SECRETS = ['sk-or-v1-secret', 'gateway-secret', 'query-secret', 'body-secret'];

console.log('Export without secrets');
const plain = exportBackup(settings, options(false));
for (const secret of SECRETS) check(`leaves out ${secret}`, !plain.text.includes(secret));
check('counts what it left out', plain.leftOut.apiKeys === 1 && plain.leftOut.fields === 3, JSON.stringify(plain.leftOut));
check('keeps the preset header', plain.text.includes('"X-Title": "ProofKey"'));
check('keeps the preset body field', plain.text.includes('"reasoning_effort": "none"'));
check('keeps the rest (sites, dictionary)', plain.text.includes('https://mail.example') && plain.text.includes('"ProofKey"'));
check('does not carry the sync-only mark', !plain.text.includes('apiKeysLocal'));
check('does not change the settings it was given', settings.connections[0]!.apiKey === 'sk-or-v1-secret' && 'token' in settings.connections[0]!.extraQuery);
check('file name has the date', plain.fileName === 'proofkey-settings-2026-11-22.json', plain.fileName);

const pastedUrl = {
  ...settings,
  connections: [
    connection('c', 'custom', { baseUrl: 'https://gateway.example/v1?key=url-secret&team=7' }),
    connection('d', 'azure-openai', { baseUrl: 'https://r.example/openai/deployments/d?api-version=2025-01-01-preview&code=url-secret' }),
  ],
} as Settings;
const noUrlToken = exportBackup(pastedUrl, options(false));
check('leaves out a token in the query of a base URL', !noUrlToken.text.includes('url-secret') && noUrlToken.text.includes('"https://gateway.example/v1"'));
check('and counts it', noUrlToken.leftOut.fields === 3, JSON.stringify(noUrlToken.leftOut));
check('keeps the parameter the preset has, with the value pasted', noUrlToken.text.includes('deployments/d?api-version=2025-01-01-preview"'));
check('with the box ticked the base URL goes whole', exportBackup(pastedUrl, options(true)).text.includes('?key=url-secret&team=7'));

console.log('Export with secrets');
const full = exportBackup(settings, options(true));
for (const secret of SECRETS) check(`includes ${secret}`, full.text.includes(secret));
check('says it left nothing out', full.leftOut.apiKeys === 0 && full.leftOut.fields === 0);

console.log('Import');
const parsedFull = parseBackup(full.text, defaults);
check('a full file parses', 'settings' in parsedFull, 'error' in parsedFull ? parsedFull.error : '');
if ('settings' in parsedFull) {
  const want = { ...settings } as Partial<Settings>;
  delete want.apiKeysLocal;
  check('round-trips to the same settings', JSON.stringify(parsedFull.settings) === JSON.stringify(want));
  check('reports secrets present', parsedFull.secretsIncluded === true);
}
const parsedPlain = parseBackup(plain.text, defaults);
check('a plain file parses', 'settings' in parsedPlain, 'error' in parsedPlain ? parsedPlain.error : '');
if ('settings' in parsedPlain) {
  check('its keys are empty', parsedPlain.settings.connections!.every((c) => c.apiKey === ''));
  check('reports secrets absent', parsedPlain.secretsIncluded === false);
}


const envelope = JSON.parse(full.text) as Record<string, unknown>;
const refuse = (name: string, text: string) => {
  const result = parseBackup(text, defaults);
  check(`refuses ${name}`, 'error' in result && result.error.length > 0, 'error' in result ? result.error : 'accepted');
};
refuse('text that is not JSON', 'not json');
refuse('JSON that is not our file', JSON.stringify({ connections: [] }));
refuse('a newer file format', JSON.stringify({ ...envelope, formatVersion: 2 }));
refuse('settings from a newer version', JSON.stringify({ ...envelope, settings: { ...settings, schemaVersion: 2 } }));
refuse('connections that are not a list', JSON.stringify({ ...envelope, settings: { connections: 'x' } }));
refuse('a connection without an id', JSON.stringify({ ...envelope, settings: { connections: [{ baseUrl: 'x' }] } }));
refuse('two connections with one id', JSON.stringify({ ...envelope, settings: { connections: [settings.connections[0], settings.connections[0]] } }));
refuse('a list where a list of sites belongs', JSON.stringify({ ...envelope, settings: { shortcutOrigins: 'https://a' } }));
refuse('a wrong type inside live checking', JSON.stringify({ ...envelope, settings: { liveCheck: { enabledOrigins: 5 } } }));
refuse('a non-boolean capitaliseSentences', JSON.stringify({ ...envelope, settings: { liveCheck: { capitaliseSentences: 'yes' } } }));
refuse('formatVersion zero', JSON.stringify({ ...envelope, formatVersion: 0 }));
refuse('non-integer schemaVersion', JSON.stringify({ ...envelope, settings: { schemaVersion: '1' } }));
refuse('an unknown transport', JSON.stringify({ ...envelope, settings: { connections: [{ ...settings.connections[0], transport: 'bogus' }] } }));
refuse('a non-string apiKey', JSON.stringify({ ...envelope, settings: { connections: [{ ...settings.connections[0], apiKey: 123 }] } }));
refuse('a non-string shortcutOrigin entry', JSON.stringify({ ...envelope, settings: { shortcutOrigins: [42] } }));
refuse('directOrigins that is not a list', JSON.stringify({ ...envelope, settings: { liveCheck: { directOrigins: 'https://a.test' } } }));
refuse('a non-string directOrigins entry', JSON.stringify({ ...envelope, settings: { liveCheck: { directOrigins: [42] } } }));
refuse('a bad frameOrigins value', JSON.stringify({ ...envelope, settings: { frameOrigins: { 'https://a.test': 'not-a-list' } } }));
refuse('a customAction missing systemPrompt', JSON.stringify({ ...envelope, settings: { customActions: [{ id: 'c1', label: 'X', enabled: true }] } }));
// Menu and shortcut ids are `<prefix><action id>`, `…|<language>` and `…::more`
// (background/menus.ts), so an imported id must not carry either separator, take a
// built-in's id, or repeat: each of those collides with another item or breaks parsing.
const customAction = (id: string) => ({ id, label: 'Tone', systemPrompt: 'Rewrite it.', enabled: true });
const withCustom = (...ids: string[]) => JSON.stringify({ ...envelope, settings: { customActions: ids.map(customAction) } });
refuse('a custom action id holding a bar', withCustom('custom-1a2b|French'));
refuse('a custom action id holding "::"', withCustom('custom-1a2b::more'));
refuse('a custom action that takes a built-in id', withCustom('fix-grammar'));
refuse('two custom actions with one id', withCustom('custom-1a2b3c4d', 'custom-1a2b3c4d'));
{
  // The settings page makes custom ids as `custom-` plus 8 characters of a UUID (options/sections.ts).
  const made = [`custom-${crypto.randomUUID().slice(0, 8)}`, `custom-${crypto.randomUUID().slice(0, 8)}`];
  const withMade = { ...settings, customActions: made.map(customAction) } as unknown as Settings;
  const parsedMade = parseBackup(exportBackup(withMade, options(false)).text, defaults);
  check(
    'custom actions made by the settings page still import',
    'settings' in parsedMade && JSON.stringify(parsedMade.settings.customActions) === JSON.stringify(withMade.customActions),
    'error' in parsedMade ? parsedMade.error : '',
  );
}
// Values the settings page would never save; past import they reach the request builder.
const withConnection = (extra: Record<string, unknown>) =>
  JSON.stringify({ ...envelope, settings: { connections: [{ ...settings.connections[0], ...extra }] } });
const withLive = (extra: Record<string, unknown>) =>
  JSON.stringify({ ...envelope, settings: { liveCheck: { ...settings.liveCheck, ...extra } } });
refuse('a non-string authHeaderName', withConnection({ authStyle: 'header', authHeaderName: 5 }));
refuse('a non-string authQueryParam', withConnection({ authStyle: 'query', authQueryParam: ['key'] }));
refuse('a temperature that is text', withConnection({ temperature: 'hot' }));
refuse('a live-check pause under the page minimum', withLive({ debounceMs: 0 }));
refuse('a negative minimum length', withLive({ minChars: -5 }));
refuse('zero sentences per request', withLive({ maxSentencesPerRequest: 0 }));
refuse('a fractional sentences per request', withLive({ maxSentencesPerRequest: 2.5 }));
{
  const ok = parseBackup(withConnection({ authStyle: 'header', authHeaderName: 'api-key', temperature: 0.3 }), defaults);
  check('a valid header name and temperature still import', 'settings' in ok, 'error' in ok ? ok.error : '');
  // 0.1.27 and 0.1.28 saved any finite temperature, and every later export
  // writes stored values unchanged, so an out-of-range one is in real files.
  // Refusing it refused this version's own export; it is dropped instead, which
  // leaves the provider's default, as the settings page's empty field does.
  for (const temperature of [2.5, -0.1]) {
    const dropped = parseBackup(withConnection({ temperature }), defaults);
    check(`a temperature of ${temperature} imports without it`,
      'settings' in dropped && dropped.settings.connections?.[0] !== undefined && !('temperature' in dropped.settings.connections[0]),
      'error' in dropped ? dropped.error : JSON.stringify(dropped.settings.connections?.[0]?.temperature));
  }
  const hot = { ...settings, connections: [connection('t', 'openrouter', { temperature: 3 })], activeConnectionId: 't' } as Settings;
  const ownExport = parseBackup(exportBackup(hot, options(false)).text, defaults);
  check('this version\'s own export of a temperature of 3 imports, with no temperature',
    'settings' in ownExport && ownExport.settings.connections?.length === 1 && !('temperature' in ownExport.settings.connections[0]!),
    'error' in ownExport ? ownExport.error : JSON.stringify(ownExport.settings.connections));
  const edge = parseBackup(withLive({ debounceMs: 200, minChars: 0, maxSentencesPerRequest: 1 }), defaults);
  check('the page minimums themselves still import', 'settings' in edge, 'error' in edge ? edge.error : '');
}

console.log('Import edge cases');
const absent = parseBackup(
  JSON.stringify({ ...envelope, settings: { ...settings, liveCheck: { ...settings.liveCheck, connectionId: 'not-in-file' } } }),
  defaults,
);
check(
  'a live-check provider the file does not carry is dropped, not pointed at the active one',
  'settings' in absent && absent.settings.liveCheck?.connectionId === undefined,
  'error' in absent ? absent.error : JSON.stringify(absent.settings.liveCheck),
);
refuse('a live-check provider that is not an id', JSON.stringify({ ...envelope, settings: { ...settings, liveCheck: { ...settings.liveCheck, connectionId: 5 } } }));

const numerics = parseBackup(
  JSON.stringify({
    ...envelope,
    settings: {
      ...settings,
      connections: [{ ...settings.connections[0], extraHeaders: { 'X-Org': 1, 'X-Flat': true }, extraQuery: { org: 2 } }],
    },
  }),
  defaults,
);
check(
  'number and boolean header and query values import as text, as 0.1.27 accepted them',
  'settings' in numerics &&
    numerics.settings.connections![0]!.extraHeaders!['X-Org'] === '1' &&
    numerics.settings.connections![0]!.extraHeaders!['X-Flat'] === 'true' &&
    numerics.settings.connections![0]!.extraQuery!['org'] === '2',
  'error' in numerics ? numerics.error : JSON.stringify(numerics.settings.connections![0]),
);
refuse('a header value that is an object', JSON.stringify({ ...envelope, settings: { connections: [{ ...settings.connections[0], extraHeaders: { 'X-Org': { a: 1 } } }] } }));
refuse('a header value that is null', JSON.stringify({ ...envelope, settings: { connections: [{ ...settings.connections[0], extraHeaders: { 'X-Org': null } }] } }));


const protoPayload = `{"proofkey":"proofkey-settings","formatVersion":1,"settings":{"__proto__":{"polluted":true},"connections":[]}}`;
const protoParsed = parseBackup(protoPayload, defaults);
check('ignores __proto__ without polluting prototype', 'settings' in protoParsed && !('polluted' in protoParsed.settings) && !('polluted' in Object.prototype));

const extra = parseBackup(JSON.stringify({ ...envelope, settings: { connections: [], mystery: 1 } }), defaults);
check('drops fields it does not know', 'settings' in extra && !('mystery' in extra.settings));

console.log('Import keeps optional fields and 0.1.27-shaped values');
{
  const withConn = { ...settings, liveCheck: { ...defaults.liveCheck, connectionId: 'b' } } as Settings;
  const parsed = parseBackup(exportBackup(withConn, options(true)).text, defaults);
  check(
    'liveCheck.connectionId survives the round trip',
    'settings' in parsed && parsed.settings.liveCheck?.connectionId === 'b',
    JSON.stringify('settings' in parsed ? parsed.settings.liveCheck : parsed),
  );
  const legacy = JSON.parse(full.text) as { settings: { connections: Record<string, unknown>[] } };
  legacy.settings.connections[0]!.extraHeaders = { 'X-Num': 42, 'X-Flag': true };
  legacy.settings.connections[0]!.extraQuery = { n: 7 };
  const old = parseBackup(JSON.stringify(legacy), defaults);
  check('a 0.1.27 file with number/boolean header and query values is accepted', 'settings' in old, 'error' in old ? old.error : '');
  if ('settings' in old) {
    const c = old.settings.connections![0]!;
    check('and those values become text', c.extraHeaders['X-Num'] === '42' && c.extraHeaders['X-Flag'] === 'true' && c.extraQuery.n === '7', JSON.stringify([c.extraHeaders, c.extraQuery]));
  }
  legacy.settings.connections[0]!.extraHeaders = { 'X-Obj': { a: 1 } };
  refuse('an object as a header value', JSON.stringify(legacy));

  // A 0.1.28 backup has no `capitaliseSentences` key yet and must still import cleanly.
  const withoutCap = JSON.parse(full.text) as { settings: { liveCheck: Record<string, unknown> } };
  delete withoutCap.settings.liveCheck['capitaliseSentences'];
  const parsedWithoutCap = parseBackup(JSON.stringify(withoutCap), defaults);
  check(
    'a 0.1.28 file without capitaliseSentences imports cleanly',
    'settings' in parsedWithoutCap && parsedWithoutCap.settings.liveCheck?.capitaliseSentences === undefined,
    'error' in parsedWithoutCap ? parsedWithoutCap.error : JSON.stringify(parsedWithoutCap.settings.liveCheck),
  );
}

// A file without keys picks up this computer's key for the same connection id.
// Ids were shared through sync before 0.1.27, so the same id can point at
// another endpoint in the file: the key must not follow it there.
console.log('Import carries a local key only to the same endpoint');
{
  const local = [connection('x', 'openrouter', { baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-local-secret' })];
  const keyAfterImport = (file: Connection) => {
    const parsed = parseBackup(exportBackup({ ...settings, connections: [file] }, options(false)).text, defaults);
    if ('error' in parsed) return `error: ${parsed.error}`;
    const keys = carriedKeys(local, parsed.settings.connections!);
    // What normalizeSettings does with them.
    const c = parsed.settings.connections![0]!;
    return c.apiKey || keys[c.id] || '';
  };
  const moved = keyAfterImport({ ...local[0]!, apiKey: '', baseUrl: 'https://gateway.example.net/v1' });
  check('a connection repointed at another origin gets no key', moved === '', moved);
  const restyled = keyAfterImport({ ...local[0]!, apiKey: '', authStyle: 'query' as Connection['authStyle'], authQueryParam: 'key' });
  check('a connection that sends the key another way gets no key', restyled === '', restyled);
  const same = keyAfterImport({ ...local[0]!, apiKey: '', baseUrl: 'https://api.openai.com/v1/' });
  check('the same endpoint keeps the local key', same === 'sk-local-secret', same);

  // The origin is scheme, host and port: a key follows none of them changing.
  const otherPort = keyAfterImport({ ...local[0]!, apiKey: '', baseUrl: 'https://api.openai.com:8443/v1' });
  check('another port on the same host gets no key', otherPort === '', otherPort);
  const plainHttp = keyAfterImport({ ...local[0]!, apiKey: '', baseUrl: 'http://api.openai.com/v1' });
  check('http instead of https gets no key', plainHttp === '', plainHttp);
  // Only the origin is compared: another path on the same server is the same endpoint.
  const otherPath = keyAfterImport({ ...local[0]!, apiKey: '', baseUrl: 'https://api.openai.com/other/v2' });
  check('another path on the same origin keeps the local key', otherPath === 'sk-local-secret', otherPath);

  const direct = (imported: Partial<Connection>[]) => JSON.stringify(carriedKeys(local, imported));
  check('a connection the file does not carry gives no key to any other id',
    direct([{ ...local[0]!, id: 'y', apiKey: '' }]) === '{}', direct([{ ...local[0]!, id: 'y', apiKey: '' }]));
  check('a file connection with no base URL gets no key', direct([{ id: 'x', authStyle: 'bearer' }]) === '{}');
  check('a local connection with no key carries nothing',
    JSON.stringify(carriedKeys([{ ...local[0]!, apiKey: '' }], [{ ...local[0]!, apiKey: '' }])) === '{}');
  const unparsable = [connection('z', 'openrouter', { baseUrl: 'my server', apiKey: 'sk-local-text' })];
  check('a base URL that is not a URL is compared as text, trimmed',
    JSON.stringify(carriedKeys(unparsable, [{ ...unparsable[0]!, baseUrl: ' my server ', apiKey: '' }])) === '{"z":"sk-local-text"}' &&
      JSON.stringify(carriedKeys(unparsable, [{ ...unparsable[0]!, baseUrl: 'my other server', apiKey: '' }])) === '{}');
}

// Fields the request builder and the menus read, in shapes the settings page never writes.
console.log('Import refuses damaged provider and action fields');
refuse('an unknown authStyle', withConnection({ authStyle: 'cookie' }));
refuse('a label that is not text', withConnection({ label: 7 }));
refuse('maxOutputTokens of zero', withConnection({ maxOutputTokens: 0 }));
refuse('maxOutputTokens given as text', withConnection({ maxOutputTokens: '2048' }));
refuse('an unknown thinking setting', withConnection({ thinking: 'max' }));
refuse('an extraBody that is a list', withConnection({ extraBody: ['api_key', 'x'] }));
refuse('a custom action with a non-text shortcut', JSON.stringify({ ...envelope, settings: { customActions: [{ ...customAction('custom-1a2b3c4d'), shortcut: 5 }] } }));
const withOverrides = (overrides: unknown) => JSON.stringify({ ...envelope, settings: { builtInOverrides: overrides } });
refuse('a built-in override that is not a set of fields', withOverrides({ 'fix-grammar': 'off' }));
refuse('a built-in override with a non-boolean enabled', withOverrides({ 'fix-grammar': { enabled: 'no' } }));
refuse('a built-in override with a non-text prompt', withOverrides({ 'fix-grammar': { systemPrompt: ['x'] } }));
refuse('a built-in override under __proto__', `{"proofkey":"proofkey-settings","formatVersion":1,"settings":{"builtInOverrides":{"__proto__":{"enabled":true}}}}`);
{
  const valid = parseBackup(withOverrides({ 'fix-grammar': { enabled: false, label: 'Fix', shortcut: 'Alt+Shift+KeyF' } }), defaults);
  check('a valid built-in override still imports', 'settings' in valid && valid.settings.builtInOverrides?.['fix-grammar']?.enabled === false,
    'error' in valid ? valid.error : '');
  const withVarieties = { ...defaults, profile: { name: '', varieties: {} } } as unknown as Settings;
  const varieties = (value: unknown) => parseBackup(JSON.stringify({ ...envelope, settings: { profile: { varieties: value } } }), withVarieties);
  const badVariety = varieties({ en: 1 });
  check('refuses a profile variety that is not text', 'error' in badVariety, 'error' in badVariety ? badVariety.error : 'accepted');
  const goodVariety = varieties({ en: 'en-GB' });
  check('a text profile variety imports', 'settings' in goodVariety && JSON.stringify(goodVariety.settings.profile) === '{"varieties":{"en":"en-GB"}}',
    'error' in goodVariety ? goodVariety.error : JSON.stringify(goodVariety.settings.profile));
}

console.log(failures === 0 ? '\nAll backup checks passed.' : `\n${failures} backup check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
