import { catalogueMayList, effectiveTransport, getPreset, replacementModel } from '../presets';
import type { Connection } from '../types';
import * as anthropic from './anthropic';
import * as chatCompletions from './chatCompletions';
import * as chromeBuiltin from './chromeBuiltin';
import * as inBrowser from './inBrowser';
import * as responses from './responses';
import { abortReachedProvider, ProviderError, type CompletionRequest, type CompletionResult } from './request';

export { ProviderError } from './request';
export type { CompletionRequest, CompletionResult } from './request';

interface Adapter {
  complete(connection: Connection, request: CompletionRequest): Promise<CompletionResult>;
  listModels(connection: Connection, signal?: AbortSignal): Promise<string[]>;
}

/**
 * Three network adapters cover every remote provider. Adding a provider that
 * speaks one of these transports is a row in `presets.ts`, not code. The other
 * two run a model on this computer and have no URL at all.
 */
const ADAPTERS: Record<Connection['transport'], Adapter> = {
  chat_completions: chatCompletions,
  openai_responses: responses,
  anthropic_messages: anthropic,
  chrome_builtin: chromeBuiltin,
  in_browser: inBrowser,
};

export interface ChainResult extends CompletionResult {
  /** Which connection actually served the request. */
  connection: Connection;
  /** Failures from earlier connections in the chain, if any. */
  fallbackErrors: { label: string; message: string }[];
  /** Set when the provider no longer served the stored model and `connection` carries its replacement. */
  movedModel?: { connectionId: string; from: string; to: string };
}

/** One request that reached a provider. Tokens only on the one that answered, and only if it said. */
export interface Attempt {
  connectionId: string;
  inputTokens?: number;
  outputTokens?: number;
}

export interface RunOptions {
  /**
   * Called for each request that reached a provider, failed ones included, so
   * the toolbar's counter shows what the key spent and not only what came
   * back: a refused primary, the request a retired model refused, a reply
   * thrown away for hitting the output limit. Not called for what never left
   * (a connection missing its key, an unreachable host, a request cancelled
   * first), nor for the catalogue lookup a retired model triggers, which the
   * counter never counted. The built-in and in-browser models count what they
   * answer, as they always did: they bill nothing, and their failures are
   * mostly a model that could not start.
   */
  onAttempt?: (attempt: Attempt) => void;
}

function isOnDevice(connection: Connection): boolean {
  const transport = effectiveTransport(connection);
  return transport === 'chrome_builtin' || transport === 'in_browser';
}

/** Whether a failed request on a network transport got as far as the provider. */
function reachedProvider(connection: Connection, error: unknown): boolean {
  if (isOnDevice(connection)) return false;
  if (error instanceof DOMException && error.name === 'AbortError') return abortReachedProvider(error);
  return !(error instanceof ProviderError && error.notSent);
}

/**
 * A refused request whose model may simply be gone. Any 404: OpenAI's,
 * Anthropic's, Gemini's (measured 2026-11-04), xAI's, Ollama's and Groq's
 * answer to an unknown model. A 400 (or DeepSeek's 422 for invalid parameters)
 * only when it says so, because a 400 also means an over-long text, a bad
 * parameter or a low balance, and on those the catalogue was asked and a paid
 * default sent for nothing. Measured 2026-11-04: OpenRouter's "<id> is not a
 * valid model ID" and OpenCode Go's "Model is unavailable". From the
 * providers' docs or their users' reports: OpenAI's `model_not_found`,
 * Anthropic's `not_found_error`, Groq's `model_decommissioned` ("has been
 * decommissioned"), Mistral's `invalid_model` ("Invalid model: <name>") and
 * DeepSeek's "Model Not Exist". The catalogue still decides whether the model
 * is gone.
 */
