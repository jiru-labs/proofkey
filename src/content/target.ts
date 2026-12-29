import { diffWords, type Change } from '../core/diff';

/**
 * Reading text out of a page and writing it back is the part that breaks
 * extensions. Three rules here:
 *
 * 1. Never assign `.value` directly. Frameworks that control an input track the
 *    value on their own instance; a raw assignment updates the DOM and is then
 *    reverted on the next render. `execCommand('insertText')` goes through the
 *    browser's own editing path, which fires the events frameworks listen for
 *    and — just as importantly — leaves the user's undo history intact.
 *
 * 2. Never mutate the DOM of a rich text editor. Slate, ProseMirror, Lexical and
 *    Quill all reconcile against their own model and will fight or crash. The
 *    same `insertText` path is what a keystroke would have done, so they accept it
 *    — all but Slate, which needs the event itself (`hearsOnlyBeforeInput`).
 *
 * 3. In rich text, replace only what changed. Selecting a whole block and
 *    inserting a flat string deletes every tag inside it — bold, links, list
 *    structure. Diffing the rewrite against the original and rewriting just the
 *    changed span leaves the surrounding markup untouched.
 *
 * 4. One action, one undo. Every `execCommand` is its own undo transaction, so
 *    an edit issued as N commands costs N presses of Ctrl+Z to take back. The
 *    user pressed one shortcut and expects one undo to restore what they wrote.
 */

type TextInput = HTMLInputElement | HTMLTextAreaElement;

export type EditTarget =
  | { kind: 'input'; node: TextInput; start: number; end: number; text: string; context?: { before: string; after: string } }
  /** Offsets index the flattened text of the editable host, not the DOM. */
  | { kind: 'contenteditable'; node: HTMLElement; start: number; end: number; text: string; context?: { before: string; after: string } }
  /**
   * Selected page text we can read but not write back to. `range` is a copy of
   * the selection, so a result can be shown beside the text it is about even
   * after the user clicks elsewhere and the selection is gone.
   */
  | { kind: 'readonly'; text: string; range: Range };

/** `<input>` types that behave like a text box and expose a selection. */
const TEXTUAL_INPUT_TYPES = new Set(['text', 'search', 'url', 'tel', 'email', '']);

/** Fields whose contents should never be sent anywhere. */
const SENSITIVE =
  /password|passwd|passcode|passphrase|one[-_\s]?time[-_\s]?code|credit[-_\s]?card|card[-_\s]?num(?:ber)?|cc[-_\s]?(?:num(?:ber)?|csc|exp|code)|cvv|cvc|new-password|current-password|secret|api[-_\s]?key/i;

/**
 * The same, for what goes in a box on a form. Looked for in the names after
 * `spaced`, so `txtPwd` and `card_no` read as words, and short ones have to be
 * a whole word: "otp" is in "footprint". `pin` and `pass` only end a name
 * (`user_pass`), since a "pin-draft-title" is somebody's text.
 */
const SENSITIVE_BOX = new RegExp(
  [
    '\\b(?:pwd|passwort|kennwort|wachtwoord|senha|mfa|2fa|totp|iban|ssn|card no)\\b',
    '\\botp|otp\\b',
    '\\b(?:security|verification|recovery|backup) (?:code|key|phrase)\\b',
    '\\b(?:seed phrase|private key|access token|auth token|social security)\\b',
    'contrase(?:ñ|n)a|mot de passe|пароль|密码|密碼|パスワード|비밀번호',
    'n[uú]mero d[eo] (?:la |el )?(?:tarjeta|cart[aã]o)|num[eé]ro de (?:la )?carte|kartennummer',
  ].join('|'),
  'i',
);
const SENSITIVE_NAME_END = /(?:^| )(?:pin|pass)(?: ?\d+)?$/i;

const spaced = (name: string): string => name.normalize('NFC').replace(/([a-z\d])([A-Z])/g, '$1 $2').replace(/[-_.\s[\]:]+/g, ' ').trim();

/**
 * Boxes that hold a password whatever they look like now. "Show password"
 * makes the box an ordinary text field with the password still in it, or puts
 * another box in its place, and neither need say so in its name.
 */
const heldPassword = new WeakSet<Element>();
/** The names and ids of the password boxes met on this page, for a box drawn again later. */
const passwordNames = new Set<string>();

function notePassword(node: HTMLInputElement): void {
  heldPassword.add(node);
  for (const name of [node.name, node.id]) if (name) passwordNames.add(name);
}

const inputsIn = (nodes: NodeList, selector: string): HTMLInputElement[] =>
  [...nodes].flatMap((node) => {
    if (!(node instanceof Element)) return [];
    const inside = [...node.querySelectorAll<HTMLInputElement>(selector)];
    return node.matches(selector) ? [node as HTMLInputElement, ...inside] : inside;
  });

/**
 * Keeps track of the password boxes of a page: one focused, turned into another
 * type, or taken out as a text box with the same value goes in. A shadow root is
 * followed from the first time the focus is in it; `document` hears nothing of
 * what changes inside.
 */
export function watchPasswords(root: Document): () => void {
  const roots = new Set<Document | ShadowRoot>();
  const observer = new MutationObserver((records) => {
    const removed: HTMLInputElement[] = [];
    for (const { type, target, oldValue, removedNodes } of records) {
      if (type === 'childList') removed.push(...inputsIn(removedNodes, 'input[type="password" i]'));
      else if (target instanceof HTMLInputElement && oldValue?.toLowerCase() === 'password') notePassword(target);
    }
    if (removed.length === 0) return;
    removed.forEach(notePassword);
    const values = new Set(removed.map((node) => node.value).filter(Boolean));
    for (const { addedNodes } of records) {
      for (const node of inputsIn(addedNodes, 'input')) if (values.has(node.value)) heldPassword.add(node);
    }
  });
  const onFocus = (event: Event): void => {
    const path = event.composedPath();
    for (const node of path) if (node instanceof ShadowRoot) follow(node);
    if (path[0] instanceof HTMLInputElement && path[0].type === 'password') notePassword(path[0]);
  };
  const follow = (at: Document | ShadowRoot): void => {
    if (roots.has(at)) return;
    roots.add(at);
    // On each root: focus going from one box to another inside it stays inside.
    at.addEventListener('focusin', onFocus, true);
    observer.observe(at, { subtree: true, childList: true, attributes: true, attributeFilter: ['type'], attributeOldValue: true });
  };
  follow(root);
  return () => {
    for (const at of roots) at.removeEventListener('focusin', onFocus, true);
    roots.clear();
    observer.disconnect();
  };
}

