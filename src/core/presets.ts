import type { AuthStyle, Connection, PresetId, Transport } from './types';

/**
 * A registry row, not a code path. Base URLs are taken from Hermes Agent's
 * `PROVIDER_REGISTRY` (`hermes_cli/auth.py`) rather than guessed. Adding a
 * provider that speaks one of the two supported transports means adding an
 * entry here — no adapter code.
 */
export interface Preset {
  id: PresetId;
  label: string;
  transport: Transport;
  /** Prefilled base URL. Empty where the user must supply their own. */
  baseUrl: string;
  defaultModel: string;
  authStyle: AuthStyle;
  authHeaderName?: string;
  authQueryParam?: string;
  requiresApiKey: boolean;
  extraHeaders?: Record<string, string>;
  extraBody?: Record<string, unknown>;
  extraQuery?: Record<string, string>;
  /**
   * Namespace prefix this endpoint puts on the ids `GET /models` returns, which
   * the options page strips before offering them. Gemini answers with Google
   * resource names (`models/gemini-2.5-flash`), and the bare id is the only
   * form measured against `/chat/completions`.
   */
  stripIdPrefix?: string;
  /**
   * The form every id in this endpoint's `GET /models` takes, where it has one.
   * An id of another form can never be listed, so its absence from the list says
   * nothing about whether it is still served (see `catalogueMayList`).
   */
  catalogueIdForm?: RegExp;
  /**
   * Body fragment that turns thinking off on this endpoint, or undefined when
   * nobody has measured a way to.
   *
   * A function of the model rather than a constant, because this is not a
   * provider-level property. On xAI only `grok-4.3` accepts the field: every
   * other Grok answers HTTP 400, either refusing the parameter or refusing the
   * value `none`. A preset that sent it unconditionally would break its own
   * default model.
   */
  disableThinking?: (model: string) => Record<string, unknown> | undefined;
  /**
   * Body fragment that keeps a local model loaded between checks. Ollama unloads
   * a model after 5 idle minutes, and the first live check after a pause then
   * pays the load. Measured 2026-12-01 on Ollama 0.40.7, RX 6600 (Vulkan),
   * gemma4:e4b, the real live-check prompt: 6.1 s cold, ~1.0 s warm. Its
   * `/v1/chat/completions` honours `keep_alive` (`"30m"` showed in `ollama ps`
   * as UNTIL "29 minutes from now", HTTP 200). Measured on that model, GPU and
   * version only.
   */
  keepLoaded?: Record<string, unknown>;
  /**
   * The transport a model needs, where one endpoint speaks two protocols
   * depending on the model; undefined means `transport` for every model. On
   * OpenCode Go (2026-10-10) `gpt-*-luna` and `grok-*` answer only the Responses
   * API and `glm-*` / `kimi-*` only `/chat/completions`, each refusing the
   * other with `ModelProtocolUnsupported`.
   */
  transportFor?: (model: string) => Transport;
  /**
   * A header carrying an id kept for the browser session, where the endpoint
   * refuses requests without one. OpenCode Go has answered `MissingSessionID`
   * to every request lacking `x-opencode-session` since about 2026-09-17.
   */
  sessionHeader?: string;
  /**
   * The body field that carries the output limit, where a model refuses
   * `max_tokens`; undefined means `max_tokens`. OpenAI's API reference deprecates
   * `max_tokens` in favour of `max_completion_tokens` and says its reasoning
   * models do not take it at all — taken from the docs, not measured: no key.
   */
  outputLimitField?: (model: string) => 'max_completion_tokens' | undefined;
  /**
   * Model ids the provider shuts down, each with the id a stored connection
   * moves to. A connection saved with one fails every request, so moving it
   * leaves no one worse off. An id only scheduled for shutdown carries its
   * date (`from`, YYYY-MM-DD) and moves on that day, not before: until then it
   * still answers, and the user chose it.
   */
  shutDown?: Readonly<Record<string, string | { to: string; from: string }>>;
  /** `primary` presets are listed first in the options page. */
  group: 'primary' | 'more';
  /** Shown under the fields in the options page. */
  hint?: string;
  docsUrl?: string;
}

/** Shorthand for the overwhelmingly common case: bearer auth, `/chat/completions`. */
function openaiCompatible(
  id: PresetId,
  label: string,
  baseUrl: string,
  extra: Partial<Preset> = {},
): Preset {
  return {
    id,
    label,
    transport: 'chat_completions',
    baseUrl,
    defaultModel: '',
    authStyle: 'bearer',
    requiresApiKey: true,
    group: 'more',
    ...extra,
  };
}

