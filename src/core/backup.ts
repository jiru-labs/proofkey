import type { Connection, Settings } from './types';

/**
 * The settings file behind Export and Import on the settings page.
 *
 * It is the user's own copy, written by their browser to their disk: nothing
 * here touches the network. What it must not do is put a secret in a file by
 * surprise. An API key gives anyone holding the file the use of that account,
 * and so can a header, query or body field the user added — gateways take
 * their token there (Cloudflare's `cf-aig-authorization`, a `key` parameter).
 * So unless the user ticks the box, the file carries no key and none of the
 * fields they added; the ones the preset itself fills in are not secret and
 * stay, so an imported Ollama connection still turns its thinking off.
 *
 * Only type imports: the Node checks run this file as it is.
 */

const MARKER = 'proofkey-settings';
export const BACKUP_FORMAT_VERSION = 1;

type Extras = Partial<Pick<Connection, 'extraHeaders' | 'extraQuery' | 'extraBody'>>;

export interface BackupOptions {
  includeSecrets: boolean;
  /** The extras a connection starts with on its preset; anything else is the user's. */
  presetDefaults: (presetId: string) => Extras | undefined;
  extensionVersion: string;
  now: Date;
}

export interface BackupFile {
  text: string;
  fileName: string;
  /** What the file does not hold, so the page can say what to type in again. */
  leftOut: { apiKeys: number; fields: number };
}

export function exportBackup(settings: Settings, options: BackupOptions): BackupFile {
  const leftOut = { apiKeys: 0, fields: 0 };
  const connections = settings.connections.map((connection) => {
    if (options.includeSecrets) return connection;
    if (connection.apiKey) leftOut.apiKeys++;
    const preset = options.presetDefaults(connection.presetId);
    const keep = <T>(values: Record<string, T>, presetValues: Record<string, T> | undefined) => {
      const kept: Record<string, T> = {};
      for (const [name, value] of Object.entries(values ?? {})) {
        if (presetValues && Object.hasOwn(presetValues, name) && JSON.stringify(presetValues[name]) === JSON.stringify(value)) {
          kept[name] = value;
        } else {
          leftOut.fields++;
        }
      }
      return kept;
    };
    // A gateway's token can also sit in the base URL's own query, which is sent
    // with every request (`buildUrl`). A parameter the preset has under the same
    // name is not secret whatever its value: Azure's `api-version`.
    const keepAddress = (baseUrl: string): string => {
      const [address = '', ...query] = baseUrl.split('?');
      const pasted = query.join('?').split('&').filter(Boolean);
      const kept = pasted.filter((param) => Object.hasOwn(preset?.extraQuery ?? {}, param.split('=')[0]!));
      leftOut.fields += pasted.length - kept.length;
      return kept.length ? `${address}?${kept.join('&')}` : address;
    };
    return {
      ...connection,
      apiKey: '',
      baseUrl: keepAddress(connection.baseUrl),
      extraHeaders: keep(connection.extraHeaders, preset?.extraHeaders),
      extraQuery: keep(connection.extraQuery, preset?.extraQuery),
      extraBody: keep(connection.extraBody, preset?.extraBody),
    };
  });

  // `apiKeysLocal` describes what sync holds, not this file.
  const { apiKeysLocal: _sync, ...rest } = settings;
  const file = {
    proofkey: MARKER,
    formatVersion: BACKUP_FORMAT_VERSION,
    extensionVersion: options.extensionVersion,
    exportedAt: options.now.toISOString(),
    secretsIncluded: options.includeSecrets,
    settings: { ...rest, connections },
  };
  return {
    text: `${JSON.stringify(file, null, 2)}\n`,
    fileName: `proofkey-settings-${options.now.toISOString().slice(0, 10)}.json`,
    leftOut,
  };
}

/**
 * The keys on this computer that an imported file without them may reuse, by
 * connection id. Ids travelled through sync before 0.1.27, so the same id can
 * point somewhere else in the file; a key only follows its id to the same
 * origin, sent the same way, or it would go to a server it was never meant for.
 */
