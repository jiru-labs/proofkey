import type { Connection } from '../types';
import { listModels as listChatModels } from './chatCompletions';
import {
  buildHeaders,
  buildUrl,
  postJson,
  ProviderError,
  CONTENT_FILTER_STOPPED,
  errorInBody,
  providerWords,
  REPLY_BROKEN_OFF,
  type CompletionRequest,
  type CompletionResult,
} from './request';
import { sessionHeaders } from './session';

/**
 * The OpenAI Responses API (`POST /responses`). OpenCode Go serves its
 * `gpt-*-luna` and `grok-*` models only this way: on `/chat/completions` they
 * answer `ModelProtocolUnsupported` (measured 2026-10-10).
 */
export async function complete(
  connection: Connection,
  request: CompletionRequest,
): Promise<CompletionResult> {
  const body: Record<string, unknown> = {
    model: connection.model,
    instructions: request.systemPrompt,
    input: [{ role: 'user', content: request.userText }],
    max_output_tokens: connection.maxOutputTokens,
    ...connection.extraBody,
    stream: false,
  };
  // Only sent when the user set it: `gpt-6-luna` refuses the parameter.
  if (connection.temperature !== undefined) body['temperature'] = connection.temperature;

  const payload = await postJson(
    connection,
    buildUrl(connection, '/responses'),
    buildHeaders(connection, await sessionHeaders(connection)),
    body,
    request.signal,
  );

  return parseResponse(connection, payload);
}

function parseResponse(connection: Connection, payload: unknown): CompletionResult {
  if (typeof payload === 'string') {
    throw new ProviderError('The endpoint did not return JSON.', connection.label);
  }
  if (!payload || typeof payload !== 'object') {
    throw new ProviderError('The endpoint returned an empty response.', connection.label);
  }
  const record = payload as Record<string, unknown>;
  if (record['status'] === 'failed') {
    throw new ProviderError(errorInBody(record, connection) ?? 'The provider reported a failed response.', connection.label);
  }
  const failed = errorInBody(record, connection);
  if (failed) throw new ProviderError(failed, connection.label);
  if (record['status'] === 'cancelled') throw new ProviderError(REPLY_BROKEN_OFF, connection.label);
  const output = Array.isArray(record['output']) ? record['output'] : [];

  // Reasoning items come first on models that think; only `message` items are the reply.
  const parts = output
    .filter((item) => (item as Record<string, unknown>)?.['type'] === 'message')
    .flatMap((item) => {
      const content = (item as Record<string, unknown>)['content'];
      return Array.isArray(content) ? content : [];
    });

  const text = parts
    .map((part) => {
      const text = (part as Record<string, unknown>)?.['text'];
      return typeof text === 'string' ? text : '';
    })
    .join('');

  const details = record['incomplete_details'] as Record<string, unknown> | undefined;
  // `incomplete` is a reply that stopped before its end, whatever the reason:
  // the output limit, a content filter, or one not documented yet.
  const incomplete = record['status'] === 'incomplete';
  const filtered = incomplete && details?.['reason'] === 'content_filter';
  const cut = incomplete && !filtered;

  if (!text.trim()) {
    const refusal = parts
      .map((part) => (part as Record<string, unknown>)?.['refusal'])
      .find((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0);
    if (refusal) {
      throw new ProviderError(`The model declined this request: ${providerWords(refusal, connection)}`, connection.label);
    }
    if (filtered) throw new ProviderError(CONTENT_FILTER_STOPPED, connection.label);
    if (cut) {
      throw new ProviderError(
        'The reply hit the output token limit before producing any text. Raise "Max output tokens".',
        connection.label,
      );
    }
    throw new ProviderError('The model returned an empty reply.', connection.label);
  }
  // A cut reply is the first part of the text: applied, it would drop the rest.
  if (filtered) throw new ProviderError(CONTENT_FILTER_STOPPED, connection.label);
  if (cut) {
    throw new ProviderError(
      'The reply hit the output token limit before it finished. Raise "Max output tokens".',
      connection.label,
    );
  }

  const usage = record['usage'] as Record<string, unknown> | undefined;
  return {
    text,
    model: typeof record['model'] === 'string' ? record['model'] : connection.model,
    inputTokens: typeof usage?.['input_tokens'] === 'number' ? usage['input_tokens'] : undefined,
    outputTokens: typeof usage?.['output_tokens'] === 'number' ? usage['output_tokens'] : undefined,
  };
}

/** `GET /models` is the same endpoint whichever protocol the models answer. */
export const listModels = listChatModels;
