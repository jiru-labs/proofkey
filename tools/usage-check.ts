/**
 * Checks the local usage counter and the last live-check error:
 *
 *     node --experimental-strip-types tools/usage-check.ts
 *
 * Everything counted here stays in `chrome.storage.local`; these checks cover
 * the pure state changes, the day rollover and the token formatting.
 */

import {
  clearLiveError,
  emptyUsageState,
  formatTokens,
  liveErrorFor,
  localDayKey,
  normalizeUsageState,
  recordLiveError,
  recordUsage,
  summarizeUsage,
  USAGE_STORAGE_KEY,
  type UsageState,
} from '../src/core/usage.ts';
import type { PopupState } from '../src/core/messages.ts';
import { popupChange } from '../src/popup/changes.ts';

let failures = 0;
function check(name: string, ok: boolean, detail = ''): void {
  if (!ok) failures++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

// Local calendar time, built from local fields so the checks hold in any time zone.
const DAY1 = new Date(2026, 11, 19, 10, 30).getTime();
const DAY1_LATE = new Date(2026, 11, 19, 23, 59).getTime();
const DAY2 = new Date(2026, 11, 20, 0, 1).getTime();
const JAN = new Date(2027, 0, 5, 8, 0).getTime();

check('storage key', USAGE_STORAGE_KEY === 'proofkey:usage', USAGE_STORAGE_KEY);
check('localDayKey is YYYY-MM-DD', localDayKey(DAY1) === '2026-12-19', localDayKey(DAY1));
check('localDayKey pads month and day', localDayKey(JAN) === '2027-01-05', localDayKey(JAN));
check('localDayKey keeps the same day until local midnight', localDayKey(DAY1_LATE) === '2026-12-19', localDayKey(DAY1_LATE));
check('localDayKey rolls at local midnight', localDayKey(DAY2) === '2026-12-20', localDayKey(DAY2));
check('localDayKey defaults to now', /^\d{4}-\d{2}-\d{2}$/.test(localDayKey()), localDayKey());

const empty = emptyUsageState('2026-12-19');
check('emptyUsageState shape',
  JSON.stringify(empty) === JSON.stringify({ day: '2026-12-19', today: {}, total: {}, lastLiveError: null }),
  JSON.stringify(empty));

for (const [name, raw] of [['undefined', undefined], ['null', null], ['a string', 'junk'], ['an array', []], ['a number', 7]] as const) {
  const state = normalizeUsageState(raw, DAY1);
  check(`normalizeUsageState(${name}) is empty for today`,
    JSON.stringify(state) === JSON.stringify(emptyUsageState('2026-12-19')), JSON.stringify(state));
}

const corrupt = normalizeUsageState({
  day: '2026-12-19',
  today: { a: { requests: -3, inputTokens: Number.NaN, outputTokens: 4.6 }, b: 'junk', c: null },
  total: { a: { requests: Infinity, inputTokens: '12', outputTokens: 7 } },
  lastLiveError: { message: 42, providerLabel: null, at: 'x' },
}, DAY1);
check('normalize clamps negative requests to 0', corrupt.today.a?.requests === 0, JSON.stringify(corrupt.today.a));
check('normalize clamps NaN tokens to 0', corrupt.today.a?.inputTokens === 0, JSON.stringify(corrupt.today.a));
check('normalize rounds fractional tokens', corrupt.today.a?.outputTokens === 5, JSON.stringify(corrupt.today.a));
check('normalize drops entries that are not objects', !('b' in corrupt.today) && !('c' in corrupt.today), JSON.stringify(corrupt.today));
check('normalize clamps non-finite counts to 0', corrupt.total.a?.requests === 0, JSON.stringify(corrupt.total.a));
check('normalize clamps non-number counts to 0', corrupt.total.a?.inputTokens === 0 && corrupt.total.a?.outputTokens === 7, JSON.stringify(corrupt.total.a));
check('normalize drops a malformed lastLiveError', corrupt.lastLiveError === null, JSON.stringify(corrupt.lastLiveError));

const partial = normalizeUsageState({ day: '2026-12-19' }, DAY1);
check('normalize fills missing maps', JSON.stringify(partial.today) === '{}' && JSON.stringify(partial.total) === '{}', JSON.stringify(partial));

const yesterday = {
  day: '2026-12-18',
  today: { a: { requests: 2, inputTokens: 20, outputTokens: 10 } },
  total: { a: { requests: 9, inputTokens: 90, outputTokens: 45 } },
  lastLiveError: { message: 'Rate limited', providerLabel: 'OpenAI', at: 123 },
};
const rolled = normalizeUsageState(yesterday, DAY1);
check('normalize rolls the day', rolled.day === '2026-12-19', rolled.day);
check('rollover empties today', JSON.stringify(rolled.today) === '{}', JSON.stringify(rolled.today));
check('rollover keeps total', JSON.stringify(rolled.total) === JSON.stringify(yesterday.total), JSON.stringify(rolled.total));
check('rollover keeps lastLiveError', JSON.stringify(rolled.lastLiveError) === JSON.stringify(yesterday.lastLiveError), JSON.stringify(rolled.lastLiveError));
check('normalize does not mutate its input', yesterday.day === '2026-12-18' && yesterday.today.a.requests === 2);

const sameDay = normalizeUsageState(yesterday, new Date(2026, 11, 18, 12).getTime());
check('same day keeps today', sameDay.today.a?.requests === 2, JSON.stringify(sameDay.today));

let state: UsageState = emptyUsageState('2026-12-19');
state = recordUsage(state, 'a', { inputTokens: 10, outputTokens: 5 }, DAY1);
state = recordUsage(state, 'a', { inputTokens: 3, outputTokens: 2 }, DAY1);
state = recordUsage(state, 'b', {}, DAY1);
state = recordUsage(state, 'b', { inputTokens: -4, outputTokens: Number.NaN }, DAY1);
check('recordUsage counts requests per connection today', state.today.a?.requests === 2 && state.today.b?.requests === 2, JSON.stringify(state.today));
check('recordUsage sums tokens today', state.today.a?.inputTokens === 13 && state.today.a?.outputTokens === 7, JSON.stringify(state.today.a));
check('recordUsage counts a request without tokens', state.today.b?.inputTokens === 0 && state.today.b?.outputTokens === 0, JSON.stringify(state.today.b));
check('recordUsage adds to total too', JSON.stringify(state.total) === JSON.stringify(state.today), JSON.stringify(state.total));
const before = JSON.stringify(state);
const after = recordUsage(state, 'a', { inputTokens: 1 }, DAY1);
check('recordUsage does not mutate its input', JSON.stringify(state) === before);
check('recordUsage returns the new count', after.today.a?.requests === 3 && after.today.a?.inputTokens === 14, JSON.stringify(after.today.a));

const nextDay = recordUsage(state, 'a', { inputTokens: 100, outputTokens: 50 }, DAY2);
check('recordUsage rolls the day first', nextDay.day === '2026-12-20', nextDay.day);
check('recordUsage after rollover counts only the new request today',
  JSON.stringify(nextDay.today) === JSON.stringify({ a: { requests: 1, inputTokens: 100, outputTokens: 50 } }), JSON.stringify(nextDay.today));
check('recordUsage after rollover keeps adding to total',
  nextDay.total.a?.requests === 3 && nextDay.total.a?.inputTokens === 113 && nextDay.total.b?.requests === 2, JSON.stringify(nextDay.total));

const errored = recordLiveError(state, '  OpenAI  ', `  ${'x'.repeat(300)}  `, DAY1);
check('recordLiveError trims the provider label', errored.lastLiveError?.providerLabel === 'OpenAI', JSON.stringify(errored.lastLiveError?.providerLabel));
check('recordLiveError caps the message at 240 chars', errored.lastLiveError?.message.length === 240, String(errored.lastLiveError?.message.length));
check('recordLiveError stamps the time', errored.lastLiveError?.at === DAY1, String(errored.lastLiveError?.at));
check('recordLiveError keeps the counts', JSON.stringify(errored.total) === JSON.stringify(state.total));
check('recordLiveError does not mutate its input', state.lastLiveError === null);
const blankLabel = recordLiveError(state, '   ', ' 429 Too Many Requests ', DAY1);
check('recordLiveError falls back to "Provider"', blankLabel.lastLiveError?.providerLabel === 'Provider', JSON.stringify(blankLabel.lastLiveError));
check('recordLiveError trims the message', blankLabel.lastLiveError?.message === '429 Too Many Requests', JSON.stringify(blankLabel.lastLiveError));
const erroredNextDay = recordLiveError({ ...yesterday }, 'X', 'y', DAY1);
check('recordLiveError rolls the day', erroredNextDay.day === '2026-12-19' && JSON.stringify(erroredNextDay.today) === '{}', JSON.stringify(erroredNextDay));

const cleared = clearLiveError(errored, DAY1);
check('clearLiveError clears the error', cleared.lastLiveError === null);
check('clearLiveError keeps the counts', JSON.stringify(cleared.total) === JSON.stringify(state.total));
check('clearLiveError rolls the day', clearLiveError(errored, DAY2).day === '2026-12-20');

// A live-check error belongs to the connection it happened on: once live
// checking goes through another one, it is no longer news.
const tagged = recordLiveError(state, 'Closed', 'connect ECONNREFUSED', DAY1, 'conn-a');
check('recordLiveError keeps the connection it happened on', tagged.lastLiveError?.connectionId === 'conn-a', JSON.stringify(tagged.lastLiveError));
check('which survives a read back', normalizeUsageState(JSON.parse(JSON.stringify(tagged)), DAY1).lastLiveError?.connectionId === 'conn-a');
check('liveErrorFor shows the error while that connection is live', liveErrorFor(tagged.lastLiveError, 'conn-a') === tagged.lastLiveError);
check('liveErrorFor drops it once live checking uses another', liveErrorFor(tagged.lastLiveError, 'conn-b') === null);
check('liveErrorFor drops it when no connection is live', liveErrorFor(tagged.lastLiveError, null) === null);
check('liveErrorFor of no error is none', liveErrorFor(null, 'conn-a') === null);
const oldShape = normalizeUsageState({ ...yesterday }, DAY1).lastLiveError;
check('an error stored before the field reads as before', oldShape !== null && !('connectionId' in oldShape), JSON.stringify(oldShape));
check('and is still shown, whatever is live', liveErrorFor(oldShape, 'conn-b') === oldShape);
const badId = normalizeUsageState({ ...tagged, lastLiveError: { ...tagged.lastLiveError, connectionId: 7 } }, DAY1).lastLiveError;
check('a malformed connection id is dropped, not the error', badId !== null && !('connectionId' in badId), JSON.stringify(badId));

// The popup redraws only what changed: a usage count ticking over while it is
// open must not rebuild the provider list the user has open or focused.
const popupState = (overrides: Partial<PopupState> = {}): PopupState => ({
  connections: [{ id: 'conn-a', label: 'A', model: 'm', presetId: 'openai', transport: 'chat_completions', usable: true, problem: null, needsHostPermission: false, hostPattern: null }],
  activeConnectionId: 'conn-a',
  liveConnectionId: null,
  autoCorrect: false,
  site: { injectable: true, origin: 'https://example.com', host: 'example.com', liveEnabled: true, blocked: false, permissionGranted: true, hostPattern: 'https://example.com/*' },
  usage: { today: { requests: 1, inputTokens: 10, outputTokens: 5 }, total: { requests: 1, inputTokens: 10, outputTokens: 5 }, lastLiveError: null },
  ...overrides,
});
const shown = popupState();
check('popupChange: the first state draws everything', popupChange(null, shown) === 'full');
check('popupChange: the same state draws nothing', popupChange(shown, popupState()) === 'none');
check('popupChange: a new count updates the usage only',
  popupChange(shown, popupState({ usage: { ...shown.usage, today: { requests: 2, inputTokens: 20, outputTokens: 9 } } })) === 'usage');
check('popupChange: a new live error updates the usage only',
  popupChange(shown, popupState({ usage: { ...shown.usage, lastLiveError: { providerLabel: 'A', message: 'x', at: 1 } } })) === 'usage');
check('popupChange: a provider switch draws everything', popupChange(shown, popupState({ activeConnectionId: 'conn-b' })) === 'full');
check('popupChange: a site switch draws everything',
  popupChange(shown, popupState({ site: { ...shown.site, liveEnabled: false } })) === 'full');

check('summarizeUsage of nothing', JSON.stringify(summarizeUsage({})) === JSON.stringify({ requests: 0, inputTokens: 0, outputTokens: 0 }));
check('summarizeUsage sums every connection',
  JSON.stringify(summarizeUsage(state.today)) === JSON.stringify({ requests: 4, inputTokens: 13, outputTokens: 7 }),
  JSON.stringify(summarizeUsage(state.today)));

for (const [n, want] of [
  [0, '0'], [842, '842'], [999, '999'], [1000, '1k'], [1250, '1.3k'], [12400, '12.4k'], [120000, '120k'],
  [999_999, '1M'], [1_000_000, '1M'], [1_200_000, '1.2M'], [12_340_000, '12.3M'],
] as const) {
  check(`formatTokens(${n}) is ${want}`, formatTokens(n) === want, formatTokens(n));
}
// A damaged count must not print as "NaN" or "-3" in the footer.
for (const n of [Number.NaN, Number.POSITIVE_INFINITY, -3]) {
  check(`formatTokens(${n}) is 0`, formatTokens(n) === '0', formatTokens(n));
}
check('formatTokens rounds to a whole token first', formatTokens(999.6) === '1k' && formatTokens(41.4) === '41', `${formatTokens(999.6)} ${formatTokens(41.4)}`);

console.log(failures === 0 ? '\nUsage checks passed.' : `\n${failures} usage check(s) FAILED.`);
process.exit(failures === 0 ? 0 : 1);