/** Whether this one-line box holds a password without being a password box. */
function holdsPassword(node: HTMLInputElement): boolean {
  if (heldPassword.has(node)) return true;
  if ([node.name, node.id].some((name) => name && passwordNames.has(name))) return true;
  // A text box drawn as dots, by CSS or by a font made of them.
  const style = getComputedStyle(node);
  const dots = style.getPropertyValue('-webkit-text-security');
  if ((dots && dots !== 'none') || /password|text-security|dotsfont/i.test(style.fontFamily)) {
    notePassword(node);
    return true;
  }
  // Two boxes kept alike, a password and its text twin, one shown at a time.
  const root = node.getRootNode() as Document | ShadowRoot;
  return !!node.value && [...root.querySelectorAll<HTMLInputElement>('input[type="password" i]')].some(
    (other) => other.form === node.form && other.value === node.value,
  );
}

const BLOCK_TAGS = new Set([
  'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DD', 'DIV', 'DL', 'DT', 'FIELDSET',
  'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'HEADER', 'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'TABLE',
  'TD', 'TH', 'TR', 'UL',
]);

// ------------------------------------------------------------- flattening

interface Chunk {
  node: Text;
  start: number;
  end: number;
}

export interface FlatText {
  text: string;
  chunks: Chunk[];
  /**
   * Non-editable islands (mention chips, embeds) as [start, end) spans of
   * `text`. Their text is kept — the model must see "I talked to @Ana" — but
   * no chunk covers it, so no range endpoint can land inside one.
   */
  islands: { start: number; end: number }[];
}

/**
 * Concatenates the editable's text nodes into one string, remembering where
 * each came from, so a plain-text offset can be turned back into a DOM Range.
 * Block boundaries and `<br>` become newlines; those positions belong to no
 * text node and are therefore not editable targets.
 */
const SKIPPED_TAGS = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT']);

