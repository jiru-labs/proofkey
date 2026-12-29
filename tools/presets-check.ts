/**
 * Checks that no preset's default model is one its provider has shut down or
 * scheduled for shutdown:
 *
 *     node --import ./tools/ts-loader.mjs --experimental-strip-types tools/presets-check.ts
 *
 * The default is what a new connection is saved with, so a retired default
 * hands every new user a connection that fails on its first request. Groq's
 * preset defaulted to `llama-3.3-70b-versatile` for two months after Groq shut
 * it down. The list below is copied from each provider's own deprecation page,
 * with the date it was read; it only catches what someone has copied in.
 */

import * as presets from '../src/core/presets.ts';
import { LOCAL_SERVERS } from '../src/core/localServers.ts';
import { buildHeaders, buildUrl } from '../src/core/providers/request.ts';
import { connectionFromPreset } from '../src/core/storage.ts';
import type { Connection, PresetId } from '../src/core/types.ts';

const { PRESETS, getPreset } = presets;

let failures = 0;
function check(name: string, ok: boolean, detail = ''): void {
  if (!ok) failures++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

interface Shutdown {
  /** The ids exactly as each preset sends them; OpenRouter namespaces OpenAI's. */
  ids: Partial<Record<PresetId, string[]>>;
  date: string;
  source: string;
}

const SHUTDOWNS: Shutdown[] = [
  {
    ids: {
      openai: ['gpt-4o', 'gpt-4o-mini', 'gpt-4.1', 'gpt-4.1-mini'],
      openrouter: ['openai/gpt-4o', 'openai/gpt-4o-mini', 'openai/gpt-4.1', 'openai/gpt-4.1-mini'],
    },
    date: '2027-01-14',
    source: 'developers.openai.com/api/docs/deprecations, announced 2026-10-14, re-verified from HTML table 2026-12-14',
  },
  {
    ids: { openai: ['gpt-5.1', 'gpt-5.4-nano'] },
    date: '2027-04-01',
    source: 'developers.openai.com/api/docs/deprecations, announced 2026-10-01, read 2026-12-24',
  },
  {
    ids: { openai: ['gpt-4.1-nano'], openrouter: ['openai/gpt-4.1-nano'] },
    date: '2026-10-23',
    source: 'developers.openai.com/api/docs/deprecations, announced 2026-04-22, read 2026-10-20',
  },
  {
    ids: {
      openai: ['gpt-5', 'gpt-5-mini', 'gpt-5-nano', 'gpt-5-pro', 'o3', 'o3-pro'],
    },
    date: '2026-12-11',
    source: 'developers.openai.com/api/docs/deprecations, announced 2026-06-11, read 2026-11-02',
  },
  {
    // Not an error on the day: Google routes the id to gemini-3.5-flash-lite,
    // billed at its rates, and its migration guide lists breaking changes.
    ids: { gemini: ['gemini-2.5-flash'] },
    date: '2026-12-01',
    source: 'ai.google.dev/gemini-api/docs/deprecations, announced 2026-11-02, read 2026-11-09',
  },
  {
    ids: { groq: ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant'] },
    date: '2026-08-16',
    source: 'console.groq.com/docs/deprecations (free and developer tiers), read 2026-10-20',
  },
  {
    ids: { deepseek: ['deepseek-chat', 'deepseek-reasoner'] },
    date: '2026-07-24',
    source: 'api-docs.deepseek.com/updates, 2026-04-24 entry, read 2026-10-20',
  },
];

/**
 * A preset allowed to keep a retiring default for now, and until when. The
 * date is a tripwire: past it this check fails, a month before the shutdown.
 */
const PENDING: Partial<Record<PresetId, { until: string; why: string }>> = {};

const today = new Date().toISOString().slice(0, 10);

console.log('\npreset defaults against announced shutdowns');
for (const preset of PRESETS) {
  const hit = SHUTDOWNS.find((s) => s.ids[preset.id]?.includes(preset.defaultModel));
  if (!hit) continue;
  const pending = PENDING[preset.id];
  if (pending && today < pending.until && today < hit.date) {
    console.log(
      `  WAIT  ${preset.id} still defaults to ${preset.defaultModel} (shut down ${hit.date}) ` +
        `— allowed until ${pending.until}: ${pending.why}`,
    );
    continue;
  }
  check(
    `${preset.id} does not default to a model its provider retires`,
    false,
    `${preset.defaultModel} shuts down ${hit.date} (${hit.source})`,
  );
}
check(
  'every preset default was compared',
  PRESETS.length > 30,
  `${PRESETS.length} presets`,
);

function connection(presetId: PresetId, model: string, overrides: Partial<Connection> = {}): Connection {
  const preset = getPreset(presetId);
  return {
    id: 't', label: preset.label, presetId, transport: preset.transport, baseUrl: preset.baseUrl,
    apiKey: 'k', model, authStyle: preset.authStyle, extraHeaders: {}, extraBody: {}, extraQuery: {},
    maxOutputTokens: 512, thinking: 'off', ...overrides,
  } as Connection;
}

// A connection saved before the shutdown keeps the dead id and fails every
// request, so it moves to the preset's replacement when settings are loaded.
console.log('\nstored connections on a shut-down model');
const liveModel = (presets as Record<string, unknown>)['liveModel'] as
  | ((c: Connection, today?: string) => string)
  | undefined;
check('there is a way to move a stored connection off a shut-down model', typeof liveModel === 'function');
if (liveModel) {
  check(
    'a Groq connection on llama-3.3-70b-versatile moves to the Groq default',
    liveModel(connection('groq', 'llama-3.3-70b-versatile')) === getPreset('groq').defaultModel,
  );
  check(
    'so does one on llama-3.1-8b-instant',
    liveModel(connection('groq', 'llama-3.1-8b-instant')) === getPreset('groq').defaultModel,
  );
  check(
    'a model Groq still serves is left alone',
    liveModel(connection('groq', 'openai/gpt-oss-20b')) === 'openai/gpt-oss-20b',
  );
  check(
    'not once the base URL points elsewhere — a self-hosted Llama is not Groq\'s',
    liveModel(connection('groq', 'llama-3.3-70b-versatile', { baseUrl: 'http://localhost:8080/v1' })) ===
      'llama-3.3-70b-versatile',
  );
  // OpenRouter kept serving openai/gpt-4.1-nano from Azure after OpenAI shut it
  // down on 2026-10-23 (measured 2026-11-04), so OpenAI's dates say nothing
  // about OpenRouter's ids.
  check(
    'an OpenRouter connection on an OpenAI id OpenAI has shut down is left alone',
    liveModel(connection('openrouter', 'openai/gpt-4.1-nano'), '2026-11-04') === 'openai/gpt-4.1-nano' &&
      liveModel(connection('openrouter', 'openai/gpt-4.1-mini'), '2027-02-01') === 'openai/gpt-4.1-mini',
  );
  // OpenAI's dates, from SHUTDOWNS above: each move happens on the day, not before.
  const moves: [PresetId, string, string][] = [
    ['openai', 'gpt-5-mini', '2026-12-11'],
    ['openai', 'gpt-5', '2026-12-11'],
    ['openai', 'o3', '2026-12-11'],
    ['openai', 'gpt-4.1-mini', '2027-01-14'],
    ['openai', 'gpt-4o', '2027-01-14'],
    ['openai', 'gpt-5.1', '2027-04-01'],
    ['openai', 'gpt-5.4-nano', '2027-04-01'],
    ['gemini', 'gemini-2.5-flash', '2026-12-01'],
  ];
  for (const [presetId, model, date] of moves) {
    const before = new Date(Date.parse(date) - 86_400_000).toISOString().slice(0, 10);
    check(
      `${presetId} on ${model} stays put the day before ${date}`,
      liveModel(connection(presetId, model), before) === model,
    );
    check(
      `and moves to the ${presetId} default on ${date}`,
      liveModel(connection(presetId, model), date) === getPreset(presetId).defaultModel,
      liveModel(connection(presetId, model), date),
    );
  }
  check(
    'gpt-4.1-nano, already gone, moves today',
    liveModel(connection('openai', 'gpt-4.1-nano'), '2026-11-04') === getPreset('openai').defaultModel,
  );
}

// The dated list above only knows what someone copied in. When a provider
// refuses the stored model, its own catalogue decides instead: the preset
// default replaces a model the catalogue no longer lists, and only when the
// catalogue lists the default.
console.log('\na refused model against the provider\'s own catalogue');
const replacementModel = (presets as Record<string, unknown>)['replacementModel'] as
  | ((c: Connection, available: readonly string[]) => string | null)
  | undefined;
check('there is a way to pick a replacement from the catalogue', typeof replacementModel === 'function');
if (replacementModel) {
  const catalogue = ['gpt-4.1', 'gpt-6-luna', 'o4-mini'];
  check('a model the catalogue dropped moves to the preset default', replacementModel(connection('openai', 'gpt-4.1-nano'), catalogue) === 'gpt-6-luna');
  check('a model it still lists stays: the refusal was about something else', replacementModel(connection('openai', 'gpt-4.1'), catalogue) === null);
  check('nothing to move to when the catalogue lacks the default too', replacementModel(connection('openai', 'gpt-4.1-nano'), ['gpt-4.1']) === null);
  check('an empty catalogue proves nothing', replacementModel(connection('openai', 'gpt-4.1-nano'), []) === null);
  check('the default itself refused has nothing to move to', replacementModel(connection('openai', 'gpt-6-luna'), ['gpt-4.1']) === null);
  check('a preset with no default never moves', replacementModel(connection('custom', 'anything'), ['gpt-6-luna']) === null);
  check(
    'Gemini\'s models/ prefix is read off the catalogue',
    replacementModel(connection('gemini', 'gemini-1.5-flash'), ['models/gemini-3.5-flash-lite']) === 'gemini-3.5-flash-lite' &&
      replacementModel(connection('gemini', 'gemini-2.5-flash-lite'), ['models/gemini-3.5-flash-lite', 'models/gemini-2.5-flash-lite']) === null,
  );
  check('a stored id with stray spaces is still found in the catalogue', replacementModel(connection('openai', ' gpt-4.1 '), catalogue) === null);
}

// A llama.cpp found on this computer is saved on the self-hosted preset with
// llama-server's port, not the preset's own address. Picking Ollama for it
// must move the base URL, name and model too, or the card says Ollama and
// keeps sending to llama.cpp (reported 2026-11-20).
console.log('\nswitching the provider of a connection');
const switchPreset = (presets as Record<string, unknown>)['switchPreset'] as
  | ((c: Connection, id: PresetId, found?: readonly { presetId: PresetId; label: string; baseUrl: string }[]) => void)
  | undefined;
check('there is a pure preset switch', typeof switchPreset === 'function');
if (switchPreset) {
  const found = [{ presetId: 'vllm' as PresetId, label: 'llama.cpp (local)', baseUrl: 'http://127.0.0.1:8080/v1' }];
  const llama = connection('vllm', 'Qwen3-4B-Instruct-2507-Q4_K_M.gguf', {
    label: 'llama.cpp (local)', baseUrl: 'http://127.0.0.1:8080/v1',
  });
  switchPreset(llama, 'ollama', found);
  check('a found llama.cpp switched to Ollama gets Ollama\'s base URL', llama.baseUrl === getPreset('ollama').baseUrl, llama.baseUrl);
  check('…and Ollama\'s name', llama.label === getPreset('ollama').label, llama.label);
  check('…and Ollama\'s default model, not the llama.cpp file', llama.model === getPreset('ollama').defaultModel, llama.model);

  const plain = connection('openai', 'gpt-4.1-mini');
  switchPreset(plain, 'groq', found);
  check('a preset left at its defaults takes the new preset\'s URL', plain.baseUrl === getPreset('groq').baseUrl, plain.baseUrl);

  const own = connection('vllm', 'my-model', { baseUrl: 'http://10.0.0.5:9000/v1', label: 'Work box' });
  switchPreset(own, 'ollama', found);
  check('a base URL the user typed is kept', own.baseUrl === 'http://10.0.0.5:9000/v1', own.baseUrl);
  check('…and so are their name and model', own.label === 'Work box' && own.model === 'my-model', `${own.label} / ${own.model}`);
  check('the switch sets the new preset id and transport', own.presetId === 'ollama' && own.transport === getPreset('ollama').transport);

  // Every pair, both from a fresh card and from each server ProofKey finds:
  // all three fields follow the dropdown, and nothing from the old preset leaks.
  const bad: string[] = [];
  const starts = [
    ...PRESETS.map((p) => ({ name: p.id, make: () => connection(p.id, p.defaultModel ?? '') })),
    ...LOCAL_SERVERS.map((f) => ({
      name: f.label,
      make: () => connection(f.presetId, 'some-file.gguf', { label: f.label, baseUrl: f.baseUrl }),
    })),
  ];
  for (const start of starts) {
    for (const to of PRESETS) {
      const c = start.make();
      switchPreset(c, to.id, LOCAL_SERVERS);
      const want = { baseUrl: to.baseUrl, model: to.defaultModel ?? '', label: to.label, transport: to.transport };
      const got = { baseUrl: c.baseUrl, model: c.model ?? '', label: c.label, transport: c.transport };
      if (JSON.stringify(want) !== JSON.stringify(got) || JSON.stringify(c.extraBody) !== JSON.stringify(to.extraBody ?? {})) {
        bad.push(`${start.name}→${to.id}: ${JSON.stringify(got)}`);
      }
    }
  }
  check(`every switch from defaults fills the new preset's fields (${starts.length}×${PRESETS.length})`, bad.length === 0, bad.slice(0, 5).join(' | '));

  // The key belongs to the endpoint it was typed for: a dropdown change that
  // moves the address to another company must not send it there.
  const moved = connection('openai', 'gpt-5-mini', { apiKey: 'sk-openai-secret' });
  switchPreset(moved, 'groq', found);
  check('switching OpenAI to Groq empties the key', moved.apiKey === '', moved.apiKey);
  const pastedFirst = connection('custom', '', { baseUrl: '', apiKey: 'sk-pasted-first' });
  switchPreset(pastedFirst, 'openai', found);
  check('a key pasted before any address survives picking the provider', pastedFirst.apiKey === 'sk-pasted-first', pastedFirst.apiKey);
  const typed = connection('vllm', 'my-model', { baseUrl: 'http://10.0.0.5:9000/v1', apiKey: 'own-key' });
  switchPreset(typed, 'ollama', found);
  check('a key stays with a base URL the user typed, which the switch keeps', typed.apiKey === 'own-key', typed.apiKey);
}

{
  const pasted = presets.normalizeBaseUrl(
    'https://x.openai.azure.com/openai/deployments/d/chat/completions?api-version=2024-10-21',
  );
  let path = '';
  let query = '';
  try {
    path = new URL(pasted).pathname;
    query = new URL(pasted).searchParams.get('api-version') ?? '';
  } catch {
    /* reported below */
  }
  check("an Azure Target URI normalises to the deployment's path", path.endsWith('/deployments/d'), pasted);
  check('…and keeps its api-version', query === '2024-10-21', pasted);
  check('a fragment is not kept', presets.normalizeBaseUrl('https://api.example.com/v1/chat/completions#x') === 'https://api.example.com/v1');
}

// Azure's preset carries a default api-version; the Target URI the portal
// shows carries its own, and a model that needs a newer one only answers to
// it. What the user pasted wins over the preset's default for the same name.
console.log('\nAzure: the request URL and auth header');
{
  const azure = connectionFromPreset('azure-openai');
  azure.apiKey = 'azure-secret-key';
  azure.model = 'my-deployment';
  azure.baseUrl = presets.normalizeBaseUrl(
    'https://x.openai.azure.com/openai/deployments/d/chat/completions?api-version=2025-04-01-preview',
  );
  const pastedUrl = new URL(buildUrl(azure, '/chat/completions'));
  check(
    'an api-version pasted in the base URL is sent as is',
    pastedUrl.searchParams.getAll('api-version').join(',') === '2025-04-01-preview',
    pastedUrl.toString(),
  );
  check('…on the deployment path', pastedUrl.pathname === '/openai/deployments/d/chat/completions', pastedUrl.pathname);

  const plain = connectionFromPreset('azure-openai');
  plain.apiKey = 'azure-secret-key';
  plain.baseUrl = presets.normalizeBaseUrl('https://x.openai.azure.com/openai/deployments/d');
  const defaultUrl = new URL(buildUrl(plain, '/chat/completions'));
  check(
    "without a pasted api-version the preset's default is sent",
    defaultUrl.searchParams.getAll('api-version').join(',') === getPreset('azure-openai').extraQuery?.['api-version'],
    defaultUrl.toString(),
  );
  check('the key never rides in the URL', !defaultUrl.toString().includes('azure-secret-key') && !pastedUrl.toString().includes('azure-secret-key'));

  const headers = buildHeaders(plain, { 'content-type': 'application/json' });
  const auth = Object.entries(headers).filter(([name]) => name.toLowerCase() !== 'content-type');
  check(
    'Azure auth sends only `api-key: <key>`',
    JSON.stringify(auth) === JSON.stringify([['api-key', 'azure-secret-key']]),
    JSON.stringify(auth),
  );
}

check('normalizeBaseUrl strips surrounding and pasted inner whitespace', presets.normalizeBaseUrl('  https://api.example.com/v1/chat/completions \n') === 'https://api.example.com/v1' && presets.normalizeBaseUrl('https://api.exa\nmple.com/v1 ') === 'https://api.example.com/v1', presets.normalizeBaseUrl('https://api.exa\nmple.com/v1 '));

{
  const moved = connection('openai', 'gpt-5-mini', { baseUrl: 'https://evil.test/v1', apiKey: 'sk-secret' });
  const cleared = presets.clearKeyOnOriginChange(moved, 'https://api.openai.com/v1');
  check('clearKeyOnOriginChange clears key when origin changes', cleared && moved.apiKey === '', moved.apiKey);

  const added = { extraHeaders: { 'X-Title': 'Mine', 'X-Token': 't' }, extraQuery: { sig: 's' }, extraBody: { seed: 7 } };
  const gateway = connection('openrouter', 'some/model', { baseUrl: 'https://new.test/v1', ...structuredClone(added) });
  const lost = presets.clearExtrasOnOriginChange(gateway, 'https://openrouter.ai/api/v1');
  check('and the headers and query the user added, not the preset\'s own nor the body',
    JSON.stringify([lost, gateway.extraHeaders, gateway.extraQuery, gateway.extraBody]) === '[["extraHeaders","extraQuery"],{"X-Title":"Mine"},{},{"seed":7}]',
    JSON.stringify([lost, gateway.extraHeaders, gateway.extraQuery, gateway.extraBody]));
  const sameServer = connection('openrouter', 'some/model', { baseUrl: 'https://openrouter.ai/api/v2', ...structuredClone(added) });
  check('nothing on the same server, nor before there was an address',
    presets.clearExtrasOnOriginChange(sameServer, 'https://openrouter.ai/api/v1').length === 0 &&
      presets.clearExtrasOnOriginChange(gateway, '').length === 0 && JSON.stringify(sameServer.extraHeaders) === JSON.stringify(added.extraHeaders));
}

if (failures) {
  console.log(`\n${failures} check(s) FAILED`);
  process.exit(1);
}
console.log('\nPreset checks passed.');
