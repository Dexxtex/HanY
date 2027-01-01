import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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

const { MediasetProvider, extractMediasetSearchHash } = await import('../../dist/providers/mediaset.js');

const SEARCH_DOC = 'fragment X on Query { x } query GetSearchPage($query: String) { getSearchPage(query: $query) { __typename } }';
const SEARCH_HASH = createHash('sha256').update(SEARCH_DOC).digest('hex');

function hashPageHtml(doc = SEARCH_DOC) {
  const length = Buffer.byteLength(doc, 'utf8').toString(16);
  const flight = `32:T${length},${doc}\n{"graphConfig":{"graphqlClientConfig":{"hashMap":{"${SEARCH_HASH}":"$32"}}}}`;
  return `<html><script>self.__next_f.push([1,${JSON.stringify(flight)}])</script></html>`;
}

function graphqlPage(items) {
  return {
    data: {
      getSearchPage: {
        areaContainersConnection: {
          areaContainers: [
            {
              areas: [
                {
                  sections: [
                    {
                      collections: [{ itemsConnection: { items } }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      },
    },
  };
}

function videoItem(overrides = {}) {
  const guid = overrides.guid || 'F123456789012345';
  return {
    __typename: 'VideoItem',
    guid,
    cardTitle: 'Titolo',
    cardLink: {
      referenceType: 'movie',
      value: `https://mediasetinfinity.mediaset.it/movie/titolo/titolo_${guid}`,
    },
    url: `https://mediasetinfinity.mediaset.it/movie/titolo/titolo_${guid}`,
    description: 'USA, 2024 | Descrizione',
    channelLabels: null,
    ...overrides,
  };
}

function seriesItem(overrides = {}) {
  const guid = overrides.guid || 'SE000000000001';
  return {
    __typename: 'SeriesItem',
    guid,
    cardTitle: 'Serie',
    cardLink: {
      referenceType: 'series',
      value: `https://mediasetinfinity.mediaset.it/serie-tv/serie_${guid}`,
    },
    channelLabels: null,
    ...overrides,
  };
}

const CONFIG = {
  enabled: true,
  proxyUrl: 'http://easyproxy.local:7860',
  proxyPassword: 'secret',
  tmdbApiKey: 'tmdb-test',
  tvdbApiKey: '',
  tvdbPin: '',
};
const provider = new MediasetProvider();

beforeEach(() => {
  calls.length = 0;
  responder = () => null;
});

test('extractMediasetSearchHash: legge hashMap e chunk RSC, null se non c\'è', () => {
  assert.equal(extractMediasetSearchHash(hashPageHtml()), SEARCH_HASH);
  assert.equal(extractMediasetSearchHash('<html><body>niente</body></html>'), null);
  assert.equal(
    extractMediasetSearchHash('<script>self.__next_f.push([1,"\\"hashMap\\":{\\"a\\":\\"$32\\"}"])</script>'),
    null
  );
});

test('film IMDb: ricerca GraphQL, scarta il paid e restituisce EasyProxy extractor', async () => {
  responder = (url) => {
    if (url.includes('api.themoviedb.org/3/find/tt10838180')) {
      return {
        body: {
          movie_results: [
            { id: 624860, title: 'Matrix Resurrections', original_title: 'The Matrix Resurrections', release_date: '2021-12-16' },
          ],
        },
      };
    }
    if (url.endsWith('/info/terms')) return { body: hashPageHtml(), ct: 'text/html' };
    if (url.includes('frontier.api-graph.mediaset.it') && url.includes(SEARCH_HASH)) {
      const variables = JSON.parse(new URL(url).searchParams.get('variables'));
      assert.equal(variables.query, 'Matrix Resurrections');
      return {
        body: graphqlPage([
          videoItem({
            guid: 'F111111111111111',
            cardTitle: 'Matrix Resurrections',
            description: 'USA, 2021 | Paid',
            channelLabels: [{ id: 'Infinity' }],
            cardLink: {
              referenceType: 'movie',
              value: 'https://mediasetinfinity.mediaset.it/movie/matrix/matrix_F111111111111111',
            },
          }),
          videoItem({
            guid: 'F222222222222222',
            cardTitle: 'Matrix Resurrections',
            description: 'USA, 2021 | Free',
            cardLink: {
              referenceType: 'movie',
              value: 'https://mediasetinfinity.mediaset.it/movie/matrix/matrix_F222222222222222',
            },
          }),
          seriesItem({ guid: 'SE000000000018', cardTitle: 'Matrix' }),
        ]),
      };
    }
    return null;
  };

  const result = await provider.handleRequest(
    { id: 'tt10838180', provider: 'imdb', providerId: 'tt10838180', season: null, episode: null, isMovie: true },
    CONFIG
  );
  assert.equal(result.streams.length, 1);
  assert.equal(result.streams[0].title, 'Matrix Resurrections ITA');
  const streamUrl = new URL(result.streams[0].url);
  assert.equal(streamUrl.origin, 'http://easyproxy.local:7860');
  assert.equal(streamUrl.pathname, '/extractor/video.m3u8');
  assert.equal(streamUrl.searchParams.get('host'), 'mediaset');
  assert.equal(
    streamUrl.searchParams.get('d'),
    'https://mediasetinfinity.mediaset.it/movie/matrix/matrix_F222222222222222'
  );
  assert.equal(streamUrl.searchParams.get('redirect_stream'), 'true');
  assert.equal(streamUrl.searchParams.get('api_password'), 'secret');
});

test('serie TMDB: GraphQL -> feed stagioni -> feed episodi -> EasyProxy sul video giusto', async () => {
  const seasonId = 'http://data.entertainment.tv.theplatform.eu/entertainment/data/TvSeason/838022184140';
  responder = (url) => {
    if (url.includes('api.themoviedb.org/3/tv/526?')) {
      return { body: { name: 'The O.C.', original_name: 'The O.C.', first_air_date: '2003-08-05' } };
    }
    if (url.endsWith('/info/terms')) return { body: hashPageHtml(), ct: 'text/html' };
    if (url.includes('frontier.api-graph.mediaset.it')) {
      return {
        body: graphqlPage([
          seriesItem({
            guid: 'SE000000002799',
            cardTitle: 'The O.C.',
            cardLink: {
              referenceType: 'series',
              value: 'https://mediasetinfinity.mediaset.it/serie-tv/theoc_SE000000002799',
            },
          }),
        ]),
      };
    }
    if (url.includes('/mediaset-prod-all-series-v2?')) {
      const parsed = new URL(url);
      assert.equal(parsed.searchParams.get('byGuid'), 'SE000000002799');
      return {
        body: {
          entries: [
            {
              guid: 'SE000000002799',
              title: 'The O.C.',
              seriesTvSeasons: [{ tvSeasonNumber: 1, guid: 'ST000000005400', id: seasonId }],
            },
          ],
        },
      };
    }
    if (url.includes('/mediaset-prod-all-programs-v2?')) {
      const parsed = new URL(url);
      assert.equal(parsed.searchParams.get('byTvSeasonId'), seasonId);
      return {
        body: {
          entries: [
            {
              guid: 'F999999999999999',
              title: 'Ep. 1 - Paid duplicate',
              programType: 'episode',
              tvSeasonEpisodeNumber: 1,
              'mediasetprogram$channelsRights': ['Infinity_ANY', 'SVOD'],
              'mediasetprogram$videoPageUrl': '//mediasetinfinity.mediaset.it/video/theoc/paid_F999999999999999',
            },
            {
              guid: 'F011617701000102',
              title: 'Ep. 1 - Orange County',
              programType: 'episode',
              tvSeasonEpisodeNumber: 1,
              'mediasetprogram$channelsRights': ['MediasetPlay_ANY', 'AVOD', 'MediasetPlay_AVOD'],
              'mediasetprogram$videoPageUrl': '//mediasetinfinity.mediaset.it/video/theoc/ep-1-orange-county_F011617701000102',
            },
          ],
        },
      };
    }
    return null;
  };

  const result = await provider.handleRequest(
    { id: 'tmdb:526:1:1', provider: 'tmdb', providerId: '526', season: 1, episode: 1, isMovie: false },
    CONFIG
  );
  assert.equal(result.streams.length, 1);
  assert.equal(result.streams[0].title, 'The O.C. ITA');
  const streamUrl = new URL(result.streams[0].url);
  assert.equal(streamUrl.origin, 'http://easyproxy.local:7860');
  assert.equal(streamUrl.pathname, '/extractor/video.m3u8');
  assert.equal(streamUrl.searchParams.get('host'), 'mediaset');
  assert.equal(
    streamUrl.searchParams.get('d'),
    'https://mediasetinfinity.mediaset.it/video/theoc/ep-1-orange-county_F011617701000102'
  );
  assert.equal(streamUrl.searchParams.get('api_password'), 'secret');
  assert.equal(calls.some((c) => c.url.includes('mediaset-prod-all-programs-v2')), true);
});

test('serie: episodio o stagione inesistente = nessuno stream', async () => {
  responder = (url) => {
    if (url.includes('api.themoviedb.org/3/tv/777002?')) {
      return { body: { name: 'Serie Corta', first_air_date: '2022-01-01' } };
    }
    if (url.endsWith('/info/terms')) return { body: hashPageHtml(), ct: 'text/html' };
    if (url.includes('frontier.api-graph.mediaset.it')) {
      return {
        body: graphqlPage([
          seriesItem({
            guid: 'SE000000007770',
            cardTitle: 'Serie Corta',
            cardLink: {
              referenceType: 'series',
              value: 'https://mediasetinfinity.mediaset.it/serie-tv/serie-corta_SE000000007770',
            },
          }),
        ]),
      };
    }
    if (url.includes('/mediaset-prod-all-series-v2?')) {
      return {
        body: {
          entries: [
            {
              seriesTvSeasons: [
                { tvSeasonNumber: 1, id: 'http://data.entertainment.tv.theplatform.eu/entertainment/data/TvSeason/111' },
              ],
            },
          ],
        },
      };
    }
    return null;
  };

  const result = await provider.handleRequest(
    { id: 'tmdb:777002:2:9', provider: 'tmdb', providerId: '777002', season: 2, episode: 9, isMovie: false },
    CONFIG
  );
  assert.deepEqual(result.streams, []);
  assert.equal(calls.some((c) => c.url.includes('extractor')), false);
});

test('senza EasyProxy configurato non parte nessuna richiesta', async () => {
  const result = await provider.handleRequest(
    { id: 'tt0133093', provider: 'imdb', providerId: 'tt0133093', season: null, episode: null, isMovie: true },
    { ...CONFIG, proxyUrl: '' }
  );
  assert.deepEqual(result.streams, []);
  assert.equal(calls.length, 0);
});
