/**
 * Checks that content-script registration passes cannot overtake each other,
 * runnable without a browser:
 *
 *     node --experimental-strip-types tools/registration-check.ts
 *
 * The extension test failed now and then on "removing the origin unregisters it
 * again", leaving registered exactly the origins from before the clear. The
 * model here is the same shape: a pass that read the old settings is slow in
 * `permissions.contains`, a second pass for the new (empty) settings
 * unregisters, and the end state has to be the second pass's.
 */

import { coalesced } from '../src/background/coalesce.ts';
import { directOriginsAfterSwitch, liveOriginsAfterSwitch, writeContentScript } from '../src/background/registration.ts';

let failures = 0;
function check(name: string, ok: boolean, detail?: string) {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
}

const tick = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A fake browser: stored origins, a registration, and a contains() whose delay the test sets. */
function fakeBrowser() {
  const state = {
    stored: ['https://a.test/*', 'https://b.test/*'],
    registered: null as string[] | null,
    containsDelay: [] as number[],
    passes: 0,
  };
  async function pass(): Promise<void> {
    state.passes++;
    const wanted = [...state.stored];
    const delay = state.containsDelay.shift() ?? 0;
    const granted: string[] = [];
    for (const pattern of wanted) {
      await tick(delay);
      granted.push(pattern);
    }
    state.registered = granted.length ? granted : null;
  }
  return { state, pass };
}

console.log('\nregistration passes:');

{
  const { state, pass } = fakeBrowser();
  const sync = coalesced(pass);
  state.containsDelay = [30, 0];
  const first = sync(); // reads a, b and stalls
  await tick(1);
  state.stored = []; // the user clears the origins
  const second = sync();
  await Promise.all([first, second]);
  check(
    'a slow pass with old settings does not re-register after the clear',
    state.registered === null,
    `left registered: ${JSON.stringify(state.registered)}`,
  );
}

{
  const { state, pass } = fakeBrowser();
  const sync = coalesced(pass);
  state.containsDelay = [20, 0, 0, 0];
  const first = sync();
  await tick(1);
  state.stored = ['https://c.test/*'];
  const later = [sync(), sync(), sync()];
  await Promise.all([first, ...later]);
  check('calls made during a pass share one follow-up pass', state.passes === 2, `${state.passes} passes`);
  check(
    'and that pass reads the latest settings',
    JSON.stringify(state.registered) === JSON.stringify(['https://c.test/*']),
    JSON.stringify(state.registered),
  );
}

{
  let runs = 0;
  const sync = coalesced(async () => {
    runs++;
    if (runs === 1) throw new Error('boom');
  });
  const outcome = await sync().then(
    () => 'resolved',
    () => 'rejected',
  );
  await sync();
  check('a failed pass reports its error to its caller', outcome === 'rejected', outcome);
  check('and does not block the next pass', runs === 2, `${runs} runs`);
}

{
  let runs = 0;
  const sync = coalesced(async () => {
    runs++;
  });
  await sync();
  await sync();
  check('calls made after a pass finished each get their own', runs === 2, `${runs} runs`);
}

console.log('\nregistering on Chrome 116–118:');

{
  // Chrome 116 to 118 (the manifest minimum is 116) reject matchOriginAsFallback,
  // added in 119, and a rejected registration left no script on any site.
  const written: Record<string, unknown>[] = [];
  const oldChrome = async (script: Record<string, unknown>) => {
    if ('matchOriginAsFallback' in script) throw new Error("Unexpected property: 'matchOriginAsFallback'.");
    written.push(script);
  };
  const script = { id: 'proofkey-shortcuts', matches: ['https://a.test/*'], allFrames: true, matchOriginAsFallback: true };
  const outcome = await writeContentScript(script, oldChrome).catch((error: unknown) => `threw ${error}`);
  check('a browser that rejects matchOriginAsFallback still gets a registration', written.length === 1, String(outcome));
  check(
    'the same one, without that field',
    written.length === 1 && !('matchOriginAsFallback' in written[0]!) && written[0]!.allFrames === true && JSON.stringify(written[0]!.matches) === JSON.stringify(script.matches),
    JSON.stringify(written),
  );
  check('and the script it was handed is left as it was', script.matchOriginAsFallback === true);
}

{
  const written: Record<string, unknown>[] = [];
  const outcome = await writeContentScript({ id: 'x', matchOriginAsFallback: true }, async (script) => {
    written.push(script);
  });
  check('a browser that takes the field is written once, with it', written.length === 1 && written[0]!.matchOriginAsFallback === true && outcome === 'full', `${outcome} ${JSON.stringify(written)}`);
}

{
  let calls = 0;
  const outcome = await writeContentScript({ id: 'x', matchOriginAsFallback: true }, async () => {
    calls++;
    throw new Error('quota');
  }).then(
    () => 'resolved',
    () => 'rejected',
  );
  check('an error that is not about the field still reaches the caller after one retry', outcome === 'rejected' && calls === 2, `${outcome}, ${calls} calls`);
}

