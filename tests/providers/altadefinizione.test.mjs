import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

let responder = () => null;
const calls = [];
globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === 'string' ? input : String(input?.url || input);
  calls.push({ url, init });
  const reply = responder(url, init);
  if (!reply) throw new Error(`fetch inatteso: ${url}`);
  const body = typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body ?? {});
  return new Response(body, {
    status: reply.status ?? 200,
    headers: { 'content-type': reply.ct || 'application/json' },
  });
};

const { AltaDefinizioneProvider } = await import('../../dist/providers/altadefinizione.js');

const CONFIG = {
  enabled: true,
  proxyUrl: '',
  proxyPassword: '',
  tmdbApiKey: 'tmdb-test',
  tvdbApiKey: '',
  tvdbPin: '',
};
const provider = new AltaDefinizioneProvider();
const BASE = 'https://alta.altadefinizionex.boats';
const EMBED = `<script>window.masterPlaylist = { params: { 'token': 'al', 'expires': '999', 'asn': '' }, url: 'https://vixsrc.to/playlist/55' }</script>`;

function item(overrides) {
  return {
    id: 1,
    legacyId: 1,
    slug: 'titolo',
    title: 'Titolo',
    year: 2024,
    kind: 'movie',
    imdbId: 'tt0000001',
    rating: '7.0',
    ...overrides,
  };
}

beforeEach(() => {
  calls.length = 0;
  responder = () => null;
});

test('film IMDb: API archivio -> imdbId -> vixsrc (nessuna pagina HTML)', async () => {
  responder = (url) => {
    if (url.includes('api.themoviedb.org/3/find/tt9601292')) {
      return { body: { movie_results: [{ id: 1228834, title: 'The Fix', original_title: 'The Fix', release_date: '2026-01-01' }] } };
    }
    if (url.includes(`${BASE}/api/v1/web/archive?q=The%20Fix`)) {
      return {
        body: {
          ok: true,
          count: 2,
          items: [
            item({ id: 45821, slug: 'the-fix', title: 'The Fix 2', year: 2025, kind: 'movie', imdbId: 'tt0000002' }),
            item({ id: 45820, slug: 'the-fix', title: 'The Fix', year: 2026, kind: 'movie', imdbId: 'tt9601292' }),
          ],
        },
      };
    }
    if (url.includes('vixsrc.to/api/movie/tt9601292')) return { body: { src: '/embed/55?token=x' } };
    if (url.includes('vixsrc.to/embed/55')) return { body: EMBED, ct: 'text/html' };
    return null;
  };

  const result = await provider.handleRequest(
    { id: 'tt9601292', provider: 'imdb', providerId: 'tt9601292', season: null, episode: null, isMovie: true },
    CONFIG
  );
  assert.equal(result.streams.length, 1);
  assert.equal(result.streams[0].title, 'The Fix ITA');
  assert.equal(result.streams[0].url, 'https://vixsrc.to/playlist/55?token=al&expires=999&asn=');
  assert.equal(calls.some((c) => c.url.includes('vidxgo')), false);
  assert.equal(calls.some((c) => c.url.includes('/search?story=')), false);
});

test('serie TMDB: FROM trovato in cima all\'API, stagione/episodio su vixsrc', async () => {
  responder = (url) => {
    if (url.includes('api.themoviedb.org/3/tv/124364?')) {
      return { body: { name: 'FROM', original_name: 'FROM', first_air_date: '2022-02-20' } };
    }
    if (url.includes(`${BASE}/api/v1/web/archive?q=FROM`)) {
      return {
        body: {
          ok: true,
          count: 344,
          items: [
            item({ id: 27174, slug: 'from', title: 'FROM', year: 2022, kind: 'series', imdbId: 'tt9813792' }),
            item({ id: 99, slug: 'from-darkness', title: 'From Darkness', year: 2015, kind: 'series', imdbId: 'tt0000099' }),
          ],
        },
      };
    }
    if (url.includes('vixsrc.to/api/tv/tt9813792/2/3')) return { body: { src: '/embed/77?token=x' } };
    if (url.includes('vixsrc.to/embed/77')) return { body: EMBED, ct: 'text/html' };
    return null;
  };

  const ok = await provider.handleRequest(
    { id: 'tmdb:124364:2:3', provider: 'tmdb', providerId: '124364', season: 2, episode: 3, isMovie: false },
    CONFIG
  );
  assert.equal(ok.streams.length, 1);
  assert.equal(ok.streams[0].title, 'FROM ITA');

  calls.length = 0;
  responder = (url) => {
    if (url.includes('api.themoviedb.org/3/tv/777002?')) {
      return { body: { name: 'Serie Corta', first_air_date: '2022-01-01' } };
    }
    if (url.includes(`${BASE}/api/v1/web/archive?q=Serie%20Corta`)) {
      return { body: { items: [item({ title: 'Serie Corta', year: 2022, kind: 'series', imdbId: 'tt7777777' })] } };
    }
    if (url.includes('vixsrc.to/api/tv/tt7777777/9/1')) return { status: 404, body: { error: 'not found' } };
    return null;
  };
  const missing = await provider.handleRequest(
    { id: 'tmdb:777002:9:1', provider: 'tmdb', providerId: '777002', season: 9, episode: 1, isMovie: false },
    CONFIG
  );
  assert.deepEqual(missing.streams, []);
  assert.equal(calls.some((c) => c.url.includes('vixsrc.to/api/tv/tt7777777/9/1')), true);
});

test('tipo sbagliato o episodio mancante: nessuna chiamata a vixsrc', async () => {
  responder = (url) => {
    if (url.includes('api.themoviedb.org/3/tv/777003?')) {
      return { body: { name: 'Cerco un Film', first_air_date: '2020-01-01' } };
    }
    if (url.includes(`${BASE}/api/v1/web/archive?q=Cerco%20un%20Film`)) {
      return {
        body: { items: [item({ title: 'Cerco un Film', year: 2020, kind: 'series', imdbId: 'tt7777003' })] },
      };
    }
    return null;
  };
  const result = await provider.handleRequest(
    { id: 'tmdb:777003', provider: 'tmdb', providerId: '777003', season: null, episode: null, isMovie: true },
    CONFIG
  );
  assert.deepEqual(result.streams, []);
  assert.equal(calls.some((c) => c.url.includes('vixsrc.to')), false);

  const noEp = await provider.handleRequest(
    { id: 'tmdb:777003', provider: 'tmdb', providerId: '777003', season: null, episode: null, isMovie: false },
    CONFIG
  );
  assert.deepEqual(noEp.streams, []);
  assert.equal(calls.some((c) => c.url.includes('vixsrc.to')), false);
});
