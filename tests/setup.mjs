import os from 'node:os';
import path from 'node:path';

// Setup dei test: il pacing mette un intervallo fra due richieste allo stesso
// host (in produzione serve), e qui renderebbe la suite lentissima. Il pacing
// e' una costante: i test lo spengono col setter.
(await import('../dist/providers/core/net-policy.js')).setMinHostIntervalMs(0);

// Catalogo offline: cartella vuota per default, così i test non leggono il
// `data/catalogs.json` locale. I test del catalogo puntano CATALOG_DIR a una fixture.
process.env.CATALOG_DIR = process.env.CATALOG_DIR || path.join(os.tmpdir(), 'hany-test-catalog-vuoto');
process.env.CATALOG_URL = '';

// Nessun test deve poter raggiungere siti veri. I file che hanno bisogno di
// un fetch finto lo installano loro prima dell'import (fetch-resource cattura
// `globalThis.fetch` al load); questo è il default per chi se ne dimentica.
// Un server locale di test resta permesso.
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : String(input?.url || input);
  let host = '';
  try {
    host = new URL(url).hostname;
  } catch {
    /* non è una URL: la blocca il throw sotto */
  }
  if (host === '127.0.0.1' || host === 'localhost' || host === '::1') {
    return realFetch(input, init);
  }
  throw new Error(`rete vietata nei test: ${url}`);
};