export function carriedKeys(current: readonly Connection[], imported: readonly Partial<Connection>[]): Record<string, string> {
  const keys: Record<string, string> = {};
  for (const connection of current) {
    if (!connection.apiKey) continue;
    const target = imported.find((c) => c.id === connection.id);
    if (!target || typeof target.baseUrl !== 'string') continue;
    if (endpointOrigin(target.baseUrl) !== endpointOrigin(connection.baseUrl)) continue;
    if (target.authStyle !== connection.authStyle) continue;
    keys[connection.id] = connection.apiKey;
  }
  return keys;
}

/** Where a base URL sends requests; text that is not a URL stands for itself. */
function endpointOrigin(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  try {
    return new URL(trimmed).origin;
  } catch {
    return trimmed;
  }
}

export type ParsedBackup =
  | { settings: Partial<Settings>; secretsIncluded: boolean; extensionVersion: string }
  | { error: string };

/**
 * Reads a file Export wrote. Refuses rather than half-applies: a wrong shape
 * that got as far as storage would break the settings page and the worker
 * alike. Fields are checked against `defaults` one level down, which is as
 * deep as the load-time merge goes; unknown top-level fields are dropped.
 */
const VALID_TRANSPORTS = new Set([
  'chat_completions',
  'openai_responses',
  'anthropic_messages',
  'chrome_builtin',
  'in_browser',
]);
const VALID_AUTH_STYLES = new Set(['bearer', 'x-api-key', 'header', 'query', 'none']);

/** The shortest live-check pause the settings page accepts, in ms. */
export const MIN_LIVE_CHECK_PAUSE_MS = 200;

const STRING_ARRAY_FIELDS = new Set(['shortcutOrigins', 'fallbackConnectionIds']);
const NESTED_STRING_ARRAY_FIELDS = new Set([
  'liveCheck.enabledOrigins',
  'liveCheck.directOrigins',
  'liveCheck.blockedOrigins',
  'liveCheck.dictionary',
  'profile.neverFlag',
]);

// Optional nested fields have no entry in the defaults, so the one-level walk
// below would drop them; the ones we know are listed with their type.
const OPTIONAL_NESTED_STRINGS = new Set(['liveCheck.connectionId']);

/**
 * The ids of `BUILT_IN_ACTIONS` (core/prompts.ts), kept here so this module
 * loads on its own in the Node checks; tools/core-check.ts fails if the two
 * lists part.
 */
export const BUILT_IN_ACTION_IDS: readonly string[] = [
  'fix-grammar',
  'improve-writing',
  'make-professional',
  'make-friendly',
  'simplify',
  'summarize',
  'expand',
  'bullet-points',
  'translate',
];