export const PRESETS: readonly Preset[] = [
  // ---------------------------------------------------------------- primary
  // First, because it is the only entry that works with nothing to sign up
  // for: Chrome's own on-device model. No URL, no key, no network request.
  {
    id: 'chrome-builtin',
    label: 'Chrome built-in AI (on this computer, no key)',
    transport: 'chrome_builtin',
    baseUrl: '',
    defaultModel: 'gemini-nano',
    authStyle: 'none',
    requiresApiKey: false,
    group: 'primary',
    hint: 'Runs on this computer through Chrome\'s own model: free, no account, and ProofKey sends your text nowhere. Works in Google Chrome on desktop; Brave reports it unavailable. Smaller than the cloud models, so ProofKey offers it live checking, Fix grammar and Translate (done by Chrome\'s own translator) only.',
    docsUrl: 'https://developer.chrome.com/docs/ai/prompt-api',
  },
  // Second: the no-key route where the browser has no built-in model. Runs
  // Qwen3.5 4B inside the extension on WebGPU; see `providers/inBrowserModel.ts`.
  {
    id: 'in-browser',
    label: 'Model in this browser (Qwen3.5 4B, no key)',
    transport: 'in_browser',
    baseUrl: '',
    defaultModel: 'Qwen3.5-4B-q4f16_1-MLC',
    authStyle: 'none',
    requiresApiKey: false,
    group: 'primary',
    hint: 'Runs inside the browser on this computer\'s GPU, for browsers without Chrome\'s built-in model, such as Brave. One 2.4 GB download from huggingface.co, then nothing you check leaves this computer. Needs WebGPU and about 4 GB of GPU memory. ProofKey offers it live checking, Fix grammar, bullet points and Translate — the ones it measured well on.',
    docsUrl: 'https://github.com/mlc-ai/web-llm',
  },
  openaiCompatible('custom', 'Custom (any OpenAI-compatible endpoint)', '', {
    requiresApiKey: false,
    group: 'primary',
    hint: 'Paste the base URL up to and including /v1. ProofKey appends /chat/completions.',
  }),
  openaiCompatible('openai', 'OpenAI', 'https://api.openai.com/v1', {
    // OpenAI shuts gpt-4.1-mini down on 2027-01-14 and names gpt-6-luna as its
    // replacement. Measured 2026-11-04 on OpenCode Go's Responses API with this
    // preset's settings (no reasoning field, 2048 output tokens), 10 runs:
    // 14.0/14, no false alarms, ~3.3 s, 334 output tokens of which 156
    // reasoning. Not measured on api.openai.com itself: no OpenAI key here.
    defaultModel: 'gpt-6-luna',
    shutDown: {
      'gpt-4.1-nano': 'gpt-6-luna',
      'gpt-5': { to: 'gpt-6-luna', from: '2026-12-11' },
      'gpt-5-mini': { to: 'gpt-6-luna', from: '2026-12-11' },
      'gpt-5-nano': { to: 'gpt-6-luna', from: '2026-12-11' },
      'gpt-5-pro': { to: 'gpt-6-luna', from: '2026-12-11' },
      o3: { to: 'gpt-6-luna', from: '2026-12-11' },
      'o3-pro': { to: 'gpt-6-luna', from: '2026-12-11' },
      'gpt-4o': { to: 'gpt-6-luna', from: '2027-01-14' },
      'gpt-4o-mini': { to: 'gpt-6-luna', from: '2027-01-14' },
      'gpt-4.1': { to: 'gpt-6-luna', from: '2027-01-14' },
      'gpt-4.1-mini': { to: 'gpt-6-luna', from: '2027-01-14' },
      'gpt-5.1': { to: 'gpt-6-luna', from: '2027-04-01' },
      'gpt-5.4-nano': { to: 'gpt-6-luna', from: '2027-04-01' },
    },
    // Only on the reasoning families, so a request to gpt-4.1-mini, measured
    // here before, stays byte for byte what it was.
    // gpt-5 to gpt-9, and gpt-10 onwards.
    outputLimitField: (model) => (/^(o\d|gpt-([5-9]|[1-9]\d))/.test(model) ? 'max_completion_tokens' : undefined),
    group: 'primary',
    docsUrl: 'https://platform.openai.com/api-keys',
  }),
  openaiCompatible('openrouter', 'OpenRouter', 'https://openrouter.ai/api/v1', {
    // OpenAI shuts gpt-4.1-mini down on 2027-01-14. Measured 2026-10-20 through
    // OpenRouter (served by OpenAI), 10 runs: gpt-5.6-luna 14.0/14 at 620ms
    // against gpt-4.1-mini's 12.8/14, and far fewer borrowed words translated.
    defaultModel: 'openai/gpt-5.6-luna',
    // Without it OpenAI's default effort, medium, applies. Measured the same
    // day, 5 runs each: 14.0/14 either way, but $0.33 per 1k requests with it
    // against $0.56 without (4.1-mini $0.52); every action 327/340 on mixed
    // text against 330, Expand the only one to lose (29/40 against 32/40).
    // Only on the id it was measured on: OpenRouter forwards it upstream, and
    // upstreams differ on whether they take it.
    disableThinking: (model) =>
      model === 'openai/gpt-5.6-luna' ? { reasoning_effort: 'none' } : undefined,
    extraHeaders: { 'X-Title': 'ProofKey' },
    // Every id in its catalogue is vendor/model: 482 of 482 on 2026-12-21.
    catalogueIdForm: /^[^/\s]+\/\S+$/,
    group: 'primary',
    hint: 'Models are namespaced, e.g. anthropic/claude-haiku-4.5 or meta-llama/llama-3.3-70b-instruct.',
    docsUrl: 'https://openrouter.ai/keys',
  }),
  openaiCompatible('groq', 'Groq', 'https://api.groq.com/openai/v1', {
    // Groq shut llama-3.3-70b-versatile down on 2026-08-16 for free and
    // developer tiers. Measured 2026-10-20 through OpenRouter pinned to Groq,
    // 12 runs: 13.9/14, no false alarms, ~310ms, reasoning it cannot skip.
    defaultModel: 'openai/gpt-oss-120b',
    shutDown: {
      'llama-3.3-70b-versatile': 'openai/gpt-oss-120b',
      'llama-3.1-8b-instant': 'openai/gpt-oss-120b',
    },
    group: 'primary',
    docsUrl: 'https://console.groq.com/keys',
  }),
  openaiCompatible('ollama', 'Ollama (local)', 'http://localhost:11434/v1', {
    // Measured 2026-11-20 on Ollama 0.40.7, CPU only (Ryzen 7 5800X3D), the
    // endpoint's default sampling, 3 runs each: gemma4:e4b 12.7/14 at 9.9s with
    // thinking off and 14.0/14 at 64.7s with it on; qwen3.5:4b 12.3/14 off and
    // a broken contract on (it thinks past Ollama's 4,096-token context);
    // gemma3:4b 11.3/14; qwen3:4b-instruct broke the contract 3/3. No false
    // alarms on any of them. llama3.2, the old default, scored 6.7/14 with 1.7
    // false alarms the same day. On an RX 6600 (ollama-vulkan) gemma4:e4b
    // stayed first, 13.0/14 at 4.9s; qwen3.5:9b scored 12.7/14 and was slower.
    defaultModel: 'gemma4:e4b',
    // Ollama's /v1 honours this on gemma4 and qwen3.5 (190 output tokens
    // instead of ~1,400) and answers 200 to it on gemma3, qwen3-instruct and
    // llama3.2, which never think. `think: false` is ignored on /v1.
    disableThinking: () => ({ reasoning_effort: 'none' }),
    keepLoaded: { keep_alive: '30m' },
    authStyle: 'none',
    requiresApiKey: false,
    group: 'primary',
    hint: 'Ollama must allow the extension origin: run it with OLLAMA_ORIGINS="chrome-extension://*".',
    docsUrl: 'https://github.com/ollama/ollama/blob/main/docs/faq.md',
  }),
  // 127.0.0.1 rather than localhost: localhost can resolve to ::1 first and
  // miss an IPv4-only local server.
  openaiCompatible('lmstudio', 'LM Studio (local)', 'http://127.0.0.1:1234/v1', {
    authStyle: 'none',
    requiresApiKey: false,
    group: 'primary',
    hint: 'Start the local server in LM Studio, then use "Fetch models" to list what is loaded.',
  }),
  openaiCompatible('opencode-go', 'OpenCode Go', 'https://opencode.ai/zen/go/v1', {
    defaultModel: 'gpt-6-luna',
    group: 'primary',
    transportFor: (model) => (/^(gpt-|grok-)/.test(model) ? 'openai_responses' : 'chat_completions'),
    sessionHeader: 'x-opencode-session',
    hint: 'Flat-rate plan that OpenCode says is "designed for OpenCode and other coding agents", with traffic "monitored for abuse" — proofreading is not coding-agent traffic, so read their terms before relying on it. gpt-6-luna is the measured pick: 14.0/14 on the live-check fixtures, no false alarms, 3.5 s for 14 sentences. ProofKey uses the Responses API for gpt-* and grok-* and /chat/completions for the rest, as Go requires, and sends the session id Go asks for.',
    docsUrl: 'https://opencode.ai/docs/go/',
  }),
  {
    id: 'anthropic',
    label: 'Anthropic',
    transport: 'anthropic_messages',
    baseUrl: 'https://api.anthropic.com/v1',
    defaultModel: 'claude-haiku-4-5',
    authStyle: 'x-api-key',
    requiresApiKey: true,
    group: 'primary',
    hint: 'Uses the Messages API (/v1/messages). Haiku is the cheapest tier and plenty for proofreading.',
    docsUrl: 'https://console.anthropic.com/settings/keys',
  },

  // ------------------------------------------------- OpenAI-compatible, more
  // A different product from OpenCode Go above, not a different URL for it:
  // pay-as-you-go over a 60-model catalogue, and a Go subscription buys none of
  // it — every paid model answers CreditsError without a balance.
  openaiCompatible('opencode-zen', 'OpenCode Zen', 'https://opencode.ai/zen/v1', {
    hint: 'Pay-as-you-go, and separate from an OpenCode Go plan — this needs its own balance. No model here has been measured; see MODELS.md for the prices.',
    docsUrl: 'https://opencode.ai/docs/zen/',
  }),
  openaiCompatible(
    'gemini',
    'Google Gemini',
    'https://generativelanguage.googleapis.com/v1beta/openai',
    {
      // Google deprecated gemini-2.5-flash (announced 2026-11-02) and routes it to
      // gemini-3.5-flash-lite on 2026-12-01. Measured 2026-11-09 through OpenRouter
      // (served by Google), reasoning field omitted because OpenRouter refuses
      // `none` here, 10 runs: 14.0/14, no false alarms, contract held, ~1.2 s.
      // Not measured on generativelanguage.googleapis.com itself: no funded key.
      defaultModel: 'gemini-3.5-flash-lite',
      shutDown: { 'gemini-2.5-flash': { to: 'gemini-3.5-flash-lite', from: '2026-12-01' } },
      // Sent on every model: 2.5-flash and 2.5-flash-lite honour it, and
      // 3.x and 2.5-pro drop it silently rather than erroring, so there is no
      // model here it can hurt. It rides on `disableThinking` rather than
      // `extraBody` precisely so it cannot outlive the endpoint it was measured
      // against — see `disableThinkingBody`.
      disableThinking: () => ({ reasoning_effort: 'none' }),
      stripIdPrefix: 'models/',
      hint: 'Gemini\'s OpenAI-compatible endpoint. Thinking is on at this endpoint by default and billed as output, so ProofKey turns it off — 2.5-flash and 2.5-flash-lite honour that, while Gemini 3.x and 2.5-pro ignore it and think anyway. See MODELS.md.',
      docsUrl: 'https://aistudio.google.com/apikey',
    },
  ),
  openaiCompatible('deepseek', 'DeepSeek', 'https://api.deepseek.com/v1', {
    // DeepSeek scheduled `deepseek-chat` to stop on 2026-07-24 and names
    // `deepseek-flash` as current. Taken from its docs, not measured: no key.
    defaultModel: 'deepseek-flash',
    hint: 'deepseek-flash thinks by default. DeepSeek documents {"thinking": {"type": "disabled"}} to turn that off; ProofKey has not measured it, so it is not sent — add it under Extra body fields if you want it.',
  }),
  openaiCompatible('mistral', 'Mistral', 'https://api.mistral.ai/v1', {
    defaultModel: 'mistral-small-latest',
  }),
  openaiCompatible('xai', 'xAI (Grok)', 'https://api.x.ai/v1', {
    defaultModel: 'grok-4.20-0309-non-reasoning',
    // Measured 2026-08-01, and the reason this is a function of the model:
    // grok-4.3 accepts the field and stops thinking; grok-4.5 refuses the value
    // `none`; grok-4.20-0309-* and grok-build-0.1 refuse the parameter itself.
    // All three refusals are HTTP 400 on every request, so the field is only
    // safe on the one id it was measured against.
    disableThinking: (model) =>
      model === 'grok-4.3' ? { reasoning_effort: 'none' } : undefined,
    hint: 'Grok models think by default, which costs seconds per live check and real money — 1,199 to 3,428 billed reasoning tokens. Only grok-4.3 can be told not to; the non-reasoning variant is the measured pick for everything else. See MODELS.md.',
    docsUrl: 'https://console.x.ai/',
  }),
  openaiCompatible('together', 'Together AI', 'https://api.together.xyz/v1'),
  openaiCompatible('fireworks', 'Fireworks AI', 'https://api.fireworks.ai/inference/v1'),
  openaiCompatible('cerebras', 'Cerebras', 'https://api.cerebras.ai/v1'),
  openaiCompatible('novita', 'Novita AI', 'https://api.novita.ai/v3/openai'),
  openaiCompatible('nvidia', 'NVIDIA NIM', 'https://integrate.api.nvidia.com/v1'),
  openaiCompatible('zai', 'Z.ai (GLM)', 'https://api.z.ai/api/paas/v4'),
  openaiCompatible('moonshot', 'Moonshot (Kimi)', 'https://api.moonshot.ai/v1'),
  openaiCompatible('moonshot-cn', 'Moonshot (Kimi, China)', 'https://api.moonshot.cn/v1'),
  openaiCompatible(
    'alibaba',
    'Qwen Cloud (DashScope)',
    'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
  ),
  openaiCompatible(
    'alibaba-coding',
    'Alibaba Cloud (Coding Plan)',
    'https://coding-intl.dashscope.aliyuncs.com/v1',
  ),
  openaiCompatible('huggingface', 'Hugging Face', 'https://router.huggingface.co/v1', {
    hint: 'The token needs the "Inference Providers" permission.',
  }),
  openaiCompatible('vercel-ai-gateway', 'Vercel AI Gateway', 'https://ai-gateway.vercel.sh/v1'),
  openaiCompatible('kilocode', 'Kilo Code', 'https://api.kilo.ai/api/gateway'),
  openaiCompatible('stepfun', 'StepFun', 'https://api.stepfun.ai/step_plan/v1'),
  openaiCompatible('arcee', 'Arcee AI', 'https://api.arcee.ai/api/v1'),
  openaiCompatible('gmi', 'GMI Cloud', 'https://api.gmi-serving.com/v1'),
  openaiCompatible('xiaomi', 'Xiaomi MiMo', 'https://api.xiaomimimo.com/v1'),
  openaiCompatible('tencent-tokenhub', 'Tencent TokenHub', 'https://tokenhub.tencentmaas.com/v1'),
  openaiCompatible('ollama-cloud', 'Ollama Cloud', 'https://ollama.com/v1', {
    docsUrl: 'https://ollama.com/settings/keys',
  }),
  openaiCompatible('azure-openai', 'Azure OpenAI', '', {
    authStyle: 'header',
    authHeaderName: 'api-key',
    extraQuery: { 'api-version': '2024-10-21' },
    hint: 'Base URL is https://<resource>.openai.azure.com/openai/deployments/<deployment>. Model is the deployment name.',
  }),
  openaiCompatible('azure-foundry', 'Azure AI Foundry', '', {
    authStyle: 'header',
    authHeaderName: 'api-key',
    hint: 'Paste the endpoint shown in the Foundry portal, ending in /v1.',
  }),
  openaiCompatible('vllm', 'vLLM / llama.cpp (self-hosted)', 'http://localhost:8000/v1', {
    authStyle: 'none',
    requiresApiKey: false,
    hint: 'Any server exposing /v1/chat/completions works here.',
  }),

  // ------------------------------------------- Anthropic Messages wire format
  {
    id: 'minimax',
    label: 'MiniMax',
    transport: 'anthropic_messages',
    baseUrl: 'https://api.minimax.io/anthropic/v1',
    defaultModel: '',
    authStyle: 'x-api-key',
    requiresApiKey: true,
    group: 'more',
    hint: "MiniMax serves Anthropic's Messages format. If auth fails, switch the key style to Bearer.",
  },
  {
    id: 'minimax-cn',
    label: 'MiniMax (China)',
    transport: 'anthropic_messages',
    baseUrl: 'https://api.minimaxi.com/anthropic/v1',
    defaultModel: '',
    authStyle: 'x-api-key',
    requiresApiKey: true,
    group: 'more',
    hint: "MiniMax serves Anthropic's Messages format. If auth fails, switch the key style to Bearer.",
  },
];

