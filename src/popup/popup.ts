/**
 * The toolbar popup: which provider answers, live checking for this site,
 * auto-correct, the last live-check failure, and the local usage count.
 *
 * Everything it shows comes from the service worker (`proofkey:popup-state`),
 * which reads only settings and `chrome.storage.local`. Host permissions are
 * requested here rather than in the worker because `chrome.permissions.request`
 * needs the click's user gesture.
 */

import { askWorker, type PopupConnection, type PopupState } from '../core/messages';
import { formatTokens, USAGE_STORAGE_KEY, type LiveErrorRecord, type UsageEntry } from '../core/usage';
import { popupChange } from './changes';

/** `SETTINGS_STORAGE_KEY` in core/storage; inlined to keep presets out of the popup bundle. */
const SETTINGS_STORAGE_KEY = 'proofkey:settings';

const app = document.getElementById('app')!;
let targetTabId: number | undefined;
/** What the popup shows now; null until drawn, and after an error replaced it. */
let shown: PopupState | null = null;
/** The control the user was last on: each disables itself while it acts, which can take focus from it. */
let lastFocused: HTMLElement | null = null;
app.addEventListener('focusin', (event) => (lastFocused = event.target as HTMLElement));

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: { className?: string; id?: string; text?: string } = {},
  ...children: Node[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (props.className) node.className = props.className;
  if (props.id) node.id = props.id;
  if (props.text !== undefined) node.textContent = props.text;
  node.append(...children);
  return node;
}

function button(text: string, onClick: () => void | Promise<void>, options: { id?: string; primary?: boolean } = {}): HTMLButtonElement {
  const node = el('button', { id: options.id, className: options.primary ? 'primary' : undefined, text });
  node.type = 'button';
  node.addEventListener('click', () => void onClick());
  return node;
}

function toggle(id: string, label: string, checked: boolean, onChange: (checked: boolean) => Promise<void>): HTMLLabelElement {
  const input = el('input', { id });
  input.type = 'checkbox';
  input.checked = checked;
  input.addEventListener('change', () => {
    input.disabled = true;
    void onChange(input.checked);
  });
  return el('label', { className: 'toggle' }, input, el('span', { text: label }));
}

function openSettings(): void {
  void chrome.runtime.openOptionsPage();
  window.close();
}

/** Asks for an origin from the click itself: the browser refuses without a user gesture. */
async function requestOrigin(pattern: string): Promise<void> {
  try {
    await chrome.permissions.request({ origins: [pattern] });
  } catch (error) {
    console.warn('[ProofKey] permission request failed', error);
  }
  await refresh(true);
}

function connectionName(conn: PopupConnection): string {
  return `${conn.label}${conn.model ? ` — ${conn.model}` : ''}`;
}

function usageText(entry: UsageEntry, empty: string): string {
  if (entry.requests === 0) return empty;
  const requests = `${entry.requests} ${entry.requests === 1 ? 'request' : 'requests'}`;
  const tokens = entry.inputTokens + entry.outputTokens;
  return tokens > 0 ? `${requests} · ${formatTokens(tokens)} tokens` : requests;
}

function hostOf(pattern: string): string {
  try {
    return new URL(pattern.replace(/\/\*$/, '/')).host;
  } catch {
    return pattern;
  }
}

