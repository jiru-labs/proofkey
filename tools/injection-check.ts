/**
 * Checks when the worker injects the content script:
 *
 *     node --experimental-strip-types tools/injection-check.ts
 *
 * A tab opened before an extension update keeps the old script's
 * `#proofkey-root` in the page with nothing listening behind it. Trusting that
 * marker left the tab without toolbar, menu or shortcut until a reload.
 */

import { deliverInvoke, ensureInjected, injectBareFrames, removeOrphan, reviveFrames, type InjectionDeps, type InvokeDeps } from '../src/background/injection.ts';
import { answersInvoke } from '../src/core/messages.ts';

let failures = 0;
function check(name: string, ok: boolean, detail = ''): void {
  if (!ok) failures++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

function rig(opts: { alive: boolean; bareFinds: boolean }) {
  const calls: string[] = [];
  let alive = opts.alive;
  const deps: InjectionDeps = {
    ping: async () => alive,
    injectBare: async () => {
      calls.push('bare');
      if (opts.bareFinds) alive = true;
      return opts.bareFinds;
    },
    injectTarget: async () => {
      calls.push('target');
      alive = true;
    },
  };
  return { deps, calls };
}

console.log('content script injection');
{
  const { deps, calls } = rig({ alive: true, bareFinds: false });
  check('a script that answers is left alone', (await ensureInjected(deps)) === 'present' && calls.length === 0, calls.join());
}
{
  const { deps, calls } = rig({ alive: false, bareFinds: true });
  check('a bare frame is injected through the marker probe', (await ensureInjected(deps)) === 'injected' && calls.join() === 'bare', calls.join());
}
{
  // The orphan: the marker is in the page, so the probe finds no bare frame.
  const { deps, calls } = rig({ alive: false, bareFinds: false });
  const result = await ensureInjected(deps);
  check('an orphaned marker with no listener is injected anyway', result === 'injected' && calls.join() === 'bare,target', `${result} ${calls.join()}`);
}

console.log('\nopen tabs after an update');
{
  // Frame 0 lost its worker, 4 was loaded after the update; a frame with no
  // marker is not in the list at all.
  const replaced: number[] = [];
  const revive = (marked: number[], alive: number[]) =>
    reviveFrames({
      marked: async () => marked,
      ping: async (frameId) => alive.includes(frameId),
      replace: async (frameId) => void replaced.push(frameId),
    });
  const orphans = await revive([0, 4, 7], [4]);
  check('only the frames whose script lost its worker get the new one', orphans.join() === '0,7' && replaced.join() === '0,7', JSON.stringify(replaced));
  replaced.length = 0;
  await revive([4], [4]);
  await revive([], []);
  check('a tab with nothing to replace is not written to', replaced.length === 0, JSON.stringify(replaced));
}

function invokeRig(reachable: number[]) {
  const calls: string[] = [];
  const deps: InvokeDeps = {
    ensure: async (frameId) => {
      calls.push(`ensure ${frameId}`);
      return frameId !== undefined && reachable.includes(frameId);
    },
    send: async (frameId, broadcast, viaFrame) => {
      calls.push(`send ${frameId ?? 'all'}${broadcast ? ' broadcast' : ''}${viaFrame ? ' via-frame' : ''}`);
    },
    flash: async () => {
      calls.push('flash');
    },
  };
  return { deps, calls };
}

console.log('\ndelivering an action');
{
  // The keyboard command: the top frame is the one made sure of, and every frame
  // is told it was a broadcast, so a frame without focus does not act on a stale
  // selection while the top frame still hears it when focus is in a child frame.
  const { deps, calls } = invokeRig([0]);
  const result = await deliverInvoke(deps);
  check('the command makes sure of the top frame and broadcasts', result === 'sent' && calls.join() === 'ensure 0,send all broadcast', `${result} ${calls.join()}`);
}
{
  const { deps, calls } = invokeRig([3]);
  const result = await deliverInvoke(deps);
  check('the command with no script in the top frame flashes, never a subframe alone', result === 'failed' && calls.join() === 'ensure 0,flash', `${result} ${calls.join()}`);
}
{
  const { deps, calls } = invokeRig([0, 3]);
  const result = await deliverInvoke(deps, 3);
  check('a menu click goes to the frame it was made in', result === 'sent' && calls.join() === 'ensure 3,send 3', `${result} ${calls.join()}`);
}
{
  // A cross-origin frame ProofKey was never allowed on: the top frame can offer
  // "Allow <host>". Marked, because unmarked the top frame read its own page
  // selection first and could run a paid action on text the click was not on.
  const { deps, calls } = invokeRig([0]);
  const result = await deliverInvoke(deps, 3);
  check('a menu click in a frame that cannot be reached goes to the top frame, marked as such', result === 'top-frame' && calls.join() === 'ensure 3,ensure 0,send 0 via-frame', `${result} ${calls.join()}`);
}
{
  const { deps, calls } = invokeRig([]);
  const result = await deliverInvoke(deps, 3);
  check('and when neither can be reached the badge says so', result === 'failed' && calls.join() === 'ensure 3,ensure 0,flash', `${result} ${calls.join()}`);
}
{
  const { deps, calls } = invokeRig([]);
  const result = await deliverInvoke(deps, 0);
  check('a menu click in the top frame is not tried twice', result === 'failed' && calls.join() === 'ensure 0,flash', `${result} ${calls.join()}`);
}

console.log('\nwhich frame answers an invoke');
{
  // The keyboard command reaches every frame. A child frame without focus may
  // hold a stale selection, so it stays quiet; the top frame answers even when
  // focus is in the omnibox, devtools or the find bar, as 0.1.33 did, rather
  // than the command doing nothing at all.
  check('a menu click is answered in the frame it was sent to', answersInvoke(false, false, false));
  check('a broadcast is answered by the focused child frame', answersInvoke(true, false, true));
  check('and not by a child frame without focus', !answersInvoke(true, false, false));
  check('the top frame answers a broadcast with focus', answersInvoke(true, true, true));
  check('and with focus outside the page (omnibox, devtools, find bar)', answersInvoke(true, true, false));
}

console.log('\ntwo injections at once');
{
  // The second one is past its ping when the first one's script comes up: it
  // must not take that script's root away, which left it drawing into nothing.
  let removed = 0;
  const scope = globalThis as { document?: unknown; __proofkeyMounted?: boolean };
  scope.document = { getElementById: () => ({ dispatchEvent: () => true, remove: () => removed++ }) };
  scope.__proofkeyMounted = true;
  removeOrphan('x');
  check('a script already running here keeps its root', removed === 0, `${removed} removed`);
  delete scope.__proofkeyMounted;
  removeOrphan('x');
  check('an orphan\'s root goes', removed === 1, `${removed} removed`);
  delete scope.document;
}
{
  const done: number[] = [];
  await reviveFrames({
    marked: async () => [0, 7, 9],
    ping: async () => false,
    replace: async (frameId) => {
      if (frameId === 7) throw new Error('No frame with id 7');
      done.push(frameId);
    },
  }).catch(() => undefined);
  check('a frame that closes meanwhile does not keep the others from the new script', done.join() === '0,9', done.join());
}

console.log('\ninjecting bare frames one by one:');
{
  const injected: number[] = [];
  const warned: number[] = [];
  const ok = await injectBareFrames(
    [0, 5, 8],
    async (frameId) => {
      if (frameId === 5) throw new Error('No frame with id 5');
      injected.push(frameId);
    },
    (frameId) => warned.push(frameId),
  );
  check('a closed bare frame does not stop the remaining frames from succeeding', ok === true && injected.join() === '0,8', JSON.stringify({ ok, injected }));
  check('and logs the failing frame', warned.join() === '5', JSON.stringify(warned));
  const none = await injectBareFrames(
    [5],
    async () => {
      throw new Error('No frame with id 5');
    },
    () => {},
  );
  check('returns false when every bare frame fails', none === false, String(none));
}

console.log(failures === 0 ? '\nAll injection checks passed.' : `\n${failures} injection check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
