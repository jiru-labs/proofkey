/**
 * Wire format a connection speaks. Borrowed from Hermes Agent's `api_mode`
 * abstraction: almost every provider is OpenAI-compatible, so only genuinely
 * different protocols get their own adapter. Everything else is registry data.
 */
export type Transport = 'chat_completions' | 'openai_responses' | 'anthropic_messages' | 'chrome_builtin' | 'in_browser';

/** How the API key is attached to the request. */
export type AuthStyle =
  | 'bearer' // Authorization: Bearer <key> — OpenAI and most others
  | 'x-api-key' // x-api-key: <key> — Anthropic
  | 'header' // <authHeaderName>: <key> — Azure ("api-key") and friends
  | 'query' // ?<authQueryParam>=<key>
  | 'none'; // local servers

/**
 * Every provider ProofKey ships a prefilled entry for. Base URLs are taken from
 * Hermes Agent's `PROVIDER_REGISTRY` rather than guessed.
 *
 * Providers Hermes supports that are deliberately absent: those authenticating
 * by OAuth device flow (Nous Portal, OpenAI Codex, Qwen, GitHub Copilot) or by
 * cloud IAM (AWS Bedrock's SigV4, Vertex AI's service accounts). None fit a
 * bring-your-own-key extension without an auth backend, which this project
 * does not have. Any of them still works through the `custom` preset if the
 * user has a gateway in front of it.
 */
export type PresetId =
  | 'chrome-builtin'
  | 'in-browser'
  | 'custom'
  | 'openai'
  | 'openrouter'
  | 'groq'
  | 'ollama'
  | 'lmstudio'
  | 'opencode-go'
  | 'anthropic'
  // OpenAI-compatible
  | 'opencode-zen'
  | 'gemini'
  | 'deepseek'
  | 'mistral'
  | 'xai'
  | 'together'
  | 'fireworks'
  | 'cerebras'
  | 'novita'
  | 'nvidia'
  | 'zai'
  | 'moonshot'
  | 'moonshot-cn'
  | 'alibaba'
  | 'alibaba-coding'
  | 'huggingface'
  | 'vercel-ai-gateway'
  | 'kilocode'
  | 'stepfun'
  | 'arcee'
  | 'gmi'
  | 'xiaomi'
  | 'tencent-tokenhub'
  | 'ollama-cloud'
  | 'azure-openai'
  | 'azure-foundry'
  | 'vllm'
  // Anthropic Messages wire format
  | 'minimax'
  | 'minimax-cn';

/**
 * One configured endpoint. ProofKey stores a list of these and switches between
 * them, so a local Ollama and a cloud key can coexist (Hermes calls these
 * "named custom providers").
 *
 * `extraHeaders` / `extraBody` / `extraQuery` are the compatibility escape
 * hatch: they cover OpenRouter's attribution headers, Azure's api-version,
 * provider routing preferences, and anything else a given endpoint expects
 * without needing new code.
 */
export interface Connection {
  id: string;
  /** User-facing name, e.g. "Local Ollama" or "Work proxy". */
  label: string;
  /** Preset this was created from. Drives hints and the "Fetch models" button. */
  presetId: PresetId;
  transport: Transport;
  /** Root URL the endpoint path is appended to, e.g. `https://api.openai.com/v1`. */
  baseUrl: string;
  apiKey: string;
  model: string;
  authStyle: AuthStyle;
  /** Header name when `authStyle` is `'header'`. */
  authHeaderName?: string;
  /** Query parameter name when `authStyle` is `'query'`. */
  authQueryParam?: string;
  extraHeaders: Record<string, string>;
  extraBody: Record<string, unknown>;
  extraQuery: Record<string, string>;
  /**
   * Omitted from the request when undefined. Current Anthropic models reject
   * `temperature` outright, so "unset" has to be representable.
   */
  temperature?: number;
  maxOutputTokens: number;
  /**
   * `off` sends the preset's measured disable-thinking fragment; `default`
   * sends nothing and leaves the endpoint's own behaviour alone.
   *
   * Defaults to `off`, because proofreading is not a task thinking helps with:
   * a model that cannot disable it returns 194 completion tokens where one with
   * it disabled returns 196 — the same answer, at 4.2s to 48s instead of ~1s,
   * and on xAI at 1,199 to 3,428 billed reasoning tokens on top. Only the live
   * check has been measured; the quick actions are assumed, not proven. See
   * MODELS.md.
   */
  thinking: 'off' | 'default';
}

