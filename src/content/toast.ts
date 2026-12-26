import { deepActiveElement, isTextInput, outermostEditableHost } from './target';

export interface ToastOptions {
  text: string;
  kind: 'info' | 'ok' | 'error' | 'busy';
  /** Stays until dismissed by the returned function. */
  sticky?: boolean;
  action?: { label: string; run: () => void };
  /** Shortest time on screen, for a message whose button matters more than its words. */
  minMs?: number;
}

/** How long a short message stays; nothing goes sooner. */
const AUTO_DISMISS_MS = 4500;
/**
 * Reading time per word. Adults read English silently at about 240 words a
 * minute; 300 ms a word is a slower pace, for readers in a second language and
 * for a message that turns up while they were looking at their own text.
 * Brave's built-in-model message is 41 words and went after the flat 4.5 s.
 */
const MS_PER_WORD = 300;
/** What is left once the pointer or focus leaves: they have seen it by then. */
const AFTER_HOLD_MS = 3000;

function readingTime(text: string): number {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  return Math.max(AUTO_DISMISS_MS, 1500 + words * MS_PER_WORD);
}

/** Gap between the toast and the field it hangs off, and from the viewport's edges. */
const GAP = 8;

interface Entry {
  node: HTMLElement;
  timer: number | undefined;
  /** Stops following the field; set only while the toast is anchored to one. */
  unanchor?: () => void;
}

let current: Entry | null = null;

/**
 * The field being written in, if any: the toast is placed against it. With
 * focus inside a frame, the frame: Gmail's and Outlook's composers are frames,
 * Send sits beside them, and a toast drawn out here (the offer to allow the
 * frame's origin) went to the corner, onto Send.
 */
function focusedField(): HTMLElement | null {
  const active = deepActiveElement();
  if (isTextInput(active)) return active;
  if (active instanceof HTMLElement && active.isContentEditable) return outermostEditableHost(active);
  if (active?.localName === 'iframe') return active as HTMLElement;
  return null;
}

/**
 * Puts the toast next to the field instead of in the viewport's bottom-right
 * corner, which is where WhatsApp Web, Gmail, Slack, ChatGPT, Messenger and
 * Telegram keep their Send button: "Applied." used to land on the very button
 * the user was reaching for. Above the field, start-aligned with it, so it
 * reads as being about that text and covers neither the text nor the controls
 * beside it; below when there is no room above; at the top of the viewport
 * when neither fits. Without a visible field the CSS corner stands, and for a
 * frame with no room above or below: a frame that fills the page is the whole
 * editor, and its top is where its own toolbar is.
 */
function place(node: HTMLElement, field: HTMLElement): void {
  const { style } = node;
  // Back to the CSS default first, so the width measured is the one the toast
  // takes on its own, not one squeezed by a previous `left` near the edge.
  style.removeProperty('left');
  style.removeProperty('top');
  style.removeProperty('right');
  style.removeProperty('bottom');

  const viewWidth = document.documentElement.clientWidth;
  const viewHeight = document.documentElement.clientHeight;
  const anchor = field.getBoundingClientRect();
  const visible =
    field.isConnected &&
    anchor.width > 0 &&
    anchor.height > 0 &&
    anchor.bottom > 0 &&
    anchor.right > 0 &&
    anchor.top < viewHeight &&
    anchor.left < viewWidth;
  if (!visible) return;

  // pk-rise animates translateY only, so the box measures true on its first frame.
  const { width, height } = node.getBoundingClientRect();
  const rtl = getComputedStyle(field).direction === 'rtl';
  const start = rtl ? anchor.right - width : anchor.left;
  const left = Math.min(Math.max(start, GAP), Math.max(GAP, viewWidth - GAP - width));

  let top: number;
  if (anchor.top >= height + 2 * GAP) top = anchor.top - GAP - height;
  else if (anchor.bottom + GAP + height + GAP <= viewHeight) top = anchor.bottom + GAP;
  else if (field.localName === 'iframe') return;
  else top = GAP;

  style.setProperty('left', `${left}px`);
  style.setProperty('top', `${top}px`);
  style.setProperty('right', 'auto');
  style.setProperty('bottom', 'auto');
}

/**
 * Keeps the toast against the field while the page scrolls or resizes under
 * it, and while the field itself grows: a WhatsApp or Slack composer grows
 * upward as lines are typed, and would slide its new top line under the toast.
 */