const MODEL_GONE_CODES = new Set(['model_not_found', 'not_found_error', 'model_decommissioned', 'invalid_model', 'unknown_model']);
const MODEL_GONE_WORDS =
  /is not a valid model id|model is unavailable|the model `[^`]*` does not exist|has been decommissioned|\binvalid model: |\bmodel not exist\b/i;

function mayBeRetiredModel(error: unknown): boolean {
  if (!(error instanceof ProviderError)) return false;
  if (error.status === 404) return true;
  if (error.status !== 400 && error.status !== 422) return false;
  return (!!error.code && MODEL_GONE_CODES.has(error.code)) || MODEL_GONE_WORDS.test(error.message);
}

/**
 * OpenRouter routing variants (`:nitro`, `:floor`, `:free`…) are not listed in
 * its catalogue, only the id they vary. When that id is listed the model
 * exists, and the 400 was about something else (context length, a parameter).
 */
function variantOfListed(model: string, available: readonly string[], prefix?: string): boolean {
  const base = model.trim().replace(/:[^:/]+$/, '');
  if (base === model.trim()) return false;
  return available.some((id) => id === base || (!!prefix && id === prefix + base));
}

/**
 * One more request with the preset default, when the same provider's catalogue
 * says the stored model is gone and the default is there. The catalogue comes
 * from the endpoint the connection already talks to, with the same key, so no
 * request goes anywhere new. Undefined when there is nothing to move to.
 */
async function retryOnReplacement(
  connection: Connection,
  request: CompletionRequest,
): Promise<ChainResult | undefined> {
  const preset = getPreset(connection.presetId);
  if (!preset.defaultModel || connection.model.trim() === preset.defaultModel || !catalogueMayList(connection)) {
    return undefined;
  }
  const available = await listModels(connection, request.signal).catch((error: unknown) => {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    return [] as string[];
  });
  if (variantOfListed(connection.model, available, preset.stripIdPrefix)) return undefined;
  const to = replacementModel(connection, available);
  if (!to) return undefined;
  const moved = { ...connection, model: to };
  const result = await ADAPTERS[effectiveTransport(moved)].complete(moved, request);
  return {
    ...result,
    connection: moved,
    fallbackErrors: [],
    movedModel: { connectionId: connection.id, from: connection.model.trim(), to },
  };
}

/**
 * Runs the request against each connection in order until one succeeds.
 * Earlier failures are reported alongside the result rather than swallowed, so
 * a mistyped key on the primary connection stays visible even when a fallback
 * covers for it.
 */
export async function runCompletion(
  chain: Connection[],
  request: CompletionRequest,
  options: RunOptions = {},
): Promise<ChainResult> {
  if (chain.length === 0) {
    throw new ProviderError('No provider is configured. Open ProofKey settings first.', '—');
  }

  const failures: { label: string; message: string }[] = [];
  const note = (attempt: Attempt): void => {
    try {
      options.onAttempt?.(attempt);
    } catch {
      // A counter that cannot count must not cost the user the reply.
    }
  };
  const answered = (connectionId: string, result: CompletionResult): void =>
    note({ connectionId, inputTokens: result.inputTokens, outputTokens: result.outputTokens });

  for (const connection of chain) {
    const invalid = validateConnection(connection);
    if (invalid) {
      failures.push({ label: connection.label, message: invalid });
      continue;
    }

    try {
      const result = await ADAPTERS[effectiveTransport(connection)].complete(connection, request);
      answered(connection.id, result);
      return { ...result, connection, fallbackErrors: failures };
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        if (reachedProvider(connection, error)) note({ connectionId: connection.id });
        throw error;
      }
      if (reachedProvider(connection, error)) note({ connectionId: connection.id });
      let message = error instanceof Error ? error.message : String(error);
      if (mayBeRetiredModel(error)) {
        try {
          const moved = await retryOnReplacement(connection, request);
          if (moved) {
            answered(connection.id, moved);
            return { ...moved, fallbackErrors: failures };
          }
        } catch (retryError) {
          if (retryError instanceof DOMException && retryError.name === 'AbortError') {
            if (reachedProvider(connection, retryError)) note({ connectionId: connection.id });
            throw retryError;
          }
          // Only the replacement's own request throws here: a failed catalogue lookup is swallowed above.
          if (reachedProvider(connection, retryError)) note({ connectionId: connection.id });
          // The replacement failed too; its reason is the current one.
          message = retryError instanceof Error ? retryError.message : String(retryError);
        }
      }
      failures.push({ label: connection.label, message });
    }
  }

  const detail = failures.map((f) => `${f.label}: ${f.message}`).join('\n');
  throw new ProviderError(
    failures.length === 1 ? failures[0]!.message : `Every provider failed.\n${detail}`,
    failures[0]?.label ?? '—',
  );
}

export function listModels(connection: Connection, signal?: AbortSignal): Promise<string[]> {
  const invalid = validateConnection(connection, { requireModel: false });
  if (invalid) return Promise.reject(new ProviderError(invalid, connection.label));
  return ADAPTERS[effectiveTransport(connection)].listModels(connection, signal);
}

/** Returns a human-readable problem with the connection, or null when it is usable. */
export function validateConnection(
  connection: Connection,
  options: { requireModel?: boolean } = {},
): string | null {
  const { requireModel = true } = options;

  // Nothing to configure: whether this browser can run the model is only
  // known asynchronously, and the adapter reports it at request time.
  if (connection.transport === 'chrome_builtin' || connection.transport === 'in_browser') return null;

  if (!connection.baseUrl.trim()) return 'No base URL set.';
  try {
    const parsed = new URL(connection.baseUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return `"${connection.baseUrl}" must start with http:// or https://.`;
    }
  } catch {
    return `"${connection.baseUrl}" is not a valid URL.`;
  }

  if (requireModel && !connection.model.trim()) return 'No model set.';

  const preset = getPreset(connection.presetId);
  if (preset.requiresApiKey && !connection.apiKey.trim()) {
    return `No API key set for ${preset.label}.`;
  }

  if (connection.authStyle === 'header' && !connection.authHeaderName?.trim()) {
    return 'Auth header name is required when using a custom header.';
  }
  if (connection.authStyle === 'query' && !connection.authQueryParam?.trim()) {
    return 'Query parameter name is required when passing the key in the URL.';
  }

  return null;
}

/** Origin pattern to request host access for, e.g. `https://api.openai.com/*`. */
export function originPattern(connection: Connection): string | null {
  // No endpoint. The in-browser model's one download is a CORS fetch from the
  // offscreen document and needs no host access.
  if (connection.transport === 'chrome_builtin' || connection.transport === 'in_browser') return null;
  try {
    const parsed = new URL(connection.baseUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return `${parsed.origin}/*`;
  } catch {
    return null;
  }
}
