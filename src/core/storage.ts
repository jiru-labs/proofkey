import { getPreset, liveModel, normalizeBaseUrl, PRESETS } from './presets';
import { ACTIONS_ON_BUILTIN_MODEL } from './providers/chromeBuiltin';
import { ACTIONS_ON_IN_BROWSER_MODEL } from './providers/inBrowserModel';
import { BUILT_IN_ACTIONS, DEFAULT_ACTION_ID, emptyProfile } from './prompts';
import { chordProblem, parseChord, type ShortcutBinding } from './shortcuts';
import type { Connection, PresetId, Settings, WritingAction } from './types';

export const SCHEMA_VERSION = 1;

/** Storage keys. Split so one oversized item cannot break the rest. */
const KEY_SETTINGS = 'proofkey:settings';

export function newConnectionId(): string {
  return crypto.randomUUID();
}

/** Builds a connection pre-filled from a preset. */
export function connectionFromPreset(presetId: PresetId, label?: string): Connection {
  const preset = getPreset(presetId);
  return {
    id: newConnectionId(),
    label: label ?? preset.label,
    presetId,
    transport: preset.transport,
    baseUrl: preset.baseUrl,
    apiKey: '',
    model: preset.defaultModel,
    authStyle: preset.authStyle,
    ...(preset.authHeaderName ? { authHeaderName: preset.authHeaderName } : {}),
    ...(preset.authQueryParam ? { authQueryParam: preset.authQueryParam } : {}),
    extraHeaders: { ...(preset.extraHeaders ?? {}) },
    extraBody: { ...(preset.extraBody ?? {}) },
    extraQuery: { ...(preset.extraQuery ?? {}) },
    maxOutputTokens: 2048,
    thinking: 'off',
  };
}

export function defaultSettings(): Settings {
  // Chrome's on-device model, so a fresh install can check text before anyone
  // has signed up for anything. Where the browser has no model, the first
  // request says so and points at settings.
  const first = connectionFromPreset('chrome-builtin');
  return {
    schemaVersion: SCHEMA_VERSION,
    connections: [first],
    activeConnectionId: first.id,
    fallbackConnectionIds: [],
    customActions: [],
    builtInOverrides: {},
    defaultActionId: DEFAULT_ACTION_ID,
    profile: emptyProfile(),
    liveCheck: {
      enabledOrigins: [],
      directOrigins: [],
      blockedOrigins: [],
      debounceMs: 1000,
      minChars: 12,
      maxSentencesPerRequest: 8,
      dictionary: [],
      autoCorrect: false,
      capitaliseSentences: true,
    },
    shortcutOrigins: [],
    frameOrigins: {},
  };
}

/**
 * Settings as the rest of the extension sees them: what this computer holds,
 * with each connection's API key filled in from its own record.
 *
 * Since 0.1.27 settings live in `chrome.storage.local` and no longer sync.
 * The first read after the update copies them from `chrome.storage.sync`,
 * where every earlier version kept them (`migrateSettingsToLocal`).
 */
export async function loadSettings(): Promise<Settings> {
  const raw = await migrateSettingsToLocal();
  if (!raw) return defaultSettings();
  return normalizeSettings(raw, await localApiKeys());
}

/**
 * Stored or imported settings made whole: defaults for anything an older
 * version did not write, migrated connections, and each empty key filled from
 * `keys` (by connection id). Import goes through here too, so a file from an
 * older version reads the same as that version's storage would.
 */
