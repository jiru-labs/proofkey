import {
  answersInvoke,
  askWorker,
  failureNeedsSettings,
  type ContentState,
  type RunResult,
  type SiteGrant,
  type SiteOffer,
  type WorkerRequest,
} from '../core/messages';
import { createFrameWatcher, innermostFocusedFrame } from './frames';
import { createShortcuts } from './keys';
import { createLive, type ExternalEditOutcome, type LiveController } from './live';
import { noteApplied } from './review';
import { createResultPanel, type ResultPanel } from './result';
import { applyToTarget, deepActiveElement, holdFocus, readTarget, targetIsCurrent, watchPasswords, type EditTarget } from './target';
import { toast } from './toast';
import css from './ui.css?inline';

const HOST_ID = 'proofkey-root';
const mountedFlag = globalThis as { __proofkeyMounted?: boolean };

let shadow: ShadowRoot | null = null;

function ui(): ShadowRoot {
  if (shadow && shadow.host.isConnected) return shadow;
  shadow = null;

  const existing = document.getElementById(HOST_ID);
  if (existing?.shadowRoot) {
    shadow = existing.shadowRoot;
    return shadow;
  }

  const host = document.createElement('div');
  host.id = HOST_ID;
  // The host itself must not affect layout — everything inside is fixed-position.
  host.style.cssText = 'all: initial; position: static;';
  shadow = host.attachShadow({ mode: 'open' });

  const style = document.createElement('style');
  style.textContent = css;
  shadow.append(style);

  host.addEventListener(REPLACED_EVENT, () => onReplaced?.());
  document.documentElement.append(host);
  return shadow;
}

/** `REPLACED_EVENT` in background/injection.ts, which dispatches it on an orphan's root. */
const REPLACED_EVENT = 'proofkey:replaced';
let onReplaced: (() => void) | null = null;

// ---------------------------------------------------------------- messages

if (!mountedFlag.__proofkeyMounted) {
  mountedFlag.__proofkeyMounted = true;
  mount();
}

