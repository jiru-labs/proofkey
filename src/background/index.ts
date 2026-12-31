import {
  hasDynamicContentScripts,
  hasScriptingApi,
  httpOrigin,
  injectFiles,
  isInjectableUrl,
  originMatchPattern,
  senderOrigin,
} from '../core/browser';
import type {
  AppliedResult,
  CheckResult,
  NewsResult,
  ContentRequest,
  ContentState,
  FrameGrant,
  FrameOffer,
  PopupConnection,
  PopupSiteState,
  PopupState,
  Result,
  RunResult,
  SiteGrant,
  SiteOffer,
  TabLiveResult,
  WorkerRequest,
} from '../core/messages';
import { isExtensionPageSender } from '../core/messages';
import {
  actionTitle,
  BUILT_IN_ACTIONS,
  changedLanguage,
  composeCheckPrompt,
  composeExplainPrompt,
  composeNumberedExpandPrompt,
  composeSystemPrompt,
  formatCheckPayload,
  dropAddedFullStops,
  dropAddedTrailingSpaces,
  keepOuterWhitespace,
  parseNumberedExpandReply,
  reassembleExpandedClauses,
  resolveTargetLanguage,
  SAME_LANGUAGE_RETRY_NOTE,
  askAgainForMixture,
  TARGET_LANGUAGE,
} from '../core/prompts';
import { originPattern, runCompletion, validateConnection, type ChainResult, type CompletionRequest } from '../core/providers';
import { baseLanguage, borrowedWords, foreignWordsInEnglish, isBorrowedBase, KEEPS_BORROWED_WORDS, loadLexicon, lostMixture, mixedClauses, splitMixedClauses, type Lexicon } from '../core/borrowed';
import { collectSentenceChecks, mapWithConcurrency, readBatchCheck, readSingleCheck } from '../core/concurrency';
import { appliedMayAsk, emptyReviewState, recordApplied, reviewAskText, reviewUrl, type ReviewState } from '../core/review';
import {
  clearLiveError,
  emptyUsageState,
  liveErrorFor,
  normalizeUsageState,
  recordLiveError,
  recordUsage,
  summarizeUsage,
  USAGE_STORAGE_KEY,
  type UsageState,
} from '../core/usage';
import { applyNewsAction, claimNewsAction, emptyNewsState, installedNewsState, newsLink, takeNews, type NewsState } from '../core/news';
import type { Connection, Settings, WritingAction } from '../core/types';
import { askOffscreen, warmLiveCheck } from '../core/providers/inBrowser';
import { warmUp } from '../core/providers/chatCompletions';
import { keepLoadedBody } from '../core/presets';
import { settleDelayMs } from '../core/localServers';
import { coalesced } from './coalesce';
import { deliverInvoke, ensureInjected, injectBareFrames, removeOrphan, REPLACED_EVENT, reviveFrames } from './injection';
import { directOriginsAfterSwitch, liveOriginsAfterSwitch, writeContentScript } from './registration';
import { afterMigration } from './lifecycle';
import {
  actionMenuItems,
  createRecentLanguageRecorder,
  parseMenuId,
  readRecentLanguages,
  RECENT_LANGUAGES_KEY,
  runLanguage,
} from './menus';
import { IN_BROWSER_MODEL } from '../core/providers/inBrowserModel';
import { translateText } from '../core/providers/chromeTranslator';
import {
  adoptMovedModel,
  activeConnection,
  connectionChain,
  findAction,
  loadSettings,
  migrateSettingsToLocal,
  SETTINGS_STORAGE_KEY,
  offeredActions,
  runsOnActiveConnection,
  shortcutBindings,
  updateStoredSettings,
} from '../core/storage';

const MENU_ROOT = 'proofkey:root';
const MENU_ACTION_PREFIX = 'proofkey:action:';
const MENU_SETTINGS = 'proofkey:settings';
const CONTENT_SCRIPT = 'content.js';
const SHORTCUT_SCRIPT_ID = 'proofkey-shortcuts';

// ---------------------------------------------------------------- lifecycle

chrome.runtime.onInstalled.addListener((details) => {
  // An update is the moment every installed copy runs this release, so each
  // computer moves its settings out of sync here before menus/registrations read them.
  const setUp = afterMigration(migrateSettingsToLocal, () => Promise.all([rebuildContextMenus(), syncRegistration()]));
  void setUp;
  // After it, for the settings the new scripts read; a menu that would not build is no reason to skip them.
  if (details.reason === 'update') void setUp.catch(() => undefined).then(reviveOpenTabs);
  // Nothing works until a provider exists, so send first-time users straight there.
  if (details.reason === 'install') void chrome.runtime.openOptionsPage();
  // Nothing that ships today is news to someone who has only just installed it.
  if (details.reason === 'install') void chrome.storage.local.set({ [KEY_NEWS]: installedNewsState() });
});

chrome.runtime.onStartup.addListener(() => {
  void chrome.action.setBadgeText({ text: '' });
  void afterMigration(migrateSettingsToLocal, syncRegistration);
});

// Menu labels come from the user's actions, so they have to follow edits.
// Local also holds the review and news counters, which change on their own.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  const settingsChanged = SETTINGS_STORAGE_KEY in changes;
  // The Translate submenu lists the languages used lately.
  if (settingsChanged || RECENT_LANGUAGES_KEY in changes) void rebuildContextMenus();
  if (settingsChanged) void syncRegistration();
  if (settingsChanged) void tellOpenTabs();
});

// Chrome lets content scripts read an extension's storage unless it is told
// not to, and the keys are in it. A page's own script cannot get there, but one
// that has broken into its renderer can do whatever the content script can.
for (const area of [chrome.storage.local, chrome.storage.sync]) {
  void area.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }).catch((error: unknown) => {
    console.warn('[ProofKey] could not close the storage to content scripts', error);
  });
}

/**
 * Has every open page ask for its state again. Without this a shortcut the user
 * just bound would do nothing until every tab was reloaded. Pages used to
 * listen to the storage themselves; it is closed to them now.
 */
async function tellOpenTabs(): Promise<void> {
  const tabs = await chrome.tabs.query({ discarded: false });
  for (const { id } of tabs) {
    if (id === undefined) continue;
    void chrome.tabs
      .sendMessage(id, { type: 'proofkey:settings-changed' } satisfies WorkerRequest)
      .catch(() => undefined); // No script in that tab.
  }
}

// Host access can be revoked from chrome://extensions without ProofKey being
// asked. Re-syncing here keeps the registration, and live checking in the pages
// already open, from outliving the permission.
chrome.permissions.onRemoved.addListener(() => void syncRegistration());
chrome.permissions.onAdded.addListener(() => void syncRegistration());

const rebuildContextMenus = coalesced(rebuildContextMenusPass);

async function rebuildContextMenusPass(): Promise<void> {
  await chrome.contextMenus.removeAll();
  const settings = await loadSettings();

  chrome.contextMenus.create({
    id: MENU_ROOT,
    title: 'ProofKey',
    contexts: ['selection', 'editable'],
  });

  // An action carrying the target-language token is a submenu: the language
  // the settings give first, then the ones used lately, then a fixed list, so
  // another language never needs a trip to settings. The menu is rebuilt on
  // every settings or recent-language change, so it follows both.
  const targetLanguage = resolveTargetLanguage(settings.profile);
  const recents = await loadRecentLanguages();

  for (const item of actionMenuItems(MENU_ROOT, MENU_ACTION_PREFIX, offeredActions(settings), targetLanguage, recents)) {
    chrome.contextMenus.create({ ...item, contexts: ['selection', 'editable'] });
  }

  chrome.contextMenus.create({
    id: `${MENU_ROOT}:sep`,
    parentId: MENU_ROOT,
    type: 'separator',
    contexts: ['selection', 'editable'],
  });
  chrome.contextMenus.create({
    id: MENU_SETTINGS,
    parentId: MENU_ROOT,
    title: 'Settings…',
    contexts: ['selection', 'editable'],
  });
}