export function normalizeSettings(raw: Partial<Settings>, keys: Record<string, string>): Settings {
  // Shallow merge against defaults so a settings object written by an older
  // version keeps working after new fields are added.
  const defaults = defaultSettings();
  const hasConnections = Array.isArray(raw.connections) && raw.connections.length > 0;
  const connections = hasConnections
    ? raw.connections!.map((connection) => ({
        ...migrateConnection(connection),
        apiKey: connection.apiKey || keys[connection.id] || '',
      }))
    : defaults.connections;
  const activeId = hasConnections && raw.activeConnectionId && connections.some((c) => c.id === raw.activeConnectionId)
    ? raw.activeConnectionId
    : connections[0]!.id;
  const liveCheck = {
    ...defaults.liveCheck,
    ...(raw.liveCheck ?? {}),
    capitaliseSentences: raw.liveCheck?.capitaliseSentences !== false,
  };
  liveCheck.directOrigins = Array.isArray(raw.liveCheck?.directOrigins)
    ? [...raw.liveCheck.directOrigins]
    : derivedDirectOrigins(liveCheck.enabledOrigins, raw.frameOrigins);
  return {
    ...defaults,
    ...raw,
    profile: { ...defaults.profile, ...(raw.profile ?? {}) },
    liveCheck,
    connections,
    activeConnectionId: activeId,
  };
}

/**
 * `liveCheck.directOrigins` for settings written before it existed: every
 * enabled site that no page lists among its frames. A frame origin the user
 * had also switched on as a site of its own cannot be told apart from one that
 * only follows its page, and reads as the latter; the next time they switch it
 * on from its own tab, it is recorded.
 */
function derivedDirectOrigins(
  enabledOrigins: readonly string[] | undefined,
  frameOrigins: Partial<Settings>['frameOrigins'],
): string[] {
  const framed = new Set(Object.values(frameOrigins ?? {}).flatMap((list) => (Array.isArray(list) ? list : [])));
  return (Array.isArray(enabledOrigins) ? enabledOrigins : []).filter((origin) => !framed.has(origin));
}

/**
 * Fills in per-connection fields added after this object was written. The merge
 * in `loadSettings` is shallow and only reaches the top level, so this is where
 * a connection stored by an older version picks up a new field's default.
 *
 * `thinking` defaults to `off` for connections that predate it, which changes
 * what they send. That is intended: it is the setting they would have wanted,
 * and anyone who deliberately set `reasoning_effort` by hand keeps it, because
 * `extraBody` is merged after this and wins.
 *
 * A model the provider has shut down moves to its replacement (`liveModel`):
 * Groq's preset default stopped answering on 2026-08-16.
 */
function migrateConnection(stored: Connection): Connection {
  const partial = stored as Partial<Connection>;
  const preset = getPreset(stored.presetId);
  const { temperature, ...rest } = stored;
  const validTemperature =
    typeof temperature === 'number' && Number.isFinite(temperature) && temperature >= 0 && temperature <= 2;
  return {
    ...rest,
    ...(validTemperature ? { temperature } : {}),
    label: partial.label ?? preset.label,
    apiKey: partial.apiKey ?? '',
    authStyle: partial.authStyle ?? preset.authStyle,
    extraHeaders: partial.extraHeaders ? { ...partial.extraHeaders } : {},
    extraQuery: partial.extraQuery ? { ...partial.extraQuery } : {},
    extraBody: partial.extraBody ? { ...partial.extraBody } : {},
    maxOutputTokens:
      typeof partial.maxOutputTokens === 'number' && Number.isFinite(partial.maxOutputTokens) && partial.maxOutputTokens > 0
        ? partial.maxOutputTokens
        : 2048,
    // Pasted with a stray space, it was sent with it and refused as unknown.
    model: liveModel(stored).trim(),
    thinking: partial.thinking ?? 'off',
  };
}

/**
 * Saves settings on this computer: the keys to their own record, the rest
 * with the keys emptied. Kept apart so a copy of the settings — an export, a
 * test fixture, a bug report — never carries a key by accident. The caller's
 * object keeps its keys.
 *
 * Both records in one write. Keys went first in a write of their own, and a
 * save cut between the two (the settings tab closed, a write that failed) left
 * the old settings with the new keys, or with none.
 */