function renderProvider(state: PopupState): HTMLElement {
  const section = el('section', { className: 'section' });

  if (state.connections.length === 0) {
    // No list to label: a <label for> naming a control that is not there.
    section.append(
      el('span', { className: 'section__label', text: 'Provider' }),
      el('p', { className: 'muted', text: 'No provider set up yet.' }),
      button('Open settings', openSettings, { primary: true }),
    );
    return section;
  }

  const label = el('label', { className: 'section__label', text: 'Provider' });
  label.htmlFor = 'pk-provider';
  section.append(label);

  const select = el('select', { id: 'pk-provider' });
  for (const conn of state.connections) {
    const option = el('option', { text: connectionName(conn) });
    option.value = conn.id;
    option.selected = conn.id === state.activeConnectionId;
    select.append(option);
  }
  select.addEventListener('change', () => {
    select.disabled = true;
    void (async () => {
      await askWorker({ type: 'proofkey:set-active-connection', connectionId: select.value });
      await refresh(true);
    })();
  });
  section.append(select);

  const live = state.liveConnectionId ? state.connections.find((c) => c.id === state.liveConnectionId) : undefined;
  if (live && live.id !== state.activeConnectionId) {
    section.append(el('p', { className: 'muted', text: `Live check uses ${live.label}` }));
  }

  const active = state.connections.find((c) => c.id === state.activeConnectionId);
  if (active && (!active.usable || active.needsHostPermission)) {
    const box = el('div', { className: 'notice notice--warn', id: 'pk-provider-warning' });
    if (!active.usable) {
      box.append(el('span', { text: active.problem ?? 'This provider is not set up yet.' }), button('Open settings', openSettings));
    } else if (active.hostPattern) {
      const pattern = active.hostPattern;
      const host = hostOf(pattern);
      box.append(
        el('span', { text: `The browser has not allowed ProofKey to reach ${host}.` }),
        button(`Allow ${host}`, () => requestOrigin(pattern), { primary: true }),
      );
    }
    section.append(box);
  }
  return section;
}

function renderWriting(state: PopupState): HTMLElement {
  const section = el('section', { className: 'section' });
  section.append(el('span', { className: 'section__label', text: 'This site' }));
  const { site } = state;

  if (site.injectable && site.host && targetTabId !== undefined) {
    const tabId = targetTabId;
    section.append(
      toggle('pk-live-toggle', `Live checking on ${site.host}`, site.liveEnabled, async (enabled) => {
        const reply = await askWorker({ type: 'proofkey:set-tab-live', tabId, enabled });
        if (!reply.ok) console.warn('[ProofKey]', reply.error);
        await refresh(true);
      }),
    );
    if (site.liveEnabled && !site.permissionGranted && site.hostPattern) {
      const pattern = site.hostPattern;
      section.append(
        el(
          'div',
          { className: 'notice notice--warn' },
          el('span', { text: 'On for this visit. Allow the site so it stays on after a reload.' }),
          button('Keep on after reload', () => requestOrigin(pattern), { id: 'pk-keep-live', primary: true }),
        ),
      );
    }
  } else {
    section.append(el('p', { className: 'muted', text: 'Live checking is unavailable on this page.' }));
  }

  section.append(
    toggle('pk-autocorrect-toggle', 'Auto-correct spelling', state.autoCorrect, async (enabled) => {
      await askWorker({ type: 'proofkey:set-autocorrect', enabled });
      await refresh(true);
    }),
  );
  return section;
}

function todayText(today: UsageEntry): string {
  return `Today: ${usageText(today, '0 checks')}`;
}

/** Null when there is nothing before today to add. */
function totalText(today: UsageEntry, total: UsageEntry): string | null {
  return total.requests > today.requests ? `All time: ${usageText(total, '0 checks')}` : null;
}

function renderUsage(state: PopupState): HTMLElement {
  const { today, total } = state.usage;
  const lines = el('div', { className: 'usage__lines' }, el('span', { id: 'pk-usage-today', text: todayText(today) }));
  // Announced as they change, a line at a time: they are the part of the
  // popup that moves while it is open (`updateUsage`).
  lines.setAttribute('aria-live', 'polite');
  const all = totalText(today, total);
  if (all) lines.append(el('span', { id: 'pk-usage-total', text: all }));
  lines.append(el('span', { className: 'muted', text: 'Counted on this computer only.' }));
  const reset = button(
    'Reset',
    async () => {
      reset.disabled = true;
      await askWorker({ type: 'proofkey:reset-usage' });
      await refresh(true);
    },
    { id: 'pk-usage-reset' },
  );
  reset.setAttribute('aria-label', 'Reset the usage counts');
  return el('section', { className: 'section usage', id: 'pk-usage' }, lines, reset);
}

function errorText(error: LiveErrorRecord): string {
  return `${error.providerLabel}: ${error.message}`;
}

