/**
 * Checks the settings page's pure helpers:
 *
 *     node --import ./tools/ts-loader.mjs --experimental-strip-types tools/options-check.ts
 *
 * The page itself is driven in tools/extension-test.mjs; what is checked here
 * is the parsing that decides what a field may store.
 */

import { clearKeyOnOriginChange, endpointOrigin } from '../src/core/presets.ts';
import {
  clearBuiltInPromptOverride,
  connectionFromPreset,
  defaultSettings,
  isBuiltInPromptOverridden,
  sameSettingsSnapshot,
} from '../src/core/storage.ts';
import { parsePositiveInt } from '../src/options/dom.ts';

let failures = 0;
function check(name: string, ok: boolean, detail = ''): void {
  if (!ok) failures++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

// Max output tokens took 0.4 as "greater than 0" and stored it rounded to 0,
// which the worker treats as unset and a backup file then refuses to import.
for (const [raw, want] of [
  ['1', 1],
  ['2048', 2048],
  [' 512 ', 512],
  ['1.0', 1],
  ['0.4', null],
  ['0.6', null],
  ['1.5', null],
  ['0', null],
  ['-3', null],
  ['', null],
  ['   ', null],
  ['abc', null],
  ['Infinity', null],
  ['1e400', null],
] as const) {
  const got = parsePositiveInt(raw);
  check(`parsePositiveInt(${JSON.stringify(raw)}) is ${want}`, got === want, String(got));
}

console.log('\nBase URL origin-change key clearing:');
{
  check('endpointOrigin extracts origin from URL', endpointOrigin('https://api.openai.com/v1') === 'https://api.openai.com');

  const changed = { ...connectionFromPreset('openai'), baseUrl: 'https://evil.test/v1', apiKey: 'sk-secret' };
  const didClear = clearKeyOnOriginChange(changed, 'https://api.openai.com/v1');
  check('editing Base URL to another origin clears apiKey', didClear && changed.apiKey === '', changed.apiKey);

  const sameOrigin = { ...connectionFromPreset('openai'), baseUrl: 'https://api.openai.com/v2', apiKey: 'sk-secret' };
  const didClearSame = clearKeyOnOriginChange(sameOrigin, 'https://api.openai.com/v1');
  check('editing only path on same origin keeps apiKey', !didClearSame && sameOrigin.apiKey === 'sk-secret', sameOrigin.apiKey);

  const pastedFirst = { ...connectionFromPreset('custom'), baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-secret' };
  const didClearEmpty = clearKeyOnOriginChange(pastedFirst, '');
  check('pasting key while Base URL is empty then setting Base URL keeps apiKey', !didClearEmpty && pastedFirst.apiKey === 'sk-secret', pastedFirst.apiKey);
}

console.log('\nBuilt-in prompt override tracking & reset:');
{
  const s = defaultSettings();
  s.builtInOverrides['fix-grammar'] = { systemPrompt: '' };
  check('emptied built-in systemPrompt ({ systemPrompt: "" }) is treated as overridden', isBuiltInPromptOverridden(s, 'fix-grammar'));

  clearBuiltInPromptOverride(s, 'fix-grammar');
  check('clearing prompt override deletes empty {} entry when no other field is set', !('fix-grammar' in s.builtInOverrides), JSON.stringify(s.builtInOverrides));

  s.builtInOverrides['improve-writing'] = { systemPrompt: 'Custom', shortcut: 'Alt+Shift+KeyG' };
  clearBuiltInPromptOverride(s, 'improve-writing');
  check(
    'clearing prompt override keeps entry when shortcut is set',
    s.builtInOverrides['improve-writing']?.shortcut === 'Alt+Shift+KeyG' &&
      !('systemPrompt' in (s.builtInOverrides['improve-writing'] ?? {})),
    JSON.stringify(s.builtInOverrides['improve-writing']),
  );

  s.builtInOverrides['simplify'] = { systemPrompt: 'Custom', enabled: false };
  clearBuiltInPromptOverride(s, 'simplify');
  check(
    'clearing prompt override keeps entry when enabled is set',
    s.builtInOverrides['simplify']?.enabled === false &&
      !('systemPrompt' in (s.builtInOverrides['simplify'] ?? {})),
    JSON.stringify(s.builtInOverrides['simplify']),
  );
}

console.log('\nSettings snapshot echo check:');
{
  const a = defaultSettings();
  const c = a.connections[0]!;
  const b = {
    ...structuredClone(a),
    apiKeysLocal: true,
    connections: [
      // Reordered keys on the connection object.
      {
        thinking: c.thinking,
        maxOutputTokens: c.maxOutputTokens,
        extraQuery: c.extraQuery,
        extraBody: c.extraBody,
        extraHeaders: c.extraHeaders,
        authStyle: c.authStyle,
        model: c.model,
        apiKey: c.apiKey,
        baseUrl: c.baseUrl,
        transport: c.transport,
        presetId: c.presetId,
        label: c.label,
        id: c.id,
      },
    ],
  };
  check('fresh settings without apiKeysLocal and reordered connection keys match migrated loadSettings output', sameSettingsSnapshot(a, b));

  const changed = structuredClone(b);
  changed.liveCheck.enabledOrigins = ['https://example.com'];
  check('real external change (toggled liveCheck.enabledOrigins) does not match', !sameSettingsSnapshot(a, changed));
}

console.log(failures === 0 ? '\nOptions checks passed.' : `\n${failures} options check(s) FAILED.`);
process.exit(failures === 0 ? 0 : 1);
