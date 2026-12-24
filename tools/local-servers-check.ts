/**
 * Checks how ProofKey finds a model server on this computer:
 *
 *     node --import ./tools/ts-loader.mjs --experimental-strip-types tools/local-servers-check.ts
 *
 * Each case is a real server on a loopback port, not a stubbed promise, because
 * the distinctions that matter live in the network stack: a closed port rejects,
 * a server that never answers times out, and a default Ollama answers 403 to an
 * extension origin it was not told to allow — which must read as "running, and
 * refusing", not as "no Ollama".
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  describeProbe,
  findLocalServers,
  isLoopbackUrl,
  localServerOrigins,
  LOCAL_SERVERS,
  probeLocalServer,
  settleDelayMs,
  type LocalServer,
  writingModel,
} from '../src/core/localServers.ts';
import { getPreset } from '../src/core/presets.ts';
import type { Connection } from '../src/core/types.ts';

let failures = 0;
function check(name: string, ok: boolean, detail = ''): void {
  if (!ok) failures++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

type Handler = Parameters<typeof createServer>[1];
async function serve(handler: Handler): Promise<{ server: Server; port: number }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: (server.address() as AddressInfo).port };
}
const at = (port: number, presetId: LocalServer['presetId'] = 'lmstudio', label = 'Test server'): LocalServer => ({
  presetId,
  label,
  baseUrl: `http://127.0.0.1:${port}/v1`,
});

console.log('probing:');

{
  const { server, port } = await serve((req, res) => {
    check('asks for the model list', req.url === '/v1/models', req.url);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ data: [{ id: 'qwen3-4b-instruct-2507' }, { id: 'gemma-3-4b' }, { id: 7 }] }));
  });
  const probe = await probeLocalServer(at(port));
  check('a running server with models is found', probe.status === 'found');
  check(
    'only string ids are kept',
    probe.status === 'found' && probe.models.join(',') === 'qwen3-4b-instruct-2507,gemma-3-4b',
    probe.status === 'found' ? probe.models.join(',') : probe.status,
  );
  check('and described with its count', describeProbe(probe) === 'Test server: running, with 2 models.', describeProbe(probe) ?? '');
  server.close();
}

{
  const { server, port } = await serve((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ data: [] }));
  });
  const probe = await probeLocalServer(at(port));
  check('a server with nothing loaded is found, with no models', probe.status === 'found' && probe.models.length === 0);
  check('and told to load one', /no model is loaded/.test(describeProbe(probe) ?? ''), describeProbe(probe) ?? '');
  server.close();
}

{
  const { server, port } = await serve((_req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end('<html><body>Vite dev server</body></html>');
  });
  const probe = await probeLocalServer(at(port));
  check('an HTML 200 dev server is not mistaken for a model server', probe.status === 'absent', probe.status);
  server.close();
}

{
  const { server, port } = await serve((_req, res) => {
    res.statusCode = 403;
    res.end();
  });
  const probe = await probeLocalServer(at(port, 'ollama', 'Ollama (local)'));
  check('Ollama answering 403 is running, not absent', probe.status === 'refused' && probe.httpStatus === 403);
  check(
    'and the fix is named',
    describeProbe(probe)?.includes('OLLAMA_ORIGINS="chrome-extension://*"') ?? false,
    describeProbe(probe) ?? '',
  );
  server.close();
}

{
  const { server, port } = await serve((_req, res) => {
    res.statusCode = 500;
    res.end();
  });
  const probe = await probeLocalServer(at(port));
  check('another error status is reported as is', describeProbe(probe) === 'Test server: running, but it answered HTTP 500.', describeProbe(probe) ?? '');
  server.close();
}

{
  const { server, port } = await serve(() => undefined);
  const started = Date.now();
  const probe = await probeLocalServer(at(port), fetch, 300);
  const took = Date.now() - started;
  check('a server that never answers counts as absent', probe.status === 'absent');
  check('and costs no more than the timeout', took < 1500, `${took} ms`);
  check('absent is not described', describeProbe(probe) === null);
  server.closeAllConnections();
  server.close();
}

{
  const { server, port } = await serve(() => undefined);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const probe = await probeLocalServer(at(port));
  check('a closed port counts as absent', probe.status === 'absent');
}

console.log('\nthe defaults:');

check(
  'LM Studio, Ollama and llama.cpp, on their own default ports',
  LOCAL_SERVERS.map((s) => new URL(s.baseUrl).port).join(',') === '1234,11434,8080',
  LOCAL_SERVERS.map((s) => s.baseUrl).join(' '),
);
check(
  'LM Studio and Ollama match their presets, label and address',
  LOCAL_SERVERS.filter((s) => s.presetId !== 'vllm').every(
    (s) => getPreset(s.presetId).label === s.label && getPreset(s.presetId).baseUrl === s.baseUrl,
  ),
);
check(
  'every default is a loopback address',
  LOCAL_SERVERS.every((s) => ['127.0.0.1', 'localhost'].includes(new URL(s.baseUrl).hostname)),
);
check(
  'the permission asked for is exactly those origins',
  localServerOrigins().join(' ') === 'http://127.0.0.1:1234/* http://localhost:11434/* http://127.0.0.1:8080/*',
  localServerOrigins().join(' '),
);

{
  const seen: string[] = [];
  const stub = (async (url: string) => {
    seen.push(url);
    throw new TypeError('Failed to fetch');
  }) as unknown as typeof fetch;
  const probes = await findLocalServers(stub);
  check('one request per server, to its model list, and no other', seen.length === 3 && seen.every((u) => u.endsWith('/v1/models')), seen.join(' '));
  check('nothing running means nothing found', probes.every((p) => p.status === 'absent'));
}

// The settle wait is shortened only where a request costs no money: a model on
// this very machine. Every other address is another machine, or a paid API.
for (const url of ['http://localhost:11434/v1', 'http://127.0.0.1:1234/v1', 'http://127.0.0.1:8080/v1', 'http://[::1]:8080/v1']) {
  check(`loopback: ${url}`, isLoopbackUrl(url));
}
for (const url of ['http://192.168.1.5:11434/v1', 'https://api.openai.com/v1', 'http://omarchy:11434/v1', 'http://localhost.example.com/v1', 'not a url', '']) {
  check(`not loopback: ${url || '(empty)'}`, !isLoopbackUrl(url));
}
{
  const conn = (over: Partial<Connection>): Connection => ({
    id: 'c', label: 'c', presetId: 'ollama', transport: 'chat_completions', baseUrl: 'http://localhost:11434/v1',
    apiKey: '', model: 'm', authStyle: 'none', ...over,
  } as Connection);
  check('settle: local chat_completions adds no wait after the pause', settleDelayMs(1000, conn({})) === 0);
  check('settle: cloud waits 3x', settleDelayMs(1000, conn({ presetId: 'openai', baseUrl: 'https://api.openai.com/v1' })) === 3000);
  check('settle: LAN machine waits 3x', settleDelayMs(1000, conn({ baseUrl: 'http://192.168.1.5:11434/v1' })) === 3000);
  check('settle: in-browser waits 3x', settleDelayMs(1000, conn({ transport: 'in_browser', baseUrl: '' })) === 3000);
  check('settle: built-in waits 3x', settleDelayMs(1000, conn({ transport: 'chrome_builtin', baseUrl: '' })) === 3000);
  check('settle: no connection waits 3x', settleDelayMs(1000, undefined) === 3000);
  check('settle: scales with the debounce', settleDelayMs(400, conn({})) === 0 && settleDelayMs(400, undefined) === 1200);
}

console.log('\nwhich of its models to use');
{
  // What LM Studio and Ollama list: everything on disk, embedding models too.
  const lmStudio = ['text-embedding-nomic-embed-text-v1.5', 'qwen3-4b-instruct-2507'];
  check('a model that writes, not the embedding model listed first', writingModel(lmStudio, '') === 'qwen3-4b-instruct-2507', String(writingModel(lmStudio, '')));
  check('the model already chosen, while the server has it', writingModel(['a', 'gemma4:e4b'], 'gemma4:e4b') === 'gemma4:e4b');
  check('an embedding model saved by an earlier search is replaced', writingModel(['nomic-embed-text:latest', 'gemma4:e4b'], 'nomic-embed-text:latest') === 'gemma4:e4b');
  check('a model saved without its :latest tag is kept', writingModel(['a', 'gemma4:latest'], 'gemma4') === 'gemma4');
  const embedders = ['nomic-embed-text:latest', 'mxbai-embed-large', 'all-minilm:l6-v2', 'bge-m3:latest', 'intfloat/e5-large', 'bge-reranker-v2'];
  check('none, on a server with embedding models only', writingModel(embedders, '') === undefined, String(writingModel(embedders, '')));
  const writers = ['gemma4:e4b', 'llama3.2:3b', 'ggml-org/Qwen3-4B-GGUF:Q4_K_M', 'mistral-nemo', 'phi4-mini', 'gemma3e5b'];
  check('and no chat model is taken for one', writers.every((id) => writingModel([id], '') === id), writers.filter((id) => writingModel([id], '') !== id).join());
  const only = describeProbe({ server: LOCAL_SERVERS[1]!, status: 'found', models: embedders });
  check('the settings page says why such a server is no use yet', /embedding/.test(only ?? ''), String(only));
}

if (failures > 0) {
  console.error(`\n${failures} local-server check(s) failed.`);
  process.exit(1);
}
console.log('\nLocal-server checks passed.');