// ------------------------------------------------------------- entry points

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === MENU_SETTINGS) {
    void chrome.runtime.openOptionsPage();
    return;
  }
  if (typeof info.menuItemId !== 'string') return;
  if (!info.menuItemId.startsWith(MENU_ACTION_PREFIX)) return;

  const picked = parseMenuId(info.menuItemId, MENU_ACTION_PREFIX);
  if (!picked) return;
  void invokeInTab(tab, picked.actionId, info.frameId, picked.language);
});

chrome.commands.onCommand.addListener((command, tab) => {
  if (command !== 'run-default-action') return;
  void (async () => {
    const settings = await loadSettings();
    await invokeInTab(tab, settings.defaultActionId);
  })();
});

// The toolbar button opens the popup (`action.default_popup`), so there is no
// `chrome.action.onClicked`: Chrome does not fire it while a popup is set.

/**
 * Hands the action to the content script rather than reading the selection
 * here: `info.selectionText` collapses newlines and is empty when the caret is
 * simply inside a field, and only the page can write text back safely.
 */
async function invokeInTab(
  tab: chrome.tabs.Tab | undefined,
  actionId: string,
  frameId?: number,
  targetLanguage?: string,
): Promise<void> {
  await deliverInvoke(
    {
      ensure: async (frame) => !!(await ensureContentScript(tab, frame)),
      send: (frame, broadcast, viaFrame) =>
        sendToTab(
          tab!.id!,
          {
            type: 'proofkey:invoke',
            actionId,
            ...(targetLanguage ? { targetLanguage } : {}),
            ...(broadcast ? { broadcast: true as const } : {}),
            ...(viaFrame ? { viaFrame: true as const } : {}),
          },
          frame,
        ),
      flash: () => flashBadge('!', '#c2410c', tab?.id),
    },
    frameId,
  );
}

// ------------------------------------------------------- registered origins

/**
 * Registers the content script on the origins it has to be in before the user
 * acts: those shortcuts are turned on for, and those live checking is on for.
 *
 * A key pressed on a page ProofKey is not in cannot reach it, and underlines
 * cannot appear in a page nobody loaded it into. ProofKey is not in any page by
 * default — that is the whole point of shipping no static `content_scripts`
 * block. The registration covers exactly the opted-in origins, minus the
 * never-run list for live checking, and only those the browser confirms access
 * to, so a revoked permission takes the registration with it rather than
 * leaving a listener the user thinks they removed.
 *
 * Live checking was left out until 2026-09-16, so a site switched on from the
 * toolbar lost it at the next page load: nothing loaded the script, and the
 * toolbar click that did then read the switch as on and turned it off.
 */
const syncRegistration = coalesced(syncRegistrationPass);

async function syncRegistrationPass(): Promise<void> {
  if (!hasDynamicContentScripts()) return;

  try {
    const settings = await loadSettings();
    const { enabledOrigins, blockedOrigins } = settings.liveCheck;
    const liveOrigins = enabledOrigins.filter((origin) => !blockedOrigins.includes(origin));
    const wanted = [
      ...new Set([...settings.shortcutOrigins, ...liveOrigins].map(originMatchPattern).filter(isPattern)),
    ];

    const granted: string[] = [];
    for (const pattern of wanted) {
      if (await chrome.permissions.contains({ origins: [pattern] })) granted.push(pattern);
    }

    const registered = await chrome.scripting.getRegisteredContentScripts();
    const existing = registered.find((script) => script.id === SHORTCUT_SCRIPT_ID);

    // Registered until now and no longer granted: the access was taken back.
    // The script already in an open page goes on without it, so live checking
    // is switched off there too. Not a site that never had it: live checking
    // can be on for a page through the toolbar alone.
    const withdrawn = liveOrigins.filter((origin) => {
      const pattern = originMatchPattern(origin);
      return pattern !== null && existing?.matches?.includes(pattern) && !granted.includes(pattern);
    });
    if (withdrawn.length > 0) await updateSettings((stored) => switchLiveOff(stored, withdrawn));

    if (granted.length === 0) {
      if (existing) await chrome.scripting.unregisterContentScripts({ ids: [SHORTCUT_SCRIPT_ID] });
      return;
    }

    const script: chrome.scripting.RegisteredContentScript = {
      id: SHORTCUT_SCRIPT_ID,
      matches: granted,
      js: [CONTENT_SCRIPT],
      runAt: 'document_idle',
      // Whole applications are built inside a frame -- iCloud Mail and Infomaniak
      // Mail both are -- and Chrome defaults this to false, so the script reached
      // the top frame only and those sites got no underlines, no badge and no
      // error. This does not widen exposure: every frame is still matched against
      // `granted` on its own url, so a frame whose origin the user never granted
      // is still skipped.
      //
      // Necessary but not sufficient. A granted page does not grant the frames
      // inside it, so an editor in a cross-origin frame needs that frame's
      // origin in `granted` too. Measured both ways on the published 0.1.4 build
      // 2026-09-04: iCloud (editor two frames down on
      // `www-mail.icloud-sandbox.com`) and Infomaniak (whole app on
      // `mail.infomaniak.com`) each do nothing with only the address-bar origin
      // granted, and both underline and apply correctly once the frame origin is
      // added by hand. The toolbar toggle knows only the tab's origin, so the
      // offer is made from inside the page instead -- `frameGrant` below, at the
      // moment focus lands in a frame this registration does not reach.
      // See COMPATIBILITY.md, "Editors in iframes".
      allFrames: true,
      // Classic iframe editors (TinyMCE, etc.) render in `about:srcdoc` or
      // `about:blank` frames inheriting the host page's origin. Chrome matches
      // only frames whose precursor origin is in `granted`, leaving sandboxed
      // opaque frames and cross-origin frames untouched.
      matchOriginAsFallback: true,
    };

    // Chrome 116 to 118 refuse matchOriginAsFallback; see writeContentScript.
    await writeContentScript(script, (each) =>
      existing ? chrome.scripting.updateContentScripts([each]) : chrome.scripting.registerContentScripts([each]),
    );
  } catch (error) {
    console.warn('[ProofKey] could not sync shortcut origins', error);
  }
}

function isPattern(value: string | null): value is string {
  return value !== null;
}

// -------------------------------------------------------------- injection

/** Whether the script was already in the tab (or target frame), had to be injected, or cannot be. */
async function ensureContentScript(
  tab: chrome.tabs.Tab | undefined,
  frameId?: number,
): Promise<false | 'present' | 'injected'> {
  if (!tab?.id || !isInjectableUrl(tab.url)) return false;

  const tabId = tab.id;
  const ping = async (): Promise<boolean> => {
    try {
      const pong =
        frameId !== undefined
          ? await chrome.tabs.sendMessage(tabId, { type: 'proofkey:ping' } satisfies WorkerRequest, { frameId })
          : await chrome.tabs.sendMessage(tabId, { type: 'proofkey:ping' } satisfies WorkerRequest);
      return !!pong;
    } catch {
      // No receiver yet — expected on the first invocation for a tab.
      return false;
    }
  };

  try {
    // Already there? Cheaper than injecting twice and losing in-page state.
    return await ensureInjected({
      ping,
      injectBare: async () => {
        if (!hasScriptingApi()) {
          await injectFiles(tabId, [CONTENT_SCRIPT]);
          return true;
        }
        return injectIntoBareFrames(tabId);
      },
      injectTarget: async () => {
        // The orphaned root of a script from before an update would otherwise
        // be reused with nothing behind it; the new script builds its own.
        if (hasScriptingApi()) {
          const target = { tabId, frameIds: [frameId ?? 0] };
          await chrome.scripting.executeScript({ target, func: removeOrphan, args: [REPLACED_EVENT] });
          await chrome.scripting.executeScript({ target, files: [CONTENT_SCRIPT] });
        } else {
          await injectFiles(tabId, [CONTENT_SCRIPT]);
        }
      },
    });
  } catch (error) {
    console.warn('[ProofKey] injection failed', error);
    return false;
  }
}

