import { originPattern } from '../core/providers';
import { builtinProblem, type BuiltinAvailability } from '../core/providers/chromeBuiltin';
import type { InBrowserState } from '../core/providers/inBrowserModel';
import { describeShortcut } from '../core/shortcuts';
import type { Connection, Settings } from '../core/types';
import { setFieldError } from './dom';

export const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.userAgent);
export const BASE_TITLE = typeof document !== 'undefined' ? document.title : '';
export const UNSAVED_NOTICE = 'Unsaved changes — click Save to keep them.';
export const DEFAULT_ACTION_COMMAND = 'run-default-action';
export const BUILTIN_POLL_MS = 5_000;
export const BUILTIN_STALL_MS = 120_000;

export interface OptionsStore {
  settings: Settings;
  savedSnapshot: string;
  /** True when settings were just imported from a backup file and not yet saved. */
  importedPending: boolean;
  /** True while `save()` is in flight, preventing duplicate saves or storage reload races. */
  saving: boolean;
  footerStatus: HTMLElement | null;
  unsavedNoticeShown: boolean;
  expandedConnectionId: string | null;
  openAdvancedIds: Set<string>;
  openActionIds: Set<string>;
  liveTimingOpen: boolean;
  firstChoiceAccountOpen: boolean;
  builtinState: BuiltinAvailability | null;
  builtinDownload: { fraction: number; movedAt: number } | null;
  builtinDownloadPoll: ReturnType<typeof setInterval> | undefined;
  builtinBgPoll: ReturnType<typeof setTimeout> | undefined;
  builtinDownloadError: string | null;
  localFinder: { searching: boolean; lines: string[]; kind: 'ok' | 'error' | 'info' } | null;
  inBrowserState: InBrowserState | null;
  inBrowserPoll: ReturnType<typeof setTimeout> | undefined;
  backupIncludeSecrets: boolean;
  backupNotice: { text: string; kind: 'ok' | 'error' | 'warn' } | null;
  shortcutNotice: { actionId: string; text: string; kind: 'ok' | 'error' } | null;
  /** CSS selector to restore focus to after a re-render. */
  pendingFocusSelector: string | null;
  /**
   * Fields whose text is not a usable value yet, by `data-draft` key. The text
   * is kept here because it is not in `settings`: a render would otherwise put
   * the old value back, and Save would store the old value without a word.
   */
  invalidDrafts: Map<string, InvalidDraft>;
  layoutMap: Map<string, string> | null;
  commandChords: { name: string; chord: string; label: string }[];
  cancelRecording: (() => void) | null;
  render: () => void;
  /**
   * A render nobody clicked for (a poll, another tab's write, the window
   * regaining focus): waits while the user is typing in a field, so the field,
   * its caret and its undo history are not swapped out from under them.
   */
  renderWhenIdle: () => void;
  refreshUnsaved: () => void;
}

export interface InvalidDraft {
  raw: string;
  /** The field's label, for the Save refusal. */
  label: string;
  /** Opens whatever holds the field (its provider card, an Advanced section). */
  reveal: () => void;
}

export const store: OptionsStore = {
  settings: undefined as unknown as Settings,
  savedSnapshot: '',
  importedPending: false,
  saving: false,
  footerStatus: null,
  unsavedNoticeShown: false,
  expandedConnectionId: null,
  openAdvancedIds: new Set<string>(),
  openActionIds: new Set<string>(),
  liveTimingOpen: false,
  firstChoiceAccountOpen: false,
  builtinState: null,
  builtinDownload: null,
  builtinDownloadPoll: undefined,
  builtinBgPoll: undefined,
  builtinDownloadError: null,
  localFinder: null,
  inBrowserState: null,
  inBrowserPoll: undefined,
  backupIncludeSecrets: false,
  backupNotice: null,
  shortcutNotice: null,
  pendingFocusSelector: null,
  invalidDrafts: new Map<string, InvalidDraft>(),
  layoutMap: null,
  commandChords: [],
  cancelRecording: null,
  render: () => {},
  renderWhenIdle: () => {},
  refreshUnsaved: () => {},
};

export function isDirty(): boolean {
  return store.invalidDrafts.size > 0 || JSON.stringify(store.settings) !== store.savedSnapshot;
}

/** The selector of the field a draft key belongs to. */
export function draftSelector(key: string): string {
  return `[data-draft="${CSS.escape(key)}"]`;
}

export function shortcutLabel(chord: string): string {
  return describeShortcut(chord, { mac: IS_MAC, layout: store.layoutMap });
}

export function openShortcutSettings(): void {
  void chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
}

export function builtinCardProblem(connection: Connection): string | null {
  if (connection.transport !== 'chrome_builtin' || !store.builtinState) return null;
  return builtinProblem(store.builtinDownload ? 'downloading' : store.builtinState);
}

/**
 * Host access is requested here, from a click, rather than declared in the
 * manifest — so the extension only ever holds permission for endpoints the user
 * actually configured.
 */
export async function ensureOriginPermission(connection: Connection): Promise<boolean> {
  if (connection.transport === 'chrome_builtin' || connection.transport === 'in_browser') return true;
  const pattern = originPattern(connection);
  if (!pattern) return false;
  return chrome.permissions.request({ origins: [pattern] });
}

/**
 * Wires a field whose text may not be a usable value yet. `check` returns the
 * error for the text, or '' when it is fine, and only then is it `apply`ed. A
 * text that is not fine is kept in `store.invalidDrafts` and put back by the
 * next render. Returns the sync, for code that sets the field's value itself.
 */
export function bindDraft(
  control: HTMLInputElement | HTMLTextAreaElement,
  error: HTMLElement,
  draft: { key: string; label: string; reveal: () => void; check: (raw: string) => string },
  apply: (raw: string) => void,
): (raw: string) => void {
  control.dataset.draft = draft.key;
  const sync = (raw: string): void => {
    const message = draft.check(raw);
    setFieldError(control, error, message);
    if (message) {
      store.invalidDrafts.set(draft.key, { raw, label: draft.label, reveal: draft.reveal });
    } else {
      store.invalidDrafts.delete(draft.key);
      apply(raw);
    }
  };
  control.addEventListener('input', () => sync(control.value));
  const pending = store.invalidDrafts.get(draft.key);
  if (pending) {
    control.value = pending.raw;
    setFieldError(control, error, draft.check(pending.raw));
  }
  return sync;
}

/** Forgets the drafts of fields that are gone, such as those of a removed provider. */
export function dropDrafts(prefix: string): void {
  for (const key of [...store.invalidDrafts.keys()]) {
    if (key.startsWith(prefix)) store.invalidDrafts.delete(key);
  }
}