export function getPreset(id: PresetId): Preset {
  return (
    PRESETS.find((preset) => preset.id === id) ??
    PRESETS.find((preset) => preset.id === 'custom') ??
    PRESETS[0]!
  );
}

/**
 * Points a connection at another preset, as the provider dropdown does. Only
 * fields the user has not personalised away from the old preset are replaced.
 *
 * `found` are the addresses ProofKey itself adds a local server with (see
 * `LOCAL_SERVERS`): llama.cpp is saved on the self-hosted preset with
 * llama-server's port, so its URL and name are defaults too, and its model
 * came off that server's list and means nothing to the next one.
 */
export function switchPreset(
  connection: Connection,
  presetId: PresetId,
  found: readonly { presetId: PresetId; label: string; baseUrl: string }[] = [],
): void {
  const preset = getPreset(presetId);
  const previous = getPreset(connection.presetId);
  const server = found.find(
    (s) => s.presetId === connection.presetId && normalizeBaseUrl(s.baseUrl) === normalizeBaseUrl(connection.baseUrl),
  );

  const urlIsDefault =
    !connection.baseUrl || normalizeBaseUrl(connection.baseUrl) === normalizeBaseUrl(previous.baseUrl) || !!server;
  const oldUrl = connection.baseUrl;
  if (urlIsDefault) connection.baseUrl = preset.baseUrl;
  // A key belongs to the endpoint it was typed for: moving to another origin
  // would send it to another company. A key pasted before any address is kept,
  // since picking the provider is the next step of that flow.
  clearKeyOnOriginChange(connection, oldUrl);
  if (!connection.model || connection.model === previous.defaultModel || server) {
    connection.model = preset.defaultModel;
  }
  if (!connection.label || connection.label === previous.label || connection.label === server?.label) {
    connection.label = preset.label;
  }

  connection.presetId = presetId;
  connection.transport = preset.transport;
  connection.authStyle = preset.authStyle;
  connection.authHeaderName = preset.authHeaderName;
  connection.authQueryParam = preset.authQueryParam;
  connection.extraHeaders = { ...(preset.extraHeaders ?? {}) };
  connection.extraBody = { ...(preset.extraBody ?? {}) };
  connection.extraQuery = { ...(preset.extraQuery ?? {}) };
}

