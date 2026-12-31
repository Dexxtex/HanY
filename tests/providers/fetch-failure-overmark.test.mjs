// AC3d: over-marking reale. Una sotto-fetch tollerata (prima watch page 404)
// fallisce mentre il provider restituisce stream validi -> failed = true.
// File separato: lo stub di fetch-failure-flag è "sempre in errore" e una
// fixture per URL lo renderebbe dipendente dall'ordine.
// Igiene proxy obbligatoria: con PROXY impostata la catena usa undiciFetch e il
// test uscirebbe dall'offline.
// Il pacing e' una costante: i test lo spengono col setter.
(await import('../../dist/providers/core/net-policy.js')).setMinHostIntervalMs(0);
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

const proxyEnv = ['PROXY', 'PROXY_DEMO'];
const savedProxy = Object.fromEntries(proxyEnv.map((key) => [key, process.env[key]]));
for (const key of proxyEnv) delete process.env[key];

const originalFetch = globalThis.fetch;
let watchHits = 0;
globalThis.fetch = async (input) => {
  const url = typeof input === 'string' ? input : input.url;
  const { pathname } = new URL(url);
  const html = (body) => new Response(body, { status: 200, headers: { 'content-type': 'text/html' } });
  if (pathname === '/show/demo-show') {
    return html('<html><body><h1>Demo Show</h1><a href="/episode/demo-show/ep-1">Demo Show Episodio 1</a></body></html>');
  }
  if (pathname === '/episode/demo-show/ep-1') {
    return html('<html><body><a href="/watch?file=abc123">Guarda</a></body></html>');
  }
  if (pathname === '/watch') {
    watchHits += 1;
    // La prima watch page è la sotto-fetch tollerata (catch nel provider).
    if (watchHits === 1) return new Response('not found', { status: 404, statusText: 'Not Found' });
    return html('<html><body><source src="https://cdn.example/video.mp4"></body></html>');
  }
  return new Response('not found', { status: 404, statusText: 'Not Found' });
};

const { providerRequestStore, fetchResource } = await import('../../dist/providers/core/fetch-resource.js');
const { createCaches } = await import('../../dist/providers/core/cache.js');

after(() => {
  globalThis.fetch = originalFetch;
  for (const key of proxyEnv) {
    if (savedProxy[key] === undefined) delete process.env[key];
    else process.env[key] = savedProxy[key];
  }
});

test('una sotto-fetch 404 tollerata marca lo store anche se il provider restituisce stream', async () => {
  const provider = {
    descriptor: {
      id: 'demo',
      label: 'Demo Source',
      envEnabled: 'DEMO_ENABLED',
      configKey: 'demoEnabled',
      domainsKey: 'demo',
    },
    async handleRequest() {
      const caches = createCaches();
      await fetchResource('http://demo.test/show/demo-show', caches, { timeoutMs: 3000 });
      await fetchResource('http://demo.test/episode/demo-show/ep-1', caches, { timeoutMs: 3000 });
      let page = await fetchResource('http://demo.test/watch?file=abc123', caches, { timeoutMs: 3000 }).catch(() => '');
      if (!page) {
        // La sotto-fetch fallita è tollerata: si riprova una volta.
        page = await fetchResource('http://demo.test/watch?file=abc123', caches, { timeoutMs: 3000 }).catch(() => '');
      }
      const streams = /video\.mp4/.test(page)
        ? [{ title: 'Demo', url: 'https://cdn.example/video.mp4', behaviorHints: {} }]
        : [];
      return { streams };
    },
  };
  const store = { failed: false };

  const result = await providerRequestStore.run(store, () => provider.handleRequest({}, {
    enabled: true,
    proxyUrl: '',
    proxyPassword: '',
    tmdbApiKey: '',
    tvdbApiKey: '',
    tvdbPin: '',
  }));

  assert.ok(result.streams.length >= 1, 'lo stream diretto deve esserci');
  assert.equal(result.streams[0].url, 'https://cdn.example/video.mp4');
  assert.equal(store.failed, true, 'la sotto-fetch fallita deve marcare');
  assert.equal(watchHits, 2, 'entrambe le watch page devono essere tentate');
});
