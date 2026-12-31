import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const { compactEntry, mergeEntries, buildCatalogFile, runSync } = await import(
  '../../scripts/sync/sync-catalog.mjs'
);

const raw = (id, name, type = 'movie', extra = {}) => ({
  id,
  name,
  slug: name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
  type,
  last_air_date: `${2020 + id}-05-01`,
  seasons_count: type === 'tv' ? id : 0,
  score: `7.${id}`,
  ...extra,
});

const A = raw(1, 'Alfa');
const B = raw(2, 'Beta');
const C = raw(3, 'Gamma', 'tv');
const D = raw(4, 'Delta');

let revision = 'rev-1';
let createdPages = [[C, B], [A]];
let fullPages = [[A, B], [C]];
let statusOverride = 0;
let requests = 0;

function dataset() {
  return { all: createdPages.flat(), created: createdPages, full: fullPages };
}

function yearOf(entry) {
  return String(entry.last_air_date || '').slice(0, 4);
}

const server = http.createServer((req, res) => {
  requests += 1;
  if (statusOverride) {
    res.writeHead(statusOverride).end('stop');
    return;
  }
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname !== '/api/catalog' || url.searchParams.get('mode') !== 'archive') {
    res.writeHead(404).end();
    return;
  }
  const page = Number(url.searchParams.get('page') || '1');
  const sort = url.searchParams.get('sort');
  const type = url.searchParams.get('type');
  const year = url.searchParams.get('year');
  const score = url.searchParams.get('score');
  const data = dataset();
  let list;
  if (type || year || score) {
    list = data.all.filter((entry) => {
      if (type && entry.type !== type) return false;
      if (year && yearOf(entry) !== year) return false;
      if (score && Math.floor(Number(entry.score)) !== Number(score)) return false;
      return true;
    });
  } else {
    list = (sort === 'created_at' ? data.created : data.full).flat();
  }
  // 2 per pagina su created_at: così il delta attraversa più pagine.
  const pageSize = sort === 'created_at' ? 2 : 60;
  const slice = list.slice((page - 1) * pageSize, page * pageSize);
  const body = {
    titles: slice,
    page,
    totalCount: list.length,
    hasMore: page * pageSize < list.length,
    originRevision: revision,
  };
  res.writeHead(200, { 'content-type': 'application/json', 'x-catalog-origin-revision': revision });
  res.end(JSON.stringify(body));
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}`;

let dir;
beforeEach(() => {
  requests = 0;
  statusOverride = 0;
  revision = 'rev-1';
  createdPages = [[C, B], [A]];
  fullPages = [[A, B], [C]];
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hany-sync-'));
});

after(() => {
  server.close();
});

const quiet = () => {};
const YEARS = ['2024', '2023', '2022', '2021'];
const run = (options = {}) =>
  runSync({ baseUrl, intervalMs: 0, outDir: dir, log: quiet, years: YEARS, ...options });

test('compactEntry tiene solo i campi utili e normalizza i tipi', () => {
  assert.deepEqual(compactEntry(raw(3, 'Gamma', 'tv')), {
    id: 3,
    name: 'Gamma',
    slug: 'gamma',
    type: 'tv',
    lastAirDate: '2023-05-01',
    seasons: 3,
    score: 7.3,
  });
  assert.deepEqual(compactEntry(raw(1, 'Alfa')), {
    id: 1,
    name: 'Alfa',
    slug: 'alfa',
    type: 'movie',
    lastAirDate: '2021-05-01',
    score: 7.1,
  });
  assert.equal(compactEntry({ id: 1 }), null);
});

test('mergeEntries sostituisce per id e ordina', () => {
  const merged = mergeEntries([A, C], [B, { ...A, name: 'Alfa 2' }]);
  assert.deepEqual(merged.map((e) => e.id), [1, 2, 3]);
  assert.equal(merged[0].name, 'Alfa 2');
});

test('buildCatalogFile: versione, revisione e sito', () => {
  const file = buildCatalogFile({ entries: [A], originRevision: 'r1', generatedAt: '2026-01-01T00:00:00.000Z' });
  assert.deepEqual(file, {
    version: 1,
    generatedAt: '2026-01-01T00:00:00.000Z',
    originRevision: 'r1',
    sites: { streamingcommunity: [A] },
  });
});

test('crawl completo senza catalogo precedente', async () => {
  const result = await run({ full: true });
  assert.equal(result.changed, true);
  assert.equal(result.mode, 'full');
  assert.equal(result.entries, 3);
  assert.equal(result.requests, 9, 'pagina 1 created_at per la revisione + 4 bucket per tipo');
  const file = JSON.parse(fs.readFileSync(path.join(dir, 'catalogs.json'), 'utf8'));
  assert.equal(file.version, 1);
  assert.equal(file.originRevision, 'rev-1');
  assert.deepEqual(file.sites.streamingcommunity.map((e) => e.id), [1, 2, 3]);
});

test('revisione invariata: una sola richiesta e nessun file riscritto', async () => {
  const first = await run({ full: true });
  assert.equal(first.changed, true);
  const filePath = path.join(dir, 'catalogs.json');
  const mtime = fs.statSync(filePath).mtimeMs;
  requests = 0;
  const result = await run({ previousFile: filePath });
  assert.equal(result.changed, false);
  assert.equal(result.mode, 'unchanged');
  assert.equal(requests, 1);
  assert.equal(fs.statSync(filePath).mtimeMs, mtime);
});

test('delta: nuove voci da sort=created_at unite a quelle esistenti', async () => {
  await run({ full: true });
  const previousFile = path.join(dir, 'catalogs.json');
  revision = 'rev-2';
  createdPages = [[D, C], [B, A]];
  fullPages = [[A, B], [C, D]];
  requests = 0;
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hany-sync-delta-'));
  const result = await run({ previousFile, outDir });
  assert.equal(result.changed, true);
  assert.equal(result.mode, 'delta');
  assert.equal(result.requests, 2, 'pagina 1 con D nuova, pagina 2 con solo id noti');
  assert.deepEqual(result.entries, 4);
  const file = JSON.parse(fs.readFileSync(path.join(outDir, 'catalogs.json'), 'utf8'));
  assert.equal(file.originRevision, 'rev-2');
  assert.deepEqual(file.sites.streamingcommunity.map((e) => e.id), [1, 2, 3, 4]);
  fs.rmSync(outDir, { recursive: true, force: true });
});

test('revisione cambiata ma nessuna voce nuova: changed=false', async () => {
  await run({ full: true });
  const previousFile = path.join(dir, 'catalogs.json');
  revision = 'rev-3';
  createdPages = [[C, B], [A]];
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hany-sync-same-'));
  const result = await run({ previousFile, outDir });
  assert.equal(result.changed, false);
  assert.equal(fs.existsSync(path.join(outDir, 'catalogs.json')), false);
  fs.rmSync(outDir, { recursive: true, force: true });
});

test('403/429 ferma subito il sync senza scrivere', async () => {
  statusOverride = 429;
  await assert.rejects(() => run({ full: true }), /stop immediato/);
  assert.equal(fs.existsSync(path.join(dir, 'catalogs.json')), false);
});