export function flatten(root: HTMLElement): FlatText {
  const chunks: Chunk[] = [];
  const islands: { start: number; end: number }[] = [];
  let text = '';
  // The outermost non-editable island being walked through, if any. Its text
  // stays in `text` but gets no chunk, so no surgical range can start or end
  // inside the chip. Nested `contenteditable="false"` elements belong to the
  // outermost one.
  let island: Element | null = null;
  let islandStart = 0;
  const blockStack: Element[] = [];
  let needBreak = false;

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (node.nodeType === Node.ELEMENT_NODE) {
        const el = node as Element;
        // Skip non-content / Slate sentinel nodes outright: their text is
        // never part of the field. A `contenteditable="false"` island is
        // handled in the loop below, which keeps its text but no chunks.
        if (SKIPPED_TAGS.has(el.tagName) || el.hasAttribute('data-slate-zero-width')) {
          return NodeFilter.FILTER_REJECT;
        }
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  let node: Node | null;
  while ((node = walker.nextNode()) !== null) {
    // The walker yields the island and then its subtree in order, so the
    // first node it yields outside it ends the island.
    if (island && !island.contains(node)) {
      islands.push({ start: islandStart, end: text.length });
      island = null;
    }
    while (blockStack.length > 0 && !blockStack[blockStack.length - 1]!.contains(node)) {
      blockStack.pop();
      if (text.length > 0 && !text.endsWith('\n')) needBreak = true;
    }
    if (node.nodeType === Node.TEXT_NODE) {
      const value = (node as Text).data;
      if (!value) continue;
      if (needBreak) {
        if (value.startsWith('\n')) needBreak = false;
        else if (value.trim() !== '') {
          text += '\n';
          needBreak = false;
        }
      }
      if (!island) chunks.push({ node: node as Text, start: text.length, end: text.length + value.length });
      text += value;
      continue;
    }

    const element = node as Element;
    if (!island && element.getAttribute('contenteditable') === 'false') {
      island = element;
      islandStart = text.length;
    }
    if (element.tagName === 'BR') {
      // Lexical manages its own line breaks; counting the placeholder it draws
      // puts phantom newlines into flat text.
      if (element.hasAttribute('data-lexical-managed-linebreak')) continue;
      // A trailing placeholder <br> only pads a block that already has text:
      // `<div>text<br></div>` is one line, not two. When the block is
      // otherwise empty the break IS the line — Gmail's `<div><br></div>`
      // between two paragraphs is a blank line the model has to see too.
      const block = element.parentElement;
      const trailing =
        element.classList.contains('ProseMirror-trailingBreak') ||
        (!needBreak && element.nextSibling === null && block !== null && BLOCK_TAGS.has(block.tagName));
      if (trailing && (block?.textContent ?? '').trim() !== '') {
        needBreak = false;
        continue;
      }
      needBreak = false;
      text += '\n';
    } else if (BLOCK_TAGS.has(element.tagName)) {
      if (text.length > 0 && !text.endsWith('\n')) text += '\n';
      needBreak = false;
      blockStack.push(element);
    }
  }
  if (island) islands.push({ start: islandStart, end: text.length });

  return { text, chunks, islands };
}

function locate(flat: FlatText, offset: number, affinity: 'start' | 'end' = 'start'): { node: Text; offset: number } | null {
  let fallback: { node: Text; offset: number } | null = null;
  for (const chunk of flat.chunks) {
    if (offset < chunk.start || offset > chunk.end) continue;
    const hit = { node: chunk.node, offset: offset - chunk.start };
    // Prefer the interior of the chunk matching the endpoint's direction so a
    // range starting right after `<strong>foo</strong>` lands in `"bar"` rather
    // than at the end of `<strong>`, which would leak bold onto plain text.
    if (affinity === 'start' && offset < chunk.end) return hit;
    if (affinity === 'end' && offset > chunk.start) return hit;
    fallback ??= hit;
  }
  return fallback;
}

export function rangeFor(flat: FlatText, start: number, end: number): Range | null {
  const collapsed = start === end;
  const from = locate(flat, start, 'start');
  const to = collapsed ? from : locate(flat, end, 'end');
  if (!from || !to) return null;

  const range = document.createRange();
  try {
    range.setStart(from.node, from.offset);
    range.setEnd(to.node, to.offset);
  } catch {
    return null;
  }
  return range;
}

function nearestChunkOffset(flat: FlatText, node: Node, affinity: 'start' | 'end'): number | null {
  const after = flat.chunks.find((c) => node.compareDocumentPosition(c.node) & Node.DOCUMENT_POSITION_FOLLOWING);
  const before = flat.chunks.filter((c) => node.compareDocumentPosition(c.node) & Node.DOCUMENT_POSITION_PRECEDING).at(-1);
  if (affinity === 'start') return after ? after.start : before ? before.end : null;
  return before ? before.end : after ? after.start : null;
}

export function offsetOfPoint(
  flat: FlatText,
  node: Node,
  offset: number,
  affinity: 'start' | 'end' = 'start',
): number | null {
  if (node.nodeType === Node.TEXT_NODE) {
    const chunk = flat.chunks.find((candidate) => candidate.node === node);
    if (chunk) return chunk.start + Math.min(offset, chunk.node.data.length);

    // Text the field does not count: Slate's zero-width sentinel on a blank
    // line, the text of a mention chip. A selection starting on the blank line
    // above a paragraph is an everyday drag, and leaving it unmapped widened the
    // target to the whole field. Resolve it to the nearest counted text on the
    // side the endpoint faces: a start to the first text after it, an end to
    // the last text before it.
    return nearestChunkOffset(flat, node, affinity);
  }

  // An element point means "before child N of this element", and it is what a
  // browser reports whenever a selection crosses a block boundary — triple-
  // clicking one paragraph of an email gives exactly that. Returning null here
  // made `readTarget` treat the selection as unmappable and fall back to the
  // whole field, so selecting one paragraph and running an action silently
  // rewrote every paragraph. Resolve the point instead.
  const children = [...node.childNodes];

  // Forwards from the point: the first text this position sits before.
  for (const child of children.slice(offset)) {
    const chunk = flat.chunks.find((c) => child === c.node || child.contains(c.node));
    if (chunk) return chunk.start;
  }

  // Nothing textual after it, so the point is at the end of this element's text.
  const last = flat.chunks.filter((c) => node.contains(c.node)).at(-1);
  if (last) return last.end;

  // No counted text inside at all: a non-editable island, or the blank line a
  // drag ended on. As for uncounted text above, the nearest text on the side
  // the endpoint faces, never the whole field.
  return nearestChunkOffset(flat, node, affinity);
}

// ------------------------------------------------------------------ read

/** `document.activeElement` stops at a shadow boundary; walk through it. */
export function deepActiveElement(): Element | null {
  let node = document.activeElement;
  while (node?.shadowRoot?.activeElement) node = node.shadowRoot.activeElement;
  return node;
}

/**
 * Writing takes the focus into the field, and the user may have gone on to
 * another while the provider answered: what they typed next landed in the
 * field they had left. Called before a write into `node`, it returns what puts
 * the focus and the caret back. `from` is where the focus was when the action
 * was asked for; still there, nobody has moved.
 *
 * A rich editor is written over several frames, and a key pressed in one of
 * them goes where the user was typing as well: `settleSelected` sees it and
 * gives the write up. Shift and the like do not stop the write, so they must
 * not move the focus from under it either.
 */
export function holdFocus(node: Element, from: Element | null): () => void {
  const held = deepActiveElement();
  if (!(held instanceof HTMLElement) || held === from || held === document.body || node.contains(held)) return () => {};
  const selection = window.getSelection();
  const range = selection?.rangeCount ? selection.getRangeAt(0).cloneRange() : null;
  const giveBack = (): void => {
    const now = deepActiveElement();
    // Only from where the write left it: a click made meanwhile stands.
    if (!held.isConnected || !now || !node.contains(now)) return;
    held.focus({ preventScroll: true });
    if (!range || !held.contains(range.startContainer) || !held.contains(range.endContainer)) return;
    selection?.removeAllRanges();
    selection?.addRange(range);
  };
  const onKeydown = (event: KeyboardEvent): void => {
    if (event.isTrusted && !['Shift', 'Control', 'Alt', 'Meta'].includes(event.key)) giveBack();
  };
  window.addEventListener('keydown', onKeydown, true);
  return () => {
    window.removeEventListener('keydown', onKeydown, true);
    giveBack();
  };
}

export function isTextInput(node: Element | null): node is TextInput {
  if (node instanceof HTMLTextAreaElement) return !node.readOnly && !node.disabled;
  if (!(node instanceof HTMLInputElement)) return false;
  if (node.readOnly || node.disabled) return false;
  return TEXTUAL_INPUT_TYPES.has(node.type.toLowerCase());
}

export function isSensitive(node: Element): boolean {
  if (node instanceof HTMLInputElement && node.type.toLowerCase() === 'password') return true;
  if (node instanceof HTMLInputElement && holdsPassword(node)) return true;
  const box = node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement;
  const names = [node.getAttribute('autocomplete'), node.getAttribute('name'), node.id];
  const labels = [node.getAttribute('aria-label')];
  if (box) {
    labels.push(...[...(node.labels ?? [])].map((label) => label.textContent));
    const root = node.getRootNode() as Document | ShadowRoot;
    const ids = node.getAttribute('aria-labelledby')?.split(/\s+/).filter(Boolean) ?? [];
    labels.push(...ids.map((id) => root.getElementById?.(id)?.textContent ?? null));
    // Only of a one-line box: a longer one's is a sentence about what to write,
    // "never include your password" among them.
    if (node instanceof HTMLInputElement) labels.push(node.placeholder);
  }
  const signals = [...names, ...labels].filter((signal): signal is string => !!signal);
  if (SENSITIVE.test(signals.join(' '))) return true;
  if (/\botp|otp\b/i.test(signals.map(spaced).join(' '))) return true;
  return (
    box &&
    (signals.some((signal) => SENSITIVE_BOX.test(spaced(signal))) ||
      names.some((name) => !!name && SENSITIVE_NAME_END.test(spaced(name))))
  );
}

/**
 * What the user means by "this text": their selection if they made one,
 * otherwise the whole field they are working in.
 */
export function readTarget(): EditTarget | null {
  const active = deepActiveElement();

  if (active && isTextInput(active)) {
    if (isSensitive(active)) return null;

    let start = 0;
    let end = active.value.length;
    try {
      if (
        active.selectionStart !== null &&
        active.selectionEnd !== null &&
        active.selectionStart !== active.selectionEnd
      ) {
        start = active.selectionStart;
        end = active.selectionEnd;
      }
    } catch {
      // Some input types throw on selection access; the whole value is fine.
    }

    return { kind: 'input', node: active, start, end, text: active.value.slice(start, end) };
  }

  const selection = window.getSelection();

  if (selection && selection.rangeCount > 0 && !selection.isCollapsed) {
    const range = selection.getRangeAt(0);
    const host = closestEditableHost(range.commonAncestorContainer);

    if (host) {
      if (isSensitive(host)) return null;
      const flat = flatten(host);
      const start = offsetOfPoint(flat, range.startContainer, range.startOffset);
      const end = offsetOfPoint(flat, range.endContainer, range.endOffset, 'end');

      // A selection wholly inside a non-editable island (start >= end) is
      // readable, not writable; endpoints that cannot be mapped fall back to
      // the whole field.
      if (start !== null && end !== null) {
        if (start < end) {
          return { kind: 'contenteditable', node: host, start, end, text: flat.text.slice(start, end) };
        }
        return { kind: 'readonly', text: selection.toString(), range: range.cloneRange() };
      }
      return { kind: 'contenteditable', node: host, start: 0, end: flat.text.length, text: flat.text };
    }

    // A selection outside any editor: readable, but there is nothing to write to.
    return { kind: 'readonly', text: selection.toString(), range: range.cloneRange() };
  }

  if (active instanceof HTMLElement && active.isContentEditable) {
    const host = outermostEditableHost(active);
    if (!host || isSensitive(host)) return null;
    const flat = flatten(host);
    return { kind: 'contenteditable', node: host, start: 0, end: flat.text.length, text: flat.text };
  }

  return null;
}

/** Walks up to the outermost contiguous `isContentEditable` host around `node`. */
export function outermostEditableHost(node: Node): HTMLElement | null {
  let current: HTMLElement | null = node instanceof HTMLElement ? node : node.parentElement;
  while (current && !current.isContentEditable) current = current.parentElement;
  if (!current) return null;
  while (current.parentElement?.isContentEditable) current = current.parentElement;
  return current;
}

function closestEditableHost(node: Node): HTMLElement | null {
  return outermostEditableHost(node);
}

// ----------------------------------------------------------------- write

/**
 * Whether the field still holds the text this target was built from.
 *
 * Every write below indexes the field by offsets captured earlier — when a
 * suggestion card was rendered, or when Ctrl+Shift+K read the selection. The
 * user can move the text out from under them in the meantime by pasting,
 * undoing, or typing one more character, and writing anyway puts the
 * replacement over whatever happens to occupy those offsets now. A card left
 * open over a pasted-over field did exactly that: Apply turned "at noon" into
 * "at noI", because the offsets still pointed at where "ai" used to be.
 *
 * `target.text` has always carried the expectation. Nothing checked it.
 */
export function targetIsCurrent(target: EditTarget): boolean {
  if (target.kind === 'readonly') return false;
  // A composer the page drew again: the old field still holds the text, and
  // writing there is writing where nobody can see it.
  if (!target.node.isConnected) return false;
  const current = target.kind === 'input' ? target.node.value : flatten(target.node).text;
  if (target.start > current.length || target.end > current.length) return false;
  if (current.slice(target.start, target.end) !== target.text) return false;
  if (target.context) {
    const before = current.slice(Math.max(0, target.start - target.context.before.length), target.start);
    const after = current.slice(target.end, target.end + target.context.after.length);
    if (before !== target.context.before || after !== target.context.after) return false;
  }
  return true;
}

/** Returns false when the text could not be written, so the caller can fall back. */
export async function applyToTarget(target: EditTarget, text: string): Promise<boolean> {
  if (target.kind === 'readonly') return false;
  if (!targetIsCurrent(target)) return false;
  if (target.kind === 'input') return applyToInput(target.node, target.start, target.end, text);
  return applyToContentEditable(target, text);
}

/**
 * Waits for the editor to actually commit an edit.
 *
 * Frameworks queue DOM updates: Lexical (WhatsApp Web) applies `execCommand`
 * through its own model and flushes later. Reading the DOM straight after the
 * command shows the *previous* state, so a synchronous check passes no matter
 * how wrong the edit was. Two frames covers a microtask flush and the render
 * that follows it.
 */
function settle(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });
}

