/**
 * Checks Chrome's built-in Translate route: the name -> code map, the line-by-line
 * translation, the errors, and that Translate is offered on the built-in model only
 * with the shipped prompt.
 *
 *     node --import ./tools/ts-loader.mjs --experimental-strip-types tools/translator-check.ts
 *
 * The Translator and LanguageDetector APIs are faked on globalThis; what the real
 * ones answer was measured in Chrome 158 / Chromium 159 (2026-11-29).
 */

import { BUILT_IN_ACTIONS } from '../src/core/prompts.ts';
import {
  languageCode,
  resetTranslators,
  translateText,
  translatorAvailable,
} from '../src/core/providers/chromeTranslator.ts';
import { ACTIONS_ON_BUILTIN_MODEL } from '../src/core/providers/chromeBuiltin.ts';
import { ProviderError } from '../src/core/providers/request.ts';
import { connectionFromPreset, defaultSettings, runsOnActiveConnection } from '../src/core/storage.ts';

let failures = 0;
function check(name: string, ok: boolean, detail = ''): void {
  if (!ok) failures++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

const g = globalThis as Record<string, unknown>;
let created: { source: string; target: string }[] = [];
let translated: string[] = [];
let destroyed = 0;
let detection: { detectedLanguage: string; confidence: number }[] = [{ detectedLanguage: 'es', confidence: 1 }];
let createError: Error | undefined;

function fakeApis(): void {
  g.LanguageDetector = {
    async create() {
      return { async detect() { return detection; }, destroy() { destroyed++; } };
    },
  };
  g.Translator = {
    async create(options: { sourceLanguage: string; targetLanguage: string }) {
      if (createError) throw createError;
      created.push({ source: options.sourceLanguage, target: options.targetLanguage });
      return {
        async translate(text: string) {
          translated.push(text);
          return `[${options.targetLanguage}] ${text}`;
        },
        destroy() { destroyed++; },
      };
    },
  };
}
function reset(): void {
  created = [];
  translated = [];
  destroyed = 0;
  detection = [{ detectedLanguage: 'es', confidence: 1 }];
  createError = undefined;
  resetTranslators();
}

async function failure(run: () => Promise<unknown>): Promise<Error | undefined> {
  try {
    await run();
  } catch (error) {
    return error as Error;
  }
  return undefined;
}

console.log('names to codes:');
check('English → en', languageCode('English') === 'en');
check('case and spaces ignored', languageCode('  sPaNiSh ') === 'es');
check('Chinese (Simplified) → zh', languageCode('Chinese (Simplified)') === 'zh');
check('Chinese (Traditional) → zh-Hant', languageCode('Chinese (Traditional)') === 'zh-Hant');
check('Hebrew → he', languageCode('Hebrew') === 'he');
check('Norwegian → no', languageCode('Norwegian') === 'no');
check('every menu language but Catalan has a code',
  ['English', 'Spanish', 'Portuguese', 'French', 'German', 'Italian', 'Dutch', 'Polish', 'Swedish', 'Ukrainian',
   'Russian', 'Turkish', 'Greek', 'Arabic', 'Hindi', 'Chinese (Simplified)', 'Chinese (Traditional)', 'Japanese',
   'Korean', 'Indonesian', 'Vietnamese', 'Thai'].every((name) => languageCode(name) !== undefined));
check('Catalan has none in Chrome\'s list', languageCode('Catalan') === undefined);
check('free text is unknown', languageCode('español') === undefined && languageCode('') === undefined);

console.log('\nthe route:');
check('not available without the globals', !translatorAvailable());
fakeApis();
check('available with both globals', translatorAvailable());

reset();
{
  const out = await translateText('Buenos días, amigo.', 'English', 'Chrome built-in');
  check('translates into the target', out === '[en] Buenos días, amigo.', out);
  check('pair is source es → target en', created.length === 1 && created[0]!.source === 'es' && created[0]!.target === 'en', JSON.stringify(created));
  // Kept, not destroyed: per-run create/destroy failed about one create() in
  // three in Chrome 158 (measured 2026-11-29).
  const again = await translateText('Hasta mañana.', 'English', 'Chrome built-in');
  check('a second run reuses the translator and the detector', again === '[en] Hasta mañana.' && created.length === 1 && destroyed === 0,
    `${created.length} created, ${destroyed} destroyed`);
  await translateText('Hola.', 'French', 'Chrome built-in');
  await translateText('Hola.', 'German', 'Chrome built-in');
  check('three pairs are kept alive', created.length === 3 && destroyed === 0, `${created.length} created, ${destroyed} destroyed`);
  await translateText('Hola.', 'Italian', 'Chrome built-in');
  check('a fourth evicts the least recently used one', created.length === 4 && destroyed === 1, `${created.length} created, ${destroyed} destroyed`);
  await translateText('Hola.', 'English', 'Chrome built-in');
  check('the evicted pair is made again when needed', created.length === 5, `${created.length} created`);
}

reset();
{
  // One create() that fails right after another worked is retried once.
  const original = (g.Translator as { create: (o: never) => Promise<unknown> }).create;
  let calls = 0;
  (g.Translator as { create: unknown }).create = async (options: never) => {
    calls++;
    if (calls === 1) {
      const error = new Error('Unable to create translator for the given source and target language.');
      error.name = 'NotSupportedError';
      throw error;
    }
    return original(options);
  };
  const out = await translateText('Hola amigo.', 'English', 'Chrome built-in');
  check('a NotSupportedError is retried once', out === '[en] Hola amigo.' && calls === 2, `${calls} call(s): ${out}`);
  (g.Translator as { create: unknown }).create = original;
}

reset();
{
  const out = await translateText('Hola.', 'Spanish', 'Chrome built-in');
  check('same language returns the text unchanged', out === 'Hola.');
  check('…without creating a translator', created.length === 0);
}

reset();
detection = [{ detectedLanguage: 'zh', confidence: 1 }];
{
  await translateText('你好', 'Chinese (Traditional)', 'Chrome built-in');
  check('zh vs zh-Hant are different languages', created.length === 1 && created[0]!.target === 'zh-Hant', JSON.stringify(created));
}

reset();
{
  const text = 'Primera línea\n\n    Sangrada  \nÚltima';
  const out = await translateText(text, 'English', 'Chrome built-in');
  check('only non-blank lines are translated', translated.join('|') === 'Primera línea|Sangrada|Última', JSON.stringify(translated));
  check('blank lines and indentation survive',
    out === '[en] Primera línea\n\n    [en] Sangrada  \n[en] Última', JSON.stringify(out));
}

reset();
detection = [{ detectedLanguage: 'en', confidence: 0.38 }];
{
  const error = await failure(() => translateText('ok', 'Spanish', 'Chrome built-in'));
  check('low confidence is a ProviderError', error instanceof ProviderError && /select more text|key/i.test(error.message), error?.message);
}

reset();
detection = [{ detectedLanguage: 'und', confidence: 0.9 }];
{
  const error = await failure(() => translateText('???', 'Spanish', 'Chrome built-in'));
  check('und is a ProviderError', error instanceof ProviderError, error?.message);
}

reset();
{
  const notSupported = new Error('Unable to create translator for the given source and target language.');
  notSupported.name = 'NotSupportedError';
  createError = notSupported;
  const error = await failure(() => translateText('Hola amigo.', 'English', 'Chrome built-in'));
  check('NotSupportedError says to try again in a minute',
    error instanceof ProviderError && /try again in a minute/.test(error.message) && /Spanish/.test(error.message) && /English/.test(error.message),
    error?.message);
}

reset();
{
  const error = await failure(() => translateText('Hola amigo.', 'Klingon', 'Chrome built-in'));
  check('unknown target names the language',
    error instanceof ProviderError && error.message.includes('"Klingon"'), error?.message);
  check('…and creates nothing', created.length === 0);
}

reset();
{
  const controller = new AbortController();
  controller.abort();
  const error = await failure(() => translateText('Hola amigo.', 'English', 'Chrome built-in', controller.signal));
  // A caller abort rejects from the API as an AbortError; the fake does not
  // check the signal, so fake the rejection the real one would give.
  check('a pre-aborted caller is not left as a ProviderError', error === undefined || !(error instanceof ProviderError), error?.message);
}

reset();
{
  const controller = new AbortController();
  const abort = new DOMException('Aborted', 'AbortError');
  (g.Translator as { create: unknown }).create = async () => {
    controller.abort();
    throw abort;
  };
  const error = await failure(() => translateText('Hola amigo.', 'English', 'Chrome built-in', controller.signal));
  check('caller abort stays an AbortError', error instanceof DOMException && error.name === 'AbortError', error?.name);
}

reset();
fakeApis();
{
  // If create() finishes after the caller aborted/timed out, the arrived
  // translator is kept for the next call instead of leaking a Chrome service.
  let resolveLate!: (t: { translate: (s: string) => Promise<string>; destroy: () => void }) => void;
  let onStarted!: () => void;
  let started = new Promise<void>((r) => { onStarted = r; });
  const original = (g.Translator as { create: (o: never) => Promise<unknown> }).create;
  let createCalls = 0;
  (g.Translator as { create: unknown }).create = async (options: { sourceLanguage: string; targetLanguage: string }) => {
    createCalls++;
    created.push({ source: options.sourceLanguage, target: options.targetLanguage });
    if (createCalls === 1) {
      onStarted();
      return new Promise((resolve) => {
        resolveLate = resolve;
      });
    }
    return {
      async translate(text: string) { return `[${options.targetLanguage}:2] ${text}`; },
      destroy() { destroyed++; },
    };
  };
  const controller = new AbortController();
  const pending = translateText('Hola.', 'English', 'Chrome built-in', controller.signal);
  await started;
  controller.abort(new DOMException('Aborted', 'AbortError'));
  await failure(() => pending);
  resolveLate({
    async translate(text: string) { return `[en:late] ${text}`; },
    destroy() { destroyed++; },
  });
  await new Promise((r) => setTimeout(r, 0));
  const next = await translateText('Hasta mañana.', 'English', 'Chrome built-in');
  check('late-arriving translator is kept and reused', next === '[en:late] Hasta mañana.' && createCalls === 1 && destroyed === 0,
    `${createCalls} create(s), ${destroyed} destroyed, out=${JSON.stringify(next)}`);

  // If a second call already filled the slot before the first arrived, the
  // late duplicate is destroyed instead of leaked.
  reset();
  createCalls = 0;
  started = new Promise<void>((r) => { onStarted = r; });
  const c2 = new AbortController();
  const p1 = translateText('Hola.', 'French', 'Chrome built-in', c2.signal);
  await started;
  c2.abort(new DOMException('Aborted', 'AbortError'));
  await failure(() => p1);
  const second = await translateText('Hola.', 'French', 'Chrome built-in');
  let lateDestroyed = 0;
  resolveLate({
    async translate(text: string) { return `[fr:late] ${text}`; },
    destroy() { lateDestroyed++; destroyed++; },
  });
  await new Promise((r) => setTimeout(r, 0));
  check('duplicate late-arriving translator is destroyed, not leaked',
    second === '[fr:2] Hola.' && lateDestroyed === 1,
    `second=${JSON.stringify(second)}, lateDestroyed=${lateDestroyed}`);
  (g.Translator as { create: unknown }).create = original;
}

reset();
fakeApis();
{
  let resolveDet!: (d: { detect: () => Promise<typeof detection>; destroy: () => void }) => void;
  let onDetStarted!: () => void;
  const detStarted = new Promise<void>((r) => { onDetStarted = r; });
  let detCalls = 0;
  (g.LanguageDetector as { create: unknown }).create = async () => {
    detCalls++;
    if (detCalls === 1) {
      onDetStarted();
      return new Promise((resolve) => { resolveDet = resolve; });
    }
    return { async detect() { return detection; }, destroy() { destroyed++; } };
  };
  const controller = new AbortController();
  const pending = translateText('Hola.', 'English', 'Chrome built-in', controller.signal);
  await detStarted;
  controller.abort(new DOMException('Aborted', 'AbortError'));
  await failure(() => pending);
  resolveDet({ async detect() { return detection; }, destroy() { destroyed++; } });
  await new Promise((r) => setTimeout(r, 0));
  const out = await translateText('Hola.', 'English', 'Chrome built-in');
  check('late-arriving detector is kept and reused', out === '[en] Hola.' && detCalls === 1 && destroyed === 0,
    `${detCalls} detect create(s), ${destroyed} destroyed`);
  fakeApis();
}

reset();
{
  const detector = g.LanguageDetector as { availability?: () => Promise<string> };
  detector.availability = async () => 'unavailable';
  const error = await failure(() => translateText('Hola amigo.', 'English', 'Chrome built-in'));
  check('a browser with no detector model gets a plain message, not "Model not available"',
    /built-in translator is not available/.test(error?.message ?? '') && created.length === 0, error?.message);
  delete detector.availability;
  const translator = g.Translator as { availability?: (o: unknown) => Promise<string> };
  translator.availability = async () => 'unavailable';
  const pair = await failure(() => translateText('Hola amigo.', 'English', 'Chrome built-in'));
  check('an unavailable pair is named, with no create()', /from Spanish to English/.test(pair?.message ?? '') && created.length === 0, pair?.message);
  delete translator.availability;
}

console.log('\noffered on the built-in model:');
{
  const shipped = BUILT_IN_ACTIONS.find((a) => a.id === 'translate')!;
  const improve = BUILT_IN_ACTIONS.find((a) => a.id === 'improve-writing')!;
  const settings = defaultSettings();
  check('default connection is the built-in model', settings.connections[0]!.transport === 'chrome_builtin');
  check('set includes translate and fix-grammar', ACTIONS_ON_BUILTIN_MODEL.has('translate') && ACTIONS_ON_BUILTIN_MODEL.has('fix-grammar'));
  check('Translate with the shipped prompt is offered', runsOnActiveConnection(settings, { ...shipped }));
  check('Translate with an edited prompt is not', !runsOnActiveConnection(settings, { ...shipped, systemPrompt: `${shipped.systemPrompt} Be brief.` }));
  check('Improve writing still is not', !runsOnActiveConnection(settings, { ...improve }));
  const cloud = { ...settings, connections: [connectionFromPreset('openai')] };
  cloud.activeConnectionId = cloud.connections[0]!.id;
  check('an edited Translate runs on a cloud connection as before', runsOnActiveConnection(cloud, { ...shipped, systemPrompt: 'x' }));
}

console.log(failures ? `\n${failures} FAILED` : '\nAll translator checks passed.');
process.exit(failures ? 1 : 0);