/** A prompt the user can invoke from the context menu or the inline card. */
export interface WritingAction {
  id: string;
  label: string;
  systemPrompt: string;
  /** False for actions the user created themselves. */
  builtIn: boolean;
  enabled: boolean;
  /**
   * Canonical chord string from `shortcuts.ts`, e.g. `Alt+KeyG`. Undefined when
   * the action has no key bound. Handled in the page rather than by
   * `chrome.commands`; see the comment at the top of that module for why.
   */
  shortcut?: string;
}

/** A user-authored action. Built-ins live in `prompts.ts`, not in storage. */
export interface CustomAction {
  id: string;
  label: string;
  systemPrompt: string;
  enabled: boolean;
  shortcut?: string;
}

/**
 * Per-built-in tweaks. Only the fields the user actually changed are stored,
 * so improvements to the shipped prompts still reach existing installs.
 */
export interface BuiltInOverride {
  enabled?: boolean;
  label?: string;
  systemPrompt?: string;
  shortcut?: string;
}

/**
 * The as-you-type underline layer.
 *
 * Every check spends the user's own key, so this runs only on origins the user
 * explicitly enabled. Cost is kept down by checking on idle rather than per
 * keystroke, sending only sentences whose text changed, and never sending the
 * sentence the caret is currently inside.
 */
export interface LiveCheckSettings {
  /** Origins where live checking runs, e.g. `https://mail.google.com`. */
  enabledOrigins: string[];
  /**
   * The ones of `enabledOrigins` the user switched on as sites of their own —
   * from the toolbar, the switch on a top-level page, or the list on the
   * settings page — rather than frame origins that only follow the page they
   * were allowed from (`Settings.frameOrigins`). Switching that page off keeps
   * a frame origin listed here.
   *
   * Settings and backups written before it existed lack it, and
   * `normalizeSettings` derives it from the other two fields.
   */
  directOrigins?: string[];
  /** Never run here, even if the origin was enabled. */
  blockedOrigins: string[];
  /** Connection used for live checks. Falls back to the active connection. */
  connectionId?: string;
  /** Idle time after the last keystroke before a check fires. */
  debounceMs: number;
  /** Skip fields whose text is shorter than this. */
  minChars: number;
  /** Upper bound on sentences batched into a single request. */
  maxSentencesPerRequest: number;
  /** Words the user marked as correct; matching suggestions are suppressed. */
  dictionary: string[];
  /**
   * Flags a lowercase first word at the start of a sentence (and fixes it in
   * place when `autoCorrect` is on). Applied locally after the model replies
   * so the live-check prompt stays unchanged; on by default, switchable off
   * for chat-style lowercase writing.
   */
  capitaliseSentences: boolean;
  /**
   * Writes spelling-level fixes into the field without waiting for a click:
   * typos, missing accents, capitalisation — and, with a regional variety
   * pinned, the other variety's spelling. Grammar and wording stay underlined
   * for the user to decide. Off unless switched on: an installed user's text
   * is never changed behind their back by an update.
   */
  autoCorrect: boolean;
}

/**
 * The user's own writing rules, injected into every action.
 *
 * This is the thing rule-based checkers make expensive: LanguageTool needs XML
 * files and a self-hosted server to enforce house terminology, and its personal
 * dictionary cannot even hold a multi-word phrase. Against a language model the
 * same requirement is a paragraph of prose and a list of strings.
 */