/**
 * `settle`, for the wait between selecting what to replace and writing over it.
 * False when the user pressed or clicked something in those frames and the
 * selection is no longer the one set here: an insert would then land where
 * they moved the caret, a second copy of the word in the wrong place.
 */
async function settleSelected(selection: Selection, restoreOnKey?: () => void): Promise<boolean> {
  const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
  let typed = false;
  let clicked = false;
  const onKeydown = (event: KeyboardEvent): void => {
    if (!event.isTrusted) return;
    if (!['Shift', 'Control', 'Alt', 'Meta'].includes(event.key)) {
      restoreOnKey?.();
      typed = true;
    }
  };
  const onPointerdown = (event: PointerEvent): void => {
    if (event.isTrusted) clicked = true;
  };
  window.addEventListener('keydown', onKeydown, true);
  window.addEventListener('pointerdown', onPointerdown, true);
  await settle();
  window.removeEventListener('keydown', onKeydown, true);
  window.removeEventListener('pointerdown', onPointerdown, true);
  if (typed) return false;
  // Only with a click: editors redraw the selection on their own, to
  // the same place under other nodes.
  return !clicked || (
    selection.anchorNode === anchorNode && selection.anchorOffset === anchorOffset &&
    selection.focusNode === focusNode && selection.focusOffset === focusOffset
  );
}

