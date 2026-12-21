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