export interface WritingProfile {
  /** Free-text house rules, e.g. "We write e-mail, not email. Avoid superlatives." */
  styleGuide: string;
  /** Terms never to flag or alter: brand names, product names, jargon. Phrases allowed. */
  neverFlag: string[];
  /**
   * The author's first language, in English, e.g. "Portuguese". When set, the
   * model is told to watch for the interference errors typical of its speakers —
   * something no per-language ruleset can express.
   */
  nativeLanguage: string;
  /** Language for explanations. Empty means explain in the text's own language. */
  explainLanguage: string;
  /**
   * Target language for the Translate action, in English, e.g. "Portuguese".
   *
   * Empty is the normal state rather than an unfinished one. Translate falls
   * back to `explainLanguage` and then to `nativeLanguage`, both of which
   * already exist and already mean "a language this user reads", so somebody
   * who filled in either gets a working Translate without being sent to the
   * options page first. This field exists for the case those two get wrong:
   * translating *into* a language that is neither your first nor the one you
   * want explanations in.
   */
  translateLanguage: string;
  /**
   * The regional variety to write each language in, keyed by language code,
   * e.g. `{ en: 'en-GB', es: 'es-419' }`. A language with no entry keeps the
   * default: the author's own variety is preserved, never converted. Only the
   * codes in `VARIETIES` (prompts.ts) mean anything here.
   */
  varieties: Partial<Record<string, string>>;
}

export interface Settings {
  schemaVersion: number;
  connections: Connection[];
  activeConnectionId: string;
  /** Tried in order when the active connection fails. Hermes's fallback chain. */
  fallbackConnectionIds: string[];
  customActions: CustomAction[];
  builtInOverrides: Record<string, BuiltInOverride>;
  /** Action run by the browser-level shortcut and the inline card's main button. */
  defaultActionId: string;
  profile: WritingProfile;
  liveCheck: LiveCheckSettings;
  /**
   * Origins where the per-action shortcuts are live, e.g. `https://github.com`.
   *
   * Separate from `liveCheck.enabledOrigins` on purpose: shortcuts are free and
   * fire only when pressed, while live checking spends the key on a pause the
   * user did not ask for. Wanting one is no reason to be opted into the other.
   *
   * ProofKey holds host permission for each of these and registers its content
   * script there, which is the only way a key pressed on a freshly loaded page
   * can reach it.
   */
  shortcutOrigins: string[];
  /**
   * Frame origins the user allowed from inside a page, keyed by the origin of
   * the page they were allowed from: `https://www.icloud.com` →
   * `["https://www-mail.icloud-sandbox.com"]`.
   *
   * A whole application can live in a frame on another origin — iCloud Mail
   * and Infomaniak Mail both do — and the browser grants a page without
   * granting the frames inside it. The frame's origin has to be granted,
   * registered and switched on in its own right, and this records which page
   * each one belongs to so the toolbar toggle on the page carries the frame
   * with it, rather than leaving live checking running in a frame the user
   * believes they switched off.
   */
  frameOrigins: Record<string, string[]>;
  /**
   * Set whenever settings are saved with the API keys kept in their own record
   * (0.1.19 on). In a copy read from sync it says that an empty `apiKey` means
   * "each computer holds its own", not "the user cleared it", so the local copy
   * is kept rather than dropped. See `migrateSettingsToLocal`.
   */
  apiKeysLocal?: boolean;
}

/**
 * One correction, derived by diffing the model's rewrite against the original.
 * Offsets are into the field's plain text and are re-validated before the fix
 * is applied, since the user may have kept typing.
 */
export interface Suggestion {
  id: string;
  start: number;
  end: number;
  original: string;
  replacement: string;
  /** Heuristic label from the diff shape, e.g. "Tilde" or "Concordancia". */
  category: string;
  severity: 'grammar' | 'spelling' | 'style';
}