/** Where a base URL sends requests; text that is not a URL stands for itself. */
export function endpointOrigin(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  try {
    return new URL(trimmed).origin;
  } catch {
    return trimmed;
  }
}

/** Clears the API key when a non-empty base URL moves to a different origin. */
export function clearKeyOnOriginChange(connection: Connection, previousBaseUrl: string): boolean {
  if (!previousBaseUrl.trim() || !connection.apiKey) return false;
  if (endpointOrigin(previousBaseUrl) === endpointOrigin(connection.baseUrl)) return false;
  connection.apiKey = '';
  return true;
}

/**
 * The names of the headers or query parameters the user added: a gateway's
 * token can be one, and it is as much the old server's as the key. One the
 * preset defines is not, whatever its value: without Azure's `api-version`
 * nothing answers at the user's own address either.
 */
function addedNames(connection: Connection, field: 'extraHeaders' | 'extraQuery'): string[] {
  const known = getPreset(connection.presetId)[field] ?? {};
  return Object.keys(connection[field]).filter((name) => !Object.hasOwn(known, name));
}

/** Whether a connection holds anything that belongs to the server it points at. */
export function hasServerSecrets(connection: Connection): boolean {
  return !!connection.apiKey.trim() || addedNames(connection, 'extraHeaders').length > 0 || addedNames(connection, 'extraQuery').length > 0;
}