export async function saveSettings(settings: Settings): Promise<void> {
  const keys: Record<string, string> = {};
  for (const connection of settings.connections) {
    if (connection.apiKey) keys[connection.id] = connection.apiKey;
  }
  await chrome.storage.local.set({ [KEY_API_KEYS]: keys, [KEY_SETTINGS]: withoutApiKeys(settings) });
  if (Object.keys(keys).length === 0) await chrome.storage.local.remove(KEY_API_KEYS);
}

/** API keys by connection id, in `chrome.storage.local`, which never syncs. */
const KEY_API_KEYS = 'proofkey:apiKeys';

async function localApiKeys(): Promise<Record<string, string>> {
  return ((await chrome.storage.local.get(KEY_API_KEYS))[KEY_API_KEYS] ?? {}) as Record<string, string>;
}

async function writeLocalApiKeys(stored: Record<string, string>, keys: Record<string, string>): Promise<void> {
  if (JSON.stringify(stored) === JSON.stringify(keys)) return;
  if (Object.keys(keys).length > 0) await chrome.storage.local.set({ [KEY_API_KEYS]: keys });
  else await chrome.storage.local.remove(KEY_API_KEYS);
}

function withoutApiKeys<T extends Partial<Settings>>(settings: T): T {
  return {
    ...settings,
    apiKeysLocal: true,
    connections: settings.connections?.map((connection) => ({ ...connection, apiKey: '' })),
  };
}

/** Where settings live; exported so listeners can tell a settings change from the rest. */
export const SETTINGS_STORAGE_KEY = KEY_SETTINGS;

/**
 * Moves settings from `chrome.storage.sync`, where every version up to 0.1.26
 * kept them, to `chrome.storage.local`, once. Returns what local holds after.
 *
 * Sync is copied, not cleared: a computer that has not updated yet still reads
 * it. The removal would travel there, and 0.1.19 to 0.1.26 answer an empty sync
 * by going back to the defaults and deleting that computer's API keys (their
 * `mirrorApiKeys`). Clearing it waits until such computers are unlikely.
 *
 * Keys come along. Since 0.1.19 sync holds none and each computer already has
 * its own record, which is kept. A copy written by 0.1.18 or older still holds
 * them; they move to the record, as `mirrorApiKeys` did, and sync is rewritten
 * without them so they stop travelling.
 */
let migratingToLocal: Promise<Partial<Settings> | undefined> | null = null;

export function migrateSettingsToLocal(): Promise<Partial<Settings> | undefined> {
  migratingToLocal ??= runMigrateSettingsToLocal().finally(() => {
    migratingToLocal = null;
  });
  return migratingToLocal;
}

async function runMigrateSettingsToLocal(): Promise<Partial<Settings> | undefined> {
  const readLocal = async () => (await chrome.storage.local.get(KEY_SETTINGS))[KEY_SETTINGS] as Partial<Settings> | undefined;
  const local = await readLocal();
  if (local) return local;
  const raw = (await chrome.storage.sync.get(KEY_SETTINGS))[KEY_SETTINGS] as Partial<Settings> | undefined;
  if (!raw) return undefined;

  const stored = await localApiKeys();
  const keys: Record<string, string> = {};
  for (const connection of raw.connections ?? []) {
    // Without the mark, an empty key in sync is one the user cleared.
    const key = connection.apiKey || (raw.apiKeysLocal ? stored[connection.id] : undefined);
    if (key) keys[connection.id] = key;
  }
  // Another context may have finished the move, or the user saved, meanwhile.
  const now = await readLocal();
  if (now) return now;
  await writeLocalApiKeys(stored, keys);
  await chrome.storage.local.set({ [KEY_SETTINGS]: withoutApiKeys(raw) });
  if (raw.connections?.some((connection) => connection.apiKey)) {
    await chrome.storage.sync.set({ [KEY_SETTINGS]: withoutApiKeys(raw) });
  }
  return withoutApiKeys(raw);
}