function applyToInput(node: TextInput, start: number, end: number, text: string): boolean {
  const before = node.value;
  const expected = before.slice(0, start) + text + before.slice(end);
  const { scrollTop, scrollLeft } = node;
  node.focus({ preventScroll: true });
  try {
    node.setSelectionRange(start, end);
  } catch {
    return false;
  }

  const applied = text ? document.execCommand('insertText', false, text) : document.execCommand('delete');
  if (applied && node.value === expected) {
    node.scrollTop = scrollTop;
    node.scrollLeft = scrollLeft;
    return true;
  }
  // If execCommand mutated the value into something unexpected (e.g. maxLength
  // truncation or a framework interceptor), do not write a second time on top.
  if (node.value !== before) return false;

  // execCommand is refused in a few editors. Fall back to the prototype setter,
  // which is what React's own value tracker reads, then announce the change.
  const prototype =
    node instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
  if (!setter) return false;

  setter.call(node, expected);
  node.dispatchEvent(new Event('input', { bubbles: true }));
  node.dispatchEvent(new Event('change', { bubbles: true }));
  try {
    node.setSelectionRange(start + text.length, start + text.length);
  } catch {
    /* ignore */
  }
  node.scrollTop = scrollTop;
  node.scrollLeft = scrollLeft;
  return node.value === expected;
}

/**
 * Applies the rewrite to the smallest region that changed, so formatting outside
 * it survives — but never trusts that it worked.
 *
 * Where it costs nothing, that region is one edit rather than one per changed
 * word, because every `execCommand` is a separate undo transaction. Four changed
 * words meant four presses of Ctrl+Z to take back a single shortcut, and five
 * when the surgical attempt was abandoned partway and the atomic replacement
 * landed on top of the edits already made. Reported from WhatsApp Web, where a
 * plain-text message is the whole field and collapsing is always free.
 *
 * It is only free when the span holds no markup of its own — replacing a range
 * containing a `<strong>` with a flat string deletes it. Where it does, the edits
 * stay separate and the extra presses come back with them. Costing the user their
 * bold to save a keystroke is the wrong way round.
 *
 * Framework-managed editors keep their own selection and document model. Lexical
 * (WhatsApp Web) and its relatives may apply an edit at the caret they remember
 * rather than the range we set, so text lands in the wrong place and nothing is
 * deleted — the text turns to noise. Because that cannot be detected up front,
 * every edit is verified against the text it should have produced, and the moment
 * reality diverges the surgical path is abandoned for one atomic replacement
 * whose result is checked too.
 *
 * The trade is deliberate: on a cooperative editor formatting is preserved, and
 * on a hostile one formatting is lost but the text is right. Wrong text is never
 * an acceptable outcome.
 */
async function applyToContentEditable(
  target: Extract<EditTarget, { kind: 'contenteditable' }>,
  replacement: string,
): Promise<boolean> {
  const { node, start, end } = target;
  const selection = window.getSelection();
  if (!selection) return false;

  const saved = Array.from({ length: selection.rangeCount }, (_, i) => selection.getRangeAt(i).cloneRange())
    .filter((range) => node.contains(range.startContainer) && node.contains(range.endContainer));
  let restored = false;
  const restoreOnce = (): void => {
    if (restored) return;
    restored = true;
    try {
      const live = saved.filter((range) => range.startContainer.isConnected && range.endContainer.isConnected);
      if (live.length > 0) {
        selection.removeAllRanges();
        for (const range of live) selection.addRange(range);
      } else if (selection.rangeCount > 0 && !selection.isCollapsed) {
        selection.collapseToEnd();
      }
    } catch {
      /* ignore */
    }
  };

  let userTouched = false;
  const onUserTouch = (event: Event): void => {
    if (!event.isTrusted) return;
    if (event instanceof KeyboardEvent && ['Shift', 'Control', 'Alt', 'Meta'].includes(event.key)) return;
    userTouched = true;
  };
  window.addEventListener('keydown', onUserTouch, true);
  window.addEventListener('pointerdown', onUserTouch, true);

  try {
    node.focus();

    const before = flatten(node).text;
    const original = before.slice(start, end);
    if (sameText(original, replacement)) return true;

    const changes = diffWords(original, replacement);
    // What the whole field must read afterwards. The surgical paths are judged
    // against all of it, not only the span they touched: an editor can put text
    // somewhere nobody asked it to, and a check that only reads the span misses it.
    const expected = before.slice(0, start) + replacement + before.slice(end);

    if (changes && changes.length > 0) {
      const span = changedSpan(changes, original);
      const flat = flatten(node);

      // Slate makes a paragraph of every line break it is handed, so a span over
      // one that was already there is written change by change, around it, when
      // `applyChanges` can: it takes a few changes, none adding a line break.
      const splits = span.text.includes('\n') && hearsOnlyBeforeInput(node) &&
        changes.length <= MAX_SURGICAL_EDITS && !changes.some((change) => change.replacement.includes('\n'));
      if (!splits && spanIsFlat(flat, start + span.start, start + span.end)) {
        const outcome = await applyOneEdit(node, selection, start, original, span, expected, restoreOnce);
        if (outcome !== 'fallback') return outcome === 'applied';
        if (userTouched) return false;
      } else if (changes.length <= MAX_SURGICAL_EDITS) {
        // Each surgical edit is a chance for an editor to place text somewhere we
        // did not ask for. A handful is worth the formatting it preserves; fifteen
        // is not, and a rewrite that large has usually restructured the text anyway.
        const outcome = await applyChanges(node, selection, start, original, changes, expected, restoreOnce);
        if (outcome !== 'fallback') return outcome === 'applied';
        if (userTouched) return false;
      }
    }

    // A selection inside the field is not the field. `selectAll` and one flat
    // insert rewrote every paragraph to put back the ones nobody selected, minus
    // their bold and their links; the atomic write stays inside the target when
    // it can, and the whole-field write is left for when it cannot.
    if (start > 0 || end < before.length) {
      const outcome = await replaceTargetOnly(node, selection, before, start, end, replacement, expected, restoreOnce);
      if (outcome !== 'fallback') return outcome === 'applied';
      if (userTouched) return false;
    }

    if (userTouched) return false;
    // Recomputed from the original text, so it is correct no matter how far the
    // surgical attempt got before it was abandoned.
    return replaceEverything(node, selection, expected, restoreOnce);
  } finally {
    window.removeEventListener('keydown', onUserTouch, true);
    window.removeEventListener('pointerdown', onUserTouch, true);
  }
}