console.log('\nswitching live checking off on a page:');

{
  const P = 'https://www.icloud.test';
  const P2 = 'https://other.test';
  const F = 'https://mail.sandbox.test';
  const G = 'https://only-p.test';
  const frames = { [P]: [F, G], [P2]: [F] };
  const off = liveOriginsAfterSwitch([P, P2, F, G], frames, P, false);
  check('the page itself goes off', !off.includes(P), JSON.stringify(off));
  check('a frame only that page listed goes off with it', !off.includes(G), JSON.stringify(off));
  check('a frame another page that is still on lists stays on', off.includes(F) && off.includes(P2), JSON.stringify(off));

  const offAlone = liveOriginsAfterSwitch([P, F, G], frames, P, false);
  check('a frame listed by a page that is off too goes off', !offAlone.includes(F) && !offAlone.includes(G), JSON.stringify(offAlone));

  const on = liveOriginsAfterSwitch([], frames, P, true);
  check('switching on brings the page frames with it', [P, F, G].every((origin) => on.includes(origin)), JSON.stringify(on));

  // F is also a site the user switched on in its own right, as a top-level
  // page: switching P off must not take it with P.
  const offDirect = liveOriginsAfterSwitch([P, F, G], { [P]: [F, G] }, P, false, [P, F]);
  check('a frame the user also switched on directly stays on', offDirect.includes(F), JSON.stringify(offDirect));
  check('while a frame only that page listed still goes off', !offDirect.includes(G) && !offDirect.includes(P), JSON.stringify(offDirect));

  // Nested frame origins: A -> B -> C (with D -> B and cycle A -> B -> A).
  const A = 'https://a.test';
  const B = 'https://b.test';
  const C = 'https://c.test';
  const D = 'https://d.test';
  const nestedOn = liveOriginsAfterSwitch([], { [A]: [B], [B]: [C] }, A, true);
  check('switching on brings nested descendants with it', [A, B, C].every((o) => nestedOn.includes(o)), JSON.stringify(nestedOn));

  const nestedOff = liveOriginsAfterSwitch([A, B, C], { [A]: [B], [B]: [C] }, A, false);
  check('switching off removes nested descendants too', nestedOff.length === 0, JSON.stringify(nestedOff));

  const nestedKeptByOther = liveOriginsAfterSwitch([A, B, C, D], { [A]: [B], [B]: [C], [D]: [B] }, A, false);
  check('when another enabled page lists B, switching A off keeps B and C', !nestedKeptByOther.includes(A) && [D, B, C].every((o) => nestedKeptByOther.includes(o)), JSON.stringify(nestedKeptByOther));

  const nestedKeptByDirect = liveOriginsAfterSwitch([A, B, C], { [A]: [B], [B]: [C] }, A, false, [B]);
  check('when B is in directOrigins, switching A off keeps B and C', !nestedKeptByDirect.includes(A) && [B, C].every((o) => nestedKeptByDirect.includes(o)), JSON.stringify(nestedKeptByDirect));

  const cycleOff = liveOriginsAfterSwitch([A, B], { [A]: [B], [B]: [A] }, A, false);
  check('a cycle in frameOrigins terminates cleanly on switch off', cycleOff.length === 0, JSON.stringify(cycleOff));
}

console.log('\nsites the user switched on directly:');

{
  const P = 'https://www.icloud.test';
  const F = 'https://mail.sandbox.test';
  const on = directOriginsAfterSwitch([P], F, true, true);
  check('switching a top-level page on records it', JSON.stringify(on) === JSON.stringify([P, F]), JSON.stringify(on));
  const again = directOriginsAfterSwitch([P, F], F, true, true);
  check('switching it on again records it once', JSON.stringify(again) === JSON.stringify([P, F]), JSON.stringify(again));
  const fromFrame = directOriginsAfterSwitch([P], F, true, false);
  check('switching on from inside a frame does not make the frame direct', JSON.stringify(fromFrame) === JSON.stringify([P]), JSON.stringify(fromFrame));
  const keptFromFrame = directOriginsAfterSwitch([P, F], F, true, false);
  check('nor takes a direct site off the list', JSON.stringify(keptFromFrame) === JSON.stringify([P, F]), JSON.stringify(keptFromFrame));
  const off = directOriginsAfterSwitch([P, F], F, false, true);
  check('switching a site off takes it off the list', JSON.stringify(off) === JSON.stringify([P]), JSON.stringify(off));
  const fromNothing = directOriginsAfterSwitch(undefined, P, true, true);
  check('settings with no list yet start one', JSON.stringify(fromNothing) === JSON.stringify([P]), JSON.stringify(fromNothing));
}

if (failures) {
  console.log(`\n${failures} check(s) FAILED`);
  process.exit(1);
}
console.log('\nRegistration checks passed.');