/**
 * The settings a page that has been open a while should save.
 *
 * The worker writes some of them too — the sites live checking and the
 * shortcuts run on, the frames allowed from a page, the dictionary, automatic
 * spelling correction toggled from a news toast, and a retired model switched
 * to its replacement — whenever the user acts on a page. Settings opened before
 * that held the old copies, and Save wrote them back whole: switching live
 * checking on in a tab, then saving a provider change in settings, switched it
 * off again (seen in Brave, 2026-10-04). So those fields are three-way merged
 * against storage as it is now, keeping concurrent worker updates wherever this
 * page did not edit them.
 *
 * In place: the page's inputs hold references to these objects, and a copy
 * would leave every later edit writing to the one that is no longer saved.
 */
export function mergeOnSave(
  edited: Settings,
  loaded: Settings,
  stored: Settings,
  options: { preserveFrameOrigins?: boolean } = {},
): void {
  const merge = (now: string[], before: string[], mine: string[]): string[] => {
    const removed = new Set(before.filter((item) => !mine.includes(item)));
    const added = mine.filter((item) => !before.includes(item));
    return [...new Set([...now.filter((item) => !removed.has(item)), ...added])];
  };
  const { liveCheck } = edited;
  edited.shortcutOrigins = merge(stored.shortcutOrigins, loaded.shortcutOrigins, edited.shortcutOrigins);
  if (!options.preserveFrameOrigins) edited.frameOrigins = stored.frameOrigins;
  // A site typed into the list here is one the user switched on themselves; a
  // site taken out of it is not any more. An imported file brings its own
  // record, which a diff against the settings it replaces would misread.
  let mineDirect = liveCheck.directOrigins ?? [];
  if (!options.preserveFrameOrigins) {
    const added = liveCheck.enabledOrigins.filter((origin) => !loaded.liveCheck.enabledOrigins.includes(origin));
    const kept = mineDirect.filter((origin) => liveCheck.enabledOrigins.includes(origin));
    mineDirect = [...new Set([...kept, ...added])];
  }
  liveCheck.enabledOrigins = merge(stored.liveCheck.enabledOrigins, loaded.liveCheck.enabledOrigins, liveCheck.enabledOrigins);
  liveCheck.directOrigins = merge(stored.liveCheck.directOrigins ?? [], loaded.liveCheck.directOrigins ?? [], mineDirect)
    .filter((origin) => liveCheck.enabledOrigins.includes(origin));
  liveCheck.blockedOrigins = merge(stored.liveCheck.blockedOrigins, loaded.liveCheck.blockedOrigins, liveCheck.blockedOrigins);
  liveCheck.dictionary = merge(stored.liveCheck.dictionary, loaded.liveCheck.dictionary, liveCheck.dictionary);
  if (liveCheck.autoCorrect === loaded.liveCheck.autoCorrect) {
    liveCheck.autoCorrect = stored.liveCheck.autoCorrect;
  }
  if (liveCheck.capitaliseSentences === loaded.liveCheck.capitaliseSentences) {
    liveCheck.capitaliseSentences = stored.liveCheck.capitaliseSentences;
  }
  // Until a first Save, every page and the worker make up their own default
  // provider, each with a new id. When the worker stored its own meanwhile (live
  // checking switched on from the toolbar), it is this page's default under
  // another id, not a provider added in another tab.
  if (onlyFreshDefault(loaded) && onlyFreshDefault(stored)) {
    const { id } = loaded.connections[0]!;
    stored = { ...stored, connections: [{ ...stored.connections[0]!, id }], activeConnectionId: id };
  }
  if (!options.preserveFrameOrigins) {
    const loadedById = new Map(loaded.connections.map((c) => [c.id, c]));
    const storedById = new Map(stored.connections.map((c) => [c.id, c]));
    const kept: Connection[] = [];
    for (const conn of edited.connections) {
      const before = loadedById.get(conn.id);
      const now = storedById.get(conn.id);
      const untouched = before !== undefined && sameCanonical(conn, before);
      if (before && !now && untouched) continue;
      if (before && now) {
        if (untouched && !sameCanonical(now, before)) {
          for (const key of Object.keys(conn) as (keyof Connection)[]) {
            if (!(key in now)) delete conn[key];
          }
          Object.assign(conn, structuredClone(now));
        } else if (conn.model === before.model && now.model !== before.model && sameEndpoint(conn, before)) {
          conn.model = now.model;
        }
      }
      kept.push(conn);
    }
    const editedIds = new Set(kept.map((c) => c.id));
    for (const conn of stored.connections) {
      if (!loadedById.has(conn.id) && !editedIds.has(conn.id)) {
        kept.push(structuredClone(conn));
      }
    }
    edited.connections = kept;
    const finalIds = new Set(edited.connections.map((c) => c.id));
    edited.fallbackConnectionIds = merge(
      stored.fallbackConnectionIds,
      loaded.fallbackConnectionIds,
      edited.fallbackConnectionIds,
    ).filter((id) => finalIds.has(id));
  }
  // The toolbar popup switches the active connection; a Settings tab opened before that must not switch it back.
  if (
    edited.activeConnectionId === loaded.activeConnectionId &&
    edited.connections.some((c) => c.id === stored.activeConnectionId)
  ) {
    edited.activeConnectionId = stored.activeConnectionId;
  }
  // Last, once the choice stored elsewhere has had its say.
  if (
    !options.preserveFrameOrigins && edited.connections.length > 0 &&
    !edited.connections.some((c) => c.id === edited.activeConnectionId)
  ) {
    edited.activeConnectionId = edited.connections[0]!.id;
  }
}