/**
 * Chrome updates an extension under the pages that are open. The registration
 * only reaches pages loaded from then on, so in every open tab live checking
 * and the shortcuts were dead until a reload, behind a badge that offered a
 * retry that could not work ("Extension context invalidated", seen in Chromium
 * 2026-12-24). Tabs on an origin the browser has not granted are left alone:
 * their url is not even readable here, and the old script says what to do.
 *
 * Side by side, because a frozen tab answers only once it is thawed.
 */
async function reviveOpenTabs(): Promise<void> {
  if (!hasScriptingApi()) return;
  const tabs = await chrome.tabs.query({ discarded: false });
  await Promise.all(
    tabs.map(async (tab) => {
      if (tab.id === undefined || !isInjectableUrl(tab.url)) return;
      const tabId = tab.id;
      try {
        await reviveFrames({
          marked: async () => {
            const probes = await chrome.scripting.executeScript({
              target: { tabId, allFrames: true },
              func: () => !!document.getElementById('proofkey-root'),
            });
            return probes.filter((probe) => probe.result === true).map((probe) => probe.frameId);
          },
          ping: async (frameId) =>
            !!(await chrome.tabs
              .sendMessage(tabId, { type: 'proofkey:ping' } satisfies WorkerRequest, { frameId })
              .catch(() => false)),
          replace: async (frameId) => {
            const target = { tabId, frameIds: [frameId] };
            await chrome.scripting.executeScript({ target, func: removeOrphan, args: [REPLACED_EVENT] });
            await chrome.scripting.executeScript({ target, files: [CONTENT_SCRIPT] });
          },
        });
      } catch (error) {
        // A page the browser keeps extensions out of, or one that just closed.
        console.warn('[ProofKey] could not refresh an open tab after the update', error);
      }
    }),
  );
}

async function sendToTab(tabId: number, message: WorkerRequest, frameId?: number): Promise<void> {
  try {
    if (frameId !== undefined) await chrome.tabs.sendMessage(tabId, message, { frameId });
    else await chrome.tabs.sendMessage(tabId, message);
  } catch (error) {
    console.warn('[ProofKey] could not reach the content script', error);
  }
}

// ------------------------------------------------------ request cancellation

/** Active requests per tab, aborted when the tab closes. */
const tabControllers = new Map<number, Set<AbortController>>();
/** Latest in-flight live-check per (tab, frame), superseded by a newer check. */
const liveControllers = new Map<string, AbortController>();

function abortTabRequests(tabId: number): void {
  const set = tabControllers.get(tabId);
  if (!set) return;
  for (const controller of set) controller.abort(new DOMException('Tab closed.', 'AbortError'));
  tabControllers.delete(tabId);
}

chrome.tabs.onRemoved.addListener((tabId) => abortTabRequests(tabId));
// Not onUpdated: a frame loading or a single-page app changing its URL fires it
// while the tab, and the text waiting on an answer, are still there.

function trackController(tabId: number | undefined, controller: AbortController): () => void {
  if (tabId === undefined) return () => {};
  let set = tabControllers.get(tabId);
  if (!set) {
    set = new Set();
    tabControllers.set(tabId, set);
  }
  set.add(controller);
  return () => {
    set.delete(controller);
    if (set.size === 0) tabControllers.delete(tabId);
  };
}

/** Serialises worker-side settings mutations so concurrent writes cannot clobber each other. */
let settingsQueue: Promise<unknown> = Promise.resolve();

function updateSettings<T>(
  mutate: (settings: Awaited<ReturnType<typeof loadSettings>>) => T | Promise<T>,
  shouldSave: (result: T) => boolean = () => true,
): Promise<T> {
  // The queue orders this worker's own writes; the lock inside keeps them from
  // interleaving with a Save on the settings page.
  const next = settingsQueue.then(() => updateStoredSettings(mutate, shouldSave));
  settingsQueue = next.catch(() => undefined);
  return next;
}

const VALID_IN_BROWSER_OPS = new Set(['status', 'download', 'delete', 'test']);

// ---------------------------------------------------------- message router

chrome.runtime.onMessage.addListener((message: ContentRequest, sender, sendResponse) => {
  // Addressed to the offscreen document, which answers it. Answering here too
  // would race it, and the first reply is the one the sender gets.
  if ((message as { target?: string })?.target === 'proofkey-offscreen') return false;
  // Nothing outside this extension can reach this listener today: there is no
  // externally_connectable entry, so pages and other extensions have no route
  // in. The check costs one comparison and keeps that true if the manifest
  // ever grows one, which is the case the security guide is written for.
  if (sender.id !== chrome.runtime.id) {
    sendResponse({ ok: false, error: 'Rejected message from outside ProofKey.' } satisfies Result<never>);
    return false;
  }
  handle(message, sender)
    .then(sendResponse)
    .catch((error: unknown) => {
      sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      } satisfies Result<never>);
    });
  return true; // keep the channel open for the async reply
});

async function handle(
  message: ContentRequest,
  sender: chrome.runtime.MessageSender,
): Promise<Result<unknown>> {
  if (!message || typeof message !== 'object' || typeof (message as { type?: unknown }).type !== 'string') {
    return { ok: false, error: 'Invalid request.' };
  }
  switch (message.type) {
    case 'proofkey:open-options':
      await chrome.runtime.openOptionsPage();
      return { ok: true, value: null };

    case 'proofkey:get-state':
      return { ok: true, value: await buildContentState(sender) };

    case 'proofkey:run': {
      const controller = new AbortController();
      const untrack = trackController(sender.tab?.id, controller);
      try {
        return await runAction(message.actionId, message.text, controller.signal, message.targetLanguage);
      } finally {
        untrack();
      }
    }

    case 'proofkey:check': {
      const frameKey = sender.tab?.id !== undefined ? `${sender.tab.id}:${sender.frameId ?? 0}` : null;
      if (frameKey) {
        liveControllers.get(frameKey)?.abort(new DOMException('Superseded by newer check.', 'AbortError'));
      }
      const controller = new AbortController();
      if (frameKey) liveControllers.set(frameKey, controller);
      const untrack = trackController(sender.tab?.id, controller);
      try {
        return await check(message.sentences, controller.signal);
      } finally {
        untrack();
        if (frameKey && liveControllers.get(frameKey) === controller) liveControllers.delete(frameKey);
      }
    }

    case 'proofkey:warm':
      return warm();

    case 'proofkey:explain': {
      const controller = new AbortController();
      const untrack = trackController(sender.tab?.id, controller);
      try {
        return await explain(message.original, message.replacement, controller.signal);
      } finally {
        untrack();
      }
    }

    case 'proofkey:applied':
      return { ok: true, value: await countApplied(message.mayAsk) };

    case 'proofkey:open-review': {
      const url = storeReviewUrl();
      if (url) await chrome.tabs.create({ url });
      return { ok: true, value: url !== null };
    }

    case 'proofkey:news':
      return { ok: true, value: await takeNewsNote() };

    case 'proofkey:news-act':
      return newsAct(message.id);

    case 'proofkey:set-live':
      return setLive(sender, message.enabled);

    case 'proofkey:add-word':
      return addWord(message.word);

    case 'proofkey:site-offer':
      return siteOffer(sender);

    case 'proofkey:site-grant':
      return siteGrant(sender);

    case 'proofkey:frame-offer':
      return frameOffer(sender, message.origin);

    case 'proofkey:frame-grant':
      return frameGrant(sender, message.origin);

    case 'proofkey:in-browser': {
      if (!isFromExtensionPage(sender)) {
        return { ok: false, error: 'Only ProofKey settings can manage the in-browser model.' };
      }
      if (!VALID_IN_BROWSER_OPS.has(message.op)) return { ok: false, error: 'Unknown in-browser operation.' };
      if (message.op === 'test') {
        const text = await askOffscreen<string>({
          target: 'proofkey-offscreen',
          op: 'complete',
          systemPrompt: 'Reply with exactly: ok',
          userText: 'ping',
          maxTokens: 16,
        });
        return { ok: true, value: { model: IN_BROWSER_MODEL, text } };
      }
      return { ok: true, value: await askOffscreen({ target: 'proofkey-offscreen', op: message.op }) };
    }

    case 'proofkey:popup-state':
    case 'proofkey:set-active-connection':
    case 'proofkey:set-autocorrect':
    case 'proofkey:set-tab-live':
    case 'proofkey:reset-usage':
      if (!isFromExtensionPage(sender)) {
        return { ok: false, error: 'Only ProofKey settings can perform this action.' };
      }
      return handlePopup(message);

    default:
      return { ok: false, error: 'Unknown message type.' };
  }
}