/**
 * One atomic replacement of [start, end) and nothing else, for a target that
 * is part of the field. Whatever a surgical attempt left behind sits between
 * the untouched text before and after the target, so that is where the range
 * is taken from now.
 *
 * It ends as the surgical paths do, and for the same reasons. `abort` when the
 * field moves under the user while we wait to write. `fallback` when the text
 * around the target is not what we left there — Lexical (WhatsApp Web) writes
 * a surgical edit onto the empty line after a Shift+Enter, and only the
 * whole-field write takes that back out — or when our own write did not
 * produce the field we expected, which is what `insertText` does to a line
 * break in Lexical: it drops it.
 */
async function replaceTargetOnly(
  node: HTMLElement,
  selection: Selection,
  before: string,
  start: number,
  end: number,
  replacement: string,
  expected: string,
  restoreOnKey?: () => void,
): Promise<SurgicalOutcome> {
  node.focus();
  const head = before.slice(0, start);
  const tail = before.slice(end);
  const located = (): { flat: FlatText; to: number } | null => {
    const flat = flatten(node);
    const to = flat.text.length - tail.length;
    if (to < start) return null;
    if (!sameText(flat.text.slice(0, start), head) || !sameText(flat.text.slice(to), tail)) return null;
    return { flat, to };
  };

  const current = located();
  if (!current) return 'fallback';
  // A flat write over a chip turns it into plain text, as in `replaceEverything`.
  if (crossesIsland(current.flat, start, current.to)) return 'abort';
  const range = rangeFor(current.flat, start, current.to);
  if (!range) return 'fallback';

  selection.removeAllRanges();
  selection.addRange(range);
  // The same wait as the other paths: an editor that keeps its own selection
  // has to hear about this one before the insert, and the user may type in it.
  if (!(await settleSelected(selection, restoreOnKey))) return 'abort';
  const settled = located();
  if (!settled || settled.flat.text !== current.flat.text) return 'abort';

  // Offered first for the reason `replaceEverything` offers it: Lexical builds
  // real line breaks from it, over the selection it now holds.
  if (replacement.includes('\n') && offerReplacement(node, selection, replacement)) {
    await settle();
    return sameContent(flatten(node).text, expected) ? 'applied' : 'fallback';
  }

  if (!writeOverSelection(node, selection, replacement)) return refused(node, restoreOnKey);
  await settle();

  return sameContent(flatten(node).text, expected) ? 'applied' : 'fallback';
}

/**
 * Offers `text` as the `beforeinput` a browser's own spelling replacement
 * sends, over the current selection. True when the editor took it.
 *
 * Line breaks do not survive `execCommand('insertText')` in Lexical: it took
 * "one\ntwo" and wrote "onetwo", so a rewrite of a multi-line WhatsApp message
 * came back as one run-on line. Offered this way, Lexical builds real line
 * breaks in its model. (As `insertText` it kept the text but put the newlines
 * inside one text node; as `insertFromPaste` it claimed the event and wrote
 * nothing.) An editor that ignores the event leaves it unhandled.
 */
function offerReplacement(node: HTMLElement, selection: Selection, text: string): boolean {
  const transfer = new DataTransfer();
  transfer.setData('text/plain', text);
  const offer = new InputEvent('beforeinput', {
    // Nothing to put in its place is a deletion, which is its own input type.
    ...(text ? { inputType: 'insertReplacementText', dataTransfer: transfer } : { inputType: 'deleteContentBackward' }),
    // Slate writes over the range the event names, and only without one over
    // the selection it last heard about. Lexical keeps getting the event as it
    // was measured.
    ...(hearsOnlyBeforeInput(node) && selection.rangeCount > 0
      ? { targetRanges: [new StaticRange(selection.getRangeAt(0))] }
      : {}),
    bubbles: true,
    cancelable: true,
    composed: true,
  });
  node.dispatchEvent(offer);
  return offer.defaultPrevented;
}

/**
 * Slate (Discord) learns of an edit only from `beforeinput`, and Chrome sends
 * none for `execCommand`. The command still changed the page, so the correction
 * showed, every check here read it back and the toast said it was applied,
 * while the editor went on holding the old text: that is what a message sent,
 * and the next key typed put it back on screen. Measured 2026-12-28 on
 * slatejs.org by reading the editor's own model. ProseMirror, Lexical, Quill,
 * CKEditor 5 and Draft.js notice the command's change and keep it.
 *
 * The editor itself, not anything inside it: a caption in one of its void
 * blocks is a plain field that Slate does not listen to.
 */
function hearsOnlyBeforeInput(node: HTMLElement): boolean {
  return node.hasAttribute('data-slate-editor');
}