/**
 * The same for the headers and query parameters the user added. The body stays:
 * it says how the model should answer, not who is asking. Returns the fields
 * that lost something.
 */
export function clearExtrasOnOriginChange(connection: Connection, previousBaseUrl: string): ('extraHeaders' | 'extraQuery')[] {
  if (!previousBaseUrl.trim() || endpointOrigin(previousBaseUrl) === endpointOrigin(connection.baseUrl)) return [];
  return (['extraHeaders', 'extraQuery'] as const).filter((field) => {
    const added = addedNames(connection, field);
    if (added.length === 0) return false;
    connection[field] = Object.fromEntries(Object.entries(connection[field]).filter(([name]) => !added.includes(name)));
    return true;
  });
}

/**
 * The model a stored connection should send: its own, unless the provider has
 * shut that one down (by `today`, YYYY-MM-DD, in UTC). Guarded on the base URL
 * like `disableThinkingBody`, so a connection repointed at a server of its own
 * keeps the id it chose there.
 */
export function liveModel(connection: Connection, today = new Date().toISOString().slice(0, 10)): string {
  const preset = getPreset(connection.presetId);
  const entry = preset.shutDown?.[connection.model.trim()];
  if (!entry || !preset.baseUrl) return connection.model;
  if (normalizeBaseUrl(preset.baseUrl) !== normalizeBaseUrl(connection.baseUrl)) return connection.model;
  if (typeof entry === 'string') return entry;
  return today >= entry.from ? entry.to : connection.model;
}

