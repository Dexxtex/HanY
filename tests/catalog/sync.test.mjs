import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const { compactEntry, mergeEntries, compactMediasetEntry, compactRaiplayEntry, buildCatalogFile, runSync } = await import(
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

const GS_SERIES_1 = `<urlset>
  <url><loc>https://guardaseriex.fun/serie-tv/1396-breaking-bad-streaming</loc><lastmod>2026-12-05</lastmod></url>
  <url><loc>https://guardaseriex.fun/serie-tv/82596-emily-in-paris-streaming</loc><lastmod>2026-12-06</lastmod></url>
</urlset>`;
const GS_SERIES_2 = `<urlset>
  <url><loc>https://guardaseriex.fun/serie-tv/250670-maxton-hall-streaming</loc><lastmod>2026-11-30</lastmod></url>
</urlset>`;
let gsExtra = '';
const ALTA_BASE = [
  { id: 45823, slug: 'smalltown-girl', title: 'Smalltown Girl', year: 2026, kind: 'movie', imdbId: 'tt1111111', rating: '6.1' },
  { id: 28631, slug: 'beast-games', title: 'Beast Games', year: 2024, kind: 'series', imdbId: 'tt2222222', rating: '7.2' },
];
let altaItems = [...ALTA_BASE];
const MEDIASET_SERIES = [
  {
    guid: 'SE000000000001',
    title: 'Serie Uno',
    programType: 'series',
    'mediasetprogram$pageUrl': '//mediasetinfinity.mediaset.it/fiction/serieuno_SE000000000001',
    'mediasetprogram$channelsRights': ['AVOD', 'MediasetPlay_ANY', 'MediasetPlay_AVOD'],
    updated: 1700000000000,
  },
];
const MEDIASET_MOVIES = [
  {
    guid: 'F000000000000001',
    title: 'Film Uno',
    year: 2024,
    programType: 'movie',
    'mediasetprogram$videoPageUrl': '//mediasetinfinity.mediaset.it/movie/film-uno/film-uno_F000000000000001',
    'mediasetprogram$channelsRights': ['MediasetPlay_ANY', 'AVOD'],
  },
  {
    guid: 'F000000000000002',
    title: 'Film Paid',
    year: 2024,
    programType: 'movie',
    'mediasetprogram$videoPageUrl': '//mediasetinfinity.mediaset.it/movie/film-paid/film-paid_F000000000000002',
    'mediasetprogram$channelsRights': ['Infinity_ANY', 'SVOD'],
  },
];
let mediasetSeries = [...MEDIASET_SERIES];
let mediasetMovies = [...MEDIASET_MOVIES];
const RAIPLAY_CARDS = [
  { type: 'RaiPlay Programma Item', title: 'Rai Serie', typology: 'Fiction', year: '2022', path_id: '/programmi/raiserie.json' },
  { type: 'RaiPlay Programma Item', title: 'Rai Film', typology: 'Film', year: '2024', path_id: '/programmi/raifilm.json' },
  { type: 'RaiPlay Raccolta Item', title: 'Raccolta Rai', path_id: '/collezioni/raccolta.json' },
];
let raiplayCards = [...RAIPLAY_CARDS];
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
  const base = `http://${req.headers.host}`;
  if (url.pathname === '/sitemap.xml') {
    res.writeHead(200, { 'content-type': 'application/xml' });
    res.end(`<sitemapindex>
      <sitemap><loc>${base}/sitemap/pages.xml</loc></sitemap>
      <sitemap><loc>${base}/sitemap/serie-1.xml</loc></sitemap>
      <sitemap><loc>${base}/sitemap/serie-2.xml</loc></sitemap>
      <sitemap><loc>${base}/sitemap/stagioni-1.xml</loc></sitemap>
    </sitemapindex>`);
    return;
  }
  if (url.pathname === '/sitemap/serie-1.xml') return res.writeHead(200).end(GS_SERIES_1);
  if (url.pathname === '/sitemap/serie-2.xml') return res.writeHead(200).end(GS_SERIES_2 + gsExtra);
  if (url.pathname === '/api/v1/web/archive') {
    const offset = Number(url.searchParams.get('offset') || '0');
    const limit = Math.min(60, Number(url.searchParams.get('limit') || '60') || 60);
    const body = { ok: true, items: altaItems.slice(offset, offset + limit) };
    if (url.searchParams.get('count') === '1') body.count = altaItems.length;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
    return;
  }
  if (url.pathname === '/programmi' && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<html><script>window.WashiContext = ${JSON.stringify({ fasce: [{ cards: raiplayCards }] })};</script></html>`);
    return;
  }
  if (url.pathname === '/mediaset-prod-all-series-v2' || url.pathname === '/mediaset-prod-all-programs-v2') {
    const list = url.pathname.endsWith('series-v2') ? mediasetSeries : mediasetMovies;
    const [startRaw, endRaw] = String(url.searchParams.get('range') || '1-500').split('-').map(Number);
    const start = Math.max(1, startRaw || 1);
    const end = Math.max(start, endRaw || start + 499);
    const entries = list.slice(start - 1, end);
    const body = { startIndex: start, itemsPerPage: entries.length, entryCount: entries.length, entries };
    if (url.searchParams.get('count') === 'true') body.totalResults = list.length;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
    return;
  }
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
  gsExtra = '';
  altaItems = [...ALTA_BASE];
  mediasetSeries = [...MEDIASET_SERIES];
  mediasetMovies = [...MEDIASET_MOVIES];
  raiplayCards = [...RAIPLAY_CARDS];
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
  runSync({
    baseUrl,
    guardaserieBaseUrl: baseUrl,
    altaBaseUrl: baseUrl,
    mediasetBaseUrl: baseUrl,
    raiplayBaseUrl: baseUrl,
    raiplayPages: ['/programmi'],
    intervalMs: 0,
    outDir: dir,
    log: quiet,
    years: YEARS,
    minGsSeries: 1,
    minAltaEntries: 1,
    minMediasetEntries: 1,
    minRaiplayEntries: 1,
    ...options,
  });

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

test('compactMediasetEntry: normalizza pageUrl, scarta i paid e i tipi non film/serie', () => {
  assert.deepEqual(compactMediasetEntry(MEDIASET_MOVIES[0]), {
    id: 'F000000000000001',
    name: 'Film Uno',
    slug: 'film-uno_F000000000000001',
    type: 'movie',
    pageUrl: 'https://mediasetinfinity.mediaset.it/movie/film-uno/film-uno_F000000000000001',
    year: 2024,
  });
  assert.equal(compactMediasetEntry(MEDIASET_MOVIES[1]), null);
  assert.equal(compactMediasetEntry({ ...MEDIASET_SERIES[0], programType: 'extra' }), null);
  assert.equal(compactMediasetEntry({ ...MEDIASET_MOVIES[0], 'mediasetprogram$videoPageUrl': 'https://evil.example/x_F000000000000001' }), null);
});

test('compactRaiplayEntry: film/serie da path_id, anno, raccolte escluse', () => {
  assert.deepEqual(compactRaiplayEntry(RAIPLAY_CARDS[1]), {
    id: '/programmi/raifilm.json',
    name: 'Rai Film',
    slug: 'programmi/raifilm',
    type: 'movie',
    pageUrl: 'https://www.raiplay.it/programmi/raifilm.json',
    year: 2024,
  });
  assert.equal(compactRaiplayEntry(RAIPLAY_CARDS[2]), null);
  assert.equal(compactRaiplayEntry({ ...RAIPLAY_CARDS[0], path_id: 'https://evil.example/x.json' }), null);
  assert.equal(
    compactRaiplayEntry({ title: 'Rai Film (2024)', tipo: 'Programma', tipologia: 'Film', path_id: '/programmi/raifilm.json' })?.year,
    2024
  );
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
  assert.equal(result.scEntries, 3);
  assert.equal(result.gsEntries, 3);
  assert.equal(result.altaEntries, 2);
  assert.equal(result.mediasetEntries, 2);
  assert.equal(result.raiplayEntries, 2);
  assert.equal(result.entries, 12);
  assert.equal(result.requests, 16, '9 SC + 3 GS + 1 Alta + 2 Mediaset + 1 RaiPlay');
  const file = JSON.parse(fs.readFileSync(path.join(dir, 'catalogs.json'), 'utf8'));
  assert.equal(file.version, 1);
  assert.equal(file.originRevision, 'rev-1');
  assert.deepEqual(file.sites.streamingcommunity.map((e) => e.id), [1, 2, 3]);
  assert.deepEqual(file.sites.guardaserie.map((e) => e.id), [1396, 82596, 250670]);
  assert.equal(file.sites.guardaserie[0].lastMod, '2026-12-05');
  assert.deepEqual(file.sites.altadefinizione, [
    { id: 28631, name: 'Beast Games', slug: 'beast-games', type: 'tv', year: 2024, imdbId: 'tt2222222', score: 7.2 },
    { id: 45823, name: 'Smalltown Girl', slug: 'smalltown-girl', type: 'movie', year: 2026, imdbId: 'tt1111111', score: 6.1 },
  ]);
  assert.deepEqual(file.sites.raiplay, [
    {
      id: '/programmi/raifilm.json',
      name: 'Rai Film',
      slug: 'programmi/raifilm',
      type: 'movie',
      pageUrl: `${baseUrl}/programmi/raifilm.json`,
      year: 2024,
    },
    {
      id: '/programmi/raiserie.json',
      name: 'Rai Serie',
      slug: 'programmi/raiserie',
      type: 'tv',
      pageUrl: `${baseUrl}/programmi/raiserie.json`,
      year: 2022,
    },
  ]);
  assert.deepEqual(file.sites.mediaset, [
    {
      id: 'F000000000000001',
      name: 'Film Uno',
      slug: 'film-uno_F000000000000001',
      type: 'movie',
      pageUrl: 'https://mediasetinfinity.mediaset.it/movie/film-uno/film-uno_F000000000000001',
      year: 2024,
    },
    {
      id: 'SE000000000001',
      name: 'Serie Uno',
      slug: 'serieuno_SE000000000001',
      type: 'tv',
      pageUrl: 'https://mediasetinfinity.mediaset.it/fiction/serieuno_SE000000000001',
    },
  ]);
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
  assert.equal(requests, 8, '1 revisione SC + 3 sitemap GS + 1 controllo Alta + 2 Mediaset + 1 RaiPlay');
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
  assert.equal(result.requests, 9, '2 pagine SC + 3 sitemap GS + 1 controllo Alta + 2 Mediaset + 1 RaiPlay');
  assert.equal(result.entries, 13, '4 SC + 3 GS + 2 Alta + 2 Mediaset + 2 RaiPlay');
  const file = JSON.parse(fs.readFileSync(path.join(outDir, 'catalogs.json'), 'utf8'));
  assert.equal(file.originRevision, 'rev-2');
  assert.deepEqual(file.sites.streamingcommunity.map((e) => e.id), [1, 2, 3, 4]);
  assert.deepEqual(file.sites.guardaserie.map((e) => e.id), [1396, 82596, 250670]);
  assert.deepEqual(file.sites.altadefinizione.map((e) => e.id), [28631, 45823]);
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

test('solo Guardaserie cambia: StreamingCommunity invariato, file riscritto', async () => {
  await run({ full: true });
  const previousFile = path.join(dir, 'catalogs.json');
  gsExtra = '<url><loc>https://guardaseriex.fun/serie-tv/999001-nuova-serie-streaming</loc><lastmod>2026-12-31</lastmod></url>';
  requests = 0;
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hany-sync-gs-'));
  const result = await run({ previousFile, outDir });
  assert.equal(result.mode, 'unchanged', 'StreamingCommunity non si ricrawla');
  assert.equal(result.changed, true);
  assert.equal(result.requests, 8, '1 revisione SC + 3 sitemap GS + 1 controllo Alta + 2 Mediaset + 1 RaiPlay');
  assert.equal(result.gsEntries, 4);
  const file = JSON.parse(fs.readFileSync(path.join(outDir, 'catalogs.json'), 'utf8'));
  assert.deepEqual(file.sites.streamingcommunity.map((e) => e.id), [1, 2, 3]);
  assert.deepEqual(file.sites.guardaserie.map((e) => e.id), [1396, 82596, 250670, 999001]);
  fs.rmSync(outDir, { recursive: true, force: true });
});

test('solo Alta cambia: delta dalla prima pagina, SC e GS invariati', async () => {
  await run({ full: true });
  const previousFile = path.join(dir, 'catalogs.json');
  altaItems = [
    { id: 45824, slug: 'nuovo-film', title: 'Nuovo Film', year: 2026, kind: 'movie', imdbId: 'tt3333333', rating: '7.0' },
    ...ALTA_BASE,
  ];
  requests = 0;
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hany-sync-alta-'));
  const result = await run({ previousFile, outDir });
  assert.equal(result.mode, 'unchanged', 'StreamingCommunity non si ricrawla');
  assert.equal(result.changed, true);
  assert.equal(result.requests, 8, '1 SC + 3 GS + 1 pagina Alta + 2 Mediaset + 1 RaiPlay');
  assert.equal(result.altaEntries, 3);
  const file = JSON.parse(fs.readFileSync(path.join(outDir, 'catalogs.json'), 'utf8'));
  assert.deepEqual(file.sites.streamingcommunity.map((e) => e.id), [1, 2, 3]);
  assert.deepEqual(file.sites.guardaserie.map((e) => e.id), [1396, 82596, 250670]);
  assert.deepEqual(file.sites.altadefinizione.map((e) => e.id), [28631, 45823, 45824]);
  fs.rmSync(outDir, { recursive: true, force: true });
});

test('solo Mediaset cambia: nuovo film nel feed, gli altri restano invariati', async () => {
  await run({ full: true });
  const previousFile = path.join(dir, 'catalogs.json');
  mediasetMovies = [
    ...MEDIASET_MOVIES,
    {
      guid: 'F000000000000003',
      title: 'Film Nuovo',
      year: 2025,
      programType: 'movie',
      'mediasetprogram$videoPageUrl': '//mediasetinfinity.mediaset.it/movie/film-nuovo/film-nuovo_F000000000000003',
      'mediasetprogram$channelsRights': ['AVOD', 'MediasetPlay_ANY'],
    },
  ];
  requests = 0;
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hany-sync-mediaset-'));
  const result = await run({ previousFile, outDir });
  assert.equal(result.mode, 'unchanged', 'StreamingCommunity non si ricrawla');
  assert.equal(result.changed, true);
  assert.equal(result.requests, 8, '1 SC + 3 GS + 1 Alta + 2 Mediaset + 1 RaiPlay');
  assert.equal(result.mediasetEntries, 3);
  const file = JSON.parse(fs.readFileSync(path.join(outDir, 'catalogs.json'), 'utf8'));
  assert.deepEqual(file.sites.streamingcommunity.map((e) => e.id), [1, 2, 3]);
  assert.deepEqual(file.sites.guardaserie.map((e) => e.id), [1396, 82596, 250670]);
  assert.deepEqual(file.sites.altadefinizione.map((e) => e.id), [28631, 45823]);
  assert.deepEqual(file.sites.mediaset.map((e) => e.id), [
    'F000000000000001',
    'F000000000000003',
    'SE000000000001',
  ]);
  fs.rmSync(outDir, { recursive: true, force: true });
});

test('solo RaiPlay cambia: nuovo programma, gli altri restano invariati', async () => {
  await run({ full: true });
  const previousFile = path.join(dir, 'catalogs.json');
  raiplayCards = [
    ...RAIPLAY_CARDS,
    { type: 'RaiPlay Programma Item', title: 'Rai Nuovo', typology: 'Fiction', year: '2025', path_id: '/programmi/rainuovo.json' },
  ];
  requests = 0;
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hany-sync-raiplay-'));
  const result = await run({ previousFile, outDir });
  assert.equal(result.mode, 'unchanged', 'StreamingCommunity non si ricrawla');
  assert.equal(result.changed, true);
  assert.equal(result.requests, 8, '1 SC + 3 GS + 1 Alta + 2 Mediaset + 1 RaiPlay');
  assert.equal(result.raiplayEntries, 3);
  const file = JSON.parse(fs.readFileSync(path.join(outDir, 'catalogs.json'), 'utf8'));
  assert.deepEqual(file.sites.streamingcommunity.map((e) => e.id), [1, 2, 3]);
  assert.deepEqual(file.sites.guardaserie.map((e) => e.id), [1396, 82596, 250670]);
  assert.deepEqual(file.sites.altadefinizione.map((e) => e.id), [28631, 45823]);
  assert.deepEqual(file.sites.mediaset.map((e) => e.id), [
    'F000000000000001',
    'SE000000000001',
  ]);
  assert.deepEqual(file.sites.raiplay.map((e) => e.id), [
    '/programmi/raifilm.json',
    '/programmi/rainuovo.json',
    '/programmi/raiserie.json',
  ]);
  fs.rmSync(outDir, { recursive: true, force: true });
});

test('feed Mediaset sotto il minimo: errore e nessun file scritto', async () => {
  await assert.rejects(() => run({ full: true, minMediasetEntries: 5 }), /catalogo mediaset incompleto/);
  assert.equal(fs.existsSync(path.join(dir, 'catalogs.json')), false);
});

test('skipSites guardaserie: nessuna richiesta GS e blocco precedente mantenuto', async () => {
  await run({ full: true });
  const previousFile = path.join(dir, 'catalogs.json');
  revision = 'rev-2';
  createdPages = [[D, C], [B, A]];
  fullPages = [[A, B], [C, D]];
  requests = 0;
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hany-sync-skip-gs-'));
  const result = await run({ previousFile, outDir, skipSites: ['guardaserie'] });
  assert.equal(result.mode, 'delta');
  assert.equal(result.changed, true);
  assert.equal(result.requests, 6, '2 SC + 0 GS + 1 Alta + 2 Mediaset + 1 RaiPlay');
  assert.equal(result.gsEntries, 3);
  const file = JSON.parse(fs.readFileSync(path.join(outDir, 'catalogs.json'), 'utf8'));
  assert.deepEqual(file.sites.guardaserie.map((e) => e.id), [1396, 82596, 250670]);
  assert.equal(file.sites.streamingcommunity.length, 4);
  fs.rmSync(outDir, { recursive: true, force: true });
});

test('403/429 ferma subito il sync senza scrivere', async () => {
  statusOverride = 429;
  await assert.rejects(() => run({ full: true }), /stop immediato/);
  assert.equal(fs.existsSync(path.join(dir, 'catalogs.json')), false);
});
