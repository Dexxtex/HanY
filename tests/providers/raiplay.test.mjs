import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

let responder = () => null;
const calls = [];
globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === 'string' ? input : String(input?.url || input);
  calls.push({ url, init });
  const reply = responder(url, init);
  if (!reply) throw new Error(`fetch inatteso: ${url}`);
  if (reply.throws) throw new Error(reply.throws);
  const body = typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body ?? {});
  return new Response(body, {
    status: reply.status ?? 200,
    headers: { 'content-type': reply.ct || 'application/json' },
  });
};

const { RaiPlayProvider, normalizeRaiVideo } = await import('../../dist/providers/raiplay.js');

const CONFIG = {
  enabled: true,
  proxyUrl: 'http://easyproxy.local:7860',
  proxyPassword: 'secret',
  tmdbApiKey: 'tmdb-test',
  tvdbApiKey: '',
  tvdbPin: '',
};
const provider = new RaiPlayProvider();

function searchResponse(cards) {
  return { agg: { titoli: { cards } } };
}

function raiVideo(overrides = {}) {
  return {
    name: 'Che Dio ci aiuti S1E1 - Fantasmi',
    episode: '1',
    season: '1',
    episode_title: 'Fantasmi',
    toptitle: 'Fantasmi',
    forma: 'Integrale',
    duration: '00:56:03',
    video_url: 'https://mediapolisvod.rai.it/relinker/relinkerServlet.htm?cont=8Px2mmTuCbAeeqqEEqual&output=62',
    path_id: '/video/2016/06/che-dio-ci-aiuti-s1e1.json',
    ...overrides,
  };
}

beforeEach(() => {
  calls.length = 0;
  responder = () => null;
});

test('normalizeRaiVideo: estrae cont dal relinker e scarta clip/url senza cont', () => {
  const candidate = normalizeRaiVideo(raiVideo(), 'Che Dio ci aiuti', 2011, 'series', 'https://www.raiplay.it');
  assert.equal(candidate?.contentId, '8Px2mmTuCbAeeqqEEqual');
  assert.equal(candidate?.episode, 1);
  assert.equal(candidate?.season, 1);
  assert.equal(candidate?.isClip, false);
  assert.equal(
    normalizeRaiVideo(raiVideo({ forma: 'Clip', duration: '00:00:30' }), 'Che Dio ci aiuti', 2011, 'series', 'https://www.raiplay.it')?.isClip,
    true
  );
  assert.equal(
    normalizeRaiVideo(raiVideo({ video_url: 'https://mediapolisvod.rai.it/relinker/relinkerServlet.htm?output=62' }), 'X', null, 'movie', 'https://www.raiplay.it'),
    null
  );
});

test('film TMDB: msearch -> programma -> video -> EasyProxy relinker', async () => {
  responder = (url, init) => {
    if (url.includes('api.themoviedb.org/3/movie/12345?')) {
      return { body: { id: 12345, title: 'Film di Prova', original_title: 'Film di Prova', release_date: '2024-01-01' } };
    }
    if (url.endsWith('/atomatic/raiplay-search-service/api/v1/msearch')) {
      const body = JSON.parse(String(init.body || '{}'));
      assert.equal(body.templateIn, '6470a982e4e0301afe1f81f1');
      assert.equal(body.params.param, 'Film di Prova');
      return { body: searchResponse([{ titolo: 'Film di Prova', path_id: '/programmi/filmprova.json' }]) };
    }
    if (url.endsWith('/programmi/filmprova.json')) {
      return {
        body: {
          program_info: { name: 'Film di Prova', year: '2024' },
          first_item_path: '/video/film-prova.json',
        },
      };
    }
    if (url.endsWith('/video/film-prova.json')) {
      return {
        body: {
          name: 'Film di Prova',
          video_url: 'https://mediapolisvod.rai.it/relinker/relinkerServlet.htm?cont=AbCdEfGh12345&output=62',
          duration: '01:40:00',
          forma: 'Integrale',
        },
      };
    }
    return null;
  };

  const result = await provider.handleRequest(
    { id: 'tmdb:12345', provider: 'tmdb', providerId: '12345', season: null, episode: null, isMovie: true },
    CONFIG
  );
  assert.equal(result.streams.length, 1);
  assert.equal(result.streams[0].title, 'Film di Prova ITA');
  const streamUrl = new URL(result.streams[0].url);
  assert.equal(streamUrl.origin, 'http://easyproxy.local:7860');
  assert.equal(streamUrl.pathname, '/extractor/video.m3u8');
  assert.equal(streamUrl.searchParams.get('host'), 'raiplay');
  assert.equal(
    streamUrl.searchParams.get('d'),
    'https://mediapolisvod.rai.it/relinker/relinkerServlet.htm?cont=AbCdEfGh12345&output=62'
  );
  assert.equal(streamUrl.searchParams.get('redirect_stream'), 'true');
  assert.equal(streamUrl.searchParams.get('api_password'), 'secret');
});