/** A model belongs to the server it was picked on; the same connection pointed elsewhere is another one. */
function sameEndpoint(a: Connection, b: Connection): boolean {
  return normalizeBaseUrl(a.baseUrl) === normalizeBaseUrl(b.baseUrl);
}

/**
 * Stores the model a request ended up on when its provider no longer served
 * the stored one. Not on a connection given another model, or pointed at
 * another server, while the request was out: that edit wins.
 */
export function adoptMovedModel(settings: Settings, from: string, moved: Connection): boolean {
  const stored = settings.connections.find((connection) => connection.id === moved.id);
  if (!stored || stored.model.trim() !== from || !sameEndpoint(stored, moved)) return false;
  stored.model = moved.model;
  return true;
}

/** Whether these are still the providers of a fresh install, with nothing set up in them. */
function onlyFreshDefault(settings: Settings): boolean {
  const [only, ...rest] = settings.connections;
  return !!only && rest.length === 0 && sameCanonical({ ...only, id: '' }, { ...connectionFromPreset('chrome-builtin'), id: '' });
}

/** Runs `run` while holding the settings lock; resolves to what it returns. */
export type SettingsLock = <T>(run: () => Promise<T>) => Promise<T>;

/** The Web Lock every settings read-modify-write holds. */
const SETTINGS_LOCK = 'proofkey:settings';

/**
 * The settings page and the service worker each load, change and save the
 * whole settings object, with awaits between. Interleaved, the worker could
 * load, the page save a new provider and its key, and the worker then save its
 * older copy over them, deleting the key. Both share the extension's origin,
 * and so its Web Locks: one name held around each load-to-save keeps them in
 * turn. Without `navigator.locks` (Node, an old context) the work runs as
 * before, unlocked.
 */
export function withSettingsLock<T>(run: () => Promise<T>, lock?: SettingsLock): Promise<T> {
  if (lock) return lock(run);
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  return locks?.request ? locks.request(SETTINGS_LOCK, run) : run();
}

