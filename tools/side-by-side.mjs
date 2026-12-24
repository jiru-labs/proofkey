/**
 * Runs npm scripts that do not depend on each other at the same time:
 *
 *     node tools/side-by-side.mjs test:render test:ext test:life
 *
 * Each one's output is printed whole when it ends, so two are never mixed, and
 * a failure's last lines are repeated at the end. Exits 1 if any failed, after
 * all have finished: the second failure of a run is worth knowing too.
 */

import { spawn } from 'node:child_process';

const scripts = process.argv.slice(2);
if (scripts.length === 0) {
  console.error('Name the npm scripts to run.');
  process.exit(2);
}

const results = await Promise.all(scripts.map((script) => new Promise((resolve) => {
  const started = Date.now();
  const child = spawn('npm', ['run', '--silent', script], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  child.on('error', (error) => resolve({ script, code: 1, seconds: 0, output: error.message }));
  child.on('close', (code, signal) => {
    const seconds = Math.round((Date.now() - started) / 1000);
    console.log(`\n######## ${script}\n${output}`);
    resolve({ script, code: signal ? 1 : code, seconds, output });
  });
})));

console.log('');
for (const { script, code, seconds, output } of results) {
  console.log(`${code === 0 ? 'ok    ' : 'FAILED'}  ${script} (${seconds} s)`);
  if (code === 0) continue;
  const failed = output.split('\n').filter((line) => line.startsWith('  FAIL'));
  for (const line of failed.length > 0 ? failed : output.trimEnd().split('\n').slice(-5)) console.log(`        ${line.trim()}`);
}
process.exit(results.every((result) => result.code === 0) ? 0 : 1);
