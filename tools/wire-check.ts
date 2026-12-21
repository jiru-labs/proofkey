/**
 * What each preset puts on the wire, held to a checked-in table: method, path,
 * query, where the key goes, which other headers, which body fields, which
 * model. A preset is a registry row, so a change to one row, to `buildUrl` or
 * `buildHeaders`, or to an adapter's body moves real users' requests without
 * any test that reads the request noticing. Also checks that in a fallback
 * chain each request carries its own connection's key and no other.
 *
 *     node --import ./tools/ts-loader.mjs --experimental-strip-types tools/wire-check.ts
 *
 * To change the table on purpose, regenerate it and read the diff row by row:
 *
 *     WIRE_UPDATE=1 node --import ./tools/ts-loader.mjs --experimental-strip-types tools/wire-check.ts && git diff tools/wire-shapes.json
 *
 * No network: `fetch` is stubbed and answers each transport's success shape.
 * The key is a dummy, recorded only as where it went.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { PRESETS, effectiveTransport, getPreset } from '../src/core/presets.ts';
import { runCompletion } from '../src/core/providers/index.ts';
import { connectionFromPreset } from '../src/core/storage.ts';
import type { Connection, PresetId } from '../src/core/types.ts';

let failures = 0;
function check(name: string, ok: boolean, detail = ''): void {
  if (!ok) failures++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

const TABLE = new URL('./wire-shapes.json', import.meta.url);
const KEY = 'sk-wire-check-0001';
/** For rows with no base URL (Azure), where the user pastes their own. */
const PLACEHOLDER_BASE = 'https://placeholder.invalid/v1';
const PLACEHOLDER_MODEL = 'placeholder-model';
const NETWORK = new Set(['chat_completions', 'openai_responses', 'anthropic_messages']);

interface Sent {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | undefined;
}

/** Header names in the case the code wrote them, which a `Headers` object would lowercase. */
function headersOf(init: RequestInit | undefined): Record<string, string> {
  const raw = init?.headers;
  if (!raw) return {};
  if (raw instanceof Headers || Array.isArray(raw)) return Object.fromEntries(new Headers(raw));
  return Object.fromEntries(Object.entries(raw).map(([name, value]) => [name, String(value)]));
}

/** A success body in the shape the request's path expects. */
function answer(path: string): Response {
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
  if (path.endsWith('/responses')) {
    return json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }] });
  }
  if (path.endsWith('/messages')) {
    return json({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' });
  }
  return json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] });
}

function record(sent: Sent[], respond: (s: Sent) => Response = (s) => answer(s.url.pathname)): void {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const s: Sent = {
      url: new URL(String(input)),
      method: init?.method ?? 'GET',
      headers: headersOf(init),
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined,
    };
    sent.push(s);
    return respond(s);
  }) as typeof fetch;
}

/** Where the key went: header name with its value template, or query parameter. */
function keyPlaces(s: Sent, key: string): string[] {
  const places: string[] = [];
  for (const [name, value] of Object.entries(s.headers)) {
    if (value.includes(key)) places.push(`header ${name}: ${value.split(key).join('<key>')}`);
  }
  for (const [name, value] of s.url.searchParams) {
    if (value.includes(key)) places.push(`query ${name}`);
  }
  if (s.body && JSON.stringify(s.body).includes(key)) places.push('body');
  return places;
}

/** Scalar body fields, kept with their values; prompts and the model are shown elsewhere. */
function scalars(body: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(body).sort(([a], [b]) => a.localeCompare(b))) {
    if (['model', 'system', 'instructions'].includes(name)) continue;
    if (value === null || typeof value !== 'object') out[name] = value;
  }
  return out;
}

interface Shape {
  transport: string;
  method: string;
  path: string;
  query: Record<string, string>;
  auth: string[];
  headers: string[];
  bodyKeys: string[];
  bodyValues: Record<string, unknown>;
  model: unknown;
  placeholders?: string[];
}