/**
 * ProofKey's own pages (Options, the toolbar popup), never a content script:
 * a content script runs in a web tab whose `sender.url` is the page's, so a
 * page cannot switch providers, reset counters or turn on checking elsewhere.
 */
function isFromExtensionPage(sender: chrome.runtime.MessageSender): boolean {
  return isExtensionPageSender(sender, chrome.runtime.id, chrome.runtime.getURL(''));
}

// ------------------------------------------------------------------ rating

/** Local only: `chrome.storage.local` never syncs and nothing here is sent anywhere. */
const KEY_REVIEW = 'proofkey:review';

function storeReviewUrl(): string | null {
  return reviewUrl(chrome.runtime.getManifest().update_url, chrome.runtime.id);
}

/**
 * Serialised, because two tabs applying at once would each read the same count
 * and both could be told to ask.
 */
let reviewQueue: Promise<unknown> = Promise.resolve();

function countApplied(mayAsk?: boolean): Promise<AppliedResult> {
  const next = reviewQueue.then(async (): Promise<AppliedResult> => {
    const stored = (await chrome.storage.local.get(KEY_REVIEW))[KEY_REVIEW] as ReviewState | undefined;
    const canAsk = appliedMayAsk(storeReviewUrl() !== null, mayAsk);
    const { state, ask } = recordApplied({ ...emptyReviewState(), ...stored }, Date.now(), canAsk);
    await chrome.storage.local.set({ [KEY_REVIEW]: state });
    return ask
      ? { askReview: true, reviewText: reviewAskText(chrome.runtime.getManifest().update_url) }
      : { askReview: false };
  });
  reviewQueue = next.catch(() => undefined);
  return next;
}

// -------------------------------------------------------------- what's new

/** Local only, like the rating state: which notes this computer has shown, and when. */
const KEY_NEWS = 'proofkey:news';

/** Serialised for the same reason as the rating count: two tabs must not both be handed the note. */
let newsQueue: Promise<unknown> = Promise.resolve();

function takeNewsNote(): Promise<NewsResult> {
  const next = newsQueue.then(async (): Promise<NewsResult> => {
    const stored = (await chrome.storage.local.get(KEY_NEWS))[KEY_NEWS] as NewsState | undefined;
    const { item, state } = takeNews({ ...emptyNewsState(), ...stored }, await loadSettings(), Date.now());
    if (!item) return null;
    await chrome.storage.local.set({ [KEY_NEWS]: state });
    return { id: item.id, text: item.text, ...(item.action ? { actionLabel: item.action.label } : {}) };
  });
  newsQueue = next.catch(() => undefined);
  return next;
}

/**
 * Only for the note this worker handed out, and once (`claimNewsAction`): the
 * button sits in a page, and before this a message naming any note, at any
 * time, turned automatic correction on.
 */
async function newsAct(id: string): Promise<Result<string>> {
  const claim = newsQueue.then(async () => {
    const stored = (await chrome.storage.local.get(KEY_NEWS))[KEY_NEWS] as NewsState | undefined;
    const { action, state } = claimNewsAction({ ...emptyNewsState(), ...stored }, id);
    if (action) await chrome.storage.local.set({ [KEY_NEWS]: state });
    return action;
  });
  newsQueue = claim.catch(() => undefined);
  const action = await claim;
  if (!action) return { ok: false, error: 'Nothing to do for that note.' };
  const link = newsLink(action.does, chrome.runtime.getManifest().version);
  if (link) {
    await chrome.tabs.create({ url: link });
    return { ok: true, value: action.done };
  }
  const applied = await updateSettings(
    (settings) => applyNewsAction(settings, action.does),
    (changed) => changed,
  );
  if (!applied) return { ok: false, error: 'Nothing to do for that note.' };
  return { ok: true, value: action.done };
}

// ------------------------------------------------------------ site origins

/**
 * Whether live checking, just switched on for the page that asked, would be
 * gone at the next visit: the browser has not granted the page's origin, so the
 * registration cannot cover it and nothing loads the script there.
 */
async function siteOffer(sender: chrome.runtime.MessageSender): Promise<Result<SiteOffer>> {
  const origin = senderOrigin(sender);
  const pattern = origin ? originMatchPattern(origin) : null;
  if (!origin || !pattern) return { ok: true, value: { needed: false } };

  const settings = await loadSettings();
  const { enabledOrigins, blockedOrigins } = settings.liveCheck;
  if (!enabledOrigins.includes(origin) || blockedOrigins.includes(origin)) {
    return { ok: true, value: { needed: false } };
  }
  return { ok: true, value: { needed: !(await chrome.permissions.contains({ origins: [pattern] })) } };
}

/**
 * Asks the browser for the page's own origin, from the click on Allow in the
 * page. As in `frameGrant`, the request goes out before anything is awaited:
 * the gesture that lets the browser show its prompt does not survive a wait.
 * Once granted, `permissions.onAdded` re-syncs the registration, and live
 * checking — already on for the origin — loads with the page from then on.
 */
async function siteGrant(sender: chrome.runtime.MessageSender): Promise<Result<SiteGrant>> {
  const origin = senderOrigin(sender);
  const pattern = origin ? originMatchPattern(origin) : null;
  if (!origin || !pattern) {
    return { ok: false, error: 'This page has no address ProofKey can be allowed on.' };
  }

  try {
    return { ok: true, value: { granted: await chrome.permissions.request({ origins: [pattern] }) } };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      error: `The browser would not ask about ${new URL(origin).host} (${reason}). Save Settings once with the site under "Enabled on"; that click can ask.`,
    };
  }
}

// ----------------------------------------------------------- frame origins

/**
 * Whether a frame on `origin`, inside the page that asked, still needs setting
 * up before ProofKey can work in it.
 *
 * Three things have to hold for a frame on another origin, and a grant alone
 * is none of them: the browser has to allow the origin, the script has to be
 * registered there so it loads with the frame, and if live checking is on for
 * the page it has to be on for the frame as well — the frame reports its own
 * origin, not the page's. An origin the user put on the never-run list is
 * left alone; that list is a decision, not an oversight.
 */
async function frameOffer(
  sender: chrome.runtime.MessageSender,
  rawOrigin: string,
): Promise<Result<FrameOffer>> {
  const origin = httpOrigin(rawOrigin);
  const pattern = origin ? originMatchPattern(origin) : null;
  const parent = senderOrigin(sender);
  if (!origin || !pattern || !parent || origin === parent) return { ok: true, value: { needed: false } };

  const settings = await loadSettings();
  const { enabledOrigins, blockedOrigins } = settings.liveCheck;
  if (blockedOrigins.includes(origin)) return { ok: true, value: { needed: false } };

  const granted = await chrome.permissions.contains({ origins: [pattern] });
  const parentShortcuts = settings.shortcutOrigins.includes(parent);
  const frameShortcuts = settings.shortcutOrigins.includes(origin);
  const parentLive = enabledOrigins.includes(parent) && !blockedOrigins.includes(parent);
  const frameLive = enabledOrigins.includes(origin);
  const registered = frameShortcuts || frameLive;

  return {
    ok: true,
    value: {
      needed: !granted || !registered || (parentShortcuts && !frameShortcuts) || (parentLive && !frameLive),
    },
  };
}

