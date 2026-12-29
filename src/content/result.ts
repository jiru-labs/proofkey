/**
 * The result of an action on text that cannot be written back: a translation of
 * a paragraph, a summary of an article. There is no field to put it in, so it is
 * shown in a small panel beside the selection, and copied only when asked. The
 * old behaviour — copy it silently and say so in a toast — left the user with a
 * clipboard they had not asked to have overwritten and a result they never saw.
 */

export interface ResultOptions {
  title: string;
  text: string;
  /** What the result is about; the panel sits beside it and follows it. */
  anchor: Range;
  /** Small print under the result: which connection served it, a fallback notice. */
  note?: string;
}

export interface ResultHandlers {
  copy(text: string): Promise<boolean>;
  copyFailed(): void;
}

export interface ResultPanel {
  show(options: ResultOptions): void;
  hide(): void;
  isOpen(): boolean;
  destroy(): void;
}

const GAP = 8;
const WIDTH = 380;
const COPIED_MS = 1500;

export function createResultPanel(shadow: ShadowRoot, handlers: ResultHandlers): ResultPanel {
  const root = document.createElement('div');
  root.className = 'pk-result';
  root.setAttribute('role', 'dialog');
  root.hidden = true;
  shadow.append(root);

  let anchor: Range | null = null;
  let copiedTimer: number | undefined;
  let swallowRepeats = false;

  function position(): void {
    if (!anchor) return;
    const bounds = anchor.getBoundingClientRect();
    // Content removed from under the panel: nothing left to point at.
    if (bounds.width === 0 && bounds.height === 0) {
      hide();
      return;
    }
    // Below the last line and above the first, not below the whole box: a
    // selection of several paragraphs is taller than the screen.
    const rects = [...anchor.getClientRects()].filter((r) => r.width > 0 || r.height > 0);
    const first = rects[0] ?? bounds;
    const last = rects[rects.length - 1] ?? bounds;

    const measured = root.getBoundingClientRect();
    const width = measured.width > 0 ? measured.width : Math.min(WIDTH, window.innerWidth - GAP * 2);
    const height = measured.height > 0 ? measured.height : 120;

    const left = Math.min(Math.max(GAP, first.left), Math.max(GAP, window.innerWidth - width - GAP));
    const roomBelow = window.innerHeight - last.bottom - GAP * 2;
    const roomAbove = first.top - GAP * 2;
    const top =
      height <= roomBelow || roomBelow >= roomAbove
        ? last.bottom + GAP
        : first.top - GAP - height;

    root.style.left = `${left}px`;
    root.style.top = `${Math.max(GAP, Math.min(top, window.innerHeight - height - GAP))}px`;
  }

  function hide(): void {
    anchor = null;
    clearTimeout(copiedTimer);
    root.hidden = true;
    root.replaceChildren();
    document.removeEventListener('pointerdown', onPointerdown, true);
    window.removeEventListener('scroll', position, true);
    window.removeEventListener('resize', position);
  }

  function onKeydown(event: KeyboardEvent): void {
    if (event.isComposing || event.keyCode === 229) return;
    // As on the suggestion card: Escape still held down after closing the
    // panel would dismiss the page's own modal behind it.
    const heldOn = swallowRepeats && event.isTrusted && event.repeat && event.key === 'Escape';
    if (event.isTrusted && !heldOn) swallowRepeats = false;
    if (!heldOn) {
      if (root.hidden || event.key !== 'Escape') return;
      hide();
      swallowRepeats = event.isTrusted;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
  }
  // Kept while the panel is closed, for those repeats.
  document.addEventListener('keydown', onKeydown, true);

  // The panel lives in a shadow root, so a listener on the document sees every
  // event retargeted to the host; the composed path says what was really hit.
  function onPointerdown(event: PointerEvent): void {
    if (!event.composedPath().includes(root)) hide();
  }

  function show(options: ResultOptions): void {
    hide();
    anchor = options.anchor;
    root.setAttribute('aria-label', options.title);

    const header = document.createElement('div');
    header.className = 'pk-result__header';
    const title = document.createElement('span');
    title.className = 'pk-result__title';
    title.textContent = options.title;
    const close = document.createElement('button');
    close.className = 'pk-result__close';
    close.type = 'button';
    close.textContent = '×';
    close.setAttribute('aria-label', 'Close');
    close.addEventListener('click', hide);
    header.append(title, close);

    const body = document.createElement('div');
    body.className = 'pk-result__body';
    // A translation can be right-to-left whatever the page around it is.
    body.dir = 'auto';
    // A scrolling region must be reachable from the keyboard.
    body.tabIndex = 0;
    body.textContent = options.text;

    const footer = document.createElement('div');
    footer.className = 'pk-result__footer';
    const copy = document.createElement('button');
    copy.className = 'pk-result__copy';
    copy.type = 'button';
    copy.textContent = 'Copy';
    copy.addEventListener('click', () => {
      void handlers.copy(options.text).then((ok) => {
        if (!ok) {
          handlers.copyFailed();
          return;
        }
        // Gone with the panel: the label is read back only while it is open.
        if (root.hidden || !copy.isConnected) return;
        copy.textContent = 'Copied';
        clearTimeout(copiedTimer);
        copiedTimer = window.setTimeout(() => {
          copy.textContent = 'Copy';
        }, COPIED_MS);
      });
    });
    footer.append(copy);
    if (options.note) {
      const note = document.createElement('span');
      note.className = 'pk-result__note';
      note.textContent = options.note;
      footer.append(note);
    }

    root.replaceChildren(header, body, footer);
    root.hidden = false;
    position();
    // `position` hides the panel when there is nothing to point at, which also
    // takes the listeners off; only a panel still open needs them.
    if (root.hidden) return;

    document.addEventListener('pointerdown', onPointerdown, true);
    window.addEventListener('scroll', position, { capture: true, passive: true });
    window.addEventListener('resize', position);
  }

  return {
    show,
    hide,
    isOpen: () => !root.hidden,
    destroy() {
      hide();
      document.removeEventListener('keydown', onKeydown, true);
      root.remove();
    },
  };
}
