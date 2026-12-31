import assert from 'node:assert/strict';
import { test } from 'node:test';

const { createCaches, invalidateCached, setCached } = await import('../../dist/providers/core/cache.js');

// Le chiavi reali portano prefisso (as:metodo:) e suffisso di hop (#exit:) e,
// per i provider con cookie, il suffisso :d=N: una delete sulla chiave nuda non
// trova mai la voce. Il confine dopo il cacheKey esclude le query che lo
// estendono.
test('invalidateCached cancella tutte le forme della chiave e risparmia le sorelle', () => {
  const c = createCaches();
  setCached(c.http, 'json:GET:demo-search:alpha:', { v: 1 }, 1000);
  setCached(c.http, 'json:GET:demo-search:alpha#diretto:', { v: 1 }, 1000);
  setCached(c.http, 'json:GET:demo-search:alpha-beta:', { v: 1 }, 1000);
  const n = invalidateCached(c, 'demo-search:alpha', 'json');
  assert.equal(n, 2);
  assert.equal(c.http.has('json:GET:demo-search:alpha-beta:'), true);
});

test('invalidateCached copre il suffisso cookie e il confine della url', () => {
  const c = createCaches();
  setCached(c.http, 'text:GET:demo-search:https://y/filter?keyword=x:d=1#proxy:', { v: 1 }, 1000);
  setCached(c.http, 'text:GET:demo-search:https://y/filter?keyword=x&year[]=2020:d=1#proxy:', { v: 1 }, 1000);
  const n = invalidateCached(c, 'demo-search:https://y/filter?keyword=x');
  assert.equal(n, 1);
  assert.equal(c.http.has('text:GET:demo-search:https://y/filter?keyword=x&year[]=2020:d=1#proxy:'), true);
});

// Limite accettato (documentato in cache.ts): se la query grezza arriva al
// cacheKey, "alpha" cancella anche la voce di "alpha: beta". Costa una
// richiesta in piu' quando capita (la voce e' rifetchata, mai un risultato
// sbagliato). Se lo si chiude, questo test va aggiornato.
test('limite noto: il cacheKey coi due punti cancella anche la query estesa', () => {
  const c = createCaches();
  setCached(c.http, 'json:GET:demo-search:alpha:', { v: 1 }, 1000);
  setCached(c.http, 'json:GET:demo-search:alpha: beta:', { v: 5 }, 1000);
  const n = invalidateCached(c, 'demo-search:alpha', 'json');
  assert.equal(n, 2);
  assert.equal(c.http.has('json:GET:demo-search:alpha: beta:'), false);
});
