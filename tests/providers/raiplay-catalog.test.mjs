import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const catalogDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hany-raiplay-catalog-'));
fs.writeFileSync(
  path.join(catalogDir, 'catalogs.json'),
  JSON.stringify({
    version: 1,
    generatedAt: new Date().toISOString(),
    sites: {
      raiplay: [
        {
          id: '/programmi/filmprova.json',
          name: 'Film di Prova',
          slug: 'programmi/filmprova',
          type: 'movie',
          year: 2024,
          pageUrl: 'https://www.raiplay.it/programmi/filmprova.json',
        },
        {
          id: '/programmi/chediociaiuti.json',
          name: 'Che Dio ci aiuti',
          slug: 'programmi/chediociaiuti',
          type: 'tv',
          pageUrl: 'https://www.raiplay.it/programmi/chediociaiuti.json',
        },
      ],
    },
  })
);
const initialCatalogDir = process.env.CATALOG_DIR;
process.env.CATALOG_DIR = catalogDir;
process.env.CATALOG_URL = '';

const calls = [];
globalThis.fetch = async (input) => {
  const url = typeof input === 'string' ? input : String(input?.url || input);
  calls.push(url);
  if (url.includes('api.themoviedb.org/3/movie/12345?')) {
    return new Response(
      JSON.stringify({ id: 12345, title: 'Film di Prova', release_date: '2024-01-01' }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  }
  if (url.includes('api.themoviedb.org/3/tv/999?')) {
    return new Response(
      JSON.stringify({ name: 'Che Dio ci aiuti', first_air_date: '2011-12-07' }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  }
  if (url.endsWith('/programmi/filmprova.json')) {
    return new Response(
      JSON.stringify({ program_info: { name: 'Film di Prova', year: '2024' }, first_item_path: '/video/filmprova.json' }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  }
  if (url.endsWith('/video/filmprova.json')) {
    return new Response(
      JSON.stringify({
        name: 'Film di Prova',
        video_url: 'https://mediapolisvod.rai.it/relinker/relinkerServlet.htm?cont=CatalogoFilm123&output=62',
        duration: '01:40:00',
        forma: 'Integrale',
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  }
  if (url.endsWith('/programmi/chediociaiuti.json')) {
    return new Response(
      JSON.stringify({
        program_info: { name: 'Che Dio ci aiuti', year: '2011' },
        blocks: [
          {
            name: 'Episodi',
            type: 'RaiPlay Multimedia Block',
            sets: [{ id: 's1', name: 'Stagione 1', path_id: '/programmi/chediociaiuti/s1.json' }],
          },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  }
  if (url.endsWith('/programmi/chediociaiuti/s1.json')) {
    return new Response(
      JSON.stringify({
        cards: [
          {
            name: 'Che Dio ci aiuti S1E1 - Fantasmi',
            episode: '1',
            season: '1',
            episode_title: 'Fantasmi',
            forma: 'Integrale',
            duration: '00:56:03',
            video_url: 'https://mediapolisvod.rai.it/relinker/relinkerServlet.htm?cont=CatalogoSerie123&output=62',
          },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  }
  throw new Error(`fetch inatteso: ${url}`);
};

const { RaiPlayProvider } = await import('../../dist/providers/raiplay.js');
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

test('catalogo RaiPlay: film usa il JSON in catalogo senza msearch', async () => {
  __resetCatalogForTests();
  calls.length = 0;
  const provider = new RaiPlayProvider();
  const result = await provider.handleRequest(
    { id: 'tmdb:12345', provider: 'tmdb', providerId: '12345', season: null, episode: null, isMovie: true },
    CONFIG
  );
  assert.equal(result.streams.length, 1);
  assert.equal(result.streams[0].title, 'Film di Prova ITA');
  const streamUrl = new URL(result.streams[0].url);
  assert.equal(streamUrl.searchParams.get('host'), 'raiplay');
  assert.equal(
    streamUrl.searchParams.get('d'),
    'https://mediapolisvod.rai.it/relinker/relinkerServlet.htm?cont=CatalogoFilm123&output=62'
  );
  assert.equal(calls.some((u) => u.includes('/msearch')), false);
});

test('catalogo RaiPlay: serie usa il programma in catalogo e salta msearch', async () => {
  __resetCatalogForTests();
  calls.length = 0;
  const provider = new RaiPlayProvider();
  const result = await provider.handleRequest(
    { id: 'tmdb:999:1:1', provider: 'tmdb', providerId: '999', season: 1, episode: 1, isMovie: false },
    CONFIG
  );
  assert.equal(result.streams.length, 1);
  assert.equal(result.streams[0].title, 'Che Dio ci aiuti ITA');
  const streamUrl = new URL(result.streams[0].url);
  assert.equal(
    streamUrl.searchParams.get('d'),
    'https://mediapolisvod.rai.it/relinker/relinkerServlet.htm?cont=CatalogoSerie123&output=62'
  );
  assert.equal(calls.some((u) => u.includes('/msearch')), false);
  assert.equal(calls.some((u) => u.includes('/programmi/chediociaiuti/s1.json')), true);
});