function follow(node: HTMLElement, field: HTMLElement): () => void {
  let frame = 0;
  const update = (): void => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      place(node, field);
    });
  };
  const options = { capture: true, passive: true } as const;
  window.addEventListener('scroll', update, options);
  window.addEventListener('resize', update, options);
  const observer = new ResizeObserver(update);
  observer.observe(field);
  return () => {
    if (frame) cancelAnimationFrame(frame);
    observer.disconnect();
    window.removeEventListener('scroll', update, options);
    window.removeEventListener('resize', update, options);
  };
}

/** Whether a message is on screen now, so something less urgent can wait its turn. */
export function toastShowing(): boolean {
  return current !== null;
}

/** Shows a single transient message; returns a function that removes it. */
export function toast(root: ShadowRoot, options: ToastOptions): () => void {
  dismissCurrent();

  const node = document.createElement('div');
  node.className = `pk-toast pk-toast--${options.kind}${options.action ? ' pk-toast--with-action' : ''}`;
  node.setAttribute('role', options.kind === 'error' ? 'alert' : 'status');
  node.setAttribute('aria-live', options.kind === 'error' ? 'assertive' : 'polite');

  if (options.kind === 'busy') {
    const spinner = document.createElement('span');
    spinner.className = 'pk-spinner';
    node.append(spinner);
  }

  const label = document.createElement('span');
  label.className = 'pk-toast__text';
  label.textContent = options.text;
  node.append(label);

  if (options.action) {
    const button = document.createElement('button');
    button.className = 'pk-toast__action';
    button.type = 'button';
    button.textContent = options.action.label;
    // Dismissed first: an action that shows a toast of its own would otherwise
    // have it removed a moment later by this very handler, and a click that
    // asks the browser for a permission was left looking like nothing happened.
    //
    // Only a click from the user: the shadow root is open, so a page script can
    // reach this button and call `.click()` on it, and an action here asks for
    // a site grant, switches a setting on or opens a tab. Enter and Space on
    // the focused button are trusted clicks too.
    button.addEventListener('click', (event) => {
      if (!event.isTrusted) return;
      dismissCurrent();
      options.action?.run();
    });
    node.append(button);
  }

  const close = document.createElement('button');
  close.className = 'pk-toast__close';
  close.type = 'button';
  close.textContent = '×';
  close.setAttribute('aria-label', 'Dismiss');
  close.addEventListener('click', dismissCurrent);
  node.append(close);

  root.append(node);

  const entry: Entry = { node, timer: undefined };
  current = entry;

  const field = focusedField();
  if (field) {
    place(node, field);
    entry.unanchor = follow(node, field);
  }

  if (!options.sticky) {
    let progressBar: HTMLSpanElement | null = null;
    if (options.action) {
      progressBar = document.createElement('span');
      progressBar.className = 'pk-toast__progress';
      progressBar.setAttribute('aria-hidden', 'true');
      node.append(progressBar);
    }

    const startProgress = (ms: number): void => {
      if (!progressBar) return;
      // Replacing the bar restarts the CSS keyframe cleanly without forcing a sync layout flush.
      const fresh = document.createElement('span');
      fresh.className = 'pk-toast__progress pk-toast__progress--run';
      fresh.setAttribute('aria-hidden', 'true');
      fresh.style.setProperty('--pk-toast-ms', `${ms}ms`);
      progressBar.replaceWith(fresh);
      progressBar = fresh;
    };

    const schedule = (ms: number): void => {
      clearTimeout(entry.timer);
      entry.timer = window.setTimeout(dismissCurrent, ms);
      startProgress(ms);
    };
    // Held while the pointer rests on it or focus is inside it, so a message can
    // be finished and its button reached, whatever its length.
    let hovered = false;
    let focused = false;
    const hold = (): void => {
      clearTimeout(entry.timer);
      entry.timer = undefined;
      node.classList.add('pk-toast--held');
    };
    const release = (): void => {
      if (!hovered && !focused && current === entry) {
        node.classList.remove('pk-toast--held');
        schedule(AFTER_HOLD_MS);
      }
    };
    node.addEventListener('pointerenter', () => {
      hovered = true;
      hold();
    });
    node.addEventListener('pointerleave', () => {
      hovered = false;
      release();
    });
    node.addEventListener('focusin', () => {
      focused = true;
      hold();
    });
    node.addEventListener('focusout', () => {
      focused = false;
      release();
    });
    schedule(Math.max(readingTime(options.text), options.minMs ?? 0));
  }

  // Scoped to this toast so a slow `Working…` dismiss handle never removes a
  // newer toast that already replaced it.
  return () => {
    if (current === entry) dismissCurrent();
  };
}

function dismissCurrent(): void {
  if (!current) return;
  if (current.timer !== undefined) clearTimeout(current.timer);
  current.unanchor?.();
  current.node.remove();
  current = null;
}