/** The worker's load, change and save, under the settings lock. */
export function updateStoredSettings<T>(
  mutate: (settings: Settings) => T | Promise<T>,
  shouldSave: (result: T) => boolean = () => true,
  lock?: SettingsLock,
): Promise<T> {
  return withSettingsLock(async () => {
    const settings = await loadSettings();
    const result = await mutate(settings);
    if (shouldSave(result)) await saveSettings(settings);
    return result;
  }, lock);
}

/** The settings page's Save: merged against storage as it is now (`mergeOnSave`), under the settings lock. */
export function saveMergedSettings(
  edited: Settings,
  loaded: Settings,
  options: { preserveFrameOrigins?: boolean } = {},
  lock?: SettingsLock,
): Promise<void> {
  return withSettingsLock(async () => {
    const raw = await migrateSettingsToLocal();
    // On a first install nothing is stored yet: calling `loadSettings()` would
    // fabricate a fresh default connection with a new random UUID, which
    // `mergeOnSave` would treat as a provider added concurrently in another tab.
    if (raw) mergeOnSave(edited, loaded, normalizeSettings(raw, await localApiKeys()), options);
    await saveSettings(edited);
  }, lock);
}

export function activeConnection(settings: Settings): Connection | undefined {
  return (
    settings.connections.find((c) => c.id === settings.activeConnectionId) ??
    settings.connections[0]
  );
}

/** The active connection followed by any configured fallbacks, in order. */
export function connectionChain(settings: Settings): Connection[] {
  const byId = new Map(settings.connections.map((c) => [c.id, c]));
  const chain: Connection[] = [];
  const seen = new Set<string>();
  const active = activeConnection(settings);
  if (active) {
    chain.push(active);
    seen.add(active.id);
  }
  for (const id of settings.fallbackConnectionIds) {
    if (seen.has(id)) continue;
    const connection = byId.get(id);
    if (connection) {
      chain.push(connection);
      seen.add(id);
    }
  }
  return chain;
}

/** Built-ins with user overrides applied, followed by the user's own actions. */
export function resolveActions(settings: Settings): WritingAction[] {
  const builtIns = BUILT_IN_ACTIONS.map((action) => {
    const override = settings.builtInOverrides[action.id];
    return override ? { ...action, ...override } : action;
  });
  const custom = settings.customActions.map<WritingAction>((action) => ({
    ...action,
    builtIn: false,
  }));
  return [...builtIns, ...custom];
}

/**
 * What the menu, the card and the shortcuts offer right now: enabled actions,
 * narrowed to the ones measured to work when Chrome's built-in model is the
 * active connection. Actions the user wrote are always offered — which prompt
 * suits which model is their call.
 */
export function offeredActions(settings: Settings): WritingAction[] {
  return resolveActions(settings).filter(
    (action) => action.enabled && runsOnActiveConnection(settings, action),
  );
}

/**
 * Whether the active connection may run this action at all, enabled or not. A
 * disabled action can still arrive — it may be the default action behind
 * `Ctrl+Shift+K` — so the worker asks this, not `offeredActions`.
 */
export function runsOnActiveConnection(settings: Settings, action: WritingAction): boolean {
  const transport = activeConnection(settings)?.transport;
  const offered =
    transport === 'chrome_builtin'
      ? ACTIONS_ON_BUILTIN_MODEL
      : transport === 'in_browser'
        ? ACTIONS_ON_IN_BROWSER_MODEL
        : null;
  if (!offered || !action.builtIn) return true;
  // On the built-in model Translate is Chrome's translator, which ignores the
  // prompt: an edited Translate prompt would be silently dropped, so it stays
  // off there like the other actions it does not serve.
  if (transport === 'chrome_builtin' && action.id === 'translate') return usesShippedPrompt(action);
  return offered.has(action.id);
}

/** Whether a built-in action still carries the prompt ProofKey ships for it. */
export function usesShippedPrompt(action: WritingAction): boolean {
  return BUILT_IN_ACTIONS.find((a) => a.id === action.id)?.systemPrompt === action.systemPrompt;
}

