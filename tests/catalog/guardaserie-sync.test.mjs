import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const { parseGuardaserieSitemapIndex, parseGuardaserieSeriesSitemap, mergeGuardaserieIntoCatalog, runGuardaserieSync } = await import(
  '../../scripts/sync/sync-guardaserie.mjs'
);
const { lookupById, __resetCatalogForTests } = await import('../../dist/catalog/matcher.js');

const SITEMAP_INDEX = `<?xml version="1.0"?><sitemapindex>
  <sitemap><loc>https://guardaseriex.fun/sitemap/pages.xml</loc></sitemap>
  <sitemap><loc>https://guardaseriex.fun/sitemap/serie-1.xml</loc></sitemap>
  <sitemap><loc>https://guardaseriex.fun/sitemap/serie-2.xml</loc></sitemap>
  <sitemap><loc>https://guardaseriex.fun/sitemap/stagioni-1.xml</loc></sitemap>
</sitemapindex>`;

const SERIE_1 = `<urlset>
  <url><loc>https://guardaseriex.fun/serie-tv/1396-breaking-bad-streaming</loc><lastmod>2026-12-05</lastmod><priority>0.7</priority></url>
  <url><loc>https://guardaseriex.fun/serie-tv/82596-emily-in-paris-streaming</loc><lastmod>2026-12-06</lastmod></url>
</urlset>`;
const SERIE_2 = `<urlset>
  <url><loc>https://guardaseriex.fun/serie-tv/250670-maxton-hall-streaming</loc><lastmod>2026-11-30</lastmod></url>
  <url><loc>https://guardaseriex.fun/serie-tv/non-un-id-streaming</loc></url>
</urlset>`;

let requests = 0;
let localIndex = SITEMAP_INDEX;
const server = http.createServer((req, res) => {
  requests += 1;
  if (req.url === '/sitemap.xml') return res.writeHead(200, { 'content-type': 'application/xml' }).end(localIndex);
  if (req.url === '/sitemap/serie-1.xml') return res.writeHead(200).end(SERIE_1);
  if (req.url === '/sitemap/serie-2.xml') return res.writeHead(200).end(SERIE_2);
  res.writeHead(404).end();
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}`;
localIndex = SITEMAP_INDEX.replaceAll('https://guardaseriex.fun', baseUrl);

let dir;
let catalogFile;
const initialCatalogDir = process.env.CATALOG_DIR;

beforeEach(() => {
  requests = 0;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hany-gs-sync-'));
  catalogFile = path.join(dir, 'catalogs.json');
  process.env.CATALOG_DIR = dir;
  __resetCatalogForTests();
});

after(() => {
  server.close();
  process.env.CATALOG_DIR = initialCatalogDir;
  __resetCatalogForTests();
});

const quiet = () => {};
const run = (options = {}) =>
  runGuardaserieSync({ baseUrl, intervalMs: 0, catalogFile, minSeries: 1, log: quiet, ...options });

test('parse sitemap: solo i serie-*.xml; voci con id TMDB, slug e lastmod', () => {
  assert.deepEqual(parseGuardaserieSitemapIndex(SITEMAP_INDEX), [
    'https://guardaseriex.fun/sitemap/serie-1.xml',
    'https://guardaseriex.fun/sitemap/serie-2.xml',
  ]);
  assert.deepEqual(parseGuardaserieSeriesSitemap(SERIE_1), [
    { id: 1396, name: 'breaking bad', slug: 'breaking-bad', type: 'tv', lastMod: '2026-12-05' },
    { id: 82596, name: 'emily in paris', slug: 'emily-in-paris', type: 'tv', lastMod: '2026-12-06' },
  ]);
  assert.equal(parseGuardaserieSeriesSitemap(SERIE_2).length, 1, 'URL senza id numerico scartata');
});

test('mergeGuardaserieIntoCatalog conserva gli altri siti e la revisione', () => {
  const existing = {
    version: 1,
    generatedAt: '2026-01-01T00:00:00.000Z',
    originRevision: 'rev-sc',
    sites: { streamingcommunity: [{ id: 1, name: 'X', slug: 'x', type: 'movie' }] },
  };
  const merged = mergeGuardaserieIntoCatalog(existing, [{ id: 1396, name: 'breaking bad', slug: 'breaking-bad', type: 'tv' }], '2026-12-31T00:00:00.000Z');
  assert.equal(merged.originRevision, 'rev-sc');
  assert.equal(merged.sites.streamingcommunity.length, 1);
  assert.equal(merged.sites.guardaserie[0].id, 1396);
  assert.equal(merged.generatedAt, '2026-12-31T00:00:00.000Z');
});

test('sync completo: 3 richieste (indice + 2 sitemap), fusione e lookup per id', async () => {
  fs.writeFileSync(
    catalogFile,
    JSON.stringify({
      version: 1,
      generatedAt: '2026-01-01T00:00:00.000Z',
      originRevision: 'rev-sc',
      sites: { streamingcommunity: [{ id: 66766, name: 'Bad Day', slug: 'bad-day', type: 'movie' }] },
    })
  );
  const result = await run();
  assert.equal(result.changed, true);
  assert.equal(result.entries, 3);
  assert.equal(result.requests, 3);

  const file = JSON.parse(fs.readFileSync(catalogFile, 'utf8'));
  assert.equal(file.sites.streamingcommunity.length, 1, 'StreamingCommunity resta');
  assert.equal(file.originRevision, 'rev-sc');
  assert.deepEqual(file.sites.guardaserie.map((e) => e.id), [1396, 82596, 250670]);

  __resetCatalogForTests();
  assert.equal(lookupById('guardaserie', '1396')?.slug, 'breaking-bad');
  assert.equal(lookupById('guardaserie', 82596)?.name, 'emily in paris');
  assert.equal(lookupById('guardaserie', '999999'), null);
  assert.equal(lookupById('streamingcommunity', '1396'), null);
});

test('secondo sync con stesse sitemap: nessuna riscrittura', async () => {
  await run();
  const mtime = fs.statSync(catalogFile).mtimeMs;
  requests = 0;
  const second = await run();
  assert.equal(second.changed, false);
  assert.equal(second.requests, 3);
  assert.equal(fs.statSync(catalogFile).mtimeMs, mtime);
});

test('catalogo troncato sotto il minimo: errore e file intatto', async () => {
  await run();
  const before = fs.readFileSync(catalogFile, 'utf8');
  await assert.rejects(() => run({ minSeries: 100 }), /incompleto/);
  assert.equal(fs.readFileSync(catalogFile, 'utf8'), before);
});
