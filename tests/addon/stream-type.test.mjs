import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';

// Cache spenta: ogni chiamata arriva al provider, così il conteggio è netto.
process.env.PROVIDER_CACHE_DISABLE = '1';
delete process.env.DEMO_ENABLED;

const { createBuilder } = await import('../../dist/addon.js');
const { PROVIDERS } = await import('../../dist/providers/registry.js');

const originalConsole = {
  log: console.log,
  warn: console.warn,
  error: console.error,
};

beforeEach(() => {
  console.log = () => {};
  console.warn = () => {};
  console.error = () => {};
});

afterEach(() => {
  console.log = originalConsole.log;
  console.warn = originalConsole.warn;
  console.error = originalConsole.error;
});

async function withProvider(handleRequest, fn) {
  const original = PROVIDERS.slice();
  PROVIDERS.length = 0;
  PROVIDERS.push({
    descriptor: {
      id: 'demo',
      label: 'Demo Source',
      envEnabled: 'DEMO_ENABLED',
      configKey: 'demoEnabled',
      domainsKey: 'demo',
    },
    handleRequest,
  });
  try {
    const builder = createBuilder();
    return await fn(builder.getInterface());
  } finally {
    PROVIDERS.length = 0;
    PROVIDERS.push(...original);
  }
}

test('film e serie vengono normalizzati in movie e series', async () => {
  const calls = [];
  const handleRequest = async (req) => {
    calls.push(req);
    return { streams: [{ title: 'Demo 1080p', url: `https://example.test/${req.id}.m3u8` }] };
  };

  await withProvider(handleRequest, async (iface) => {
    const movie = await iface.get('stream', 'film', 'tt2000001', {}, {});
    assert.equal(movie.streams.length, 1);
    assert.equal(calls[0].isMovie, true);

    const episode = await iface.get('stream', 'serie', 'tt2000002:1:2', {}, {});
    assert.equal(episode.streams.length, 1);
    assert.equal(calls[1].season, 1);
    assert.equal(calls[1].episode, 2);
    assert.equal(calls[1].isMovie, false);
    assert.equal(calls.length, 2);
  });
});

test('un type fuori dal manifest dà lista vuota senza chiamare i provider', async () => {
  const calls = [];
  const handleRequest = async (req) => {
    calls.push(req);
    return { streams: [{ title: 'Demo 1080p', url: 'https://example.test/mai.m3u8' }] };
  };

  await withProvider(handleRequest, async (iface) => {
    const result = await iface.get('stream', 'pippo', 'tt2000003', {}, {});
    assert.deepEqual(result, { streams: [] });
    assert.equal(calls.length, 0, 'il type inventato non deve arrivare ai provider');
  });
});

test('un id non parsabile dà lista vuota senza chiamare i provider', async () => {
  const calls = [];
  const handleRequest = async (req) => {
    calls.push(req);
    return { streams: [{ title: 'Demo 1080p', url: 'https://example.test/mai.m3u8' }] };
  };

  await withProvider(handleRequest, async (iface) => {
    for (const id of ['non-un-id', '12345']) {
      const result = await iface.get('stream', 'movie', id, {}, {});
      assert.deepEqual(result, { streams: [] }, `id non parsabile: ${id}`);
    }
    assert.equal(calls.length, 0);
  });
});