/**
 * How an attempt ends when the editor did not take the write. Slate gets no
 * other try: slate-react up to 0.74.2 reads "Chrome/159" as Chrome 15 and
 * ignores `beforeinput`, and the paste that the whole-field write ends in went
 * in at the caret its model last knew, a second copy inside the first. The
 * selection goes back too, or the next key would wipe the text it covers.
 */
function refused(node: HTMLElement, restoreSelection?: () => void): SurgicalOutcome {
  if (!hearsOnlyBeforeInput(node)) return 'fallback';
  restoreSelection?.();
  return 'abort';
}

/** Writes `text` over the selection, or deletes it when empty. False when the editor did not take it. */
function writeOverSelection(node: HTMLElement, selection: Selection, text: string): boolean {
  if (hearsOnlyBeforeInput(node)) return offerReplacement(node, selection, text);
  return text ? document.execCommand('insertText', false, text) : document.execCommand('delete');
}

const MAX_SURGICAL_EDITS = 4;

/**
 * Text equality as the user sees it, which is not codepoint equality.
 *
 * Browsers substitute U+00A0 for a space when an edit would otherwise leave one
 * collapsing at an element boundary: replacing "show" in
 * `<strong>report</strong> show` yields `report&nbsp;shows`. Nothing about the
 * rendered text changed, but an exact comparison reads it as corruption and
 * throws away a perfectly good edit. That is what sent the whole-field rewrite
 * down to `replaceEverything`, which then took the bold with it — the check
 * meant to protect the text was destroying the formatting instead.
 */
function sameText(a: string, b: string): boolean {
  // NFC as well, the equality `diffWords` uses: words that differ only in how
  // their accents are encoded are left as the field had them, so the field
  // after a correct edit need not match the model's code points.
  const seen = (text: string): string => text.replace(/\u00a0/g, ' ').normalize('NFC');
  return seen(a) === seen(b);
}

interface EditSpan {
  /** Offsets into the original text of the target range. */
  start: number;
  end: number;
  /** What that span becomes. Empty means the span is deleted outright. */
  text: string;
}

/**
 * The one contiguous edit that turns `original` into `replacement`: from the
 * start of the first change to the end of the last.
 *
 * Word-aligned, because the bounds come from `diffWords` rather than from a raw
 * character prefix/suffix scan. A character-tight span would be smaller but
 * could open mid-word, and half a word replaced mid-token is exactly where
 * framework editors misplace text.
 *
 * Built from the changes and the field's own text between them, not sliced out
 * of the reply at the field's offsets: words `diffWords` holds equal can differ
 * in length (an accent typed decomposed, NFD, against a reply in NFC), and the
 * offsets then drifted, so "teh" after "café" was rewritten as "e" and the
 * failed check sent the field down the flat path, bold and all.
 */
function changedSpan(changes: Change[], original: string): EditSpan {
  const first = changes[0]!;
  const last = changes[changes.length - 1]!;

  let text = '';
  changes.forEach((change, index) => {
    if (index > 0) text += original.slice(changes[index - 1]!.end, change.start);
    text += change.replacement;
  });

  return { start: first.start, end: last.end, text };
}

/**
 * How a surgical attempt ended.
 *
 * `abort` means the field no longer matches what we read — a re-check of the
 * span failed, or the change would reach into an island — and nothing more may
 * be written: the whole-field fallback was computed from the earlier read, and
 * writing it would destroy whatever the user did in the meantime. `fallback`
 * means the attempt is ours to recover from — `execCommand` was refused, or
 * our own edits produced a field we did not expect — and the atomic
 * replacement may run.
 */
type SurgicalOutcome = 'applied' | 'fallback' | 'abort';

/** Whether [from, to) reaches into any non-editable island of the field. */
function crossesIsland(flat: FlatText, from: number, to: number): boolean {
  return flat.islands.some((island) => from < island.end && to > island.start);
}

/**
 * Whether replacing [from, to) with a flat string would cost any markup.
 *
 * True when every text node the span touches shares one parent, so there is no
 * element boundary inside it to lose. Conservative on purpose: two text nodes
 * under different parents may well carry identical formatting, but proving that
 * is guesswork and being wrong costs the user their bold. Guessing wrong the
 * other way only costs a second press of Ctrl+Z.
 */
function spanIsFlat(flat: FlatText, from: number, to: number): boolean {
  // A span reaching into an island has no chunks to write through, and an
  // insertText across one flattens the chip into plain text. The multi-edit
  // path refuses the change instead.
  if (crossesIsland(flat, from, to)) return false;

  const covered = flat.chunks.filter((chunk) => chunk.end > from && chunk.start < to);
  if (covered.length === 0) return false;

  const parent = covered[0]!.node.parentElement;
  return parent !== null && covered.every((chunk) => chunk.node.parentElement === parent);
}

/** Returns `abort` the moment the document stops matching what we expect. */
async function applyOneEdit(
  node: HTMLElement,
  selection: Selection,
  start: number,
  original: string,
  span: EditSpan,
  expected: string,
  restoreOnKey?: () => void,
): Promise<SurgicalOutcome> {
  const flat = flatten(node);
  const from = start + span.start;
  const to = start + span.end;

  if (!sameText(flat.text.slice(from, to), original.slice(span.start, span.end))) return 'abort';

  const range = rangeFor(flat, from, to);
  // No range even though the text matches — the field has moved in a way
  // offsets cannot follow, so nothing may be written at them.
  if (!range) return 'abort';

  selection.removeAllRanges();
  selection.addRange(range);

  // Same reason `replaceEverything` waits: an editor that keeps its own
  // selection hears about this one through an asynchronously dispatched
  // `selectionchange`, and inserting before it arrives writes at the caret the
  // editor still believes in.
  if (!(await settleSelected(selection, restoreOnKey))) return 'abort';
  // Re-verify after waiting: user typing during the two-frame settle must not
  // be overwritten.
  if (!sameText(flatten(node).text.slice(from, to), original.slice(span.start, span.end))) return 'abort';

  if (!writeOverSelection(node, selection, span.text)) return refused(node, restoreOnKey);

  // Without this the check below reads pre-edit DOM and passes vacuously.
  await settle();

  return sameText(flatten(node).text, expected) ? 'applied' : 'fallback';
}

