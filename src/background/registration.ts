/**
 * Pure parts of the content-script registration, with no `chrome` calls, so the
 * Node checks can load them (tools/registration-check.ts).
 */

/**
 * Registers or updates the script through `write`, and once more without
 * `matchOriginAsFallback` if that is refused.
 *
 * The field is Chrome 119+, and the manifest still lets 116 install: 116 to 118
 * reject the whole call as "Unexpected property", and a refused registration
 * left the script on no site at all, so shortcuts and live checking stopped
 * everywhere. Without the field the script still loads in every frame on a
 * granted origin; only the `about:blank` and `about:srcdoc` frames those
 * browsers cannot match by their parent are lost. Any error is retried, not
 * just that message: the wording is the browser's, not a contract.
 */
export async function writeContentScript<T extends { matchOriginAsFallback?: boolean }>(
  script: T,
  write: (script: T) => Promise<void>,
): Promise<'full' | 'without-fallback'> {
  try {
    await write(script);
    return 'full';
  } catch (error) {
    if (!('matchOriginAsFallback' in script)) throw error;
    const { matchOriginAsFallback: _dropped, ...older } = script;
    await write(older as T);
    return 'without-fallback';
  }
}

/**
 * `enabledOrigins` after live checking is switched on or off for the page on
 * `origin`, carrying the frame origins allowed from that page (`frameOrigins`)
 * with it.
 *
 * Switching off takes a frame origin with the page only when no other page
 * that is still on lists it, and the user did not also switch it on as a site
 * of its own (`directOrigins`). Before, a frame origin allowed from two pages
 * went off on both when one of them was switched off.
 */
export function liveOriginsAfterSwitch(
  enabledOrigins: readonly string[],
  frameOrigins: Readonly<Record<string, readonly string[]>>,
  origin: string,
  enabled: boolean,
  directOrigins: readonly string[] = [],
): string[] {
  const next = new Set(enabledOrigins);
  const frames = frameOrigins[origin] ?? [];
  if (enabled) {
    for (const each of [origin, ...frames]) next.add(each);
    return [...next];
  }
  next.delete(origin);
  for (const frame of frames) {
    const keptBy = Object.entries(frameOrigins).some(
      ([parent, list]) => parent !== origin && next.has(parent) && list.includes(frame),
    );
    if (!keptBy && !directOrigins.includes(frame)) next.delete(frame);
  }
  return [...next];
}

/**
 * `liveCheck.directOrigins` after the same switch: the sites the user switched
 * on for themselves, which a page going off must not take with it.
 *
 * Only a top-level page counts. The in-page switch can sit in a frame that is
 * the whole application (iCloud Mail), where the user believes they are
 * switching the page; that frame keeps following its page.
 */
export function directOriginsAfterSwitch(
  directOrigins: readonly string[] | undefined,
  origin: string,
  enabled: boolean,
  topLevel: boolean,
): string[] {
  const list = directOrigins ?? [];
  if (!enabled) return list.filter((each) => each !== origin);
  return topLevel && !list.includes(origin) ? [...list, origin] : [...list];
}
