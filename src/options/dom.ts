type Child = Node | string | null | undefined | false;

export interface ElementProps {
  class?: string;
  text?: string;
  html?: never; // deliberately unavailable: nothing here needs innerHTML
  dataset?: Record<string, string>;
  attrs?: Record<string, string>;
  on?: Partial<{ [K in keyof HTMLElementEventMap]: (event: HTMLElementEventMap[K]) => void }>;
  [key: string]: unknown;
}

let fieldIdSeq = 0;
export function nextFieldId(): string {
  fieldIdSeq += 1;
  return `pk-f-${fieldIdSeq}`;
}

/** Minimal element builder. Keeps the options page framework-free and CSP-safe. */
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: ElementProps = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);

  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null) continue;
    switch (key) {
      case 'class':
        node.className = String(value);
        break;
      case 'text':
        node.textContent = String(value);
        break;
      case 'dataset':
        Object.assign(node.dataset, value as Record<string, string>);
        break;
      case 'attrs':
        for (const [name, attr] of Object.entries(value as Record<string, string>)) {
          node.setAttribute(name, attr);
        }
        break;
      case 'on':
        for (const [event, handler] of Object.entries(value as Record<string, EventListener>)) {
          node.addEventListener(event, handler);
        }
        break;
      default:
        (node as unknown as Record<string, unknown>)[key] = value;
    }
  }

  append(node, children);
  return node;
}

export function append(parent: Node, children: Child[]): void {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    parent.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  }
}

export function clear(node: Element): void {
  node.replaceChildren();
}

/** A labelled control with an optional hint underneath, wired via aria-describedby. */
export function field(
  labelText: string,
  control: HTMLElement,
  hint?: string | Node | null,
): HTMLElement {
  const id = control.id || nextFieldId();
  control.id = id;
  let hintNode: HTMLElement | null = null;
  if (typeof hint === 'string' && hint) {
    hintNode = el('p', { class: 'field__hint', id: `${id}-hint`, text: hint });
  } else if (hint instanceof HTMLElement) {
    hint.id ||= `${id}-hint`;
    hintNode = hint;
  } else if (hint instanceof Node) {
    hintNode = el('p', { class: 'field__hint', id: `${id}-hint` }, hint);
  }
  // Kept with whatever the control already points at, such as an error shown
  // before the field was assembled.
  if (hintNode) {
    const already = control.getAttribute('aria-describedby');
    control.setAttribute('aria-describedby', already ? `${hintNode.id} ${already}` : hintNode.id);
  }

  return el(
    'div',
    { class: 'field' },
    el('label', { class: 'field__label', htmlFor: id, text: labelText }),
    control,
    hintNode,
  );
}

export function input(
  value: string,
  props: ElementProps & { placeholder?: string; type?: string } = {},
): HTMLInputElement {
  return el('input', { class: 'input', type: 'text', value, ...props });
}

export function textarea(
  value: string,
  props: ElementProps & { placeholder?: string; rows?: number } = {},
): HTMLTextAreaElement {
  return el('textarea', { class: 'input input--multiline', rows: 4, ...props }, value);
}

export function select(
  options: { value: string; label: string; group?: string }[],
  value: string,
  props: ElementProps = {},
): HTMLSelectElement {
  const node = el('select', { class: 'input', ...props });
  const groups = new Map<string, HTMLOptGroupElement>();

  for (const option of options) {
    const item = el('option', { value: option.value, text: option.label });
    if (!option.group) {
      node.appendChild(item);
      continue;
    }
    let group = groups.get(option.group);
    if (!group) {
      group = el('optgroup', { attrs: { label: option.group } });
      groups.set(option.group, group);
      node.appendChild(group);
    }
    group.appendChild(item);
  }

  node.value = value;
  return node;
}

export function button(
  label: string,
  onClick: () => void,
  variant: 'primary' | 'secondary' | 'ghost' | 'danger' = 'secondary',
): HTMLButtonElement {
  return el('button', {
    class: `btn btn--${variant}`,
    type: 'button',
    text: label,
    on: { click: onClick },
  });
}

export function checkbox(label: string, checked: boolean, onChange: (value: boolean) => void) {
  const box = el('input', {
    type: 'checkbox',
    checked,
    on: { change: (event) => onChange((event.target as HTMLInputElement).checked) },
  });
  return el('label', { class: 'checkbox' }, box, el('span', { text: label }));
}

export function section(title: string, subtitle: string, ...children: (Node | null)[]): HTMLElement {
  return el(
    'section',
    { class: 'card', dataset: { focusScope: title } },
    el('h2', { class: 'card__title', text: title }),
    el('p', { class: 'card__subtitle', text: subtitle }),
    ...children,
  );
}

/** Parses a JSON object field, returning `null` when the text is not usable. */
export function parseJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Parses a JSON object whose values must all be strings (for HTTP headers and query params). */
export function parseStringRecord(raw: string): Record<string, string> | null {
  const obj = parseJsonObject(raw);
  if (!obj) return null;
  // Numbers and booleans are what a header value looks like typed bare, and what 0.1.27
  // stored; they go on the wire as text anyway, the same coercion backup import does.
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(obj)) {
    if (!['string', 'number', 'boolean'].includes(typeof value)) return null;
    out[name] = String(value);
  }
  return out;
}

/** Splits a textarea into trimmed, non-empty lines. */
export function lines(raw: string): string[] {
  return raw
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

export function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/**
 * A whole number of 1 or more, or null. A token limit of 0.4 used to pass as
 * "greater than 0" and be stored rounded to 0, which the worker then treats as
 * unset and a backup refuses to import.
 */
export function parsePositiveInt(raw: string): number | null {
  const text = raw.trim();
  if (!text) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) && value >= 1 ? value : null;
}

