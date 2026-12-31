import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';

// Il catalogo si legge da CATALOG_DIR: fixture scritta PRIMA dell'import.
const catalogDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hany-sc-catalog-'));
fs.writeFileSync(
  path.join(catalogDir, 'catalogs.json'),
  JSON.stringify({
    version: 1,
    generatedAt: new Date().toISOString(),
    originRevision: 'rev-test',
    sites: {
      streamingcommunity: [
        { id: 66766, name: 'Bad Day', slug: 'bad-day', type: 'movie', lastAirDate: '2026-01-01', score: 7 },
        { id: 2270, name: 'Emily in Paris', slug: 'emily-in-paris', type: 'tv', lastAirDate: '2025-12-18', seasons: 4, score: 7.5 },
        { id: 777, name: 'Vecchio Film', slug: 'vecchio-film', type: 'movie', lastAirDate: '1980-01-01', score: 6 },
      ],
    },
  })
);
const initialCatalogDir = process.env.CATALOG_DIR;
process.env.CATALOG_DIR = catalogDir;

let responder = () => null;
const calls = [];
globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === 'string' ? input : String(input?.url || input);
  calls.push(url);
  const reply = responder(url, init);
  if (!reply) throw new Error(`fetch inatteso: ${url}`);
  const body = typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body ?? {});
  return new Response(body, {
    status: reply.status ?? 200,
    headers: { 'content-type': reply.ct || 'application/json' },
  });
};

const { StreamingCommunityProvider } = await import('../../dist/providers/streamingcommunity.js');
const { __resetCatalogForTests, reloadCatalog } = await import('../../dist/catalog/matcher.js');

const CONFIG = {
  enabled: true,
  proxyUrl: '',
  proxyPassword: '',
  tmdbApiKey: 'tmdb-test',
  tvdbApiKey: '',
  tvdbPin: '',
};
const provider = new StreamingCommunityProvider();
const EMBED = `<script>window.masterPlaylist = { params: { 'token': 'tok', 'expires': '999', 'asn': '' }, url: 'https://vixsrc.to/playlist/77' }</script>`;

beforeEach(() => {
  calls.length = 0;
  responder = () => null;
});
after(() => {
  process.env.CATALOG_DIR = initialCatalogDir;
  __resetCatalogForTests();
  fs.rmSync(catalogDir, { recursive: true, force: true });
});

function vixsrcMovie(id, embedId) {
  return (url) => {
    if (url.includes(`vixsrc.to/api/movie/${id}`)) return { body: { src: `/embed/${embedId}?token=x` } };
    if (url.includes(`vixsrc.to/embed/${embedId}`)) return { body: EMBED, ct: 'text/html' };
    return null;
  };
}

test('catalogo: film IMDb salta ricerca e scheda SC e chiama vixsrc con l\'id IMDb', async () => {
  __resetCatalogForTests();
  responder = (url) => {
    if (url.includes('api.themoviedb.org/3/find/tt37593192')) {
      return { body: { movie_results: [{ id: 1515392, title: 'Bad Day', release_date: '2026-01-01' }] } };
    }
    return vixsrcMovie('tt37593192', '803747')(url);
  };

  const result = await provider.handleRequest(
    { id: 'tt37593192', provider: 'imdb', providerId: 'tt37593192', season: null, episode: null, isMovie: true },
    CONFIG
  );
  assert.equal(result.streams.length, 1);
  assert.equal(result.streams[0].title, 'Bad Day ITA');
  assert.match(result.streams[0].url, /vixsrc\.to\/playlist\/77\?token=tok&expires=999&asn=/);
  assert.equal(calls.some((u) => u.includes('/api/catalog')), false, 'la ricerca/scheda del sito non va chiamata');
});

test('catalogo: serie TMDB usa l\'id TMDB; stagione oltre seasons_count non chiama nulla', async () => {
  __resetCatalogForTests();
  responder = (url) => {
    if (url.includes('api.themoviedb.org/3/tv/82596')) {
      return { body: { name: 'Emily in Paris', original_name: 'Emily in Paris', first_air_date: '2020-10-02' } };
    }
    if (url.includes('vixsrc.to/api/tv/82596/2/3')) return { body: { src: '/embed/991?token=x' } };
    if (url.includes('vixsrc.to/embed/991')) return { body: EMBED, ct: 'text/html' };
    return null;
  };

  const ok = await provider.handleRequest(
    { id: 'tmdb:82596:2:3', provider: 'tmdb', providerId: '82596', season: 2, episode: 3, isMovie: false },
    CONFIG
  );
  assert.equal(ok.streams.length, 1);
  assert.equal(ok.streams[0].title, 'Emily in Paris ITA');
  assert.equal(calls.some((u) => u.includes('/api/catalog')), false);

  calls.length = 0;
  const tooHigh = await provider.handleRequest(
    { id: 'tmdb:82596:9:1', provider: 'tmdb', providerId: '82596', season: 9, episode: 1, isMovie: false },
    CONFIG
  );
  assert.deepEqual(tooHigh.streams, []);
  assert.equal(calls.some((u) => u.includes('vixsrc.to')), false);
});

test('anno del film diverso dal catalogo: ricade sulla ricerca live', async () => {
  __resetCatalogForTests();
  responder = (url) => {
    if (url.includes('api.themoviedb.org/3/find/tt9990001')) {
      return { body: { movie_results: [{ id: 555, title: 'Vecchio Film', release_date: '2024-03-01' }] } };
    }
    if (url.includes('/api/catalog?mode=search') && url.includes('Vecchio%20Film')) {
      return { body: { titles: [{ id: 777, name: 'Vecchio Film', slug: 'vecchio-film', type: 'movie', last_air_date: '2024-03-01' }] } };
    }
    if (url.includes('/api/catalog?mode=title&title=777-vecchio-film')) {
      return { body: { title: { id: 777, name: 'Vecchio Film', slug: 'vecchio-film', type: 'movie', tmdb_id: 555, seasons: [] } } };
    }
    if (url.includes('vixsrc.to/api/movie/555')) return { body: { src: '/embed/555?token=x' } };
    if (url.includes('vixsrc.to/embed/555')) return { body: EMBED, ct: 'text/html' };
    return null;
  };

  const result = await provider.handleRequest(
    { id: 'tt9990001', provider: 'imdb', providerId: 'tt9990001', season: null, episode: null, isMovie: true },
    CONFIG
  );
  assert.equal(result.streams.length, 1);
  assert.equal(calls.some((u) => u.includes('/api/catalog?mode=search')), true, 'catalogo scartato per anno: serve la ricerca');
});
