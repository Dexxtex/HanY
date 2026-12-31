// Il 403 di Cloudflare non si insiste: dopo il primo rifiuto quell'uscita viene
// saltata, cosi' i ripieghi dei provider non rinnovano il blocco. Il cooldown e'
// per host E uscita: se il proxy viene bloccato, il diretto deve restare
// utilizzabile (e viceversa).
// File separato: il cooldown e' per processo.
// Il pacing e' una costante: i test lo spengono col setter.
(await import('../../dist/providers/core/net-policy.js')).setMinHostIntervalMs(0);
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { fetchResource } from '../../dist/providers/core/fetch-resource.js';
import { createCaches } from '../../dist/providers/core/cache.js';

test('dopo un 403 l\'uscita va in cooldown, le altre restano libere', async () => {
  let hits = 0;
  const server = http.createServer((_req, res) => {
    hits += 1;
    res.writeHead(403).end('forbidden');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/search?key=demo`;
  const caches = createCaches();

  try {
    // Prima uscita: rifiutata una volta, poi saltata senza rete.
    await assert.rejects(() => fetchResource(url, caches, { exitLabel: 'DEMO_PROXY' }), /HTTP 403/);
    await assert.rejects(() => fetchResource(url, caches, { exitLabel: 'DEMO_PROXY' }), /cooldown/);
    assert.equal(hits, 1);
    // Uscita diversa (il diretto): il blocco del proxy non la spegne.
    await assert.rejects(() => fetchResource(url, caches), /HTTP 403/);
    assert.equal(hits, 2);
  } finally {
    server.close();
  }
});