/** An alert, so a failure that appears while the popup is open is read out when it appears. */
function renderError(error: LiveErrorRecord): HTMLElement {
  const node = el('p', { className: 'notice notice--error', id: 'pk-live-error', text: errorText(error) });
  node.setAttribute('role', 'alert');
  return node;
}

function setText(node: Element, text: string): void {
  if (node.textContent !== text) node.textContent = text;
}

/**
 * Updates the usage lines and the live-check error in place, leaving the rest
 * of the popup, and whatever in it has focus or is open, as it is.
 */
function updateUsage(state: PopupState): void {
  const today = document.getElementById('pk-usage-today');
  const usage = document.getElementById('pk-usage');
  if (!today || !usage) {
    render(state);
    return;
  }
  setText(today, todayText(state.usage.today));
  const all = totalText(state.usage.today, state.usage.total);
  let total = document.getElementById('pk-usage-total');
  if (all) {
    if (!total) {
      total = el('span', { id: 'pk-usage-total' });
      today.after(total);
    }
    setText(total, all);
  } else {
    total?.remove();
  }

  const error = state.usage.lastLiveError;
  const shownError = document.getElementById('pk-live-error');
  if (!error) shownError?.remove();
  else if (shownError) setText(shownError, errorText(error));
  else usage.before(renderError(error));
}

function render(state: PopupState): void {
  const header = el(
    'header',
    { className: 'popup__header' },
    el('h1', { className: 'popup__title', text: 'ProofKey' }),
    button('Settings', openSettings, { id: 'pk-settings' }),
  );
  const parts: Node[] = [header, renderProvider(state), renderWriting(state)];
  const error = state.usage.lastLiveError;
  if (error) parts.push(renderError(error));
  parts.push(renderUsage(state));
  // The control the user just used is replaced with a new one: focus goes to
  // its replacement, found by id, rather than to the popup's body.
  const active = document.activeElement;
  const focusedId =
    active && active !== app && app.contains(active)
      ? active.id
      : lastFocused && (lastFocused as HTMLInputElement).disabled
        ? lastFocused.id
        : '';
  app.replaceChildren(...parts);
  if (focusedId) document.getElementById(focusedId)?.focus();
}

/** `full` redraws whatever changed, as a user's own action does; otherwise only what moved is touched. */
function show(state: PopupState, full: boolean): void {
  const change = full ? 'full' : popupChange(shown, state);
  if (change === 'full') render(state);
  else if (change === 'usage') updateUsage(state);
  shown = state;
}

/** Coalesced: a toggle and the storage change it causes would otherwise render twice in a row. */
let refreshing: Promise<void> | null = null;
let again = false;
let fullNext = false;

/**
 * `full` after the user's own action, which disabled the control it came from:
 * the redraw is what enables it again, even when the worker changed nothing.
 */
async function refresh(full = false): Promise<void> {
  if (full) fullNext = true;
  if (refreshing) {
    again = true;
    return refreshing;
  }
  refreshing = (async () => {
    do {
      again = false;
      const redraw = fullNext;
      fullNext = false;
      const reply = await askWorker<PopupState>({ type: 'proofkey:popup-state', tabId: targetTabId });
      if (reply.ok) show(reply.value, redraw);
      else {
        shown = null;
        app.replaceChildren(el('p', { className: 'notice notice--error', text: reply.error }));
      }
    } while (again);
  })().finally(() => {
    refreshing = null;
  });
  return refreshing;
}

async function start(): Promise<void> {
  // `?tabId=` lets a test open the popup as a page for a given tab; the real
  // popup takes the tab it was opened over.
  const fromQuery = Number(new URLSearchParams(location.search).get('tabId'));
  if (Number.isInteger(fromQuery) && fromQuery > 0) {
    targetTabId = fromQuery;
  } else {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    targetTabId = tab?.id;
  }
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && (SETTINGS_STORAGE_KEY in changes || USAGE_STORAGE_KEY in changes)) void refresh();
  });
  await refresh();
}

void start();
