/**
 * Message contract between the service worker and content scripts.
 *
 * The split is deliberate: the content script owns everything that touches the
 * page (which field is focused, what is selected, how to write text back), and
 * the service worker owns everything that touches the network. Neither reaches
 * into the other's half.
 */

import type { ShortcutBinding } from './shortcuts';
import type { PresetId, Transport } from './types';
import type { LiveErrorRecord, UsageEntry } from './usage';

/** Content script → service worker. */
export type ContentRequest =
  /**
   * `targetLanguage` is set only by a pick from the Translate submenu; without
   * it the run uses the language in settings. The worker checks it again.
   */
  | { type: 'proofkey:run'; actionId: string; text: string; targetLanguage?: string }
  | { type: 'proofkey:check'; sentences: string[] }
  /** A field with live checking took focus, or is being typed in: have the model ready. */
  | { type: 'proofkey:warm' }
  | { type: 'proofkey:explain'; original: string; replacement: string }
  | { type: 'proofkey:open-options' }
  | { type: 'proofkey:set-live'; enabled: boolean }
  | { type: 'proofkey:add-word'; word: string }
  | { type: 'proofkey:get-state' }
  /** Live checking was switched on here; is the page's origin granted, so it survives a reload? */
  | { type: 'proofkey:site-offer' }
  /** The user clicked Allow on that offer. Carries the click's user gesture. */
  | { type: 'proofkey:site-grant' }
  /** Focus went into a frame on another origin; does that origin need setting up? */
  | { type: 'proofkey:frame-offer'; origin: string }
  /** The user clicked Allow on that offer. Must be sent from the click itself. */
  | { type: 'proofkey:frame-grant'; origin: string }
  /**
   * A suggestion or rewrite was applied. Counted on this computer, only to ask
   * once for a rating. `mayAsk: false` when the page has nowhere to show the
   * question this time; absent (an older content script) means it has.
   */
  | { type: 'proofkey:applied'; mayAsk?: boolean }
  /** The user clicked the rating link. The worker picks the URL; the page does not get a say. */
  | { type: 'proofkey:open-review' }
  /** The page has a field with live checking on: is there a note about something new to show there? */
  | { type: 'proofkey:news' }
  /** The note's button was pressed. The worker looks the action up by id; the page does not name it. */
  | { type: 'proofkey:news-act'; id: string }
  /** Options page: the in-browser model's state, its one download, or removing it. */
  | { type: 'proofkey:in-browser'; op: 'status' | 'download' | 'delete' | 'test' }
  /** Toolbar popup: everything it shows, for the tab it was opened on (or the active one). */
  | { type: 'proofkey:popup-state'; tabId?: number }
  /** Toolbar popup: make another configured connection the active one. */
  | { type: 'proofkey:set-active-connection'; connectionId: string }
  | { type: 'proofkey:set-autocorrect'; enabled: boolean }
  /** Toolbar popup: live checking on or off for that tab's origin; on also loads the script into the tab now. */
  | { type: 'proofkey:set-tab-live'; tabId: number; enabled: boolean }
  /** Toolbar popup: zero the local request and token counts. */
  | { type: 'proofkey:reset-usage' };

/** Service worker → content script. */
export type WorkerRequest =
  | { type: 'proofkey:ping' }
  /**
   * Menu or shortcut fired; the content script decides what text that means.
   * `broadcast` marks the keyboard command, sent to every frame of the tab:
   * only the top frame and a child frame whose document has focus act on it
   * (`answersInvoke`). `viaFrame` marks a menu click made in a frame the
   * script could not reach, handed to the top frame: it offers access to the
   * focused frame and never acts on its own page's selection.
   */
  | { type: 'proofkey:invoke'; actionId: string; targetLanguage?: string; broadcast?: true; viaFrame?: true }
  /**
   * The toolbar button. `injected` is true when the click had to bring the
   * script into the page, which means live checking was not running here
   * whatever the stored switch says.
   */
  | { type: 'proofkey:toggle-live'; injected: boolean }
  /** Settings were saved: ask for the state again. The storage they are in is closed to pages. */
  | { type: 'proofkey:settings-changed' };

export type Result<T> = { ok: true; value: T } | { ok: false; error: string };