async function frameGrant(
  sender: chrome.runtime.MessageSender,
  rawOrigin: string,
): Promise<Result<FrameGrant>> {
  const origin = httpOrigin(rawOrigin);
  const pattern = origin ? originMatchPattern(origin) : null;
  const parent = senderOrigin(sender);
  if (!origin || !pattern || !parent) {
    return { ok: false, error: `"${rawOrigin}" is not an address ProofKey can be allowed on.` };
  }

  let granted: boolean;
  try {
    granted = await chrome.permissions.request({ origins: [pattern] });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      error: `The browser would not ask about ${new URL(origin).host} (${reason}). Add it under "Shortcuts run on" in Settings and save; that click can ask.`,
    };
  }
  if (!granted) return { ok: true, value: { granted: false, injected: false } };

  await updateSettings((settings) => {
    const { enabledOrigins, blockedOrigins } = settings.liveCheck;
    const parentShortcuts = settings.shortcutOrigins.includes(parent);
    const parentLive = enabledOrigins.includes(parent) && !blockedOrigins.includes(parent);

    // Mirror only the parent page's active capabilities so a live-only page
    // never silently opts a frame into permanent shortcut keystroke listening.
    if ((parentShortcuts || !parentLive) && !settings.shortcutOrigins.includes(origin)) {
      settings.shortcutOrigins.push(origin);
    }
    if (parentLive && !enabledOrigins.includes(origin)) enabledOrigins.push(origin);

    const siblings = settings.frameOrigins[parent] ?? [];
    if (!siblings.includes(origin)) settings.frameOrigins[parent] = [...siblings, origin];
  });

  const injected = await injectIntoBareFrames(sender.tab?.id);
  return { ok: true, value: { granted: true, injected } };
}

/**
 * Injects the content script into every frame of a tab that can be reached
 * and does not carry it yet.
 *
 * Injecting into all frames outright would run the script a second time in
 * the frames that already have it — a second badge, a second set of
 * listeners. Probing first costs one round trip and needs no frame list from
 * the browser: `executeScript` reports the frame it ran in, and it only runs
 * where the extension is allowed, so an origin that was never granted is
 * simply absent from the answer.
 */
async function injectIntoBareFrames(tabId: number | undefined): Promise<boolean> {
  if (tabId === undefined || !hasScriptingApi()) return false;
  try {
    const probes = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => !!document.getElementById('proofkey-root'),
    });
    const bare = probes.filter((probe) => probe.result === false).map((probe) => probe.frameId);
    return injectBareFrames(bare, async (frameId) => {
      await chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, files: [CONTENT_SCRIPT] });
    });
  } catch (error) {
    console.warn('[ProofKey] could not inject into frames', error);
    return false;
  }
}

async function addWord(word: string): Promise<Result<string[]>> {
  const trimmed = word.trim();
  if (!trimmed) return { ok: false, error: 'Nothing to add.' };

  const dictionary = await updateSettings((settings) => {
    const next = new Set(settings.liveCheck.dictionary);
    next.add(trimmed);
    settings.liveCheck.dictionary = [...next];
    return settings.liveCheck.dictionary;
  });
  return { ok: true, value: dictionary };
}

/**
 * Checks a batch of sentences in one request. If the model breaks the numbered
 * contract the batch is retried one sentence at a time — mis-attributing a
 * correction to the wrong sentence would underline the wrong words, which is
 * worse than spending a few extra requests.
 */
async function check(sentences: string[], signal?: AbortSignal): Promise<Result<CheckResult>> {
  if (sentences.length === 0) return { ok: true, value: { corrections: [] } };

  const settings = await loadSettings();
  let chain = liveChain(settings);
  // The connection this check was for, kept with any error so the popup can
  // drop it once live checking goes through another one.
  const liveId = chain[0]?.id;

  try {
    const result = await runCounted(chain, {
      systemPrompt: composeCheckPrompt(settings.profile, sentences.length),
      userText: formatCheckPayload(sentences),
      liveCheck: true,
      signal,
    });
    const notice = await keepMovedModel(result);
    chain = withServedConnection(chain, result);

    const parsed = readBatchCheck(result.text, sentences.length);
    if (parsed) {
      // Throws when no sentence was checked, which the catch below reports.
      const read = collectSentenceChecks(sentences, parsed.map((value) => ({ ok: true, value })));
      void noteLiveSuccess();
      return {
        ok: true,
        value: {
          corrections: dropAddedFullStops(sentences, read.corrections),
          ...(read.unchecked.length > 0 ? { unchecked: read.unchecked } : {}),
          notice,
        },
      };
    }

    // Run per-sentence fallbacks sequentially for local models (which share one
    // queue and 60s timeout) and with bounded concurrency for remote endpoints.
    const transport = result.connection.transport;
    const concurrency = transport === 'in_browser' || transport === 'chrome_builtin' ? 1 : 3;
    const outcomes = await mapWithConcurrency(sentences, concurrency, async (sentence) => {
      if (signal?.aborted) throw signal.reason ?? new DOMException('Request cancelled.', 'AbortError');
      const single = await runCounted(chain, {
        systemPrompt: composeCheckPrompt(settings.profile, 1),
        userText: formatCheckPayload([sentence]),
        liveCheck: true,
        signal,
      });
      // A reply that cannot be read checked nothing: handing the sentence back
      // as its own correction would show it clean.
      const reply = readSingleCheck(single.text);
      return reply === undefined ? undefined : dropAddedFullStops([sentence], [reply])[0]!;
    });
    // Throws when no sentence was checked, which the catch below reports.
    const { corrections, unchecked, error } = collectSentenceChecks(sentences, outcomes);
    if (unchecked.length === 0) {
      void noteLiveSuccess();
      return { ok: true, value: { corrections, notice } };
    }
    const message = error instanceof Error ? error.message : String(error);
    void noteLiveError(chain[0]?.label ?? 'Provider', message, liveId);
    return { ok: true, value: { corrections, unchecked, notice } };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // A check superseded by newer typing, or a closed tab, is not a failure worth showing.
    if (!(error instanceof DOMException && error.name === 'AbortError')) {
      void noteLiveError(chain[0]?.label ?? 'Provider', message, liveId);
    }
    return { ok: false, error: message };
  }
}

/**
 * Keeps the model a connection was moved to when its provider no longer
 * served the stored one (`runCompletion`), so the next request goes straight
 * there, and words what the user is told. Saved only while the stored
 * connection still carries the refused model: an edit made meanwhile wins.
 */
async function keepMovedModel(result: ChainResult): Promise<string | undefined> {
  const move = result.movedModel;
  if (!move) return undefined;
  await updateSettings(
    (settings) => adoptMovedModel(settings, move.from, result.connection),
    (changed) => changed,
  );
  return `${result.connection.label} no longer serves ${move.from}, so ProofKey switched this connection to ${move.to}, its default. Pick another model in settings if you prefer.`;
}

/**
 * Starts follow-up retries from the connection that served `result`, dropping
 * earlier connections in the chain that already failed so a retry never wastes
 * another timeout or 401 on a dead primary.
 */
function withServedConnection(chain: Connection[], result: ChainResult): Connection[] {
  const index = chain.findIndex((connection) => connection.id === result.connection.id);
  if (index < 0) return [result.connection];
  return [result.connection, ...chain.slice(index + 1)];
}

/**
 * Two cases, both only when the connection is the live-check one. The in-browser
 * model: loading it and reading the check prompt stall the page's painting for
 * seconds (measured in Brave on an RX 6600, 2026-10-08), so that happens when a
 * field takes focus rather than on the first sentence typed into it. A local
 * server whose preset asks to keep its model loaded (Ollama): one token, so the
 * first check after a pause does not pay the model load. Never a paid cloud API:
 * their presets carry no such fragment.
 */
async function warm(): Promise<Result<null>> {
  const settings = await loadSettings();
  const connection = liveChain(settings)[0];
  if (connection?.transport === 'in_browser') {
    try {
      await warmLiveCheck(composeCheckPrompt(settings.profile, 1));
    } catch {
      // Nothing to report: the check itself says what is wrong when it runs.
    }
  } else if (connection?.transport === 'chat_completions' && keepLoadedBody(connection)) {
    try {
      await warmUp(connection, AbortSignal.timeout(30_000));
    } catch {
      // Same: a server that is down or still loading is reported by the check.
    }
  }
  return { ok: true, value: null };
}

