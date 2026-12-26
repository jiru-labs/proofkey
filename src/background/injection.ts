/** Dependencies of {@link ensureInjected}; the worker wires them to chrome.*. */
export interface InjectionDeps {
  /** Whether a live content script answers in the target frame. */
  ping(): Promise<boolean>;
  /** Injects into the frames that carry no marker; true when it injected anywhere. */
  injectBare(): Promise<boolean>;
  /** Injects into the target frame whatever the page's marker says. */
  injectTarget(): Promise<void>;
}

/**
 * Gets a live content script into the target frame. The probe behind
 * `injectBare` trusts the `#proofkey-root` marker, and after an extension
 * update the marker outlives the script that made it, so a ping that still
 * fails afterwards means an orphan: inject into the frame regardless.
 */
export async function ensureInjected(deps: InjectionDeps): Promise<'present' | 'injected'> {
  if (await deps.ping()) return 'present';
  const injected = await deps.injectBare();
  if (await deps.ping()) return injected ? 'injected' : 'present';
  await deps.injectTarget();
  return 'injected';
}

/** Told to an orphaned script, on its root, before a new one takes its place. */
export const REPLACED_EVENT = 'proofkey:replaced';

/**
 * Runs in the page: takes an orphan's leavings out, so the new script builds
 * its own root. Self-contained, because `executeScript` sends only its source.
 * The highlight names are `highlight.ts`'s; an orphan from before 0.1.35 does
 * not listen for the event and would leave its underlines painted.
 */
export function removeOrphan(replacedEvent: string): void {
  // Same world as the new script: another injection already brought it in, and
  // this root is its own.
  if ((globalThis as { __proofkeyMounted?: boolean }).__proofkeyMounted) return;
  const root = document.getElementById('proofkey-root');
  root?.dispatchEvent(new Event(replacedEvent));
  root?.remove();
  if (typeof CSS === 'undefined' || !('highlights' in CSS)) return;
  for (const name of ['grammar', 'spelling', 'style', 'corrected']) CSS.highlights.delete(`proofkey-${name}`);
}

/** Dependencies of {@link reviveFrames}; the worker wires them to chrome.*. */
export interface ReviveDeps {
  /** Frames of the tab that carry the `#proofkey-root` marker. */
  marked(): Promise<number[]>;
  /** Whether a live content script answers in that frame. */
  ping(frameId: number): Promise<boolean>;
  /** Swaps the orphan in that frame for the current script. */
  replace(frameId: number): Promise<void>;
}

/**
 * After an update, puts the current script where the previous version's was
 * left without a worker. Only there: a frame with no marker never had
 * ProofKey, and one that answers was loaded after the update. Returns the
 * frames it replaced.
 */
export async function reviveFrames(deps: ReviveDeps): Promise<number[]> {
  const marked = await deps.marked();
  const answers = await Promise.all(marked.map((frameId) => deps.ping(frameId)));
  const orphans = marked.filter((_, index) => !answers[index]);
  // One by one: a call naming several frames fails whole when one has closed.
  const swaps = await Promise.allSettled(orphans.map((frameId) => deps.replace(frameId)));
  return orphans.filter((_, index) => swaps[index]!.status === 'fulfilled');
}

/**
 * Injects the content script into each `bare` frame one by one: Chrome fails a
 * multi-frame `executeScript` call whole if any frame closed between the probe
 * and the injection. Returns true when at least one frame succeeded.
 */
export async function injectBareFrames(
  bare: readonly number[],
  inject: (frameId: number) => Promise<void>,
  onFailure: (frameId: number, error: unknown) => void = (frameId, error) =>
    console.warn(`[ProofKey] could not inject into frame ${frameId}`, error),
): Promise<boolean> {
  if (bare.length === 0) return false;
  const results = await Promise.allSettled(bare.map((frameId) => inject(frameId)));
  let anySucceeded = false;
  results.forEach((result, index) => {
    if (result.status === 'fulfilled') {
      anySucceeded = true;
    } else {
      onFailure(bare[index]!, result.reason);
    }
  });
  return anySucceeded;
}

/** Dependencies of {@link deliverInvoke}; the worker wires them to chrome.*. */
export interface InvokeDeps {
  /** Gets a live content script into that frame; false when it cannot. */
  ensure(frameId: number): Promise<boolean>;
  /**
   * Sends the invoke to one frame, or to every frame of the tab when `frameId`
   * is undefined. `viaFrame` marks a menu click that was made in another frame.
   */
  send(frameId: number | undefined, broadcast: boolean, viaFrame?: boolean): Promise<void>;
  /** The badge, the only feedback left when no frame has the script. */
  flash(): Promise<void>;
}

/**
 * Hands an action to the page: from a menu click, to the frame it was made in
 * (`frameId`); from the keyboard command, which knows no frame, to all of them.
 *
 * The command makes sure of the top frame, not of whichever frame answers a
 * ping first, and its invoke is marked as a broadcast so that only a frame
 * whose document has focus acts on it. A stale selection left in an iframe
 * editor survives focus moving to a field in the top frame, and answering an
 * unmarked broadcast cost two paid runs and rewrote the iframe unasked.
 *
 * A menu click in a frame the script cannot reach (a cross-origin frame
 * ProofKey was never allowed on) goes to the top frame instead, whose script
 * sees focus on that frame and offers "Allow <host>". Before, it only flashed
 * the badge. That send is marked: unmarked, the top frame read its own page
 * first, and a selection left there ran a paid action on text the click was
 * not on.
 */
export async function deliverInvoke(deps: InvokeDeps, frameId?: number): Promise<'sent' | 'top-frame' | 'failed'> {
  if (frameId === undefined) {
    if (!(await deps.ensure(0))) {
      await deps.flash();
      return 'failed';
    }
    await deps.send(undefined, true);
    return 'sent';
  }
  if (await deps.ensure(frameId)) {
    await deps.send(frameId, false);
    return 'sent';
  }
  if (frameId !== 0 && (await deps.ensure(0))) {
    await deps.send(0, false, true);
    return 'top-frame';
  }
  await deps.flash();
  return 'failed';
}