/**
 * The model to send instead of one the provider refused, judged by that
 * provider's own catalogue (`GET /models`), or null to leave the choice alone.
 *
 * The preset default replaces the stored model only when the catalogue no
 * longer lists the stored model and does list the default. A refused model the
 * catalogue still lists was refused for some other reason, and an empty
 * catalogue proves nothing. Unlike `liveModel` this needs no dated list: on
 * 2026-11-04 OpenRouter still served openai/gpt-4.1-nano eleven days after
 * OpenAI shut it down, so only the provider answering can say what it serves.
 */
export function replacementModel(connection: Connection, available: readonly string[]): string | null {
  const preset = getPreset(connection.presetId);
  const fallback = preset.defaultModel;
  const model = connection.model.trim();
  if (!fallback || model === fallback || available.length === 0) return null;
  if (!catalogueMayList(connection)) return null;
  const prefix = preset.stripIdPrefix;
  const ids = new Set(available.map((id) => (prefix && id.startsWith(prefix) ? id.slice(prefix.length) : id)));
  return !ids.has(model) && ids.has(fallback) ? fallback : null;
}

/**
 * Whether the provider's catalogue could list the stored model at all, so that
 * its absence there can mean the model is gone. An OpenRouter preset
 * (`@preset/…`) or any other `@` alias is the user's own routing and never
 * listed: read as missing, it was swapped for the paid default on a 400 that
 * was about something else (an over-long text). The same goes for an id not of
 * the form every catalogue id of the preset takes.
 */
