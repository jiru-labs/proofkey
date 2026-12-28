import type { Connection } from '../types';

/**
 * Raised for any provider failure.
 *
 * Nothing branches on `status` — it is carried for diagnosis. This class used
 * to expose a `retryable` getter gating 408/429/5xx, which no caller ever read,
 * and gating on it would have been wrong: `runCompletion` tries the next
 * connection on *every* failure, deliberately. A mistyped key on the primary
 * answers 401, and covering that is precisely what a fallback connection is
 * for — one provider's rejection says nothing about the next one's, which is a
 * different question from whether re-sending to the *same* endpoint is
 * worthwhile. Nowhere in ProofKey re-sends to the same endpoint.
 */
export class ProviderError extends Error {
  readonly status: number | undefined;
  readonly connectionLabel: string;
  /**
   * The request never reached the endpoint (refused connection, unknown host,
   * blocked by CORS), so the provider saw nothing to bill. False for everything
   * else, an HTTP 200 the adapter then refused included: the usage counter
   * counts those.
   */
  readonly notSent: boolean;
  /**
   * The provider's own error code, when its body carried one: `error.code`
   * (OpenAI's `model_not_found`), else `error.type` (Anthropic's
   * `not_found_error`), read at the top level where the body has no `error`
   * object (Mistral). Only `runCompletion` reads it, to tell a model that is
   * gone from the other things a 400 means.
   */
  readonly code: string | undefined;

  constructor(
    message: string,
    connectionLabel: string,
    status?: number,
    options: { notSent?: boolean; code?: string } = {},
  ) {
    super(message);
    this.name = 'ProviderError';
    this.connectionLabel = connectionLabel;
    this.status = status;
    this.notSent = options.notSent === true;
    this.code = options.code;
  }
}

/** A reply a provider's content filter stopped part way: what came is not the whole text. */
export const CONTENT_FILTER_STOPPED = "The provider's content filter stopped the reply; ProofKey left your text as it was.";

/** A reply stopped because the text filled the model's context window: what came is not the whole text. */
export const CONTEXT_WINDOW_EXCEEDED =
  "The text was too long for the model's context window; ProofKey left your text as it was. Select less text, or pick a model with a larger window.";

/** A reply the provider itself broke off, with no reason given: what came is not the whole text. */
export const REPLY_BROKEN_OFF = 'The provider stopped before the reply was finished; ProofKey left your text as it was. Try again.';

export interface CompletionRequest {
  systemPrompt: string;
  userText: string;
  signal?: AbortSignal;
  /** A live check, which the in-browser model runs as one continuing conversation. Other transports ignore it. */
  liveCheck?: boolean;
}

export interface CompletionResult {
  text: string;
  model: string;
  inputTokens?: number;
  outputTokens?: number;
}