/**
 * Live checking is pinned to a single connection (either the explicit live-check
 * provider or the active provider) and never falls through to backup providers,
 * matching README/MODELS/Options so automatic pauses never spend a backup key.
 */
function liveChain(settings: Awaited<ReturnType<typeof loadSettings>>): Connection[] {
  const pinned = settings.liveCheck.connectionId
    ? settings.connections.find((c) => c.id === settings.liveCheck.connectionId)
    : undefined;
  const target = pinned ?? activeConnection(settings);
  return target ? [target] : [];
}

async function setLive(
  sender: chrome.runtime.MessageSender,
  enabled: boolean,
): Promise<Result<boolean>> {
  const origin = senderOrigin(sender);
  if (!origin) return { ok: false, error: 'This page has no origin ProofKey can remember.' };

  await updateSettings((settings) => {
    // A frame origin allowed from this page follows the page. Live checking
    // spends the key, and a frame left running after the page was switched off
    // would be doing exactly what the user just asked it not to -- unless
    // another page that is still on uses it too, or the user switched it on as
    // a site of its own.
    settings.liveCheck.enabledOrigins = liveOriginsAfterSwitch(
      settings.liveCheck.enabledOrigins,
      settings.frameOrigins,
      origin,
      enabled,
      settings.liveCheck.directOrigins,
    );
    settings.liveCheck.directOrigins = directOriginsAfterSwitch(
      settings.liveCheck.directOrigins,
      origin,
      enabled,
      sender.frameId === 0,
    );
  });
  return { ok: true, value: enabled };
}

/** Live checking off for these sites, as each page's own switch would do it. */
function switchLiveOff(settings: Settings, origins: readonly string[]): void {
  const { liveCheck, frameOrigins } = settings;
  for (const origin of origins) {
    liveCheck.enabledOrigins = liveOriginsAfterSwitch(liveCheck.enabledOrigins, frameOrigins, origin, false, liveCheck.directOrigins);
    liveCheck.directOrigins = directOriginsAfterSwitch(liveCheck.directOrigins, origin, false, true);
  }
}

let lexicon: Promise<Lexicon> | undefined;

/**
 * English words in a Spanish, French or Portuguese text, or words of those
 * languages in an English one (`borrowed.ts`). The 1.2 MB word list is read
 * from the package only for a text in Spanish, French or Portuguese — English
 * needs none — once per worker. A failure costs the naming, not the action.
 */
async function findBorrowedWords(text: string): Promise<string[]> {
  const base = baseLanguage(text);
  if (base === 'en') return foreignWordsInEnglish(text);
  if (!isBorrowedBase(base)) return [];
  lexicon ??= loadLexicon(async (file) => {
    const response = await fetch(chrome.runtime.getURL(`lexicon/${file}`));
    if (!response.ok) throw new Error(`lexicon/${file}: HTTP ${response.status}`);
    return response.arrayBuffer();
  });
  try {
    return borrowedWords(text, await lexicon);
  } catch (error) {
    lexicon = undefined;
    console.warn('ProofKey: could not read the word list', error);
    return [];
  }
}

async function loadRecentLanguages(): Promise<string[]> {
  return readRecentLanguages((await chrome.storage.local.get(RECENT_LANGUAGES_KEY))[RECENT_LANGUAGES_KEY]);
}