test('serie TMDB: stagione via set RaiPlay, episodio giusto, nessun dettaglio video extra', async () => {
  responder = (url) => {
    if (url.includes('api.themoviedb.org/3/tv/999?')) {
      return { body: { name: 'Che Dio ci aiuti', original_name: 'Che Dio ci aiuti', first_air_date: '2011-12-07' } };
    }
    if (url.endsWith('/atomatic/raiplay-search-service/api/v1/msearch')) {
      return { body: searchResponse([{ titolo: 'Che Dio ci aiuti', path_id: '/programmi/chediociaiuti.json' }]) };
    }
    if (url.endsWith('/programmi/chediociaiuti.json')) {
      return {
        body: {
          program_info: { name: 'Che Dio ci aiuti', year: '2011' },
          blocks: [
            {
              id: 'PublishingBlock-extra',
              name: 'Extra',
              type: 'RaiPlay Multimedia Block',
              sets: [{ id: 'ContentSet-extra', name: 'Stagione 1', path_id: '/programmi/chediociaiuti/extra.json' }],
            },
            {
              id: 'PublishingBlock-eps',
              name: 'Episodi',
              type: 'RaiPlay Multimedia Block',
              sets: [
                { id: 'ContentSet-s1', name: 'Stagione 1', path_id: '/programmi/chediociaiuti/ContentSet-s1.json' },
                { id: 'ContentSet-s2', name: 'Stagione 2', path_id: '/programmi/chediociaiuti/ContentSet-s2.json' },
              ],
            },
          ],
        },
      };
    }
    if (url.endsWith('/programmi/chediociaiuti/ContentSet-s1.json')) {
      return {
        body: {
          cards: [
            raiVideo({ episode: '2', episode_title: 'Innocenti bugie', video_url: 'https://mediapolisvod.rai.it/relinker/relinkerServlet.htm?cont=SecondoEpisodio1&output=62' }),
            raiVideo(),
          ],
        },
      };
    }
    return null;
  };

  const result = await provider.handleRequest(
    { id: 'tmdb:999:1:1', provider: 'tmdb', providerId: '999', season: 1, episode: 1, isMovie: false },
    CONFIG
  );
  assert.equal(result.streams.length, 1);
  assert.equal(result.streams[0].title, 'Che Dio ci aiuti ITA');
  const streamUrl = new URL(result.streams[0].url);
  assert.equal(streamUrl.pathname, '/extractor/video.m3u8');
  assert.equal(streamUrl.searchParams.get('host'), 'raiplay');
  assert.equal(
    streamUrl.searchParams.get('d'),
    'https://mediapolisvod.rai.it/relinker/relinkerServlet.htm?cont=8Px2mmTuCbAeeqqEEqual&output=62'
  );
  assert.equal(calls.some((c) => c.url.includes('PublishingBlock-extra')), false, 'il blocco Extra va ignorato');
  assert.equal(calls.some((c) => c.url.includes('/video/2016/06/che-dio-ci-aiuti-s1e1.json')), false, 'basta il video_url della card');
});

test('serie: episodio mancante = nessuno stream', async () => {
  responder = (url) => {
    if (url.includes('api.themoviedb.org/3/tv/1000?')) {
      return { body: { name: 'Serie Corta', first_air_date: '2022-01-01' } };
    }
    if (url.endsWith('/atomatic/raiplay-search-service/api/v1/msearch')) {
      return { body: searchResponse([{ titolo: 'Serie Corta', path_id: '/programmi/seriecorta.json' }]) };
    }
    if (url.endsWith('/programmi/seriecorta.json')) {
      return {
        body: {
          program_info: { name: 'Serie Corta' },
          blocks: [
            {
              name: 'Episodi',
              type: 'RaiPlay Multimedia Block',
              sets: [{ id: 's1', name: 'Stagione 1', path_id: '/programmi/seriecorta/s1.json' }],
            },
          ],
        },
      };
    }
    if (url.endsWith('/programmi/seriecorta/s1.json')) return { body: { cards: [raiVideo({ episode: '1' })] } };
    return null;
  };

  const result = await provider.handleRequest(
    { id: 'tmdb:1000:1:9', provider: 'tmdb', providerId: '1000', season: 1, episode: 9, isMovie: false },
    CONFIG
  );
  assert.deepEqual(result.streams, []);
  assert.equal(calls.some((c) => c.url.includes('extractor')), false);
});

test('senza EasyProxy configurato non parte nessuna richiesta', async () => {
  const result = await provider.handleRequest(
    { id: 'tmdb:12345', provider: 'tmdb', providerId: '12345', season: null, episode: null, isMovie: true },
    { ...CONFIG, proxyUrl: '' }
  );
  assert.deepEqual(result.streams, []);
  assert.equal(calls.length, 0);
});