export function catalogueMayList(connection: Connection): boolean {
  const model = connection.model.trim();
  if (model.startsWith('@') || model.includes('@preset/')) return false;
  const form = getPreset(connection.presetId).catalogueIdForm;
  return !form || form.test(model);
}

/**
 * Normalises whatever the user pasted into a base URL we can append paths to:
 * strips whitespace, trims trailing slashes and strips a trailing
 * endpoint path, so pasting a full `https://host/v1/chat/completions` URL works.
 *
 * A query string is set aside while the path is trimmed and then put back:
 * Azure's Target URI ends `/chat/completions?api-version=…`, and `buildUrl`
 * keeps a base URL's query on every request, where a parameter it carries wins
 * over the preset's default for the same name. A fragment is never sent, so it goes.
 */
export function normalizeBaseUrl(raw: string): string {
  // Whitespace never belongs in a URL; a paste that wrapped a line must still work.
  let url = raw.replace(/\s+/g, '').replace(/#.*$/, '');
  if (!url) return '';
  const queryAt = url.indexOf('?');
  const query = queryAt >= 0 && queryAt < url.length - 1 ? url.slice(queryAt) : '';
  if (queryAt >= 0) url = url.slice(0, queryAt);
  url = url.replace(/\/+$/, '');
  url = url.replace(/\/(chat\/completions|completions|messages|responses)$/i, '');
  url = url.replace(/\/+$/, '');
  return url + query;
}

/**
 * The body fragment that turns thinking off for this connection, or undefined
 * when there is nothing measured to send.
 *
 * Guarded on the base URL still matching the preset's, and that guard is the
 * whole reason this lives here rather than in `extraBody`. Only the provider
 * dropdown rewrites a connection's extra body, so a connection repointed at
 * another endpoint by editing its base URL alone keeps whatever it was carrying
 * — and `reasoning_effort` is HTTP 400 on most of xAI. Deriving the fragment
 * from the preset at request time means it simply stops being sent the moment
 * the connection no longer points where it was measured.
 */
/**
 * The transport a connection's requests actually use: the preset's choice for
 * its model, when the connection still points at that preset's endpoint.
 */
export function effectiveTransport(connection: Connection): Transport {
  const preset = getPreset(connection.presetId);
  if (!preset.transportFor || !preset.baseUrl) return connection.transport;
  if (normalizeBaseUrl(preset.baseUrl) !== normalizeBaseUrl(connection.baseUrl)) return connection.transport;
  return preset.transportFor(connection.model.trim());
}

/**
 * The output-limit field for this connection's requests: the preset's choice
 * for its model while the connection still points at that preset's endpoint,
 * `max_tokens` everywhere else.
 */
export function outputLimitBody(connection: Connection): Record<string, number> {
  const preset = getPreset(connection.presetId);
  const sameEndpoint =
    !!preset.outputLimitField &&
    !!preset.baseUrl &&
    normalizeBaseUrl(preset.baseUrl) === normalizeBaseUrl(connection.baseUrl);
  const field = (sameEndpoint && preset.outputLimitField?.(connection.model.trim())) || 'max_tokens';
  return { [field]: connection.maxOutputTokens };
}

export function disableThinkingBody(
  connection: Connection,
): Record<string, unknown> | undefined {
  if (connection.thinking !== 'off') return undefined;
  const preset = getPreset(connection.presetId);
  if (!preset.disableThinking || !servesPresetDialect(preset, connection)) return undefined;
  return preset.disableThinking(connection.model.trim());
}

/**
 * Whether the connection still talks to the server software its preset was
 * measured on. The preset's own endpoint does; so does a local preset (Ollama,
 * LM Studio, vLLM) reached at any address on this computer, because 127.0.0.1,
 * [::1] or another port is the same program — the real-model UAT's proxy on
 * 127.0.0.1:11435 got gemma4 thinking ~16 s per check without this
 * (2026-12-02). A cloud preset repointed here, or a local one on another
 * machine, may be anything.
 */
function servesPresetDialect(preset: Preset, connection: Connection): boolean {
  if (!preset.baseUrl) return false;
  if (normalizeBaseUrl(preset.baseUrl) === normalizeBaseUrl(connection.baseUrl)) return true;
  return isLoopbackUrl(preset.baseUrl) && isLoopbackUrl(connection.baseUrl);
}

/**
 * Whether a base URL points at this very computer. Deliberately narrow: a LAN
 * address or a tailnet name is another machine, which may bill or be slow.
 */
export function isLoopbackUrl(baseUrl: string): boolean {
  let host: string;
  try {
    host = new URL(baseUrl).hostname;
  } catch {
    return false;
  }
  return host === 'localhost' || host === '[::1]' || host === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/**
 * The body fragment that keeps a local model in memory between checks, while the
 * connection still points at the preset's own endpoint or at any other address on
 * this computer: `127.0.0.1` typed for `localhost`, or Ollama moved to another
 * port. Not gated on `thinking`: it has nothing to do with how the model answers.
 */
export function keepLoadedBody(connection: Connection): Record<string, unknown> | undefined {
  const preset = getPreset(connection.presetId);
  if (!preset.keepLoaded || !preset.baseUrl) return undefined;
  const sameEndpoint = normalizeBaseUrl(preset.baseUrl) === normalizeBaseUrl(connection.baseUrl);
  if (!sameEndpoint && !isLoopbackUrl(connection.baseUrl)) return undefined;
  return preset.keepLoaded;
}

/** Why the thinking setting will or will not do anything, in the user's terms. */
export function thinkingNote(connection: Connection): string {
  const preset = getPreset(connection.presetId);

  if (!preset.disableThinking || !preset.baseUrl) {
    return 'No measured way to turn thinking off on this provider. If you know its dialect, put it in Extra body fields — but check it first, because a field the endpoint rejects fails every request rather than being ignored.';
  }
  if (!servesPresetDialect(preset, connection)) {
    return `Nothing is sent: the base URL no longer matches the ${preset.label} preset, and a switch measured on one endpoint is not safe on another. Pick the provider this endpoint really is.`;
  }
  if (connection.thinking !== 'off') {
    return 'Thinking is left on. It buys no accuracy on this workload and costs latency on every check.';
  }
  const body = preset.disableThinking(connection.model.trim());
  return body
    ? `Sends ${JSON.stringify(body)} with every request.`
    : `${preset.label} rejects that field on ${connection.model.trim() || 'this model'}, so nothing is sent and the model thinks anyway. Switch models if the latency matters.`;
}
