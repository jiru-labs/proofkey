import { ProviderError, REQUEST_TIMEOUT_MS } from './request';

/**
 * Translate on Chrome's built-in model, served by Chrome's on-device Translator
 * API (with LanguageDetector for the source) instead of Gemini Nano, which
 * obeyed the injection fixture instead of translating. Nothing leaves the
 * machine: Chrome fetches a language pack once through its own component
 * updater, like the Prompt API's model.
 *
 * Measured 2026-11-29 in Chrome 158 and Chromium 159: both globals exist in the
 * extension service worker, where `Translator.create()` for a pair not yet
 * downloaded works without a user gesture; extension pages and offscreen
 * documents throw `NotAllowedError` there. So this runs where chromeBuiltin.ts
 * does. Right after a browser start, before the component updater has fetched
 * its translate library, `create()` throws `NotSupportedError`, the same error a
 * truly unsupported pair gets, and `availability()` cannot tell them apart
 * (it says `downloadable` for unused pairs), so the message covers both.
 */

interface Translator {
  translate(text: string, options?: { signal?: AbortSignal }): Promise<string>;
  destroy?(): void;
}

type Availability = 'unavailable' | 'downloadable' | 'downloading' | 'available';

interface TranslatorApi {
  availability?(options: { sourceLanguage: string; targetLanguage: string }): Promise<Availability>;
  create(options: {
    sourceLanguage: string;
    targetLanguage: string;
    signal?: AbortSignal;
  }): Promise<Translator>;
}

interface Detector {
  detect(
    text: string,
    options?: { signal?: AbortSignal },
  ): Promise<{ detectedLanguage: string | null; confidence: number }[]>;
  destroy?(): void;
}

interface DetectorApi {
  availability?(): Promise<Availability>;
  create(options?: { signal?: AbortSignal }): Promise<Detector>;
}

function globals(): { translator?: TranslatorApi; detector?: DetectorApi } {
  const scope = globalThis as { Translator?: TranslatorApi; LanguageDetector?: DetectorApi };
  return { translator: scope.Translator, detector: scope.LanguageDetector };
}

export function translatorAvailable(): boolean {
  const { translator, detector } = globals();
  return Boolean(translator && detector);
}

/**
 * The English names the Translate menu uses, plus the other names of the 39
 * codes Chrome documents. Catalan is in the menu but not in Chrome's list, so it
 * has no code here and gets the plain "not supported" message. The API's own
 * answer stays the truth; this only converts names.
 */
const CODES: Record<string, string> = {
  arabic: 'ar',
  bengali: 'bn',
  bulgarian: 'bg',
  'chinese (simplified)': 'zh',
  'chinese (traditional)': 'zh-Hant',
  chinese: 'zh',
  croatian: 'hr',
  czech: 'cs',
  danish: 'da',
  dutch: 'nl',
  english: 'en',
  finnish: 'fi',
  french: 'fr',
  german: 'de',
  greek: 'el',
  hebrew: 'he',
  hindi: 'hi',
  hungarian: 'hu',
  indonesian: 'id',
  italian: 'it',
  japanese: 'ja',
  kannada: 'kn',
  korean: 'ko',
  lithuanian: 'lt',
  marathi: 'mr',
  norwegian: 'no',
  polish: 'pl',
  portuguese: 'pt',
  romanian: 'ro',
  russian: 'ru',
  slovak: 'sk',
  slovenian: 'sl',
  spanish: 'es',
  swedish: 'sv',
  tamil: 'ta',
  telugu: 'te',
  thai: 'th',
  turkish: 'tr',
  ukrainian: 'uk',
  vietnamese: 'vi',
};

export function languageCode(name: string): string | undefined {
  const key = name.trim().toLowerCase();
  return Object.hasOwn(CODES, key) ? CODES[key] : undefined;
}

/** Display name for a code in error messages; falls back to the code. */
function nameOf(code: string): string {
  const base = code.toLowerCase();
  for (const [name, c] of Object.entries(CODES)) {
    if (c.toLowerCase() === base && name !== 'chinese') return name.replace(/^./, (s) => s.toUpperCase());
  }
  return code;
}

const MIN_CONFIDENCE = 0.5;

/**
 * Kept for the worker's life rather than made per run. Measured 2026-11-29 in
 * Chrome 158, ProofKey's worker: creating and destroying a translator on every
 * run made about one `create()` in three fail with `NotSupportedError` for a pair
 * that had just worked, while one translator reused for four calls never failed.
 * A few pairs at most, because each one holds a Chrome translation service and
 * Chrome caps how many ("The translation service count exceeded the limitation").
 */
const MAX_PAIRS = 3;
const translators = new Map<string, Translator>();
let sharedDetector: Detector | undefined;
let cacheEpoch = 0;

/** One retry, after the pause measured to let a just-failed create() succeed. */
const RETRY_DELAY_MS = 500;

function storeTranslator(key: string, made: Translator, epoch: number): void {
  if (epoch !== cacheEpoch || translators.has(key)) {
    made.destroy?.();
    return;
  }
  translators.set(key, made);
  while (translators.size > MAX_PAIRS) {
    const [oldest, old] = translators.entries().next().value!;
    translators.delete(oldest);
    old.destroy?.();
  }
}