export interface CheckResult {
  /** One corrected sentence per input, in the same order. */
  corrections: string[];
  /**
   * Indices of sentences no model read: their request in the per-sentence
   * fallback failed, or its reply could not be read. Their slot in
   * `corrections` keeps the original text, so a content script from before
   * this field, which ignores it, still gets a whole array. That script caches
   * them as clean, as the worker that went with it handed them over, for the
   * short while an updated worker answers a page that has not reloaded.
   */
  unchecked?: number[];
  /** Said once, when the provider no longer served the stored model and ProofKey moved the connection. */
  notice?: string;
}

export interface RunResult {
  text: string;
  /** Connection that served it, for the "served by fallback" hint. */
  servedBy: string;
  /** Failures from earlier connections in the chain. */
  fallbackErrors: { label: string; message: string }[];
  /** Said once, when the provider no longer served the stored model and ProofKey moved the connection. */
  notice?: string;
  /** The action's name as the menu shows it, for the panel that displays a result. Absent from an older worker. */
  title?: string;
}

/** A note about something new, or null when there is nothing to say. */
export type NewsResult = { id: string; text: string; actionLabel?: string } | null;

export interface AppliedResult {
  /** True the one time the "Applied" message should ask for a rating. */
  askReview: boolean;
  /** Store-specific prompt copy when `askReview` is true. Optional for backwards compatibility with an older worker/content script. */
  reviewText?: string;
}

export interface FrameOffer {
  /**
   * True when ProofKey cannot work inside a frame on this origin yet: the
   * browser has not granted it, or the script is not registered there, or
   * live checking is on for the page around it but not for the frame.
   */
  needed: boolean;
}

export interface SiteOffer {
  /** True when the browser has not granted the page's origin, so nothing loads the script on the next visit. */
  needed: boolean;
}

export interface SiteGrant {
  /** Whether the browser granted the origin. False when the user declined. */
  granted: boolean;
}

export interface FrameGrant {
  /** Whether the browser granted the origin. False when the user declined. */
  granted: boolean;
  /** Whether the script was injected into the frame right away. */
  injected: boolean;
}

export interface ContentState {
  /** Actions to show, already filtered to the enabled ones. */
  actions: { id: string; label: string }[];
  defaultActionId: string;
  /**
   * Chords to listen for on this page. Empty unless the origin is one the user
   * turned shortcuts on for, so a page that was never opted in never has its
   * keystrokes inspected.
   */
  shortcuts: ShortcutBinding[];
  /** Whether live checking is switched on for this origin. */
  liveEnabled: boolean;
  debounceMs: number;
  /** How long the caret's sentence waits after typing stops; see `settleDelayMs`. */
  settleMs: number;
  minChars: number;
  maxSentencesPerRequest: number;
  /** Terms the user marked correct; suggestions touching them are dropped. */
  dictionary: string[];
  /** Spelling-level fixes are written straight into the field. */
  autoCorrect: boolean;
  /** Lowercase first words of sentences are flagged (and fixed when autoCorrect is on). */
  capitaliseSentences: boolean;
  /**
   * Whether an English variety is pinned. Without one, a British/American
   * spelling swap is the model's taste, not a typo, and is never written unasked.
   */
  englishVarietyPinned: boolean;
  /** True when at least one usable connection exists. */
  configured: boolean;
  /** The profile's "Never change these" terms: no suggestion touches one. */
  neverFlag?: string[];
  /** Opaque signature of the live-check model and writing profile; a change invalidates cached checks. */
  checkSignature?: string;
}

/** One configured connection as the toolbar popup lists it. */
export interface PopupConnection {
  id: string;
  label: string;
  model: string;
  presetId: PresetId;
  transport: Transport;
  /** False when `problem` says what is missing (a key, a model, a URL). */
  usable: boolean;
  problem: string | null;
  /** True when the browser has not granted the endpoint's origin yet. */
  needsHostPermission: boolean;
  hostPattern: string | null;
}

