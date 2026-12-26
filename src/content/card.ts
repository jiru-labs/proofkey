import { askWorker, type RunResult } from '../core/messages';
import type { Suggestion } from '../core/types';

export interface CardHandlers {
  apply(suggestion: Suggestion): void;
  dismiss(suggestion: Suggestion): void;
  addToDictionary(suggestion: Suggestion): void;
  applyAll(): void;
}

export interface CardNav {
  index: number;
  total: number;
  step(delta: -1 | 1): void;
}

export interface SuggestionCard {
  show(suggestion: Suggestion, anchor: DOMRect, nav?: CardNav): void;
  /**
   * Re-anchors an open card without redrawing it. Editing an earlier sentence
   * shifts the word this one points at; re-rendering would work too, but it
   * would throw away an explanation the user just waited for.
   */
  move(anchor: DOMRect): void;
  hide(): void;
  isOpen(): boolean;
  currentId(): string | null;
  destroy(): void;
}

const GAP = 8;
const WIDTH = 320;

export function createCard(shadow: ShadowRoot, handlers: CardHandlers): SuggestionCard {
  const root = document.createElement('div');
  root.className = 'pk-card';
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-label', 'Writing suggestion');
  root.hidden = true;
  shadow.append(root);

  let open: Suggestion | null = null;
  let lastAnchor: DOMRect | null = null;

  function hide(): void {
    open = null;
    lastAnchor = null;
    root.hidden = true;
    root.replaceChildren();
  }

  function position(anchor: DOMRect): void {
    lastAnchor = anchor;
    // Measure actual card dimensions (fallback to WIDTH when unlaid out) so
    // narrow viewports and expanded explanations never clip off-screen.
    const measured = root.getBoundingClientRect();
    const cardWidth = measured.width > 0 ? measured.width : Math.min(WIDTH, window.innerWidth - GAP * 2);
    const cardHeight = measured.height > 0 ? measured.height : 140;

    const below = anchor.bottom + GAP;
    const roomBelow = window.innerHeight - below - GAP;
    const maxLeft = Math.max(GAP, window.innerWidth - cardWidth - GAP);
    const left = Math.min(Math.max(GAP, anchor.left), maxLeft);

    root.style.left = `${left}px`;
    if (roomBelow < cardHeight && anchor.top > cardHeight + GAP) {
      root.style.top = '';
      root.style.bottom = `${Math.max(GAP, window.innerHeight - anchor.top + GAP)}px`;
    } else {
      root.style.bottom = '';
      root.style.top = `${Math.max(GAP, Math.min(below, window.innerHeight - cardHeight - GAP))}px`;
    }
  }

  function show(suggestion: Suggestion, anchor: DOMRect, nav?: CardNav): void {
    open = suggestion;
    root.replaceChildren();
    root.hidden = false;

    const header = document.createElement('div');
    header.className = 'pk-card__header';
    const category = document.createElement('span');
    category.className = `pk-chip pk-chip--${suggestion.severity}`;
    category.textContent = suggestion.category;
    header.append(category);

    const headerRight = document.createElement('div');
    headerRight.className = 'pk-card__header-right';

    if (nav && nav.total > 1) {
      const navBox = document.createElement('div');
      navBox.className = 'pk-card__nav';

      const prev = document.createElement('button');
      prev.className = 'pk-card__nav-btn pk-card__nav--prev';
      prev.type = 'button';
      prev.textContent = '‹';
      prev.title = 'Previous suggestion (Shift+F8)';
      prev.setAttribute('aria-label', 'Previous suggestion');
      prev.addEventListener('click', () => nav.step(-1));

      const pager = document.createElement('span');
      pager.className = 'pk-card__pager';
      pager.textContent = `${nav.index + 1} / ${nav.total}`;

      const next = document.createElement('button');
      next.className = 'pk-card__nav-btn pk-card__nav--next';
      next.type = 'button';
      next.textContent = '›';
      next.title = 'Next suggestion (F8)';
      next.setAttribute('aria-label', 'Next suggestion');
      next.addEventListener('click', () => nav.step(1));

      navBox.append(prev, pager, next);
      headerRight.append(navBox);
    }

    const close = document.createElement('button');
    close.className = 'pk-card__close';
    close.type = 'button';
    close.textContent = '×';
    close.title = 'Close (Esc)';
    close.setAttribute('aria-label', 'Close');
    close.addEventListener('click', hide);
    headerRight.append(close);
    header.append(headerRight);
    root.append(header);

    const change = document.createElement('div');
    change.className = 'pk-card__change';

    const before = document.createElement('span');
    before.className = 'pk-card__before';
    before.textContent = suggestion.original || '(nothing)';
    const arrow = document.createElement('span');
    arrow.className = 'pk-card__arrow';
    arrow.textContent = '→';
    const after = document.createElement('span');
    after.className = 'pk-card__after';
    after.textContent = suggestion.replacement || '(remove)';

    change.append(before, arrow, after);
    root.append(change);

    const explanation = document.createElement('p');
    explanation.className = 'pk-card__explanation';
    explanation.hidden = true;
    root.append(explanation);

    const actions = document.createElement('div');
    actions.className = 'pk-card__actions';

    const applyBtn = makeButton('Apply', 'primary', () => {
      handlers.apply(suggestion);
      hide();
    });
    applyBtn.title = 'Apply (Ctrl+Enter)';
    actions.append(applyBtn);

    // Only offered where it saves clicks: with one suggestion it is Apply.
    if (nav && nav.total > 1) {
      const applyAllBtn = makeButton(`Apply all (${nav.total})`, 'apply-all', () => {
        handlers.applyAll();
        hide();
      });
      applyAllBtn.title = `Apply all ${nav.total} suggestions`;
      actions.append(applyAllBtn);
    }

    actions.append(
      makeButton('Explain', 'ghost', async (button) => {
        button.disabled = true;
        button.textContent = 'Thinking…';
        const result = await askWorker<RunResult>({
          type: 'proofkey:explain',
          original: suggestion.original,
          replacement: suggestion.replacement,
        });
        if (open?.id !== suggestion.id) return;
        button.remove();
        explanation.hidden = false;
        explanation.textContent = result.ok ? result.value.text : result.error;
        if (lastAnchor) position(lastAnchor);
      }, { userOnly: true }),
      makeButton('Ignore', 'ghost', () => {
        handlers.dismiss(suggestion);
        hide();
      }),
    );

    if (suggestion.severity === 'spelling' && suggestion.original.trim()) {
      actions.append(
        makeButton('Always allow', 'ghost', () => {
          handlers.addToDictionary(suggestion);
          hide();
        }, { userOnly: true }),
      );
    }

    root.append(actions);
    position(anchor);
  }

  let swallowRepeatKey: 'Enter' | 'Escape' | null = null;

  const onKeydown = (event: KeyboardEvent) => {
    if (event.isComposing || event.keyCode === 229) return;
    // Enter or Escape still held down after closing the card: the repeats
    // would send the message or dismiss the page's own modal behind it.
    if (swallowRepeatKey && event.isTrusted) {
      if (event.repeat && event.key === swallowRepeatKey) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      swallowRepeatKey = null;
    }
    if (!open) return;
    if (event.key === 'Escape') {
      hide();
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.isTrusted) swallowRepeatKey = 'Escape';
    } else if (event.key === 'Enter' && event.ctrlKey && event.isTrusted) {
      // Ctrl only: on a Mac Cmd+Enter is Gmail's own send and must reach it.
      // Everywhere else that send is Ctrl+Enter, so the page must not see this
      // one: applying a fix would send the message with it. With the card
      // closed the next press is the page's again.
      // Trusted only: a page script's synthetic Ctrl+Enter must not write the
      // suggestion into the user's text.
      event.preventDefault();
      event.stopImmediatePropagation();
      swallowRepeatKey = 'Enter';
      handlers.apply(open);
      hide();
    }
  };
  window.addEventListener('keydown', onKeydown, true);

  return {
    show,
    move(anchor) {
      if (open) position(anchor);
    },
    hide,
    isOpen: () => open !== null,
    currentId: () => open?.id ?? null,
    destroy() {
      window.removeEventListener('keydown', onKeydown, true);
      root.remove();
    },
  };
}

/**
 * `userOnly` for a button that spends a request on the user's key or changes
 * their settings: the card sits in an open shadow root, so a page script can
 * reach the button and `.click()` it, and only the user's own click (Enter and
 * Space on the focused button included) is trusted.
 */
function makeButton(
  label: string,
  variant: 'primary' | 'ghost' | 'apply-all',
  run: (button: HTMLButtonElement) => void | Promise<void>,
  options: { userOnly?: boolean } = {},
): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `pk-btn pk-btn--${variant}`;
  button.textContent = label;
  button.addEventListener('click', (event) => {
    if (options.userOnly && !event.isTrusted) return;
    void run(button);
  });
  return button;
}