async function shapeOf(id: PresetId): Promise<Shape> {
  const placeholders: string[] = [];
  const connection: Connection = { ...connectionFromPreset(id), apiKey: KEY };
  if (!connection.baseUrl) {
    connection.baseUrl = PLACEHOLDER_BASE;
    placeholders.push('baseUrl');
  }
  if (!connection.model) {
    connection.model = PLACEHOLDER_MODEL;
    placeholders.push('model');
  }
  const sent: Sent[] = [];
  record(sent);
  await runCompletion([connection], { systemPrompt: 'SYSTEM', userText: 'USER' });
  if (sent.length !== 1) throw new Error(`${id}: expected one request, saw ${sent.length}`);
  const s = sent[0]!;
  const base = new URL(connection.baseUrl).pathname.replace(/\/+$/, '');
  const auth = keyPlaces(s, KEY);
  const query: Record<string, string> = {};
  for (const [name, value] of s.url.searchParams) query[name] = value.includes(KEY) ? '<key>' : value;
  const headers = Object.keys(s.headers)
    .filter((name) => !s.headers[name]!.includes(KEY))
    // Its value is a random per-session id; the name is what the endpoint checks.
    .sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
  const body = s.body ?? {};
  return {
    // The one the request used: OpenCode Go picks it per model.
    transport: effectiveTransport(connection),
    method: s.method,
    // Relative to the base URL, so the table reads the same for every host.
    path: s.url.pathname.startsWith(base) ? s.url.pathname.slice(base.length) : s.url.pathname,
    query,
    auth,
    headers,
    bodyKeys: Object.keys(body).sort(),
    bodyValues: scalars(body),
    model: body['model'],
    ...(placeholders.length ? { placeholders } : {}),
  };
}

console.log('\nwire shape per preset:');
const shapes: Record<string, Shape> = {};
for (const preset of PRESETS) {
  if (!NETWORK.has(preset.transport)) continue;
  shapes[preset.id] = await shapeOf(preset.id);
}

if (process.env['WIRE_UPDATE']) {
  writeFileSync(TABLE, `${JSON.stringify(shapes, null, 2)}\n`);
  console.log(`  wrote ${Object.keys(shapes).length} rows to tools/wire-shapes.json — read the diff before committing it`);
} else {
  let expected: Record<string, Shape> = {};
  try {
    expected = JSON.parse(readFileSync(TABLE, 'utf8')) as Record<string, Shape>;
  } catch (error) {
    check('tools/wire-shapes.json is readable', false, String(error));
  }
  const ids = [...new Set([...Object.keys(expected), ...Object.keys(shapes)])];
  for (const id of ids) {
    const want = expected[id];
    const got = shapes[id];
    if (!want || !got) {
      check(id, false, want ? 'in the table but no longer a network preset' : 'new network preset missing from the table');
      continue;
    }
    const diffs: string[] = [];
    for (const field of new Set([...Object.keys(want), ...Object.keys(got)]) as Set<keyof Shape>) {
      const a = JSON.stringify(want[field]);
      const b = JSON.stringify(got[field]);
      if (a !== b) diffs.push(`\n        ${field}: table ${a ?? '(absent)'}\n        ${' '.repeat(field.length)}  now   ${b ?? '(absent)'}`);
    }
    check(`${id} ${got.method} ${got.path}`, diffs.length === 0, diffs.join(''));
  }
}

// Properties that hold whatever the table says, so regenerating it cannot bless them away.
console.log('\nwire invariants:');
{
  const without = (s: Shape, header: string) => !s.headers.some((h) => h.toLowerCase() === header) && !s.auth.some((a) => a.toLowerCase().startsWith(`header ${header}`));
  for (const id of ['ollama', 'lmstudio', 'vllm'] as const) {
    check(`${id} (no key needed) sends no Authorization even when a key is stored`, without(shapes[id]!, 'authorization') && shapes[id]!.auth.length === 0, JSON.stringify(shapes[id]!.auth));
  }
  check('OpenAI default model sends max_completion_tokens, not max_tokens', shapes['openai']!.bodyKeys.includes('max_completion_tokens') && !shapes['openai']!.bodyKeys.includes('max_tokens'), shapes['openai']!.bodyKeys.join(','));
  check('OpenRouter sends X-Title', shapes['openrouter']!.headers.includes('X-Title'), shapes['openrouter']!.headers.join(','));
  check('Anthropic sends the key as x-api-key, and anthropic-version', shapes['anthropic']!.auth.join() === 'header x-api-key: <key>' && shapes['anthropic']!.headers.includes('anthropic-version'), JSON.stringify(shapes['anthropic']));
  check('OpenCode Go sends its session header', shapes['opencode-go']!.headers.includes('x-opencode-session'), shapes['opencode-go']!.headers.join(','));
  for (const [id, s] of Object.entries(shapes)) {
    if (s.auth.length > 1 || s.auth.some((a) => a === 'body')) check(`${id} puts the key in one place, never the body`, false, s.auth.join('; '));
    if (s.bodyValues['stream'] !== undefined && s.bodyValues['stream'] !== false) check(`${id} never streams`, false, String(s.bodyValues['stream']));
  }
  check('every network preset was exercised', Object.keys(shapes).length === PRESETS.filter((p) => NETWORK.has(p.transport)).length);
}

