import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const catalogDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hany-alta-catalog-'));
fs.writeFileSync(
  path.join(catalogDir, 'catalogs.json'),
  JSON.stringify({
    version: 1,
    generatedAt: new Date().toISOString(),
    sites: {
      altadefinizione: [
        { id: 45821, name: 'The Fix', slug: 'the-fix', type: 'movie', year: 2026, imdbId: 'tt9601292', score: 5.8 },
        { id: 27174, name: 'FROM', slug: 'from', type: 'tv', year: 2022, imdbId: 'tt9813792', score: 7.7 },
      ],
    },
  })
);
const initialCatalogDir = process.env.CATALOG_DIR;
process.env.CATALOG_DIR = catalogDir;
process.env.CATALOG_URL = '';

const calls = [];
const EMBED = `<script>window.masterPlaylist = { params: { 'token': 'al', 'expires': '1', 'asn': '' }, url: 'https://vixsrc.to/playlist/9' }</script>`;
globalThis.fetch = async (input) => {
  const url = typeof input === 'string' ? input : String(input?.url || input);
  calls.push(url);
  if (url.includes('api.themoviedb.org/3/find/tt9601292')) {
    return new Response(JSON.stringify({ movie_results: [{ id: 1228834, title: 'The Fix', release_date: '2026-01-01' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (url.includes('api.themoviedb.org/3/tv/124364?')) {
    return new Response(JSON.stringify({ name: 'FROM', first_air_date: '2022-02-20' }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (url.includes('vixsrc.to/api/movie/tt9601292')) return new Response(JSON.stringify({ src: '/embed/9?token=x' }), { status: 200, headers: { 'content-type': 'application/json' } });
  if (url.includes('vixsrc.to/api/tv/tt9813792/2/3')) return new Response(JSON.stringify({ src: '/embed/9?token=x' }), { status: 200, headers: { 'content-type': 'application/json' } });
  if (url.includes('vixsrc.to/embed/9')) return new Response(EMBED, { status: 200, headers: { 'content-type': 'text/html' } });
  throw new Error(`fetch inatteso: ${url}`);
};

const { AltaDefinizioneProvider } = await import('../../dist/providers/altadefinizione.js');
const { __resetCatalogForTests } = await import('../../dist/catalog/matcher.js');

after(() => {
  process.env.CATALOG_DIR = initialCatalogDir;
  __resetCatalogForTests();
  fs.rmSync(catalogDir, { recursive: true, force: true });
});

const CONFIG = { enabled: true, proxyUrl: '', proxyPassword: '', tmdbApiKey: 'k', tvdbApiKey: '', tvdbPin: '' };

test('catalogo Alta: match titolo+anno -> imdbId, nessuna chiamata all\'API archive', async () => {
  __resetCatalogForTests();
  calls.length = 0;
  const provider = new AltaDefinizioneProvider();
  const movie = await provider.handleRequest(
    { id: 'tt9601292', provider: 'imdb', providerId: 'tt9601292', season: null, episode: null, isMovie: true },
    CONFIG
  );
  assert.equal(movie.streams.length, 1);
  assert.equal(movie.streams[0].title, 'The Fix ITA');
  assert.equal(calls.some((u) => u.includes('/api/v1/web/archive')), false);

  const series = await provider.handleRequest(
    { id: 'tmdb:124364:2:3', provider: 'tmdb', providerId: '124364', season: 2, episode: 3, isMovie: false },
    CONFIG
  );
  assert.equal(series.streams.length, 1);
  assert.equal(series.streams[0].title, 'FROM ITA');
  assert.equal(calls.some((u) => u.includes('/api/v1/web/archive')), false);
});