/** Joins the base URL with an endpoint path and applies the connection's query params. */
export function buildUrl(connection: Connection, path: string): string {
  const url = new URL(connection.baseUrl.trim());
  // A parameter the user pasted into the base URL wins over the preset's
  // default for the same name: Azure's Target URI carries the api-version its
  // deployment answers to, and the preset's older default must not replace it.
  const pasted = new Set(url.searchParams.keys());
  const qIndex = path.indexOf('?');
  const pathPart = qIndex >= 0 ? path.slice(0, qIndex) : path;
  const queryPart = qIndex >= 0 ? path.slice(qIndex + 1) : '';
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/${pathPart.replace(/^\/+/, '')}`;
  if (queryPart) {
    for (const [key, value] of new URLSearchParams(queryPart)) {
      url.searchParams.set(key, value);
    }
  }
  for (const [key, value] of Object.entries(connection.extraQuery ?? {})) {
    if (!pasted.has(key)) url.searchParams.set(key, value);
  }
  const key = connection.apiKey.trim();
  if (connection.authStyle === 'query' && connection.authQueryParam && key) {
    url.searchParams.set(connection.authQueryParam, key);
  }
  return url.toString();
}

/**
 * Applies the connection's auth style plus any endpoint-specific headers.
 * `base` holds headers the transport itself requires and that the user's
 * `extraHeaders` may deliberately override (matched case-insensitively).
 */
export function buildHeaders(
  connection: Connection,
  base: Record<string, string>,
): Record<string, string> {
  const entries = new Map<string, [string, string]>();
  const set = (name: string, value: string): void => {
    entries.set(name.toLowerCase(), [name, value]);
  };

  for (const [name, value] of Object.entries(base)) set(name, value);

  const key = connection.apiKey.trim();
  if (key) {
    switch (connection.authStyle) {
      case 'bearer':
        set('authorization', `Bearer ${key}`);
        break;
      case 'x-api-key':
        set('x-api-key', key);
        break;
      case 'header':
        if (connection.authHeaderName) set(connection.authHeaderName, key);
        break;
      case 'query':
      case 'none':
        break;
    }
  }

  for (const [name, value] of Object.entries(connection.extraHeaders ?? {})) set(name, value);

  const headers: Record<string, string> = {};
  for (const [name, value] of entries.values()) headers[name] = value;
  return headers;
}

export const REQUEST_TIMEOUT_MS = 60_000;

/**
 * POSTs JSON and returns the parsed body, turning non-2xx responses into a
 * `ProviderError` carrying whatever message the endpoint provided.
 */
export async function postJson(
  connection: Connection,
  url: string,
  headers: Record<string, string>,
  body: unknown,
  signal?: AbortSignal,
): Promise<unknown> {
  const withContentType = Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')
    ? headers
    : { 'content-type': 'application/json', ...headers };
  return requestJson(connection, url, { method: 'POST', headers: withContentType, body: JSON.stringify(body) }, signal);
}

export async function getJson(
  connection: Connection,
  url: string,
  headers: Record<string, string>,
  signal?: AbortSignal,
): Promise<unknown> {
  return requestJson(connection, url, { method: 'GET', headers }, signal);
}

const sentAborts = new WeakSet<object>();

function markSentAbort(reason: unknown): DOMException {
  const message =
    reason instanceof Error ? reason.message : typeof reason === 'string' && reason ? reason : 'Request cancelled.';
  const marked = new DOMException(message, 'AbortError');
  sentAborts.add(marked);
  return marked;
}

/** Whether an `AbortError` came from an in-flight POST that already left `fetch`. */
export function abortReachedProvider(error: unknown): boolean {
  return typeof error === 'object' && error !== null && sentAborts.has(error);
}

async function requestJson(
  connection: Connection,
  url: string,
  init: RequestInit,
  signal?: AbortSignal,
): Promise<unknown> {
  if (signal?.aborted) throw signal.reason ?? new DOMException('Request cancelled.', 'AbortError');
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;

  let response: Response;
  let payload: unknown;
  let answered = false;
  let sent = false;
  try {
    sent = true;
    response = await fetch(url, { ...init, signal: combined });
    answered = true;
    payload = await readBody(response);
  } catch (cause) {
    // Caller-initiated aborts must propagate unwrapped so `runCompletion` stops
    // instead of treating cancellation as a provider failure and hitting backups.
    if (signal?.aborted) {
      const reason = signal.reason ?? (cause instanceof Error ? cause : new DOMException('Request cancelled.', 'AbortError'));
      if (sent && (init.method ?? '').toUpperCase() === 'POST') throw markSentAbort(reason);
      throw reason;
    }
    // A timed-out request was sent and may still be running, so it counts as sent.
    const timedOut = cause instanceof DOMException && cause.name === 'TimeoutError';
    throw new ProviderError(
      capMessage(redactKey(describeNetworkFailure(cause, url), connection.apiKey)),
      connection.label,
      undefined,
      { notSent: !answered && !timedOut },
    );
  }

  if (!response.ok) {
    throw new ProviderError(
      capMessage(redactKey(extractErrorMessage(payload, response), connection.apiKey)),
      connection.label,
      response.status,
      { code: extractErrorCode(payload) },
    );
  }
  return payload;
}

// Cut after redacting: a key the cut ran through would no longer match whole,
// and its first characters would stay on screen.
function capMessage(message: string): string {
  return message.slice(0, 500);
}

/**
 * A provider's own words in an HTTP 200 (a refusal, a failed Responses call),
 * redacted like an error status's and cut after the redaction for the same
 * reason. A provider can echo the request, key included, in any of them.
 */
export function providerWords(text: string, connection: Connection, max = 300): string {
  return redactKey(text.trim(), connection.apiKey).slice(0, max);
}

/**
 * What went wrong according to the body of an HTTP 200. A provider that has
 * already sent its status can only report a later failure inside the reply:
 * OpenRouter documents a 200 holding nothing but `error` when every provider
 * failed, and an `error` beside the partial text when one broke down half way.
 * Undefined when `error` is absent, null or empty, as on every normal reply.
 */
export function errorInBody(holder: unknown, connection: Connection): string | undefined {
  if (!holder || typeof holder !== 'object') return undefined;
  const error = (holder as Record<string, unknown>)['error'];
  const message = error && typeof error === 'object' ? (error as Record<string, unknown>)['message'] : error;
  return typeof message === 'string' && message.trim() ? providerWords(message, connection) : undefined;
}

/**
 * The `data` of a `GET /models` answer. A 200 that is a page or an error is not
 * an empty catalogue: read as one, a base URL missing its `/v1` on a server
 * that answers every path with its web app looked like a provider without models.
 * Together AI answers with the bare list, no `data` around it.
 */
export function modelEntries(payload: unknown, connection: Connection): unknown[] {
  if (Array.isArray(payload)) return payload;
  // An empty body and `null` too: neither holds a list, not even an empty one.
  if (!payload || typeof payload !== 'object') {
    throw new ProviderError('The endpoint did not return JSON. Check the base URL.', connection.label);
  }
  const failed = errorInBody(payload, connection);
  if (failed) throw new ProviderError(failed, connection.label);
  const data = (payload as Record<string, unknown>)['data'];
  return Array.isArray(data) ? data : [];
}

function redactKey(message: string, apiKey: string | undefined): string {
  const key = apiKey?.trim();
  if (!key || key.length < 6) return message;
  const variants = new Set([key, encodeURIComponent(key), new URLSearchParams({ k: key }).toString().slice(2)]);
  let out = message;
  for (const variant of [...variants].sort((a, b) => b.length - a.length)) {
    if (variant.length >= 6 && out.includes(variant)) {
      out = out.split(variant).join('[redacted]');
    }
  }
  return out;
}

async function readBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * A cross-origin fetch that never reaches the server is indistinguishable from
 * a network outage, so point at the two causes users actually hit.
 */
function describeNetworkFailure(cause: unknown, url: string): string {
  if (cause instanceof DOMException && cause.name === 'TimeoutError') {
    return 'The request timed out after 60 seconds.';
  }
  if (cause instanceof DOMException && cause.name === 'AbortError') {
    return 'Request cancelled.';
  }
  let host = url;
  try {
    host = new URL(url).origin;
  } catch {
    /* keep the raw string */
  }
  return (
    `Could not reach ${host}. Grant ProofKey access to this endpoint in the options page, ` +
    'and for a local server check that it is running and allows the extension origin.'
  );
}

/**
 * Most providers nest the error (`{error: {code, type}}`); Mistral puts its
 * fields at the top level, with a number for `code` ("1500") and the name in
 * `type` (`invalid_model`). A numeric code names nothing here, so it is skipped.
 */
function extractErrorCode(payload: unknown): string | undefined {
  const body = Array.isArray(payload) ? payload[0] : payload;
  if (!body || typeof body !== 'object') return undefined;
  const nested = (body as Record<string, unknown>)['error'];
  const record = (nested && typeof nested === 'object' ? nested : body) as Record<string, unknown>;
  for (const field of ['code', 'type', 'status']) {
    const value = record[field];
    if (typeof value === 'string' && value.trim() && !/^\d+$/.test(value.trim())) return value.trim();
  }
  return undefined;
}

function extractErrorMessage(payload: unknown, response: Response): string {
  // Gemini's OpenAI-compatible endpoint wraps the error in a JSON *array* —
  // `[{"error": {"code": 429, "message": "..."}}]` — where every other provider
  // sends the object bare. An array is `typeof 'object'`, so the lookups below
  // all missed and every Google failure read as a bare "429 request failed",
  // dropping the one sentence that says which quota ran out. Verified against
  // the live endpoint on 2026-08-18.
  const body = Array.isArray(payload) ? payload[0] : payload;

  if (typeof body === 'string' && body.trim()) return body.trim();

  if (body && typeof body === 'object') {
    const record = body as Record<string, unknown>;
    const error = record['error'];
    if (typeof error === 'string' && error.trim()) return error.trim();
    if (error && typeof error === 'object') {
      const message = (error as Record<string, unknown>)['message'];
      if (typeof message === 'string' && message.trim()) return message.trim();
    }
    if (typeof record['message'] === 'string' && record['message'].trim()) {
      return record['message'].trim();
    }
    // Ollama and llama.cpp report failures on a bare `detail` field.
    if (typeof record['detail'] === 'string' && record['detail'].trim()) {
      return record['detail'].trim();
    }
  }

  return `${response.status} ${response.statusText || 'request failed'}`;
}