/** The tab the popup was opened on. */
export interface PopupSiteState {
  /** False on pages no extension may script (chrome://, the Web Store) or that have no http(s) origin. */
  injectable: boolean;
  origin: string | null;
  host: string | null;
  liveEnabled: boolean;
  /** On the never-run list in settings. */
  blocked: boolean;
  /** Granted, so the script is registered there and live checking survives a reload. */
  permissionGranted: boolean;
  hostPattern: string | null;
}

export interface PopupState {
  connections: PopupConnection[];
  activeConnectionId: string;
  /** Set when live checking is pinned to a connection other than the active one may be. */
  liveConnectionId: string | null;
  autoCorrect: boolean;
  site: PopupSiteState;
  /** Counted on this computer only (`chrome.storage.local`). */
  usage: { today: UsageEntry; total: UsageEntry; lastLiveError: LiveErrorRecord | null };
}

export interface TabLiveResult {
  liveEnabled: boolean;
  permissionGranted: boolean;
}

/** Typed wrapper around `chrome.runtime.sendMessage` for the content script. */
export async function askWorker<T>(request: ContentRequest): Promise<Result<T>> {
  try {
    return (await chrome.runtime.sendMessage(request)) as Result<T>;
  } catch (error) {
    // The service worker can be asleep or the extension mid-reload.
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Whether a message comes from one of ProofKey's own pages (Options, the
 * toolbar popup), never a content script. A sender with no tab used to pass
 * on that alone; a content script's origin is its frame's, so the origin is
 * what decides, with or without a tab. `extensionUrl` is
 * `chrome.runtime.getURL('')`; `sender.url` stands in where a browser leaves
 * `origin` out.
 */
export function isExtensionPageSender(
  sender: { id?: string; tab?: unknown; url?: string; origin?: string },
  extensionId: string,
  extensionUrl: string,
): boolean {
  if (sender.id !== extensionId) return false;
  const base = extensionUrl.endsWith('/') ? extensionUrl : `${extensionUrl}/`;
  if (sender.origin !== undefined) return sender.origin === base.slice(0, -1);
  return !!sender.url?.startsWith(base);
}

/**
 * Whether a failure is one ProofKey's settings fix, so its toast offers "Open
 * settings". A failure that sends the user to settings says so, and saying so
 * is what earns the button: matching a list of phrases missed the in-browser
 * model's "Open ProofKey settings" and "No model set.". The incomplete
 * connection's sentences from `validateConnection` name no page, so they are
 * listed. Only ProofKey's own wording counts: the bare word "settings" also
 * matched a provider's text about its own site, such as OpenRouter's data
 * policy 404 linking to openrouter.ai/settings/privacy, which these settings
 * do not fix. `tools/errors-check.ts` feeds this the real sentences.
 */
export function failureNeedsSettings(message: string): boolean {
  return SETTINGS_FIXES.some((pattern) => pattern.test(message));
}

const SETTINGS_FIXES: readonly RegExp[] = [
  // "Open ProofKey settings", "open ProofKey settings and click…", and the in-browser model's download.
  /\bProofKey settings\b|\bTry again when settings say it is ready\b/,
  /\b(Grant ProofKey access to this endpoint|Set one under Profile) in the options page\b/,
  // Also the tail of "is not offered on Chrome's built-in model / the in-browser model".
  /\b[Aa]dd a provider with an API key in settings\b/,
  // Chrome's on-device model still downloading, or its API missing. The rest of
  // its states say "ProofKey settings"; its failures to answer are not fixed
  // there, and a provider's own text can name a built-in model too.
  /\bChrome is still downloading the built-in model\b/,
  /(?:^|: )No built-in model\.$/m,
  /\bNo (provider is configured|base URL set|model set|API key set for)\b/,
  /must start with http:\/\/ or https:\/\/|is not a valid URL\./,
  /\b(Auth header name|Query parameter name) is required\b/,
];

/**
 * Whether a frame acts on an invoke. A child frame without focus may still hold
 * a selection from before focus moved on, and acting on a broadcast there
 * rewrote text the user left behind, at a second paid request. The top frame
 * answers whatever has focus: with focus in the omnibox, devtools or the find
 * bar no document has it, and requiring it there made the command do nothing.
 */
export function answersInvoke(broadcast: boolean, topFrame: boolean, focused: boolean): boolean {
  return !broadcast || topFrame || focused;
}
