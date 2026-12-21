/**
 * Checks the settings page's pure helpers:
 *
 *     node --experimental-strip-types tools/options-check.ts
 *
 * The page itself is driven in tools/extension-test.mjs; what is checked here
 * is the parsing that decides what a field may store.
 */

import { parsePositiveInt } from '../src/options/dom.ts';

let failures = 0;
function check(name: string, ok: boolean, detail = ''): void {
  if (!ok) failures++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

// Max output tokens took 0.4 as "greater than 0" and stored it rounded to 0,
// which the worker treats as unset and a backup file then refuses to import.
for (const [raw, want] of [
  ['1', 1],
  ['2048', 2048],
  [' 512 ', 512],
  ['1.0', 1],
  ['0.4', null],
  ['0.6', null],
  ['1.5', null],
  ['0', null],
  ['-3', null],
  ['', null],
  ['   ', null],
  ['abc', null],
  ['Infinity', null],
  ['1e400', null],
] as const) {
  const got = parsePositiveInt(raw);
  check(`parsePositiveInt(${JSON.stringify(raw)}) is ${want}`, got === want, String(got));
}

console.log(failures === 0 ? '\nOptions checks passed.' : `\n${failures} options check(s) FAILED.`);
process.exit(failures === 0 ? 0 : 1);
