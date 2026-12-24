/**
 * Finds a model server already running on this computer, for browsers that
 * have no built-in model. Measured: Brave answers `unavailable` on Linux and
 * Windows, Edge on Linux has no `LanguageModel` at all (COMPATIBILITY.md). For
 * those users the no-key route is a local server, which ProofKey already speaks
 * to as an ordinary OpenAI-compatible provider; what was missing was finding it.
 *
 * Only ever called from a click, never on its own: every probe is a request,
 * and ProofKey makes none the user did not ask for. The requests go to
 * loopback addresses and nowhere else.
 *
 * Kept free of `chrome.*` and the DOM so `tools/local-servers-check.ts` can
 * load it (through `tools/ts-loader.mjs`, for its one runtime import, presets)
 * and run it against real loopback servers; that check also holds these
 * addresses to the presets'.
 */

import { isLoopbackUrl } from './presets';
import type { Connection, PresetId } from './types';

export { isLoopbackUrl };

export interface LocalServer {
  presetId: PresetId;
  label: string;
  baseUrl: string;
}

/**
 * Each server's own default address. llama.cpp shares the self-hosted preset,
 * whose base URL is vLLM's port; `llama-server` listens on 8080 by default.
 */
export const LOCAL_SERVERS: LocalServer[] = [
  { presetId: 'lmstudio', label: 'LM Studio (local)', baseUrl: 'http://127.0.0.1:1234/v1' },
  { presetId: 'ollama', label: 'Ollama (local)', baseUrl: 'http://localhost:11434/v1' },
  { presetId: 'vllm', label: 'llama.cpp (local)', baseUrl: 'http://127.0.0.1:8080/v1' },
];

export type LocalServerProbe =
  | { server: LocalServer; status: 'found'; models: string[] }
  /** Something answered, but with an error: running, and refusing this extension. */
  | { server: LocalServer; status: 'refused'; httpStatus: number }
  | { server: LocalServer; status: 'absent' };

/** Host patterns to request before probing, so an error status can be read at all. */
export function localServerOrigins(servers: LocalServer[] = LOCAL_SERVERS): string[] {
  return servers.map((s) => `${new URL(s.baseUrl).origin}/*`);
}

/**
 * `GET {base}/models`. A refused connection and a timeout both mean nothing is
 * listening; any HTTP answer means something is. With host access granted the
 * status is readable even when the server sends no CORS headers, which is how a
 * default Ollama — which answers 403 to an origin it was not told to allow — is
 * told apart from no Ollama.
 */
export async function probeLocalServer(
  server: LocalServer,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 2000,
): Promise<LocalServerProbe> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`${server.baseUrl}/models`, { signal: controller.signal });
    if (!response.ok) return { server, status: 'refused', httpStatus: response.status };
    const body = (await response.json().catch(() => null)) as { data?: { id?: unknown }[] } | null;
    if (!body || !Array.isArray(body.data)) return { server, status: 'absent' };
    const models = body.data
      .map((m) => m?.id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0);
    return { server, status: 'found', models };
  } catch {
    return { server, status: 'absent' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The model to use from a server's list, or undefined when none of them writes
 * text. `/v1/models` names everything on disk without saying what it is for,
 * and an embedding model picked because it came first refused every check. Told
 * apart by name, which is all there is: the well-known families.
 */
const NOT_A_WRITER = /embed|minilm|rerank|whisper|(?:^|[/:_-])(?:bge|gte|e5)(?:[/:._-]|$)/i;
export function writingModel(models: readonly string[], current: string): string | undefined {
  // Kept unless an earlier search picked one of those; Ollama lists `gemma4` as `gemma4:latest`.
  if (!NOT_A_WRITER.test(current) && (models.includes(current) || models.includes(`${current}:latest`))) return current;
  return models.find((id) => !NOT_A_WRITER.test(id));
}

export function findLocalServers(
  fetchImpl: typeof fetch = fetch,
  servers: LocalServer[] = LOCAL_SERVERS,
): Promise<LocalServerProbe[]> {
  return Promise.all(servers.map((server) => probeLocalServer(server, fetchImpl)));
}

/** One line per server that answered, for the options page. */
export function describeProbe(probe: LocalServerProbe): string | null {
  switch (probe.status) {
    case 'absent':
      return null;
    case 'found':
      if (probe.models.length > 0 && writingModel(probe.models, '') === undefined) {
        return `${probe.server.label}: running, but only with embedding models, which cannot write. Load a chat model.`;
      }
      return probe.models.length > 0
        ? `${probe.server.label}: running, with ${probe.models.length === 1 ? '1 model' : `${probe.models.length} models`}.`
        : `${probe.server.label}: running, but no model is loaded. Load one, then use "Fetch models".`;
    case 'refused':
      if (probe.server.presetId === 'ollama' && probe.httpStatus === 403) {
        return 'Ollama: running, but it refuses browser extensions. Restart it with OLLAMA_ORIGINS="chrome-extension://*".';
      }
      return `${probe.server.label}: running, but it answered HTTP ${probe.httpStatus}.`;
  }
}

/**
 * How long the sentence under the caret waits after typing stops before it is
 * sent. Three times the debounce keeps the cost rule intact: someone typing in
 * bursts longer than the debounce would otherwise pay for every growing prefix
 * of the sentence they are still writing, each hashing differently and so each
 * a fresh request; waiting for a real stop collapses that to one.
 *
 * A model served on this computer costs no money, so there it adds nothing: the
 * settle pass is only armed once the ordinary check has run, which already
 * waited one debounce of quiet, so the caret's sentence goes out after a single
 * pause. Measured 2026-12-01 in Brave on omarchy (gemma4:e4b, RX 6600): with 1x
 * the underline came 3.0 s after the last key, of which the model took 1.0 s. Only
 * `chat_completions` qualifies: the in-browser model stalls page painting while
 * it runs, and Chrome's built-in one is not a server at all.
 */
export function settleDelayMs(debounceMs: number, connection: Connection | undefined): number {
  const free = !!connection && connection.transport === 'chat_completions' && isLoopbackUrl(connection.baseUrl);
  return free ? 0 : debounceMs * 3;
}
