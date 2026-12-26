/**
 * Extension API access, detected by capability rather than by object identity.
 *
 * The trap this module exists to avoid:
 *
 *     const browserAPI = typeof browser !== 'undefined' ? browser : chrome;
 *     if (browserAPI === chrome) { chrome.scripting.executeScript(...) }
 *     else { browser.tabs.executeScript(...) }          // <- taken in Chrome
 *
 * Recent Chrome builds expose a `browser` global, so `browserAPI` becomes
 * `browser`, the identity check against `chrome` fails, and Chrome takes the
 * Firefox branch — calling an MV2-only API that does not exist. Ask what an API
 * can *do* instead of which object it happens to be.
 */

type Global = typeof globalThis & {
  chrome?: typeof chrome;
  browser?: typeof chrome;
};

const g = globalThis as Global;

/** True when the MV3 scripting API is usable (Chrome, Edge, MV3 Firefox). */
export function hasScriptingApi(): boolean {
  return typeof g.chrome?.scripting?.executeScript === 'function';
}

/** True when content scripts can be registered at runtime (Chrome 96+). */
export function hasDynamicContentScripts(): boolean {
  return typeof g.chrome?.scripting?.registerContentScripts === 'function';
}

/**
 * Inject files into a tab using whichever injection API this browser provides.
 * Resolves once every file has been injected.
 */
export async function injectFiles(tabId: number, files: string[]): Promise<void> {
  if (hasScriptingApi()) {
    // allFrames for the same reason the registered script carries it: an editor
    // inside a frame is invisible to a top-frame-only injection. Host permission
    // is still checked per frame, so this reaches only frames already granted.
    await g.chrome!.scripting.executeScript({ target: { tabId, allFrames: true }, files });
    return;
  }

  const legacyTabs = (g.browser?.tabs ?? g.chrome?.tabs) as
    | { executeScript?: (tabId: number, details: { file: string }) => Promise<unknown> }
    | undefined;

  if (typeof legacyTabs?.executeScript === 'function') {
    // MV2 injects one file at a time and relies on declaration order.
    for (const file of files) {
      await legacyTabs.executeScript(tabId, { file });
    }
    return;
  }

  throw new Error('This browser exposes no script injection API.');
}

/**
 * What someone types into an origin list, turned into an origin — or null if
 * there is no reading of it that works.
 *
 * `github.com`, `https://github.com/` and a full page URL pasted from the
 * address bar all mean the same site, and all three are what people actually
 * type. Rejecting the first two would be correct and useless: the origin would
 * be dropped, no permission would be asked for, no script would be registered,
 * and the only symptom would be a key that does nothing.
 */
export function normalizeOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Reject non-web schemes like `mailto:a@b.com` or `javascript:...` rather than
  // prefixing `https://` onto them; allow bare `host:port` (digits after `:`).
  if (/^[a-z][a-z0-9+.-]*:(?!\d+(?:\/|$))/i.test(trimmed) && !/^https?:\/\//i.test(trimmed)) {
    return null;
  }

  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const url = new URL(withScheme);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    const isIpv6 = url.hostname.startsWith('[') && url.hostname.endsWith(']');
    if (!url.hostname.includes('.') && url.hostname !== 'localhost' && !isIpv6) return null;
    return url.origin;
  } catch {
    return null;
  }
}

/**
 * `https://github.com` → `https://github.com/*`, the match-pattern form both
 * `permissions.request` and `registerContentScripts` expect. Null for anything
 * that is not an http(s) origin, including a URL with a path on it.
 */
export function originMatchPattern(origin: string): string | null {
  const trimmed = origin.trim();
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.pathname !== '/' || url.search !== '' || url.hash !== '' || url.username !== '' || url.password !== '') return null;
    if (trimmed.endsWith('/')) return null;
    return `${url.origin}/*`;
  } catch {
    return null;
  }
}

/**
 * The HTTP(S) origin of a URL, or null for opaque/non-web schemes
 * (`file://`, `about:blank`, `about:srcdoc`, `data:`, `"null"`).
 */
export function httpOrigin(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    // Reject opaque origins (file://, about:blank, data:) whose `.origin` is the truthy string "null".
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Origin of a message sender frame.
 *
 * A same-origin `about:blank` or `about:srcdoc` subframe (classic iframe
 * editors like TinyMCE) reports `sender.url === 'about:srcdoc'` while Chrome
 * sets `sender.origin` to the inherited host origin. A sandboxed opaque
 * subframe reports `sender.origin === 'null'` and stays null — we only fall
 * back to `sender.tab.url` when `sender.url` is absent altogether, never to
 * override an opaque or cross-origin frame.
 */
export function senderOrigin(sender: {
  url?: string;
  origin?: string;
  tab?: { url?: string };
}): string | null {
  if (sender.origin === 'null') return null;
  return httpOrigin(sender.url) ?? httpOrigin(sender.origin) ?? (!sender.url ? httpOrigin(sender.tab?.url) : null);
}

/** Injectable pages exclude extension stores and browser-internal schemes. */
export function isInjectableUrl(url: string | undefined): boolean {
  if (!url) return false;
  if (!/^https?:/i.test(url) && !/^file:/i.test(url)) return false;
  return (
    !/^https:\/\/chromewebstore\.google\.com/i.test(url) &&
    !/^https:\/\/chrome\.google\.com\/webstore/i.test(url) &&
    !/^https:\/\/microsoftedge\.microsoft\.com\/addons/i.test(url)
  );
}