/** An empty inline error for a field, with an id so the field can point at it while it shows. */
export function errorNode(): HTMLParagraphElement {
  const node = el('p', {
    class: 'field__hint field__hint--error',
    id: `${nextFieldId()}-error`,
    attrs: { role: 'alert' },
  });
  node.hidden = true;
  return node;
}

/**
 * Shows or clears a field's error. The error joins the field's description
 * while it shows, so it is read with the field and not only once as an alert;
 * the text is only written when it changes, so typing on in a field that is
 * still wrong does not announce it again on every key.
 */
export function setFieldError(control: HTMLElement, error: HTMLElement, message: string): void {
  const invalid = message !== '';
  control.classList.toggle('input--invalid', invalid);
  control.setAttribute('aria-invalid', String(invalid));
  error.hidden = !invalid;
  if (error.textContent !== message) error.textContent = message;
  if (!error.id) return;
  const ids = (control.getAttribute('aria-describedby') ?? '').split(/\s+/).filter((id) => id && id !== error.id);
  if (invalid) ids.push(error.id);
  if (ids.length) control.setAttribute('aria-describedby', ids.join(' '));
  else control.removeAttribute('aria-describedby');
}

/**
 * A destructive button that asks once before it acts: the click swaps it for
 * "confirm" and "Cancel", and focus follows the swap both ways, so a keyboard
 * user is never dropped onto the page body.
 */
export function confirmButton(
  label: string,
  confirmLabel: string,
  onConfirm: () => void,
  variant: 'ghost' | 'danger' = 'danger',
): HTMLElement {
  const wrap = el('div', { class: 'row' });
  const showInitial = (focus: boolean): void => {
    const first = button(label, ask, variant);
    wrap.replaceChildren(first);
    if (focus) first.focus();
  };
  const ask = (): void => {
    const yes = button(confirmLabel, onConfirm, 'danger');
    wrap.replaceChildren(yes, button('Cancel', () => showInitial(true), 'ghost'));
    yes.focus();
  };
  showInitial(false);
  return wrap;
}

/**
 * Reads a notice out through the page's own live regions, which sit outside
 * #app and so survive every render. A notice drawn by a render arrives inside a
 * brand-new element, which screen readers do not announce.
 */
export function announce(text: string, kind: 'status' | 'alert' = 'status'): void {
  const region = document.getElementById(kind === 'alert' ? 'pk-alert' : 'pk-status');
  if (!region) return;
  const other = document.getElementById(kind === 'alert' ? 'pk-status' : 'pk-alert');
  if (other) other.textContent = '';
  if (region.textContent !== text) {
    region.textContent = text;
    return;
  }
  // The same words again are not a change: clear first so they are read again.
  region.textContent = '';
  setTimeout(() => (region.textContent = text), 100);
}

// ------------------------------------------------------------------ focus
//
// render() rebuilds #app from scratch, so the element that had focus is gone
// afterwards. Each control is found again by a key: its scope (a card, a
// provider, an action) plus `data-focus-key` where it has one, its label or
// text otherwise, and its place among controls of the same name in that scope.

const FOCUSABLE = 'input, textarea, select, button, summary, a[href]';

function focusName(node: HTMLElement): string {
  if (node.dataset.focusKey) return node.dataset.focusKey;
  const labelled = node as HTMLElement & { labels?: NodeListOf<HTMLLabelElement> | null };
  const label = labelled.labels?.[0]?.textContent;
  return `${node.tagName}:${label ?? node.getAttribute('aria-label') ?? node.textContent ?? ''}`;
}

function scopeOf(node: HTMLElement): string {
  return node.closest<HTMLElement>('[data-focus-scope]')?.dataset.focusScope ?? '';
}

/** Every control in `root` with its key, in one pass. */
function focusKeys(root: HTMLElement): Map<HTMLElement, string> {
  const seen = new Map<string, number>();
  const keys = new Map<HTMLElement, string>();
  for (const node of root.querySelectorAll<HTMLElement>(FOCUSABLE)) {
    const base = `${scopeOf(node)}\u0000${focusName(node)}`;
    const nth = seen.get(base) ?? 0;
    seen.set(base, nth + 1);
    keys.set(node, `${base}\u0000${nth}`);
  }
  return keys;
}

export interface FocusMark {
  key: string;
  scope: string;
  selection: [number, number] | null;
}

/** What has focus inside `root` now, to find again after it is rebuilt. */
export function captureFocus(root: HTMLElement): FocusMark | null {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || active === root || !root.contains(active)) return null;
  let selection: [number, number] | null = null;
  if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
    try {
      if (active.selectionStart !== null && active.selectionEnd !== null) {
        selection = [active.selectionStart, active.selectionEnd];
      }
    } catch {
      // Inputs such as checkboxes have no selection.
    }
  }
  const key = focusKeys(root).get(active);
  return key ? { key, scope: scopeOf(active), selection } : null;
}

/**
 * Focuses the control that `mark` named, or failing that the first control of
 * the scope it was in (a button that went away with what it did).
 */
export function restoreFocus(root: HTMLElement, mark: FocusMark | null): void {
  if (!mark) return;
  const keys = [...focusKeys(root)];
  const target =
    keys.find(([, key]) => key === mark.key)?.[0] ??
    (mark.scope ? keys.find(([node]) => scopeOf(node) === mark.scope)?.[0] : undefined);
  if (!target) return;
  target.focus({ preventScroll: true });
  if (mark.selection && (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) {
    try {
      target.setSelectionRange(mark.selection[0], mark.selection[1]);
    } catch {
      // Number inputs refuse a selection; the focus is what matters there.
    }
  }
}