export function parseBackup(text: string, defaults: Settings): ParsedBackup {
  let file: unknown;
  try {
    file = JSON.parse(text);
  } catch {
    return { error: 'This file is not a ProofKey settings file (it is not JSON).' };
  }
  if (!isObject(file) || file.proofkey !== MARKER || !isObject(file.settings)) {
    return { error: 'This file is not a ProofKey settings file.' };
  }
  if (typeof file.formatVersion !== 'number' || !Number.isInteger(file.formatVersion) || file.formatVersion < 1) {
    return { error: 'The file is damaged: formatVersion is not valid.' };
  }
  if (file.formatVersion > BACKUP_FORMAT_VERSION) {
    return { error: 'This file was written by a newer ProofKey. Update ProofKey, then import it again.' };
  }
  const raw = file.settings;
  if (raw.schemaVersion !== undefined) {
    if (typeof raw.schemaVersion !== 'number' || !Number.isInteger(raw.schemaVersion) || raw.schemaVersion < 1) {
      return { error: 'The file is damaged: schemaVersion is not valid.' };
    }
    if (raw.schemaVersion > defaults.schemaVersion) {
      return { error: 'These settings come from a newer ProofKey. Update ProofKey, then import them again.' };
    }
  }

  const settings: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const [name, value] of Object.entries(raw)) {
    if (!Object.hasOwn(defaults, name)) continue;
    const expected = (defaults as unknown as Record<string, unknown>)[name];
    const problem = shapeProblem(value, expected, name);
    if (problem) return { error: `The file is damaged: ${problem}.` };
    if (STRING_ARRAY_FIELDS.has(name) && !isStringArray(value)) {
      return { error: `The file is damaged: ${name} should hold text entries.` };
    }
    if (isObject(value) && isObject(expected) && Object.keys(expected).length > 0) {
      const cleanNested: Record<string, unknown> = {};
      for (const [inner, innerValue] of Object.entries(value)) {
        const path = `${name}.${inner}`;
        if (!Object.hasOwn(expected, inner)) {
          if (OPTIONAL_NESTED_STRINGS.has(path) && innerValue !== undefined) {
            if (typeof innerValue !== 'string') return { error: `The file is damaged: ${path} should be text.` };
            cleanNested[inner] = innerValue;
          }
          continue;
        }
        const innerProblem = shapeProblem(innerValue, expected[inner], path);
        if (innerProblem) return { error: `The file is damaged: ${innerProblem}.` };
        if (NESTED_STRING_ARRAY_FIELDS.has(path) && !isStringArray(innerValue)) {
          return { error: `The file is damaged: ${path} should hold text entries.` };
        }
        if (path === 'profile.varieties' && isObject(innerValue)) {
          if (!Object.values(innerValue).every((entry) => entry === undefined || typeof entry === 'string')) {
            return { error: 'The file is damaged: profile.varieties should hold text values.' };
          }
        }
        cleanNested[inner] = innerValue;
      }
      settings[name] = cleanNested;
      continue;
    }
    settings[name] = value;
  }

  // The settings page refuses these; a file must not get them past it.
  const liveNumbers = settings.liveCheck as Record<string, unknown> | undefined;
  if (liveNumbers) {
    const { debounceMs, minChars, maxSentencesPerRequest } = liveNumbers;
    if (typeof debounceMs === 'number' && !(debounceMs >= MIN_LIVE_CHECK_PAUSE_MS)) {
      return { error: `The file is damaged: liveCheck.debounceMs should be at least ${MIN_LIVE_CHECK_PAUSE_MS}.` };
    }
    if (typeof minChars === 'number' && !(minChars >= 0)) {
      return { error: 'The file is damaged: liveCheck.minChars should be 0 or more.' };
    }
    if (typeof maxSentencesPerRequest === 'number' && !(Number.isInteger(maxSentencesPerRequest) && maxSentencesPerRequest >= 1)) {
      return { error: 'The file is damaged: liveCheck.maxSentencesPerRequest should be a whole number of at least 1.' };
    }
  }

  if (settings.frameOrigins !== undefined) {
    const frames = settings.frameOrigins as Record<string, unknown>;
    for (const [origin, list] of Object.entries(frames)) {
      if (origin === '__proto__' || !isStringArray(list)) {
        return { error: 'The file is damaged: frameOrigins should map origins to lists of origins.' };
      }
    }
  }

  if (settings.builtInOverrides !== undefined) {
    const overrides = settings.builtInOverrides as Record<string, unknown>;
    for (const [id, entry] of Object.entries(overrides)) {
      if (id === '__proto__' || !isObject(entry)) {
        return { error: 'The file is damaged: builtInOverrides has an invalid entry.' };
      }
      if (entry.enabled !== undefined && typeof entry.enabled !== 'boolean') {
        return { error: 'The file is damaged: builtInOverrides.enabled should be a boolean.' };
      }
      for (const k of ['label', 'systemPrompt', 'shortcut']) {
        if (entry[k] !== undefined && typeof entry[k] !== 'string') {
          return { error: `The file is damaged: builtInOverrides.${k} should be a string.` };
        }
      }
    }
  }

  if (settings.customActions !== undefined) {
    const actions = settings.customActions as unknown[];
    const customIds = new Set<string>();
    for (const action of actions) {
      if (
        !isObject(action) ||
        typeof action.id !== 'string' ||
        typeof action.label !== 'string' ||
        typeof action.systemPrompt !== 'string' ||
        typeof action.enabled !== 'boolean' ||
        (action.shortcut !== undefined && typeof action.shortcut !== 'string')
      ) {
        return { error: 'The file is damaged: a custom action is missing required fields.' };
      }
      // Menu ids are `<prefix><action id>`, `…|<language>` and `…::more`
      // (background/menus.ts): an id carrying either separator, or one a
      // built-in or another custom action already has, runs the wrong action
      // or none. The settings page never makes such an id.
      if (action.id.includes('|') || action.id.includes('::')) {
        return { error: `The file is damaged: the custom action id "${action.id}" holds a character ProofKey reserves.` };
      }
      if (BUILT_IN_ACTION_IDS.includes(action.id)) {
        return { error: `The file is damaged: the custom action id "${action.id}" belongs to a built-in action.` };
      }
      if (customIds.has(action.id)) return { error: 'The file is damaged: two custom actions share one id.' };
      customIds.add(action.id);
    }
  }

  const connections = settings.connections as unknown[] | undefined;
  if (connections) {
    const ids = new Set<string>();
    for (const connection of connections) {
      if (!isObject(connection) || !['id', 'presetId', 'transport', 'baseUrl', 'model'].every((k) => typeof connection[k] === 'string')) {
        return { error: 'The file is damaged: a provider is missing its id, address or model.' };
      }
      if (!VALID_TRANSPORTS.has(connection.transport as string)) {
        return { error: `The file is damaged: a provider has an unknown transport "${connection.transport}".` };
      }
      if (connection.authStyle !== undefined && (typeof connection.authStyle !== 'string' || !VALID_AUTH_STYLES.has(connection.authStyle))) {
        return { error: 'The file is damaged: a provider has an unknown authStyle.' };
      }
      if (connection.apiKey !== undefined && typeof connection.apiKey !== 'string') {
        return { error: 'The file is damaged: a provider apiKey should be a string.' };
      }
      if (connection.label !== undefined && typeof connection.label !== 'string') {
        return { error: 'The file is damaged: a provider label should be a string.' };
      }
      for (const k of ['authHeaderName', 'authQueryParam']) {
        if (connection[k] !== undefined && typeof connection[k] !== 'string') {
          return { error: `The file is damaged: a provider ${k} should be a string.` };
        }
      }
      if (connection.temperature !== undefined) {
        if (typeof connection.temperature !== 'number' || !Number.isFinite(connection.temperature)) {
          return { error: 'The file is damaged: a provider temperature should be a number.' };
        }
        // 0.1.27 and 0.1.28 saved any finite temperature, and later exports write
        // what is stored, so refusing one outside 0–2 refused ProofKey's own
        // file. Dropped, the provider's default applies, as with the field empty.
        if (!(connection.temperature >= 0 && connection.temperature <= 2)) delete connection.temperature;
      }
      if (
        connection.maxOutputTokens !== undefined &&
        (typeof connection.maxOutputTokens !== 'number' || !Number.isFinite(connection.maxOutputTokens) || connection.maxOutputTokens <= 0)
      ) {
        return { error: 'The file is damaged: a provider maxOutputTokens should be a positive number.' };
      }
      if (connection.thinking !== undefined && connection.thinking !== 'off' && connection.thinking !== 'default') {
        return { error: 'The file is damaged: a provider thinking setting is invalid.' };
      }
      if (ids.has(connection.id as string)) return { error: 'The file is damaged: two providers share one id.' };
      ids.add(connection.id as string);
      for (const k of ['extraHeaders', 'extraQuery']) {
        if (connection[k] !== undefined) {
          const bag = connection[k];
          // 0.1.27 wrote whatever the user typed, so numbers and booleans exist in old files.
          if (!isObject(bag) || !Object.values(bag).every((v) => ['string', 'number', 'boolean'].includes(typeof v))) {
            return { error: `The file is damaged: a provider's ${k} should hold text values.` };
          }
          connection[k] = Object.fromEntries(Object.entries(bag).map(([name, v]) => [name, String(v)]));
        }
      }
      if (connection.extraBody !== undefined && !isObject(connection.extraBody)) {
        return { error: "The file is damaged: a provider's extraBody is not a set of fields." };
      }
    }
    // A live-check provider the file does not carry would fall back to whatever is
    // active on import, which is not what the user picked: drop it instead.
    const live = settings.liveCheck as Record<string, unknown> | undefined;
    if (live && typeof live.connectionId === 'string' && !ids.has(live.connectionId)) delete live.connectionId;
  }

  return {
    settings: { ...settings } as Partial<Settings>,
    secretsIncluded: file.secretsIncluded === true,
    extensionVersion: typeof file.extensionVersion === 'string' ? file.extensionVersion : '',
  };
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function shapeProblem(value: unknown, expected: unknown, name: string): string | null {
  if (expected === undefined) return null;
  if (Array.isArray(expected)) return Array.isArray(value) ? null : `${name} should be a list`;
  if (isObject(expected)) return isObject(value) ? null : `${name} should be a set of fields`;
  return typeof value === typeof expected ? null : `${name} should be a ${typeof expected}`;
}
