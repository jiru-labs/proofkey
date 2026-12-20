/**
 * What the toolbar popup shows about use: requests and tokens per connection,
 * today and in all, and the last time live checking failed.
 *
 * Everything here stays on this computer, in `chrome.storage.local`. Nothing is
 * sent anywhere: the counts exist so the user can see what their own key is
 * spending, and the error so a rate limit or a stopped local server is no
 * longer silent. Pure functions only; the worker owns reading and writing.
 */

export const USAGE_STORAGE_KEY = 'proofkey:usage';

/** Longest error message kept; the popup has room for a sentence or two. */
const MAX_ERROR_CHARS = 240;

export interface UsageEntry {
  requests: number;
  inputTokens: number;
  outputTokens: number;
}

export interface LiveErrorRecord {
  message: string;
  providerLabel: string;
  /** In ms since the epoch. */
  at: number;
  /**
   * The connection live checking went through when it failed. Absent on an
   * error stored by an earlier version, which is shown as it always was.
   */
  connectionId?: string;
}

export interface UsageState {
  /** Local calendar day `today` counts, as `YYYY-MM-DD`. */
  day: string;
  /** Keyed by connection id. */
  today: Record<string, UsageEntry>;
  total: Record<string, UsageEntry>;
  /**
   * Cleared by the next live check that succeeds, or by switching live
   * checking to another connection.
   */
  lastLiveError: LiveErrorRecord | null;
}

/** The local calendar day, so "Today" turns over at the user's midnight, not UTC's. */
export function localDayKey(now = Date.now()): string {
  const date = new Date(now);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function emptyUsageState(day = localDayKey()): UsageState {
  return { day, today: {}, total: {}, lastLiveError: null };
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeEntries(raw: unknown): Record<string, UsageEntry> {
  const entries: Record<string, UsageEntry> = {};
  if (!isRecord(raw)) return entries;
  for (const [id, entry] of Object.entries(raw)) {
    if (!isRecord(entry)) continue;
    entries[id] = {
      requests: count(entry.requests),
      inputTokens: count(entry.inputTokens),
      outputTokens: count(entry.outputTokens),
    };
  }
  return entries;
}

function normalizeError(raw: unknown): LiveErrorRecord | null {
  if (!isRecord(raw) || typeof raw.message !== 'string' || typeof raw.providerLabel !== 'string') return null;
  const error: LiveErrorRecord = { message: raw.message, providerLabel: raw.providerLabel, at: count(raw.at) };
  if (typeof raw.connectionId === 'string' && raw.connectionId) error.connectionId = raw.connectionId;
  return error;
}

/**
 * Reads whatever is stored, however old or damaged, as a valid state for now.
 * A new day empties `today` and keeps the rest.
 */
export function normalizeUsageState(raw: unknown, now = Date.now()): UsageState {
  const day = localDayKey(now);
  if (!isRecord(raw)) return emptyUsageState(day);
  return {
    day,
    today: raw.day === day ? normalizeEntries(raw.today) : {},
    total: normalizeEntries(raw.total),
    lastLiveError: normalizeError(raw.lastLiveError),
  };
}

function add(entries: Record<string, UsageEntry>, id: string, input: number, output: number): void {
  const entry = entries[id] ?? { requests: 0, inputTokens: 0, outputTokens: 0 };
  entries[id] = {
    requests: entry.requests + 1,
    inputTokens: entry.inputTokens + input,
    outputTokens: entry.outputTokens + output,
  };
}

/** Counts one request on a connection. A provider that reports no usage still counts as a request. */
export function recordUsage(
  state: UsageState,
  connectionId: string,
  tokens: { inputTokens?: number; outputTokens?: number },
  now = Date.now(),
): UsageState {
  const next = normalizeUsageState(state, now);
  const input = count(tokens.inputTokens);
  const output = count(tokens.outputTokens);
  add(next.today, connectionId, input, output);
  add(next.total, connectionId, input, output);
  return next;
}

export function recordLiveError(
  state: UsageState,
  providerLabel: string,
  message: string,
  now = Date.now(),
  connectionId?: string,
): UsageState {
  const next = normalizeUsageState(state, now);
  next.lastLiveError = {
    providerLabel: providerLabel.trim() || 'Provider',
    message: message.trim().slice(0, MAX_ERROR_CHARS),
    at: now,
  };
  if (connectionId) next.lastLiveError.connectionId = connectionId;
  return next;
}

export function clearLiveError(state: UsageState, now = Date.now()): UsageState {
  const next = normalizeUsageState(state, now);
  next.lastLiveError = null;
  return next;
}

/**
 * The stored error, if it is still about the connection live checking uses
 * now. One from a connection since switched away from, or deleted, says
 * nothing about the current setup. An error stored without a connection (by an
 * earlier version) is kept, as it was then, until a check succeeds.
 */
export function liveErrorFor(
  error: LiveErrorRecord | null,
  liveConnectionId: string | null | undefined,
): LiveErrorRecord | null {
  if (!error) return null;
  if (error.connectionId === undefined) return error;
  return error.connectionId === liveConnectionId ? error : null;
}

export function summarizeUsage(entries: Record<string, UsageEntry>): UsageEntry {
  const sum: UsageEntry = { requests: 0, inputTokens: 0, outputTokens: 0 };
  for (const entry of Object.values(entries)) {
    sum.requests += entry.requests;
    sum.inputTokens += entry.inputTokens;
    sum.outputTokens += entry.outputTokens;
  }
  return sum;
}

/** `842`, `1.3k`, `12.4k`, `120k`, `1.2M`: short enough for a one-line footer. */
export function formatTokens(count: number): string {
  const n = Math.max(0, Math.round(Number.isFinite(count) ? count : 0));
  if (n < 1000) return String(n);
  const k = n < 100_000 ? Math.round(n / 100) / 10 : Math.round(n / 1000);
  if (k < 1000) return `${k}k`;
  return `${Math.round(n / 100_000) / 10}M`;
}