// Gap 5: a key belongs to the endpoint it was typed for. In a chain, a refused
// primary, a retired model's catalogue lookup and its retry must each carry
// their own connection's key and never the other one.
console.log('\nkey isolation across a fallback chain:');
{
  const KEY_A = 'sk-key-of-host-a-AAAA';
  const KEY_B = 'sk-ant-key-of-host-b-BBBB';
  const keyFor: Record<string, string> = { 'openrouter.ai': KEY_A, 'api.anthropic.com': KEY_B, 'one.test': KEY_A, 'two.test': KEY_B };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const verify = (label: string, sent: Sent[], expectHosts: string[]) => {
    const hosts = sent.map((s) => `${s.method} ${s.url.host}${s.url.pathname}`);
    check(`${label}: requests made`, JSON.stringify(sent.map((s) => s.url.host)) === JSON.stringify(expectHosts), hosts.join(' → '));
    for (const s of sent) {
      const own = keyFor[s.url.host]!;
      const other = own === KEY_A ? KEY_B : KEY_A;
      const wire = JSON.stringify([s.url.toString(), s.headers, s.body]);
      check(
        `${label}: ${s.method} ${s.url.host}${s.url.pathname} carries its own key only`,
        keyPlaces(s, own).length === 1 && !wire.includes(other),
        keyPlaces(s, own).join('; ') || 'own key absent',
      );
    }
  };

  // Different hosts, auth styles and keys; the primary answers 401.
  const a: Connection = { ...connectionFromPreset('custom'), id: 'a', baseUrl: 'https://one.test/v1', apiKey: KEY_A, model: 'm' };
  const b: Connection = { ...connectionFromPreset('anthropic'), id: 'b', baseUrl: 'https://two.test/v1', apiKey: KEY_B };
  let sent: Sent[] = [];
  record(sent, (s) => (s.url.host === 'one.test' ? json({ error: { message: 'Incorrect API key' } }, 401) : answer(s.url.pathname)));
  const fell = await runCompletion([a, b], { systemPrompt: 's', userText: 'u' }).then((r) => r.connection.id, String);
  check('401 on the primary falls back to the backup', fell === 'b', fell);
  verify('401 primary', sent, ['one.test', 'two.test']);

  // The same with the backup refusing too: nothing leaks either way round.
  sent = [];
  record(sent, () => json({ error: { message: 'Unauthorized' } }, 401));
  await runCompletion([b, a], { systemPrompt: 's', userText: 'u' }).catch(() => undefined);
  verify('401 both ways', sent, ['two.test', 'one.test']);

  // A retired model: OpenRouter's 400 for it, catalogue lookup, retry on the default — on the primary's host
  // with the primary's key; then the backup with its own when the retry fails too.
  const DEFAULT = getPreset('openrouter').defaultModel;
  const retired: Connection = { ...connectionFromPreset('openrouter'), id: 'r', apiKey: KEY_A, model: 'gone/model' };
  const backup: Connection = { ...connectionFromPreset('anthropic'), id: 'k', apiKey: KEY_B };
  const retiring = (retryAnswers: boolean) => (s: Sent): Response => {
    if (s.url.host === 'api.anthropic.com') return answer(s.url.pathname);
    if (s.url.pathname.endsWith('/models')) return json({ data: [{ id: DEFAULT }] });
    if (s.body?.['model'] === DEFAULT && retryAnswers) return answer(s.url.pathname);
    return s.body?.['model'] === DEFAULT ? json({ error: { message: 'Unauthorized' } }, 401) : json({ error: { message: 'gone/model is not a valid model ID', code: 400 } }, 400);
  };
  sent = [];
  record(sent, retiring(true));
  const moved = await runCompletion([retired, backup], { systemPrompt: 's', userText: 'u' }).then((r) => r.movedModel?.to ?? r.connection.id, String);
  check('a retired model moves to the default on its own connection', moved === DEFAULT, moved);
  verify('retired model, retry answers', sent, ['openrouter.ai', 'openrouter.ai', 'openrouter.ai']);

  sent = [];
  record(sent, retiring(false));
  const after = await runCompletion([retired, backup], { systemPrompt: 's', userText: 'u' }).then((r) => r.connection.id, String);
  check('a failed retry falls back to the backup', after === 'k', after);
  verify('retired model, retry refused', sent, ['openrouter.ai', 'openrouter.ai', 'openrouter.ai', 'api.anthropic.com']);
}

if (failures) {
  console.log(`\n${failures} wire check(s) FAILED`);
  process.exit(1);
}
console.log('\nWire checks passed.');