function mount(): void {
/**
 * An extension update leaves this script running in the open page with nothing
 * behind it: every message to the worker throws. The worker puts a new script
 * in the pages it may reach (`reviveOpenTabs`), and this one has to go, or it
 * takes the shortcut before the new one sees it and clears its underlines.
 *
 * Checked on the user's own events, in capture and before every other listener
 * here, and when the worker says it is being replaced.
 */
const USER_EVENTS = ['focusin', 'pointerdown', 'keydown', 'input'] as const;

function standDownIfOrphaned(event?: Event): void {
  if (chrome.runtime?.id) return;
  for (const type of USER_EVENTS) window.removeEventListener(type, standDownIfOrphaned, true);
  onReplaced = null;

  const wasOn = live?.isEnabled() || shortcuts.active();
  live?.destroy();
  stopWatchingPasswords();
  shortcuts.destroy();
  frames?.destroy();
  resultPanel?.destroy();
  // Being replaced, or the root already gone: the new script speaks from here
  // on, and `ui()` would build a second root.
  if (!event || !shadow?.host.isConnected) return;
  if (wasOn) {
    toast(shadow, {
      kind: 'info',
      sticky: true,
      // Switching it off or removing it looks the same from here.
      text: 'ProofKey was updated or switched off. Reload this page to use it here again.',
    });
  }
}

for (const type of USER_EVENTS) window.addEventListener(type, standDownIfOrphaned, true);
onReplaced = standDownIfOrphaned;
const stopWatchingPasswords = watchPasswords(document);

chrome.runtime.onMessage.addListener((message: WorkerRequest, _sender, sendResponse) => {
  switch (message.type) {
    case 'proofkey:ping':
      sendResponse(true);
      return false;

    case 'proofkey:invoke':
      void invoke(message.actionId, message.targetLanguage, message.broadcast === true, message.viaFrame === true);
      sendResponse(true);
      return false;

    case 'proofkey:toggle-live':
      void toggleLive(message.injected);
      sendResponse(true);
      return false;

    case 'proofkey:settings-changed':
      void refreshState();
      sendResponse(true);
      return false;
  }
});

// ------------------------------------------------------ live layer and keys

let live: LiveController | null = null;

const shortcuts = createShortcuts((actionId) => void invoke(actionId));

/**
 * Built lazily like the live layer: the shadow root is only appended when
 * something is going to be shown, and this shows nothing on a page the user
 * never set ProofKey up for.
 */
let frames: ReturnType<typeof createFrameWatcher> | null = null;

/**
 * Pulls the current settings and applies them to both in-page layers.
 *
 * The live controller is built once, on the first pull, because rebuilding it
 * would drop the sentence cache and re-check text that has already been paid
 * for. Bindings are cheap by comparison and are replaced wholesale each time.
 */
async function refreshState(): Promise<void> {
  const state = await askWorker<ContentState>({ type: 'proofkey:get-state' });
  if (!state.ok) return;

  shortcuts.setBindings(state.value.shortcuts);
  if (!live) live = createLive(ui(), state.value);
  else live.updateState(state.value);

  // Only on a page ProofKey was set up for. The script also arrives on demand,
  // from the menu or the toolbar button, and a page reached that way has
  // frames of its own — ads, embeds — that nobody asked about.
  if (!frames) frames = createFrameWatcher(ui());
  frames.setActive(state.value.liveEnabled || state.value.shortcuts.length > 0);
}

// Edits in the options page reach open tabs without a reload, in
// `proofkey:settings-changed`. A page kept for the Back button hears nothing.
window.addEventListener('pageshow', (event) => {
  if (event.persisted && chrome.runtime?.id) void refreshState();
});

async function toggleLive(injected: boolean): Promise<void> {
  if (!live) await refreshState();
  if (!live) return;

  // A click that had to bring the script in was made on a page where live
  // checking was not running, whatever the stored switch said. Flipping that
  // switch turned it off: the user saw nothing, clicked to get it back, and
  // was told "off". A click means "the thing I see changes", so here it runs.
  const next = injected && live.isEnabled() ? true : !live.isEnabled();
  if (window !== window.top) {
    live.setEnabled(next);
    return;
  }
  if (next !== live.isEnabled()) {
    const saved = await askWorker<boolean>({ type: 'proofkey:set-live', enabled: next });
    if (!saved.ok) {
      toast(ui(), { kind: 'error', text: saved.error });
      return;
    }
  }

  live.setEnabled(next);
  if (next && (await offerSite())) return;
  toast(ui(), {
    kind: 'ok',
    text: next
      ? 'Live checking is on for this site. Click into a text field to start.'
      : 'Live checking is off for this site.',
  });
}

/**
 * Offers the grant that keeps live checking on past this page load, when the
 * browser has not given ProofKey this site yet. Without it the toolbar click
 * reaches this one page only, and the next visit starts with nothing loaded.
 * Returns whether the offer was shown.
 */
async function offerSite(): Promise<boolean> {
  const answer = await askWorker<SiteOffer>({ type: 'proofkey:site-offer' });
  if (!answer.ok || !answer.value.needed) return false;

  const host = location.host;
  toast(ui(), {
    kind: 'info',
    sticky: true,
    text: `Live checking is on for this page. Allow ${host} to keep it on after the page reloads.`,
    action: { label: `Allow ${host}`, run: () => void grantSite(host) },
  });
  return true;
}

async function grantSite(host: string): Promise<void> {
  // No await before the request leaves: the click that ran this is the gesture
  // the permission prompt needs, and it does not wait for anything.
  const pending = askWorker<SiteGrant>({ type: 'proofkey:site-grant' });
  const dismiss = toast(ui(), { kind: 'busy', text: `Asking the browser about ${host}…`, sticky: true });
  const result = await pending;
  dismiss();

  if (!result.ok) {
    toast(ui(), {
      kind: 'error',
      text: result.error,
      action: { label: 'Open settings', run: () => void askWorker({ type: 'proofkey:open-options' }) },
    });
    return;
  }
  toast(ui(), {
    kind: result.value.granted ? 'ok' : 'info',
    text: result.value.granted
      ? `${host} is allowed. Live checking stays on here from now on.`
      : `${host} was not allowed, so live checking lasts until this page reloads.`,
  });
}

void refreshState();

// ------------------------------------------------------------------ action

let running = false;

/** Built on first use, like the live layer: most pages never show a result. */
let resultPanel: ResultPanel | null = null;

function results(): ResultPanel {
  resultPanel ??= createResultPanel(ui(), {
    copy: copyToClipboard,
    copyFailed: () =>
      toast(ui(), { kind: 'error', text: 'Could not access the clipboard on this page.' }),
  });
  return resultPanel;
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function showClipboardFallback(text: string, kind: 'ok' | 'info' | 'error', copiedMessage: string, uncopiedMessage: string): void {
  void copyToClipboard(text).then((copied) => {
    if (copied) {
      toast(ui(), { kind, text: copiedMessage });
      return;
    }
    toast(ui(), {
      kind: kind === 'ok' ? 'info' : kind,
      sticky: true,
      text: uncopiedMessage,
      action: {
        label: 'Copy result',
        run: () => {
          void copyToClipboard(text).then((ok) =>
            toast(ui(), {
              kind: ok ? 'ok' : 'error',
              text: ok ? 'Copied to your clipboard.' : 'Could not access the clipboard on this page.',
            }),
          );
        },
      },
    });
  });
}

async function invoke(actionId: string, targetLanguage?: string, broadcast = false, viaFrame = false): Promise<void> {
  if (running) return;
  // The keyboard command reaches every frame; which of them act is
  // `answersInvoke`'s to say. The top frame keeps focus while it is inside a
  // child frame, so it still answers for one it has to offer a grant for.
  if (!answersInvoke(broadcast, window === window.top, document.hasFocus())) return;

  // A menu click made in a frame the script cannot reach, or the keyboard
  // command with the caret in a frame. This page's own selection, which stays
  // when the user clicks into a frame, is not what either was on: reading it
  // first ran a paid action, and could rewrite, text the user had left here.
  const active = deepActiveElement();
  const inFrame = viaFrame || (broadcast && active?.localName === 'iframe');
  const target = inFrame ? null : readTarget();
  if (!target) {
    // The cursor may well be in a text field — one inside a frame on another
    // origin, where this copy of the script cannot see it. If that frame is
    // set up, its own copy is handling this invocation and there is nothing to
    // say here; if it is not, the user just asked for an action in a place
    // ProofKey cannot reach, which is exactly when to offer the grant.
    //
    // A menu click handed over from such a frame looks through frames on this
    // page's own origin too: only this frame was sent the click, and the one
    // out of reach can sit inside one of them.
    const focused = viaFrame ? innermostFocusedFrame() : active?.localName === 'iframe' ? (active as HTMLIFrameElement) : null;
    if (focused) {
      if (!frames) frames = createFrameWatcher(ui());
      await frames.offerFor(focused);
      return;
    }
    // In a multi-frame broadcast, unfocused sibling frames have nothing to report.
    if (window !== window.top && !document.hasFocus()) return;
    toast(ui(), {
      kind: 'error',
      // The click was in a frame, not on this page: a selection here is beside the point.
      text: viaFrame
        ? 'ProofKey cannot reach the frame you clicked in. Click into its text field, then try again.'
        : 'Select some text, or put the cursor in a text field first.',
    });
    return;
  }
  if (!target.text.trim()) {
    toast(ui(), { kind: 'error', text: 'That field is empty.' });
    return;
  }

  running = true;
  // A new action supersedes the last answer; it would otherwise stay up beside
  // text that is no longer the selection.
  resultPanel?.hide();
  // Suspend live checking and auto-correction on this field while the shortcut
  // runs, so a pause check never races, double-bills, or edits text out from
  // under the rewrite before it lands.
  const writableNode = target.kind === 'readonly' ? null : target.node;
  let editOutcome: ExternalEditOutcome | undefined;
  if (writableNode) live?.beginExternalEdit(writableNode);
  const dismiss = toast(ui(), { kind: 'busy', text: 'Working…', sticky: true });

  try {
    const result = await askWorker<RunResult>({
      type: 'proofkey:run',
      actionId,
      text: target.text,
      ...(targetLanguage ? { targetLanguage } : {}),
    });
    dismiss();

    if (!result.ok) {
      showFailure(result.error);
      return;
    }

    // A provider that answers with nothing -- an empty completion, or a refusal
    // that trims away to nothing -- would otherwise be written straight over the
    // target, deleting exactly the text the user picked out. Nothing downstream
    // catches this: `runAction` validates the text going *out* and returns
    // `result.text.trim()` without ever checking that anything came back.
    //
    // Note this is only safe as an emptiness check. A length-ratio guard would
    // be wrong here, because `summarize` and `simplify` are supposed to come
    // back much shorter than they went in.
    if (!result.value.text.trim()) {
      toast(ui(), {
        kind: 'error',
        text: `${result.value.servedBy} returned nothing, so your text was left as it was.`,
      });
      return;
    }

    // Read-only selections (e.g. Translate or Summarize on webpage prose) cannot
    // be written back, so the result is shown beside the text it is about and
    // copied only if the user asks.
    if (target.kind === 'readonly') {
      const fallback = result.value.fallbackErrors[0];
      const suffix = [
        fallback ? `Via ${result.value.servedBy} — ${fallback.label} failed.` : '',
        result.value.notice,
      ]
        .filter(Boolean)
        .join(' ');
      const panel = results();
      panel.show({
        title: result.value.title || 'ProofKey',
        text: result.value.text,
        anchor: target.range,
        note: suffix || undefined,
      });
      if (panel.isOpen()) return;
      // The text the result is about has left the page, so there is nowhere to
      // point at: hand it over the old way rather than lose it.
      showClipboardFallback(
        result.value.text,
        'ok',
        ['Copied to your clipboard.', suffix].filter(Boolean).join(' '),
        ['Result ready (clipboard access was blocked).', suffix].filter(Boolean).join(' '),
      );
      return;
    }

    // Right as it was, or already in the language asked for: "Applied." over
    // text that did not change says a job was done that was not.
    if (result.value.text === target.text) {
      const fallback = result.value.fallbackErrors[0];
      toast(ui(), {
        kind: 'info',
        text: [
          fallback ? `Via ${result.value.servedBy} — ${fallback.label} failed.` : '',
          'The answer is the same text, so nothing was changed.',
          result.value.notice,
        ].filter(Boolean).join(' '),
      });
      return;
    }

    // The round-trip takes seconds and the user can type through it. `target`
    // was read before the request went out, so writing now would land the
    // rewrite over text the model never saw. `applyToTarget` refuses this too;
    // catching it here is only so the message can say what actually happened.
    if (!targetIsCurrent(target)) {
      showClipboardFallback(
        result.value.text,
        'error',
        'The text changed while this was running, so the result was copied to your clipboard instead.',
        'The text changed while this was running, and the page blocked clipboard access.',
      );
      return;
    }

    const returnFocus = holdFocus(target.node, active);
    const applied = await applyToTarget(target, result.value.text).finally(returnFocus);
    if (!applied) {
      // Rather than lose the result, hand it over so it can still be pasted.
      // Said only when it is true: an editor can take part of a write and refuse
      // to take it back, and "would not accept" over a changed field sends the
      // user off believing their text is untouched.
      const untouched = targetIsCurrent(target);
      showClipboardFallback(
        result.value.text,
        'error',
        untouched
          ? 'This editor would not accept the text, so it was copied to your clipboard instead.'
          : 'This editor changed the text in a way ProofKey could not check. Look it over before you send it; the result is on your clipboard.',
        untouched
          ? 'This editor would not accept the text, and the page blocked clipboard access.'
          : 'This editor changed the text in a way ProofKey could not check. Look it over before you send it.',
      );
      return;
    }

    editOutcome = {
      applied: true,
      actionId,
      start: target.start,
      end: target.end,
      original: target.text,
      replacement: result.value.text,
    };

    const fallback = result.value.fallbackErrors[0];
    // Counted either way; asked only over a clean result, never over news that
    // a connection failed or had its model moved.
    if (await noteApplied(ui(), !fallback && !result.value.notice)) return;
    toast(ui(), {
      kind: 'ok',
      text: [
        fallback ? `Applied via ${result.value.servedBy} — ${fallback.label} failed.` : 'Applied.',
        result.value.notice,
      ].filter(Boolean).join(' '),
    });
  } catch (error) {
    dismiss();
    showFailure(error instanceof Error ? error.message : String(error));
  } finally {
    if (writableNode) live?.endExternalEdit(writableNode, editOutcome);
    running = false;
  }
}

function showFailure(message: string): void {
  toast(ui(), {
    kind: 'error',
    text: message,
    action: failureNeedsSettings(message)
      ? { label: 'Open settings', run: () => void askWorker({ type: 'proofkey:open-options' }) }
      : undefined,
  });
}
}

export type { EditTarget };