async function runAction(
  actionId: string,
  text: string,
  signal?: AbortSignal,
  requestedLanguage?: unknown,
): Promise<Result<RunResult>> {
  if (!text.trim()) return { ok: false, error: 'Nothing to work on.' };

  const settings = await loadSettings();
  const action = findAction(settings, actionId);
  if (!action) return { ok: false, error: `Unknown action "${actionId}".` };
  // A shortcut, the default-action command or a stale menu can still name an
  // action the active connection does not offer — disabled or not. Say why
  // rather than run a prompt measured not to hold on this model.
  if (!runsOnActiveConnection(settings, action)) {
    const inBrowser = activeConnection(settings)?.transport === 'in_browser';
    return {
      ok: false,
      error: inBrowser
        ? `"${action.label}" is not offered on the in-browser model: measured on it, it did not do what its prompt promises. Fix grammar, bullet points and Translate work there; for the rest, add a provider with an API key in settings.`
        : `"${action.label}" is not offered on Chrome's built-in model: measured on it, it did not do what its prompt promises. Fix grammar and Translate work there; for the rest, add a provider with an API key in settings.`,
    };
  }

  // Gated on the token still being there after composition rather than on the
  // action's id, so a user who edits Translate's prompt to name a language
  // outright stops being asked for one, and a custom action that uses the token
  // gets the same check for free.
  // A language picked from the Translate submenu replaces the settings' one for
  // this run only. It may become prompt text, so it is held to the menu's own
  // offer again here rather than trusted because it arrived in a message.
  const chosen = runLanguage(requestedLanguage, resolveTargetLanguage(settings.profile), await loadRecentLanguages());
  if ('error' in chosen) return { ok: false, error: chosen.error };
  const profile = chosen.language ? { ...settings.profile, translateLanguage: chosen.language } : settings.profile;

  const keepsMixture = KEEPS_BORROWED_WORDS.has(action.id);
  const borrowed = keepsMixture ? await findBorrowedWords(text) : [];
  const parts = keepsMixture ? mixedClauses(text) : [];
  const numberedExpand =
    action.id === 'expand' && !action.systemPrompt.includes(TARGET_LANGUAGE) && parts.length > 0
      ? splitMixedClauses(text)
      : undefined;
  const systemPrompt = composeSystemPrompt(action, profile, text, borrowed, parts);
  if (systemPrompt.includes(TARGET_LANGUAGE)) {
    return {
      ok: false,
      error: `"${action.label}" needs a language. Set one under Profile in the options page.`,
    };
  }

  // On Chrome's built-in model Translate is Chrome's own translator, not a
  // prompt to Nano. No backup chain: it is a different engine, not a failed
  // request to retry elsewhere. (runsOnActiveConnection already kept an edited
  // Translate prompt off this connection.)
  const active = activeConnection(settings);
  if (active?.transport === 'chrome_builtin' && action.id === 'translate') {
    try {
      const translated = await translateText(text, resolveTargetLanguage(profile), active.label, signal);
      void noteUsage(active.id, {});
      if (chosen.language) await rememberLanguage(chosen.language, resolveTargetLanguage(settings.profile));
      return {
        ok: true,
        value: {
          text: keepOuterWhitespace(text, dropAddedTrailingSpaces(text, translated.trim())),
          servedBy: active.label,
          fallbackErrors: [],
          title: actionTitle(action, resolveTargetLanguage(profile)),
        },
      };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  try {
    let chain = connectionChain(settings);
    let result: ChainResult;
    const fallbackErrors: ChainResult['fallbackErrors'] = [];
    let notice: string | undefined;

    if (numberedExpand) {
      // Expand on clause-mixed text: ask for each same-language part on its own
      // numbered line in one request so the model does not leak the other
      // language beside the original words (issue #1).
      const firstReq = composeNumberedExpandPrompt(action, profile, text, borrowed, numberedExpand.segments, false);
      result = await runCounted(chain, {
        systemPrompt: firstReq.systemPrompt,
        userText: firstReq.userText,
        signal,
      });
      fallbackErrors.push(...result.fallbackErrors);
      notice = await keepMovedModel(result);
      chain = withServedConnection(chain, result);

      const parsed = parseNumberedExpandReply(result.text, numberedExpand.segments.length);
      if (parsed) {
        let joined = reassembleExpandedClauses(numberedExpand.lead, numberedExpand.segments, parsed);
        if (result.connection.temperature !== 0 && lostMixture(text, joined)) {
          const retryReq = composeNumberedExpandPrompt(action, profile, text, borrowed, numberedExpand.segments, true);
          const again = await runCounted(chain, {
            systemPrompt: retryReq.systemPrompt,
            userText: retryReq.userText,
            signal,
          }).catch((err: unknown) => {
            if (err instanceof DOMException && err.name === 'AbortError') throw err;
            return undefined;
          });
          const parsedAgain = again ? parseNumberedExpandReply(again.text, numberedExpand.segments.length) : undefined;
          if (again && parsedAgain) {
            const joinedAgain = reassembleExpandedClauses(numberedExpand.lead, numberedExpand.segments, parsedAgain);
            if (!lostMixture(text, joinedAgain)) {
              joined = joinedAgain;
              result = again;
              fallbackErrors.push(...again.fallbackErrors);
              notice = (await keepMovedModel(again)) ?? notice;
            }
          }
        }
        result = { ...result, text: joined };
      } else {
        // Model broke the numbered-line contract: fall back cleanly to the plain
        // single-text prompt rather than returning numbered lines to the page.
        const plain = await runCounted(chain, { systemPrompt, userText: text, signal });
        result = plain;
        fallbackErrors.push(...plain.fallbackErrors);
        notice = (await keepMovedModel(plain)) ?? notice;
      }
    } else {
      result = await runCounted(chain, { systemPrompt, userText: text, signal });
      fallbackErrors.push(...result.fallbackErrors);
      notice = await keepMovedModel(result);
      chain = withServedConnection(chain, result);

      // Fix grammar keeps the author's words. A reply that shares almost none of
      // them is another language — a small model does this on text too broken to
      // recognise — and writing it over the author's text is the worst outcome.
      // Asked once more with the rule restated at the end; if it still leaves the
      // language, the text is left as it was.
      if (keepsAuthorsWords(action) && changedLanguage(text, result.text)) {
        result = await runCounted(chain, {
          systemPrompt: `${systemPrompt}\n\n${SAME_LANGUAGE_RETRY_NOTE}`,
          userText: text,
          signal,
        });
        fallbackErrors.push(...result.fallbackErrors);
        notice = (await keepMovedModel(result)) ?? notice;
        if (changedLanguage(text, result.text)) {
          return {
            ok: false,
            error: `${action.label} came back in a different language from your text, so ProofKey left your text as it was. Try again, or use a provider with a key.`,
          };
        }
      }

      // A text that switches language clause by clause, rewritten all in one of
      // them, is asked for once more, told that the first rewrite did that
      // (`askAgainForMixture`): on Gemini 2.5 Flash, Expand, that kept the
      // mixture in 26 of 59 such second requests against 10 of 59 sent
      // unchanged (MODELS.md). At temperature 0 nothing is sent again.
      if (parts.length > 0 && result.connection.temperature !== 0 && lostMixture(text, result.text)) {
        // The first reply is still a rewrite the user can read and refuse, so a
        // failed second request does not cost them it.
        const again = await runCounted(chain, {
          systemPrompt: askAgainForMixture(systemPrompt),
          userText: text,
          signal,
        }).catch((err: unknown) => {
          if (err instanceof DOMException && err.name === 'AbortError') throw err;
          return undefined;
        });
        if (again && !lostMixture(text, again.text)) {
          result = again;
          fallbackErrors.push(...again.fallbackErrors);
          notice = (await keepMovedModel(again)) ?? notice;
        }
      }
    }

    // Remembered only once it worked, so a language that failed is not offered
    // first next time. A pick equal to the settings' language is already listed.
    if (chosen.language && action.systemPrompt.includes(TARGET_LANGUAGE)) {
      await rememberLanguage(chosen.language, resolveTargetLanguage(settings.profile));
    }

    return {
      ok: true,
      value: {
        text: keepOuterWhitespace(text, dropAddedTrailingSpaces(text, result.text.trim())),
        servedBy: result.connection.label,
        fallbackErrors,
        notice,
        title: actionTitle(action, resolveTargetLanguage(profile)),
      },
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

const rememberLanguage = createRecentLanguageRecorder(
  loadRecentLanguages,
  async (recents) => {
    await chrome.storage.local.set({ [RECENT_LANGUAGES_KEY]: recents });
  },
);

/** Fix grammar with its own prompt: the one action whose reply must share the author's words. */
function keepsAuthorsWords(action: WritingAction): boolean {
  const fixGrammar = BUILT_IN_ACTIONS.find((a) => a.id === 'fix-grammar');
  return action.id === 'fix-grammar' && action.systemPrompt === fixGrammar?.systemPrompt;
}

async function explain(
  original: string,
  replacement: string,
  signal?: AbortSignal,
): Promise<Result<RunResult>> {
  const settings = await loadSettings();
  try {
    const result = await runCounted(connectionChain(settings), {
      systemPrompt: composeExplainPrompt(settings.profile),
      userText: `Written: ${original}\nSuggested: ${replacement}`,
      signal,
    });
    const notice = await keepMovedModel(result);
    return {
      ok: true,
      value: {
        text: result.text.trim(),
        servedBy: result.connection.label,
        fallbackErrors: result.fallbackErrors,
        notice,
      },
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Tells one set of rules from another without handing the page what they say, or an address that can carry a token. */
async function fingerprint(value: unknown): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function buildContentState(sender: chrome.runtime.MessageSender): Promise<ContentState> {
  const settings = await loadSettings();
  const origin = senderOrigin(sender);
  const liveTarget = liveChain(settings)[0];

  return {
    actions: offeredActions(settings).map((action) => ({ id: action.id, label: action.label })),
    defaultActionId: settings.defaultActionId,
    // Gated on the origin, not just on the registration: the content script is
    // also injected on demand by the menu and the toolbar button, and a page
    // reached that way must not start listening for keys because of it.
    shortcuts: origin && settings.shortcutOrigins.includes(origin) ? shortcutBindings(settings) : [],
    liveEnabled:
      !!origin &&
      settings.liveCheck.enabledOrigins.includes(origin) &&
      !settings.liveCheck.blockedOrigins.includes(origin),
    debounceMs: settings.liveCheck.debounceMs,
    settleMs: settleDelayMs(settings.liveCheck.debounceMs, liveTarget),
    minChars: settings.liveCheck.minChars,
    maxSentencesPerRequest: settings.liveCheck.maxSentencesPerRequest,
    dictionary: settings.liveCheck.dictionary,
    neverFlag: settings.profile.neverFlag,
    autoCorrect: settings.liveCheck.autoCorrect === true,
    capitaliseSentences: settings.liveCheck.capitaliseSentences !== false,
    englishVarietyPinned: !!settings.profile.varieties?.['en'],
    configured: [...connectionChain(settings), ...liveChain(settings)].some((c) => validateConnection(c) === null),
    checkSignature: await fingerprint({
      conn: liveTarget ? [liveTarget.id, liveTarget.model, liveTarget.baseUrl, liveTarget.transport] : null,
      profile: {
        styleGuide: settings.profile.styleGuide,
        neverFlag: settings.profile.neverFlag,
        nativeLanguage: settings.profile.nativeLanguage,
        varieties: settings.profile.varieties,
      },
    }),
  };
}

/**
 * One clearing timer per tab (-1 for no tab): a shared one, reset by a failure
 * in a second tab within 4 s, left the first tab's "!" up for good.
 */
const badgeTimers = new Map<number, ReturnType<typeof setTimeout>>();

/** The only feedback channel available when no content script could be injected. */
async function flashBadge(text: string, color: string, tabId?: number): Promise<void> {
  const key = tabId ?? -1;
  clearTimeout(badgeTimers.get(key));
  const target = tabId !== undefined ? { tabId } : {};
  await chrome.action.setBadgeBackgroundColor({ ...target, color });
  await chrome.action.setBadgeText({ ...target, text });
  badgeTimers.set(
    key,
    setTimeout(() => {
      badgeTimers.delete(key);
      void chrome.action.setBadgeText({ ...target, text: '' });
    }, 4000),
  );
}

// ------------------------------------------------------------ local usage

/**
 * Local only, like the rating state: request and token counts per connection
 * and the last live-check failure, for the toolbar popup. Serialised, because
 * a batch check and its per-sentence fallbacks finish together and each would
 * otherwise overwrite the others' count.
 */
let usageQueue: Promise<unknown> = Promise.resolve();

function updateUsage(mutate: (state: UsageState) => UsageState | null): Promise<UsageState> {
  const next = usageQueue.then(async () => {
    const state = normalizeUsageState((await chrome.storage.local.get(USAGE_STORAGE_KEY))[USAGE_STORAGE_KEY]);
    const changed = mutate(state);
    if (changed) await chrome.storage.local.set({ [USAGE_STORAGE_KEY]: changed });
    return changed ?? state;
  });
  usageQueue = next.catch(() => undefined);
  return next;
}

/**
 * `runCompletion` with every request it sends counted, the ones that failed
 * included (`RunOptions.onAttempt`): counting only the reply that came back
 * left out a refused primary, a retired model's first request and a reply
 * thrown away for being cut short, each of which the provider may bill.
 */
function runCounted(chain: Connection[], request: CompletionRequest): Promise<ChainResult> {
  return runCompletion(chain, request, {
    onAttempt: (attempt) => void noteUsage(attempt.connectionId, attempt),
  });
}

/** Never throws: a counter that cannot be written must not cost the user the result. */
async function noteUsage(connectionId: string, tokens: { inputTokens?: number; outputTokens?: number }): Promise<void> {
  try {
    await updateUsage((state) => recordUsage(state, connectionId, tokens));
  } catch (error) {
    console.warn('[ProofKey] could not count usage', error);
  }
}

async function noteLiveError(providerLabel: string, message: string, connectionId?: string): Promise<void> {
  try {
    await updateUsage((state) => recordLiveError(state, providerLabel, message, Date.now(), connectionId));
  } catch (error) {
    console.warn('[ProofKey] could not record the live-check error', error);
  }
}

async function noteLiveSuccess(): Promise<void> {
  try {
    // Most checks succeed with nothing to clear; only write when there is.
    await updateUsage((state) => (state.lastLiveError ? clearLiveError(state) : null));
  } catch (error) {
    console.warn('[ProofKey] could not clear the live-check error', error);
  }
}

function resetUsage(): Promise<UsageState> {
  return updateUsage(() => emptyUsageState());
}

// ------------------------------------------------------------ toolbar popup

type PopupRequest = Extract<
  ContentRequest,
  {
    type:
      | 'proofkey:popup-state'
      | 'proofkey:set-active-connection'
      | 'proofkey:set-autocorrect'
      | 'proofkey:set-tab-live'
      | 'proofkey:reset-usage';
  }
>;

async function hasOrigin(pattern: string | null): Promise<boolean> {
  if (!pattern) return false;
  return chrome.permissions.contains({ origins: [pattern] }).catch(() => false);
}

async function handlePopup(message: PopupRequest): Promise<Result<unknown>> {
  switch (message.type) {
    case 'proofkey:popup-state':
      return { ok: true, value: await buildPopupState(message.tabId) };

    case 'proofkey:set-active-connection': {
      const connectionId = String(message.connectionId);
      let liveMoved = false;
      const found = await updateSettings(
        (settings) => {
          if (!settings.connections.some((c) => c.id === connectionId)) return false;
          const before = liveChain(settings)[0]?.id;
          settings.activeConnectionId = connectionId;
          liveMoved = liveChain(settings)[0]?.id !== before;
          return true;
        },
        (ok) => ok,
      );
      // The last failure was about the connection live checking just left; an
      // error stored by an earlier version carries no connection to tell by.
      if (found && liveMoved) await noteLiveSuccess();
      return found ? { ok: true, value: connectionId } : { ok: false, error: 'That provider is no longer in settings.' };
    }

    case 'proofkey:set-autocorrect': {
      const enabled = Boolean(message.enabled);
      await updateSettings((settings) => {
        settings.liveCheck.autoCorrect = enabled;
      });
      return { ok: true, value: enabled };
    }

    case 'proofkey:set-tab-live':
      return setTabLive(message.tabId, Boolean(message.enabled));

    case 'proofkey:reset-usage':
      await resetUsage();
      return { ok: true, value: null };
  }
}

async function buildPopupState(tabId?: number): Promise<PopupState> {
  const settings = await loadSettings();
  const usage = normalizeUsageState((await chrome.storage.local.get(USAGE_STORAGE_KEY))[USAGE_STORAGE_KEY]);

  const connections: PopupConnection[] = await Promise.all(
    settings.connections.map(async (conn) => {
      const problem = validateConnection(conn);
      const hostPattern = originPattern(conn);
      return {
        id: conn.id,
        label: conn.label,
        model: conn.model,
        presetId: conn.presetId,
        transport: conn.transport,
        usable: problem === null,
        problem,
        needsHostPermission: hostPattern ? !(await hasOrigin(hostPattern)) : false,
        hostPattern,
      };
    }),
  );

  const tab =
    typeof tabId === 'number'
      ? await chrome.tabs.get(tabId).catch(() => undefined)
      : (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  // A file:// page is injectable but has no origin to remember a switch for.
  const origin = tab?.id && isInjectableUrl(tab.url) ? httpOrigin(tab.url) : null;
  const hostPattern = origin ? originMatchPattern(origin) : null;
  const blocked = !!origin && settings.liveCheck.blockedOrigins.includes(origin);
  const site: PopupSiteState = {
    injectable: origin !== null,
    origin,
    host: origin ? new URL(origin).host : null,
    liveEnabled: !!origin && settings.liveCheck.enabledOrigins.includes(origin) && !blocked,
    blocked,
    permissionGranted: await hasOrigin(hostPattern),
    hostPattern,
  };

  // Opening the popup grants `activeTab` for this tab. If live checking is
  // already switched on for this site, heal a tab whose script was orphaned
  // across an in-place extension update (or opened before enabling).
  if (site.liveEnabled && tab?.id) {
    await ensureContentScript(tab, 0);
  }

  const pinned = settings.liveCheck.connectionId;
  return {
    connections,
    activeConnectionId: activeConnection(settings)?.id ?? settings.activeConnectionId,
    liveConnectionId: pinned && settings.connections.some((c) => c.id === pinned) ? pinned : null,
    autoCorrect: settings.liveCheck.autoCorrect,
    site,
    usage: {
      today: summarizeUsage(usage.today),
      total: summarizeUsage(usage.total),
      lastLiveError: liveErrorFor(usage.lastLiveError, liveChain(settings)[0]?.id),
    },
  };
}

/**
 * The popup's switch: the same stored change as the in-page one (`setLive`),
 * for the tab the popup was opened on. Turning it on also brings the script
 * into the tab now — it reads the switch when it mounts and on every storage
 * change, so nothing needs sending to it afterwards.
 */
async function setTabLive(tabId: number, enabled: boolean): Promise<Result<TabLiveResult>> {
  const tab = typeof tabId === 'number' ? await chrome.tabs.get(tabId).catch(() => undefined) : undefined;
  const origin = httpOrigin(tab?.url);
  const pattern = origin ? originMatchPattern(origin) : null;
  if (!tab?.id || !origin || !isInjectableUrl(tab.url)) {
    return { ok: false, error: 'Live checking cannot run on this page.' };
  }

  await updateSettings((settings) => {
    // Frame origins allowed from this page follow it, as with the in-page switch.
    settings.liveCheck.enabledOrigins = liveOriginsAfterSwitch(
      settings.liveCheck.enabledOrigins,
      settings.frameOrigins,
      origin,
      enabled,
      settings.liveCheck.directOrigins,
    );
    // The tab's own origin: the popup switches the top-level page.
    settings.liveCheck.directOrigins = directOriginsAfterSwitch(settings.liveCheck.directOrigins, origin, enabled, true);
    // Switching it on from the toolbar is a clearer request than an old "never here".
    if (enabled) settings.liveCheck.blockedOrigins = settings.liveCheck.blockedOrigins.filter((o) => o !== origin);
  });
  if (enabled) await ensureContentScript(tab, 0);

  return { ok: true, value: { liveEnabled: enabled, permissionGranted: await hasOrigin(pattern) } };
}