/** Returns `abort` the moment the document stops matching what we expect. */
async function applyChanges(
  node: HTMLElement,
  selection: Selection,
  start: number,
  original: string,
  changes: Change[],
  expected: string,
  restoreOnKey?: () => void,
): Promise<SurgicalOutcome> {
  // Checked up front, before any edit goes in: a change reaching into an
  // island would flatten the chip, and applying the changes before it would
  // leave the field half-rewritten.
  const initial = flatten(node);
  if (changes.some((change) => crossesIsland(initial, start + change.start, start + change.end))) {
    return 'abort';
  }

  // A change that touches no text of its own — a paragraph break between two
  // blocks — or whose replacement carries a line break cannot be written by
  // one `insertText`: the command drops line breaks, and the range it needs
  // spans the blocks themselves. Attempting it wrecks the very structure it is
  // rewriting, so hand the whole run to the atomic path, which can express
  // line breaks.
  // An insertion is zero-width: it overlaps no chunk, but it is writable when
  // it sits in or at the edge of one ("done" → "done now" at the field's end).
  const writable = (change: Change): boolean => {
    if (change.replacement.includes('\n')) return false;
    const from = start + change.start;
    const to = start + change.end;
    return initial.chunks.some((chunk) =>
      from === to ? chunk.start <= from && from <= chunk.end : chunk.end > from && chunk.start < to,
    );
  };
  if (!changes.every(writable)) return 'fallback';

  let delta = 0;

  for (const change of changes) {
    // Re-read every time: insertText splits and merges text nodes, and a
    // framework editor may have rebuilt the subtree entirely.
    const flat = flatten(node);
    const from = start + change.start + delta;
    const to = start + change.end + delta;

    if (!sameText(flat.text.slice(from, to), original.slice(change.start, change.end))) return 'abort';

    const range = rangeFor(flat, from, to);
    if (!range) return 'abort';

    selection.removeAllRanges();
    selection.addRange(range);
    // Let framework editors sync their internal selection before execCommand.
    if (!(await settleSelected(selection, restoreOnKey))) return 'abort';
    if (!sameText(flatten(node).text.slice(from, to), original.slice(change.start, change.end))) return 'abort';

    if (!writeOverSelection(node, selection, change.replacement)) return refused(node, restoreOnKey);

    // Without this the next check reads pre-edit DOM and passes vacuously.
    await settle();

    delta += change.replacement.length - (change.end - change.start);
  }

  // The whole field, because this is where Lexical goes wrong: in a message
  // ending on Shift+Enter, the second of two edits also wrote the first one's
  // text onto the empty last line. Every span read back correctly, so the old
  // check — the span alone — passed with a stray word at the end.
  return sameText(flatten(node).text, expected) ? 'applied' : 'fallback';
}

/**
 * One atomic replacement of the whole field. `selectAll` is issued as an editing
 * command rather than by setting a DOM range, because that is the path a user's
 * own Ctrl+A takes and therefore the one a framework editor keeps in sync with
 * its internal model.
 */
async function replaceEverything(
  node: HTMLElement,
  selection: Selection,
  text: string,
  restoreOnKey?: () => void,
): Promise<boolean> {
  node.focus();
  const flat = flatten(node);

  // A flat write turns every island in the field — the mention chip, the date
  // embed — into plain text. Refuse the whole-field write while one is there
  // and let the caller say so.
  if (flat.islands.length > 0) return false;
  const before = flat.text;

  if (!document.execCommand('selectAll')) {
    const range = document.createRange();
    range.selectNodeContents(node);
    selection.removeAllRanges();
    selection.addRange(range);
  }

  // An editor that keeps its own selection learns about this one from a
  // `selectionchange` event, which is dispatched asynchronously. Inserting
  // immediately means it still believes the caret is where it last left it,
  // and the replacement lands there instead of over the selection.
  if (!(await settleSelected(selection, restoreOnKey))) return false;

  // `insertText` drops line breaks in Lexical (`offerReplacement`); an editor
  // that ignores the offer leaves it unhandled, and the paths below still run.
  if (text.includes('\n') && offerReplacement(node, selection, text)) {
    await settle();
    const after = flatten(node).text;
    if (sameContent(after, text)) return true;
    if (after !== before) return false;
  }

  if (writeOverSelection(node, selection, text)) {
    await settle();
    const after = flatten(node).text;
    if (sameContent(after, text)) return true;

    // The editor took the insert and wrote something else. Pasting now lands on
    // top of what it wrote: on playground.lexical.dev on 2026-09-16 a model's
    // two trailing spaces per line moved every line break, the comparison
    // failed, and the paste put the whole document in the field a second time.
    // So stop here and report it; the caller tells the user to look the text
    // over. Not `execCommand('undo')`: tried the same day on the harness's
    // Lexical, it left the field as it was, and nothing says which entry of an
    // editor's history an undo takes back.
    if (after !== before) return false;
  }

  // Never a paste into Slate: see `refused`.
  if (refused(node, restoreOnKey) === 'abort') return false;

  // Editors that block execCommand still have to accept a paste, since a user
  // can always paste. A handled event returns false from dispatchEvent.
  const transfer = new DataTransfer();
  transfer.setData('text/plain', text);
  node.dispatchEvent(
    new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }),
  );
  await settle();

  return sameContent(flatten(node).text, text);
}

/**
 * Equal once spaces at the ends of lines are set aside. Editors drop them —
 * Lexical does — and a reader sees the same text either way; everything else,
 * line breaks included, still has to match.
 */
function sameContent(a: string, b: string): boolean {
  const tidy = (text: string): string =>
    text.replace(/\u00a0/g, ' ').replace(/[ \t]+(?=\n|$)/g, '').trim().normalize('NFC');
  return tidy(a) === tidy(b);
}