async function detectorFor(api: DetectorApi, signal: AbortSignal): Promise<Detector> {
  if (sharedDetector) return sharedDetector;
  const myEpoch = cacheEpoch;
  // Kept like the translators, so no signal to create() for the same reason.
  const pending = api.create();
  pending.then(
    (made) => {
      if (myEpoch !== cacheEpoch || sharedDetector) made.destroy?.();
      else sharedDetector = made;
    },
    () => {},
  );
  const made = await untilAborted(pending, signal);
  return sharedDetector ?? made;
}

async function translatorFor(
  api: TranslatorApi,
  source: string,
  target: string,
  signal: AbortSignal,
): Promise<Translator> {
  const key = `${source}>${target}`;
  const kept = translators.get(key);
  if (kept) {
    // Most recently used goes last, so the first key is the one to evict.
    translators.delete(key);
    translators.set(key, kept);
    return kept;
  }
  const myEpoch = cacheEpoch;
  // No signal to create(): the spec ties it to the object's life, so a kept
  // translator would be destroyed when the first run's timeout fired. The run
  // stops waiting instead, and the translator is kept when it arrives (or
  // destroyed if another call already filled the slot).
  const create = () => {
    const pending = api.create({ sourceLanguage: source, targetLanguage: target });
    pending.then((made) => storeTranslator(key, made, myEpoch), () => {});
    return pending;
  };
  let made: Translator;
  try {
    made = await untilAborted(create(), signal);
  } catch (error) {
    if (!(error instanceof Error && error.name === 'NotSupportedError') || signal.aborted) throw error;
    await untilAborted(new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS)), signal);
    made = await untilAborted(create(), signal);
  }
  return translators.get(key) ?? made;
}

/** Waits for `work`, or rejects with the signal's reason as soon as it aborts. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    work.catch(() => {});
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/** For the Node checks: forget the kept translators and detector. */
export function resetTranslators(): void {
  cacheEpoch++;
  translators.clear();
  sharedDetector = undefined;
}

function primary(code: string): string {
  const lower = code.toLowerCase();
  // Simplified and Traditional Chinese are two targets in Chrome's list.
  return lower.startsWith('zh') && lower.includes('hant') ? 'zh-hant' : lower.split('-')[0]!;
}

export async function translateText(
  text: string,
  targetName: string,
  connectionLabel: string,
  signal?: AbortSignal,
): Promise<string> {
  const fail = (message: string): ProviderError => new ProviderError(message, connectionLabel);
  const target = languageCode(targetName);
  if (!target) {
    throw fail(
      `Chrome's built-in translator does not know the language "${targetName.trim()}". Pick one from the Translate menu, or add a provider with an API key.`,
    );
  }
  const { translator: translatorApi, detector: detectorApi } = globals();
  if (!translatorApi || !detectorApi) {
    throw fail("This browser has no built-in translator. Add a provider with an API key in settings.");
  }

  // The same ceiling the other transports put on a request.
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const merged = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const failure = (error: unknown): unknown => {
    // The caller cancelling is not a failure, and must stay an AbortError.
    if (signal?.aborted) return error;
    if (timeout.aborted) {
      return fail(`The built-in translator did not answer within ${REQUEST_TIMEOUT_MS / 1000}s.`);
    }
    return error instanceof ProviderError ? error : fail(`Chrome's built-in translator failed: ${describe(error)}`);
  };

  let source = '';
  // Only 'unavailable' is trusted: a pair not used yet reads 'downloadable'
  // whether or not it will work. Playwright's Chromium and Edge on Linux answer
  // 'unavailable' (measured 2026-11-29), and create() there fails with a bare
  // "Model not available".
  const unavailable = fail(
    "This browser's built-in translator is not available. Add a provider with an API key in settings, or use Google Chrome.",
  );
  try {
    if ((await detectorApi.availability?.()) === 'unavailable') throw unavailable;
    const detector = await detectorFor(detectorApi, merged);
    const best = (await detector.detect(text, { signal: merged }))[0];
    if (!best?.detectedLanguage || best.detectedLanguage === 'und' || best.confidence < MIN_CONFIDENCE) {
      throw fail(
        "Chrome's built-in translator could not tell which language this is. Select more text, or use a provider with an API key.",
      );
    }
    source = best.detectedLanguage;
    if (primary(source) === primary(target)) return text;

    let translator: Translator;
    if ((await translatorApi.availability?.({ sourceLanguage: source, targetLanguage: target })) === 'unavailable') {
      throw fail(`Chrome's built-in translator does not translate from ${nameOf(source)} to ${targetName.trim()}.`);
    }
    try {
      translator = await translatorFor(translatorApi, source, target, merged);
    } catch (error) {
      if (error instanceof Error && error.name === 'NotSupportedError' && !signal?.aborted) {
        throw fail(
          `Chrome's built-in translator can't translate from ${nameOf(source)} to ${targetName.trim()} yet. If Chrome was just started, it may still be fetching its translator: try again in a minute.`,
        );
      }
      throw error;
    }

    // Line by line: newline preservation inside one translate() call is not
    // measured, and a lost line break rewrites the user's layout.
    const lines = text.split('\n');
    const out: string[] = [];
    for (const line of lines) {
      if (!line.trim()) {
        out.push(line);
        continue;
      }
      const lead = /^\s*/.exec(line)![0];
      const trail = /\s*$/.exec(line)![0];
      const body = line.slice(lead.length, line.length - trail.length);
      out.push(lead + (await translator.translate(body, { signal: merged })).trim() + trail);
    }
    return out.join('\n');
  } catch (error) {
    throw failure(error);
  }
}

function describe(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  return String(error);
}
