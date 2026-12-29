import { disableThinkingBody, keepLoadedBody, outputLimitBody } from '../presets';
import type { Connection } from '../types';
import { stripThinking } from './inBrowserModel';
import {
  buildHeaders,
  buildUrl,
  getJson,
  modelEntries,
  postJson,
  ProviderError,
  CONTENT_FILTER_STOPPED,
  CONTEXT_WINDOW_EXCEEDED,
  errorInBody,
  providerWords,
  REPLY_BROKEN_OFF,
  type CompletionRequest,
  type CompletionResult,
} from './request';
import { sessionHeaders } from './session';

/**
 * The OpenAI `/chat/completions` shape, which OpenRouter, Groq, Ollama,
 * LM Studio, DeepSeek, Mistral, Together, Azure and most self-hosted servers
 * also speak. One adapter covers all of them.
 */
export async function complete(
  connection: Connection,
  request: CompletionRequest,
): Promise<CompletionResult> {
  const body: Record<string, unknown> = {
    model: connection.model,
    messages: [
      { role: 'system', content: request.systemPrompt },
      { role: 'user', content: request.userText },
    ],
    ...outputLimitBody(connection),
    // Before `extraBody`, so a field the user typed by hand still wins over the
    // preset's default.
    ...disableThinkingBody(connection),
    ...keepLoadedBody(connection),
    ...connection.extraBody,
    // Always last: this adapter parses a single JSON body, never SSE streams.
    stream: false,
  };

  // Only sent when the user set it, so endpoints that reject sampling
  // parameters are not handed one by default.
  if (connection.temperature !== undefined) body['temperature'] = connection.temperature;

  const payload = await postJson(
    connection,
    buildUrl(connection, '/chat/completions'),
    buildHeaders(connection, await sessionHeaders(connection)),
    body,
    request.signal,
  );

  return parseCompletion(connection, payload, request.userText);
}

/**
 * A one-token request that makes a local server load the model (and, through
 * `keepLoadedBody`, keep it loaded) before the first live check needs it. The
 * reply is ignored; callers swallow failures, since the check reports them.
 */
export async function warmUp(connection: Connection, signal?: AbortSignal): Promise<void> {
  await postJson(
    connection,
    buildUrl(connection, '/chat/completions'),
    buildHeaders(connection, await sessionHeaders(connection)),
    {
      model: connection.model,
      messages: [{ role: 'user', content: '.' }],
      max_tokens: 1,
      ...disableThinkingBody(connection),
      ...keepLoadedBody(connection),
      ...connection.extraBody,
      stream: false,
    },
    signal,
  );
}

/**
 * Reasons that mean the server gave up part way, so the text is only the first
 * part of a reply: OpenRouter and Mistral say `error`, DeepSeek
 * `insufficient_system_resource` and `aborted`, Z.ai `network_error`, vLLM
 * `abort` (each one's API reference, read 2026-12-28). A list of failures rather than of successes:
 * servers name a normal end in many ways (`stop`, `eos`, null, nothing).
 */
const BROKEN_OFF = new Set(['error', 'insufficient_system_resource', 'aborted', 'abort', 'network_error']);

/** Names some providers give an ending the others share: Z.ai's two, and Mistral's `model_length`. */
const FINISH_ALIASES: Record<string, string> = {
  sensitive: 'content_filter',
  model_context_window_exceeded: 'context_window',
  model_length: 'context_window',
};

function parseCompletion(connection: Connection, payload: unknown, userText: string): CompletionResult {
  if (typeof payload === 'string') {
    throw new ProviderError('The endpoint did not return JSON.', connection.label);
  }
  if (!payload || typeof payload !== 'object') {
    throw new ProviderError('The endpoint returned an empty response.', connection.label);
  }

  const record = payload as Record<string, unknown>;
  const failed = errorInBody(record, connection);
  if (failed) throw new ProviderError(failed, connection.label);
  const choices = record['choices'];
  if (!Array.isArray(choices) || choices.length === 0) {
    throw new ProviderError('The endpoint returned no choices.', connection.label);
  }

  const choice = choices[0] as Record<string, unknown>;
  const broken = errorInBody(choice, connection);
  if (broken) throw new ProviderError(broken, connection.label);
  const message = choice['message'] as Record<string, unknown> | undefined;
  const text = stripThinking(readContent(message?.['content']), userText);
  const reason = FINISH_ALIASES[String(choice['finish_reason'])] ?? choice['finish_reason'];
  if (typeof reason === 'string' && BROKEN_OFF.has(reason)) throw new ProviderError(REPLY_BROKEN_OFF, connection.label);
  if (reason === 'context_window') throw new ProviderError(CONTEXT_WINDOW_EXCEEDED, connection.label);

  if (!text.trim()) {
    const refusal = message?.['refusal'];
    if (typeof refusal === 'string' && refusal.trim()) {
      throw new ProviderError(`The model declined this request: ${providerWords(refusal, connection)}`, connection.label);
    }
    if (reason === 'length') {
      throw new ProviderError(
        'The reply hit the output token limit before producing any text. Raise "Max output tokens".',
        connection.label,
      );
    }
    if (reason === 'content_filter') {
      throw new ProviderError('The provider filtered the reply. Try rephrasing the text.', connection.label);
    }
    throw new ProviderError('The model returned an empty reply.', connection.label);
  }
  // A cut reply is the first part of the text: applied, it would drop the rest.
  if (reason === 'length') {
    throw new ProviderError(
      'The reply hit the output token limit before it finished. Raise "Max output tokens".',
      connection.label,
    );
  }
  // So is one a content filter stopped part way.
  if (reason === 'content_filter') throw new ProviderError(CONTENT_FILTER_STOPPED, connection.label);

  const usage = record['usage'] as Record<string, unknown> | undefined;
  return {
    text,
    model: typeof record['model'] === 'string' ? record['model'] : connection.model,
    inputTokens: numeric(usage?.['prompt_tokens']),
    outputTokens: numeric(usage?.['completion_tokens']),
  };
}

/**
 * `content` is a plain string on most endpoints, but some return the
 * multi-part array shape instead. Reasoning models may also put their chain of
 * thought on a sibling field, which is deliberately ignored; the ones that
 * inline it as a leading `<think>` block in `content` are stripped by the caller.
 */
function readContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (typeof part === 'string') return part;
      if (part && typeof part === 'object') {
        const text = (part as Record<string, unknown>)['text'];
        if (typeof text === 'string') return text;
      }
      return '';
    })
    .join('');
}

function numeric(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

/** Lists model ids from `GET /models`, used by the options page. */
export async function listModels(
  connection: Connection,
  signal?: AbortSignal,
): Promise<string[]> {
  const payload = await getJson(
    connection,
    buildUrl(connection, '/models'),
    buildHeaders(connection, await sessionHeaders(connection)),
    signal,
  );

  return modelEntries(payload, connection)
    .map((entry) => (entry as Record<string, unknown>)?.['id'])
    .filter((id): id is string => typeof id === 'string')
    .sort((a, b) => a.localeCompare(b));
}
