import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';

// Cache attiva (è ciò che questi test verificano) e env pulito: le costanti si
// leggono al load del modulo.
delete process.env.PROVIDER_CACHE_DISABLE;
for (const key of [
  'DEMO_ENABLED',
  'ZETA_ENABLED',
  'ALPHA_ENABLED',
  'EASYPROXY_URL',
  'EASYPROXY_PASSWORD',
  'TMDB_API_KEY',
  'TVDB_API_KEY',
  'TVDB_PIN',
  'PROXY',
]) {
  delete process.env[key];
}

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

function makeProvider(id, label, envEnabled, configKey, handleRequest) {
  return {
    descriptor: { id, label, envEnabled, configKey, domainsKey: id },
    handleRequest,
  };
}

async function withProviders(providers, fn) {
  const original = PROVIDERS.slice();
  PROVIDERS.length = 0;
  PROVIDERS.push(...providers);
  try {
    const builder = createBuilder();
    return await fn(builder.getInterface());
  } finally {
    PROVIDERS.length = 0;
    PROVIDERS.push(...original);
  }
}

const getStreams = (iface, type, id, config = {}) =>
  iface.get('stream', type, id, {}, config);

test('il provider riceve la ProviderRequest giusta per film e serie', async () => {
  const calls = [];
  const provider = makeProvider('demo', 'Demo Source', 'DEMO_ENABLED', 'demoEnabled', async (req, config) => {
    calls.push({ req, config });
    return { streams: [{ title: `Demo ${req.isMovie ? 'Film' : 'Episodio'} 1080p`, url: `https://example.test/${req.id}.m3u8` }] };
  });

  await withProviders([provider], async (iface) => {
    const movie = await getStreams(iface, 'movie', 'tt1000001');
    assert.equal(movie.streams.length, 1);

    const episode = await getStreams(iface, 'series', 'tt1000002:1:2');
    assert.equal(episode.streams.length, 1);

    assert.equal(calls.length, 2);

    assert.deepEqual(calls[0].req, {
      id: 'tt1000001',
      provider: 'imdb',
      providerId: 'tt1000001',
      season: null,
      episode: null,
      isMovie: true,
    });
    assert.deepEqual(calls[0].config, {
      enabled: true,
      proxyUrl: '',
      proxyPassword: '',
      tmdbApiKey: '',
      tvdbApiKey: '',
      tvdbPin: '',
    });

    assert.deepEqual(calls[1].req, {
      id: 'tt1000002:1:2',
      provider: 'imdb',
      providerId: 'tt1000002',
      season: 1,
      episode: 2,
      isMovie: false,
    });
  });
});

test('gli stream del provider sono unificati: riga 🎞️, lingua e name del provider', async () => {
  const provider = makeProvider('demo', 'Demo Source', 'DEMO_ENABLED', 'demoEnabled', async () => ({
    streams: [
      { title: 'Demo 1080p ITA', url: 'https://example.test/unified.m3u8' },
      { title: 'Demo 720p', url: 'https://example.test/unified-sub.m3u8' },
    ],
  }));

  await withProviders([provider], async (iface) => {
    const { streams } = await getStreams(iface, 'movie', 'tt1000003');
    assert.equal(streams.length, 2);

    for (const stream of streams) {
      assert.equal(stream.name, 'Demo Source');
      assert.match(stream.title, /^🎞️ /);
    }
    const unified = streams.find((s) => s.url.endsWith('unified.m3u8'));
    assert.equal(unified.title.split('\n')[0], '🎞️ Demo 1080p');
    assert.ok(unified.title.includes('🎧 ITA'));
    assert.equal(unified.behaviorHints.bingeGroup, 'demosource-std-ita');

    const sub = streams.find((s) => s.url.endsWith('unified-sub.m3u8'));
    assert.ok(sub.title.includes('🎧 SUB'));
    assert.equal(sub.behaviorHints.bingeGroup, 'demosource-std-sub');
  });
});

test('la seconda richiesta dello stesso id è un cache hit: il provider non è richiamato', async () => {
  const calls = [];
  const provider = makeProvider('demo', 'Demo Source', 'DEMO_ENABLED', 'demoEnabled', async (req) => {
    calls.push(req.id);
    return { streams: [{ title: 'Demo 1080p', url: 'https://example.test/cache.m3u8' }] };
  });

  await withProviders([provider], async (iface) => {
    const first = await getStreams(iface, 'movie', 'tt1000004');
    const second = await getStreams(iface, 'movie', 'tt1000004');

    assert.equal(calls.length, 1, 'il provider deve essere chiamato una sola volta');
    assert.equal(first.streams.length, 1);
    assert.deepEqual(second.streams, first.streams);
  });
});

test('una lista vuota entra in cache negativa: il provider non è richiamato di nuovo', async () => {
  const calls = [];
  const provider = makeProvider('demo', 'Demo Source', 'DEMO_ENABLED', 'demoEnabled', async (req) => {
    calls.push(req.id);
    return { streams: [] };
  });

  await withProviders([provider], async (iface) => {
    const first = await getStreams(iface, 'movie', 'tt1000005');
    const second = await getStreams(iface, 'movie', 'tt1000005');

    assert.deepEqual(first, { streams: [] });
    assert.deepEqual(second, { streams: [] });
    assert.equal(calls.length, 1);
  });
});

test('un provider che lancia dà lista vuota e il risultato non entra in cache', async () => {
  let attempt = 0;
  const provider = makeProvider('demo', 'Demo Source', 'DEMO_ENABLED', 'demoEnabled', async () => {
    attempt += 1;
    if (attempt === 1) throw new Error('provider rotto');
    return { streams: [{ title: 'Demo 1080p', url: 'https://example.test/retry.m3u8' }] };
  });

  await withProviders([provider], async (iface) => {
    const failed = await getStreams(iface, 'movie', 'tt1000006');
    assert.deepEqual(failed, { streams: [] });
    assert.equal(attempt, 1);

    // Il fallimento non è cachato: la richiesta successiva riprova il provider.
    const retried = await getStreams(iface, 'movie', 'tt1000006');
    assert.equal(attempt, 2, 'il provider deve essere richiamato dopo un fallimento');
    assert.equal(retried.streams.length, 1);
    assert.equal(retried.streams[0].url, 'https://example.test/retry.m3u8');
  });
});

test('due provider: stream di entrambi ordinati per ordine del registro', async () => {
  const zeta = makeProvider('zeta', 'Zeta Source', 'ZETA_ENABLED', 'zetaEnabled', async () => ({
    streams: [{ title: 'Zeta 1080p', url: 'https://example.test/zeta.m3u8' }],
  }));
  const alpha = makeProvider('alpha', 'Alpha Source', 'ALPHA_ENABLED', 'alphaEnabled', async () => ({
    streams: [{ title: 'Alpha 1080p', url: 'https://example.test/alpha.m3u8' }],
  }));

  await withProviders([zeta, alpha], async (iface) => {
    const { streams } = await getStreams(iface, 'movie', 'tt1000007');
    assert.equal(streams.length, 2);
    // A parità di titolo ordinato, vince l'ordine del registro (zeta prima di alpha).
    assert.deepEqual(streams.map((s) => s.name), ['Zeta Source', 'Alpha Source']);
    assert.deepEqual(
      streams.map((s) => s.url).sort(),
      ['https://example.test/alpha.m3u8', 'https://example.test/zeta.m3u8']
    );
  });
});