export function findAction(settings: Settings, actionId: string): WritingAction | undefined {
  return resolveActions(settings).find((action) => action.id === actionId);
}

/**
 * Bindings the content script should listen for: enabled actions with a chord
 * that still parses.
 *
 * A chord kept by a disabled action is not a binding — the action is not in the
 * menu either — but it is still stored, so switching the action back on
 * restores the key the user chose rather than silently losing it.
 */
export function shortcutBindings(settings: Settings): ShortcutBinding[] {
  const bindings: ShortcutBinding[] = [];
  const claimed = new Set<string>();

  for (const action of offeredActions(settings)) {
    if (!action.shortcut) continue;
    const chord = parseChord(action.shortcut);
    if (!chord || chordProblem(chord) !== null) continue;
    // First one wins, matching the order the options page lists conflicts in.
    if (claimed.has(action.shortcut)) continue;
    claimed.add(action.shortcut);
    bindings.push({ actionId: action.id, chord: action.shortcut });
  }

  return bindings;
}

/**
 * Actions sharing a chord, keyed by chord. Only the first of each group would
 * ever fire, so the options page has to say so rather than let the later ones
 * look bound.
 */
export function shortcutConflicts(settings: Settings): Map<string, string[]> {
  const byChord = new Map<string, string[]>();

  for (const action of resolveActions(settings)) {
    if (!action.enabled || !action.shortcut) continue;
    const existing = byChord.get(action.shortcut);
    if (existing) existing.push(action.id);
    else byChord.set(action.shortcut, [action.id]);
  }

  for (const [chord, ids] of byChord) {
    if (ids.length < 2) byChord.delete(chord);
  }
  return byChord;
}

/** Writes or clears one action's chord, in whichever of the two places it lives. */
export function setActionShortcut(settings: Settings, id: string, chord: string | null): void {
  const custom = settings.customActions.find((action) => action.id === id);
  if (custom) {
    if (chord) custom.shortcut = chord;
    else delete custom.shortcut;
    return;
  }

  const override = { ...settings.builtInOverrides[id] };
  if (chord) override.shortcut = chord;
  else delete override.shortcut;

  // An override holding nothing is not the same as no override, but it should
  // be, and the empty objects would only clutter an exported settings file.
  if (Object.keys(override).length > 0) settings.builtInOverrides[id] = override;
  else delete settings.builtInOverrides[id];
}

/** Whether a built-in action's prompt is overridden (even when cleared to empty). */
export function isBuiltInPromptOverridden(settings: Settings, id: string): boolean {
  return settings.builtInOverrides[id]?.systemPrompt !== undefined;
}

/** Removes a built-in prompt override and drops the entry if nothing else is overridden. */
export function clearBuiltInPromptOverride(settings: Settings, id: string): void {
  const existing = settings.builtInOverrides[id];
  if (!existing) return;
  const override = { ...existing };
  delete override.systemPrompt;
  if (Object.keys(override).length > 0) settings.builtInOverrides[id] = override;
  else delete settings.builtInOverrides[id];
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) out[key] = canonicalValue(entry);
    }
    return out;
  }
  return value;
}

function sameCanonical(a: unknown, b: unknown): boolean {
  return JSON.stringify(canonicalValue(a)) === JSON.stringify(canonicalValue(b));
}

/** Compares two Settings snapshots canonically, ignoring `apiKeysLocal`. */
export function sameSettingsSnapshot(a: Settings, b: Settings): boolean {
  const { apiKeysLocal: _a, ...restA } = a;
  const { apiKeysLocal: _b, ...restB } = b;
  return sameCanonical(restA, restB);
}

/** Preset rows split into the two option-page groups. */
export function groupedPresets() {
  return {
    primary: PRESETS.filter((preset) => preset.group === 'primary'),
    more: PRESETS.filter((preset) => preset.group === 'more'),
  };
}
