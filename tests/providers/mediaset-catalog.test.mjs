import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const catalogDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hany-mediaset-catalog-'));
fs.writeFileSync(
  path.join(catalogDir, 'catalogs.json'),
  JSON.stringify({
    version: 1,
    generatedAt: new Date().toISOString(),
    sites: {
      mediaset: [
        {
          id: 'F123456789012345',
          name: 'The Fix',
          slug: 'the-fix_F123456789012345',
          type: 'movie',
          year: 2026,
          pageUrl: 'https://mediasetinfinity.mediaset.it/movie/thefix/the-fix_F123456789012345',
        },
        {
          id: 'SE000000008888',
          name: 'FROM',
          slug: 'from_SE000000008888',
          type: 'tv',
          pageUrl: 'https://mediasetinfinity.mediaset.it/serie-tv/from_SE000000008888',
        },
      ],
    },
  })
);
const initialCatalogDir = process.env.CATALOG_DIR;
process.env.CATALOG_DIR = catalogDir;
process.env.CATALOG_URL = '';

const calls = [];
const SEASON_ID = 'http://data.entertainment.tv.theplatform.eu/entertainment/data/TvSeason/888';
globalThis.fetch = async (input) => {
  const url = typeof input === 'string' ? input : String(input?.url || input);
  calls.push(url);
  if (url.includes('api.themoviedb.org/3/find/tt9601292')) {
    return new Response(
      JSON.stringify({ movie_results: [{ id: 1228834, title: 'The Fix', release_date: '2026-01-01' }] }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  }
  if (url.includes('api.themoviedb.org/3/tv/124364?')) {
    return new Response(
      JSON.stringify({ name: 'FROM', first_air_date: '2022-02-20' }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  }
  if (url.includes('/mediaset-prod-all-series-v2?')) {
    assert.equal(new URL(url).searchParams.get('byGuid'), 'SE000000008888');
    return new Response(
      JSON.stringify({
        entries: [
          {
            guid: 'SE000000008888',
            seriesTvSeasons: [{ tvSeasonNumber: 2, id: SEASON_ID }],
          },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  }
  if (url.includes('/mediaset-prod-all-programs-v2?')) {
    assert.equal(new URL(url).searchParams.get('byTvSeasonId'), SEASON_ID);
    return new Response(
      JSON.stringify({
        entries: [
          {
            guid: 'F333333333333333',
            title: 'Ep. 3 - La prova',
            programType: 'episode',
            tvSeasonEpisodeNumber: 3,
            'mediasetprogram$channelsRights': ['MediasetPlay_ANY', 'AVOD'],
            'mediasetprogram$videoPageUrl': '//mediasetinfinity.mediaset.it/video/from/ep-3_F333333333333333',
          },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  }
  throw new Error(`fetch inatteso: ${url}`);
};

const { MediasetProvider } = await import('../../dist/providers/mediaset.js');
const { __resetCatalogForTests } = await import('../../dist/catalog/matcher.js');

after(() => {
  process.env.CATALOG_DIR = initialCatalogDir;
  __resetCatalogForTests();
  fs.rmSync(catalogDir, { recursive: true, force: true });
});

const CONFIG = {
  enabled: true,
  proxyUrl: 'http://easyproxy.local:7860',
  proxyPassword: 'secret',
  tmdbApiKey: 'k',
  tvdbApiKey: '',
  tvdbPin: '',
};

test('catalogo Mediaset: film trovato senza ricerca GraphQL né /info/terms', async () => {
  __resetCatalogForTests();
  calls.length = 0;
  const provider = new MediasetProvider();
  const result = await provider.handleRequest(
    { id: 'tt9601292', provider: 'imdb', providerId: 'tt9601292', season: null, episode: null, isMovie: true },
    CONFIG
  );
  assert.equal(result.streams.length, 1);
  assert.equal(result.streams[0].title, 'The Fix ITA');
  const streamUrl = new URL(result.streams[0].url);
  assert.equal(streamUrl.pathname, '/extractor/video.m3u8');
  assert.equal(
    streamUrl.searchParams.get('d'),
    'https://mediasetinfinity.mediaset.it/movie/thefix/the-fix_F123456789012345'
  );
  assert.equal(calls.some((u) => u.includes('/info/terms')), false);
  assert.equal(calls.some((u) => u.includes('frontier.api-graph')), false);
});

test('catalogo Mediaset: serie usa il guid del catalogo e salta la ricerca GraphQL', async () => {
  __resetCatalogForTests();
  calls.length = 0;
  const provider = new MediasetProvider();
  const result = await provider.handleRequest(
    { id: 'tmdb:124364:2:3', provider: 'tmdb', providerId: '124364', season: 2, episode: 3, isMovie: false },
    CONFIG
  );
  assert.equal(result.streams.length, 1);
  assert.equal(result.streams[0].title, 'FROM ITA');
  const streamUrl = new URL(result.streams[0].url);
  assert.equal(streamUrl.pathname, '/extractor/video.m3u8');
  assert.equal(
    streamUrl.searchParams.get('d'),
    'https://mediasetinfinity.mediaset.it/video/from/ep-3_F333333333333333'
  );
  assert.equal(calls.some((u) => u.includes('/info/terms')), false);
  assert.equal(calls.some((u) => u.includes('frontier.api-graph')), false);
  assert.equal(calls.some((u) => u.includes('/mediaset-prod-all-programs-v2')), true);
});
