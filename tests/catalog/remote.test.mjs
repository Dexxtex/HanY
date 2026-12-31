import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const { refreshCatalogFromUrl } = await import('../../dist/catalog/remote.js');
const { lookupTitle, __resetCatalogForTests } = await import('../../dist/catalog/matcher.js');

const catalog = {
  version: 1,
  generatedAt: new Date().toISOString(),
  originRevision: 'rev-http',
  sites: {
    streamingcommunity: [
      { id: 7, name: 'Film di Prova', slug: 'film-di-prova', type: 'movie', lastAirDate: '2024-05-01' },
    ],
  },
};

let payload = catalog;
let etag = '"etag-1"';
let etagSeq = 0;
let requests = 0;
let statusOverride = 0;

const server = http.createServer((req, res) => {
  requests += 1;
  if (statusOverride) {
    res.writeHead(statusOverride).end('errore');
    return;
  }
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304).end();
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json', etag });
  res.end(JSON.stringify(payload));
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
let dir;
const initialDir = process.env.CATALOG_DIR;

beforeEach(() => {
  __resetCatalogForTests();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hany-catalog-remote-'));
  process.env.CATALOG_DIR = dir;
  process.env.CATALOG_URL = `${base}/catalogs.json`;
  payload = catalog;
  // ETag nuovo a ogni test: il modulo ricorda l'ultimo ETag visto in memoria.
  etagSeq += 1;
  etag = `"etag-${etagSeq}"`;
  requests = 0;
  statusOverride = 0;
});

after(() => {
  server.close();
  process.env.CATALOG_DIR = initialDir;
  process.env.CATALOG_URL = '';
  __resetCatalogForTests();
});

test('refreshCatalogFromUrl scarica, scrive su disco e carica in memoria; il secondo giro usa l\'ETag', async () => {
  assert.equal(await refreshCatalogFromUrl(), true);
  assert.equal(requests, 1);
  assert.equal(fs.existsSync(path.join(dir, 'catalogs.json')), true);
  assert.equal(lookupTitle('streamingcommunity', { name: 'Film di Prova', year: '2024' }, 'movie')?.id, 7);

  assert.equal(await refreshCatalogFromUrl(), false, '304: niente riscrittura');
  assert.equal(requests, 2);
  assert.equal(lookupTitle('streamingcommunity', { name: 'Film di Prova' }, 'movie')?.id, 7);
});

test('risposta non valida o errore HTTP: false e catalogo invariato', async () => {
  assert.equal(await refreshCatalogFromUrl(), true);
  payload = { nonUnCatalogo: true };
  etag = `"etag-${etagSeq}-invalido"`;
  assert.equal(await refreshCatalogFromUrl(), false);
  assert.equal(lookupTitle('streamingcommunity', { name: 'Film di Prova' }, 'movie')?.id, 7);

  statusOverride = 500;
  assert.equal(await refreshCatalogFromUrl(), false);
});

test('senza CATALOG_URL il refresh non fa richieste', async () => {
  process.env.CATALOG_URL = '';
  const before = requests;
  assert.equal(await refreshCatalogFromUrl(), false);
  assert.equal(requests, before);
});
