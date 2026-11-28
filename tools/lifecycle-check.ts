/**
 * Checks worker startup after settings migration and offscreen idle closing:
 *
 *     node --experimental-strip-types tools/lifecycle-check.ts
 *
 * A failed settings migration must not skip context-menu and content-script
 * setup, and the offscreen idle timer must not unload an active engine or
 * close the document while a newer request is already queued.
 */

import { afterMigration } from '../src/background/lifecycle.ts';
import { mayClose } from '../src/offscreen/idle.ts';

let failures = 0;
function check(name: string, ok: boolean, detail = ''): void {
  if (!ok) failures++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

console.log('afterMigration');
{
  let thenCalls = 0;
  const warned: unknown[] = [];
  await afterMigration(
    async () => {},
    async () => {
      thenCalls++;
    },
    (error) => warned.push(error),
  );
  check('migrate resolves: then runs once and warn is not called', thenCalls === 1 && warned.length === 0, `then=${thenCalls} warn=${warned.length}`);
}
{
  const boom = new Error('storage unavailable');
  let thenCalls = 0;
  const warned: unknown[] = [];
  let rejected = false;
  try {
    await afterMigration(
      async () => {
        throw boom;
      },
      async () => {
        thenCalls++;
      },
      (error) => warned.push(error),
    );
  } catch {
    rejected = true;
  }
  check(
    'migrate rejects: warns with error, still runs then once, and resolves',
    !rejected && warned.length === 1 && warned[0] === boom && thenCalls === 1,
    `rejected=${rejected} warn=${warned.length} sameError=${warned[0] === boom} then=${thenCalls}`,
  );
}
{
  const boom = new Error('menu rebuild failed');
  let caught: unknown = null;
  try {
    await afterMigration(
      async () => {},
      async () => {
        throw boom;
      },
      () => {},
    );
  } catch (error) {
    caught = error;
  }
  check('then rejects: rejection is propagated', caught === boom, `sameError=${caught === boom}`);
}

console.log('mayClose');
{
  const base = { seqAtStart: 3, seqNow: 3, engine: false, loading: false, downloading: false };
  check('allows close when idle and nothing queued after start', mayClose(base) === true);
  check('blocks close when a newer request was queued', mayClose({ ...base, seqNow: 4 }) === false);
  check('blocks close when an engine is loaded', mayClose({ ...base, engine: true }) === false);
  check('blocks close when an engine is loading', mayClose({ ...base, loading: true }) === false);
  check('blocks close when a model is downloading', mayClose({ ...base, downloading: true }) === false);
}

console.log(failures === 0 ? '\nAll lifecycle checks passed.' : `\n${failures} lifecycle check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
