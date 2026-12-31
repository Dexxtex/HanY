import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const { collectProviderStreams } = await import('../../dist/stream.js');

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', '..', 'dist');
const addonSource = fs.readFileSync(path.join(dist, 'addon.js'), 'utf8');
const streamSource = fs.readFileSync(path.join(dist, 'stream.js'), 'utf8');

const stream = (name) => ({ name, url: `https://example.test/${name}` });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Il fan-out aspetta tutti: un provider lento non è un optional. Se qualcuno
// rimette un budget di risposta, il provider lento sparisce dalla lista.
test('collectProviderStreams aspetta anche il provider lento', async () => {
  const started = Date.now();
  const result = await collectProviderStreams([
    Promise.resolve([stream('veloce-1')]),
    sleep(80).then(() => [stream('lento')]),
    Promise.resolve([stream('veloce-2')]),
  ]);
  const elapsed = Date.now() - started;

  assert.deepEqual(result.map((s) => s.name).sort(), ['lento', 'veloce-1', 'veloce-2']);
  assert.ok(elapsed >= 70, `deve aspettare il lento (${elapsed} ms)`);
});

test('un provider che restituisce niente non toglie gli altri', async () => {
  const result = await collectProviderStreams([
    Promise.resolve([]),
    Promise.resolve([stream('a')]),
    Promise.resolve([]),
  ]);
  assert.deepEqual(result.map((s) => s.name), ['a']);
});

test('una risposta malformata non fa cadere il fan-out', async () => {
  const result = await collectProviderStreams([
    Promise.resolve(null),
    Promise.resolve([stream('a')]),
  ]);
  assert.deepEqual(result.map((s) => s.name), ['a']);
});

test('il fan-out delega l’attesa a stream.ts e non ha un budget di risposta', () => {
  assert.match(addonSource, /collectProviderStreams\(providerPromises\)/);
  assert.match(streamSource, /await Promise\.all\(runs\)/);

  // Il timeout per singolo provider resta dentro runProvider: nessun race
  // deve avvolgere l'attesa di tutti i provider.
  for (const [name, source] of [['addon.js', addonSource], ['stream.js', streamSource]]) {
    const racing = source
      .split('\n')
      .filter((line) => /Promise\.race/.test(line) && /providerPromises|runs/.test(line));
    assert.deepEqual(racing, [], `nessun Promise.race sul fan-out (${name})`);
  }

  assert.ok(
    !/STREAM_RESPONSE_BUDGET/.test(addonSource + streamSource),
    'un budget di risposta sulla lista non deve esistere'
  );
});
