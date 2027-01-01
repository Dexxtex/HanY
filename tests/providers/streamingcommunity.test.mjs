import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

// Il fetch è catturato da fetch-resource al load: va installato PRIMA
// dell'import del provider.
let responder = () => null;
const calls = [];
globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === 'string' ? input : String(input?.url || input);
  calls.push({ url, init, headers: init?.headers || {} });
  const reply = responder(url, init);
  if (!reply) throw new Error(`fetch inatteso: ${url}`);
  if (reply.throws) throw new Error(reply.throws);
  const body = typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body ?? {});
  return new Response(body, {
    status: reply.status ?? 200,
    headers: { 'content-type': reply.ct || 'application/json' },
  });
};

const { StreamingCommunityProvider, playlistFromEmbed } = await import('../../dist/providers/streamingcommunity.js');
const { PROVIDERS } = await import('../../dist/providers/registry.js');

const CONFIG = {
  enabled: true,
  proxyUrl: '',
  proxyPassword: '',
  tmdbApiKey: 'tmdb-test',
  tvdbApiKey: '',
  tvdbPin: '',
};

const provider = new StreamingCommunityProvider();

const EMBED_HTML = `<script>
        window.streams = [{"name":"Server1","active":true,"url":"https://vixsrc.to/playlist/214325?cf=1"}];
        window.masterPlaylist = {
            params: {
                'token': '5232b8cf092d25edf09907ded7dfc672',
                'expires': '1803920832',
                'asn': '',
            },
            url: 'https://vixsrc.to/playlist/214325',
        }
</script>`;

function decoded(url) {
  try {
    return decodeURIComponent(url.replace(/\+/g, ' '));
  } catch {
    return url;
  }
}

function req(overrides) {
  return {
    id: overrides.id || overrides.providerId,
    provider: overrides.provider || 'imdb',
    providerId: overrides.providerId,
    season: overrides.season ?? null,
    episode: overrides.episode ?? null,
    isMovie: overrides.isMovie ?? true,
  };
}

beforeEach(() => {
  calls.length = 0;
  responder = () => null;
});

test('registro: StreamingCommunity è registrato con il suo descriptor', () => {
  const found = PROVIDERS.find((p) => p.descriptor.id === 'streamingcommunity');
  assert.ok(found, 'provider non registrato');
  assert.deepEqual(found.descriptor, {
    id: 'streamingcommunity',
    label: 'StreamingCommunity',
    envEnabled: 'STREAMINGCOMMUNITY_ENABLED',
    configKey: 'streamingcommunityEnabled',
    domainsKey: 'streamingcommunity',
    description: 'Film e serie TV',
  });
});

test('film IMDb: TMDB find -> ricerca -> scheda -> vixsrc -> playlist firmata', async () => {
  responder = (url) => {
    const u = decoded(url);
    if (u.includes('api.themoviedb.org/3/find/tt0133093')) {
      return {
        body: {
          movie_results: [{ id: 603, title: 'Matrix', original_title: 'The Matrix', release_date: '1999-03-30' }],
          tv_results: [],
        },
      };
    }
    if (u.includes('/api/catalog?mode=search') && u.includes('q=Matrix')) {
      return {
        body: {
          titles: [
            { id: 1994, name: 'Matrix', slug: 'matrix', type: 'movie', last_air_date: '1999-03-30' },
            { id: 2008, name: 'Matrix Reloaded', slug: 'matrix-reloaded', type: 'movie', last_air_date: '2003-05-15' },
          ],
        },
      };
    }
    if (u.includes('/api/catalog?mode=title&title=1994-matrix')) {
      return {
        body: {
          title: {
            id: 1994,
            name: 'Matrix',
            slug: 'matrix',
            type: 'movie',
            tmdb_id: 603,
            imdb_id: 'tt0133093',
            seasons: [],
          },
        },
      };
    }
    if (u.includes('vixsrc.to/api/movie/603')) return { body: { src: '/embed/214325?token=abc&lang=it' } };
    if (u.includes('vixsrc.to/embed/214325')) return { body: EMBED_HTML, ct: 'text/html' };
    return null;
  };

  const result = await provider.handleRequest(req({ providerId: 'tt0133093', isMovie: true }), CONFIG);
  assert.equal(result.streams.length, 1);
  const stream = result.streams[0];
  assert.equal(stream.title, 'Matrix ITA');
  assert.equal(stream.url, 'https://vixsrc.to/playlist/214325?token=5232b8cf092d25edf09907ded7dfc672&expires=1803920832&asn=');
  assert.equal(stream.behaviorHints.headers.Referer, 'https://vixsrc.to/');
  assert.ok(calls.every((c) => !c.url.includes('invalid')), 'chiamata inattesa');
});

test('serie TMDB: stagione ed episodio finiscono nell\'API vixsrc; stagione assente = nessuno stream', async () => {
  responder = (url) => {
    const u = decoded(url);
    if (u.includes('api.themoviedb.org/3/tv/82596?')) {
      return { body: { name: 'Emily in Paris', original_name: 'Emily in Paris', first_air_date: '2020-10-02' } };
    }
    if (u.includes('/api/catalog?mode=search') && u.includes('q=Emily in Paris')) {
      return { body: { titles: [{ id: 2270, name: 'Emily in Paris', slug: 'emily-in-paris', type: 'tv' }] } };
    }
    if (u.includes('/api/catalog?mode=title&title=2270-emily-in-paris')) {
      return {
        body: {
          title: {
            id: 2270,
            name: 'Emily in Paris',
            slug: 'emily-in-paris',
            type: 'tv',
            tmdb_id: 82596,
            imdb_id: 'tt8962124',
            seasons: [
              { number: 1, episodes_count: 10 },
              { number: 2, episodes_count: 10 },
            ],
          },
        },
      };
    }
    if (u.includes('vixsrc.to/api/tv/82596/2/3')) return { body: { src: '/embed/991?token=t2' } };
    if (u.includes('vixsrc.to/embed/991')) {
      return {
        body: `<script>window.masterPlaylist = { params: { 'token': 'tv-tok', 'expires': '180000', 'asn': '' }, url: 'https://vixsrc.to/playlist/991' }</script>`,
        ct: 'text/html',
      };
    }
    return null;
  };

  const ok = await provider.handleRequest(
    req({ provider: 'tmdb', providerId: '82596', season: 2, episode: 3, isMovie: false }),
    CONFIG
  );
  assert.equal(ok.streams.length, 1);
  assert.equal(ok.streams[0].url, 'https://vixsrc.to/playlist/991?token=tv-tok&expires=180000&asn=');
  assert.equal(ok.streams[0].title, 'Emily in Paris ITA');

  const callsBefore = calls.length;
  const missing = await provider.handleRequest(
    req({ provider: 'tmdb', providerId: '82596', season: 9, episode: 1, isMovie: false }),
    CONFIG
  );
  assert.deepEqual(missing.streams, []);
  assert.equal(calls.length, callsBefore, 'stagione assente: nessuna chiamata a vixsrc');
});

test('episodio oltre il conteggio della stagione: nessuno stream', async () => {
  responder = (url) => {
    const u = decoded(url);
    if (u.includes('api.themoviedb.org/3/tv/777001?')) {
      return { body: { name: 'Serie Corta', first_air_date: '2024-01-01' } };
    }
    if (u.includes('/api/catalog?mode=search') && u.includes('q=Serie Corta')) {
      return { body: { titles: [{ id: 777001, name: 'Serie Corta', slug: 'serie-corta', type: 'tv' }] } };
    }
    if (u.includes('/api/catalog?mode=title&title=777001-serie-corta')) {
      return {
        body: {
          title: {
            id: 777001,
            name: 'Serie Corta',
            slug: 'serie-corta',
            type: 'tv',
            tmdb_id: 777001,
            seasons: [{ number: 1, episodes_count: 6 }],
          },
        },
      };
    }
    return null;
  };

  const result = await provider.handleRequest(
    req({ provider: 'tmdb', providerId: '777001', season: 1, episode: 99, isMovie: false }),
    CONFIG
  );
  assert.deepEqual(result.streams, []);
  assert.equal(calls.some((c) => decoded(c.url).includes('vixsrc.to/api/')), false);
});

test('tipo sbagliato nei risultati di ricerca: nessuna scheda e nessuno stream', async () => {
  responder = (url) => {
    const u = decoded(url);
    if (u.includes('api.themoviedb.org/3/find/tt9990001')) {
      return { body: { movie_results: [{ id: 555001, title: 'Shared Name', release_date: '2020-01-01' }] } };
    }
    if (u.includes('/api/catalog?mode=search') && u.includes('q=Shared Name')) {
      return { body: { titles: [{ id: 555002, name: 'Shared Name', slug: 'shared-name', type: 'tv' }] } };
    }
    return null;
  };

  const result = await provider.handleRequest(
    req({ providerId: 'tt9990001', isMovie: true }),
    CONFIG
  );
  assert.deepEqual(result.streams, []);
  assert.equal(calls.some((c) => decoded(c.url).includes('mode=title')), false, 'scheda di un tipo diverso non va aperta');
});

test('errore vixsrc: nessuno stream', async () => {
  responder = (url) => {
    const u = decoded(url);
    if (u.includes('api.themoviedb.org/3/movie/555003?')) {
      return { body: { title: 'Guasto Totale', release_date: '2024-05-01' } };
    }
    if (u.includes('/api/catalog?mode=search') && u.includes('q=Guasto Totale')) {
      return { body: { titles: [{ id: 555003, name: 'Guasto Totale', slug: 'guasto-totale', type: 'movie' }] } };
    }
    if (u.includes('/api/catalog?mode=title&title=555003-guasto-totale')) {
      return {
        body: {
          title: {
            id: 555003,
            name: 'Guasto Totale',
            slug: 'guasto-totale',
            type: 'movie',
            tmdb_id: 555003,
            seasons: [],
          },
        },
      };
    }
    if (u.includes('vixsrc.to/api/movie/555003')) return { status: 500, body: 'boom', ct: 'text/plain' };
    return null;
  };

  const result = await provider.handleRequest(
    req({ provider: 'tmdb', providerId: '555003', isMovie: true }),
    CONFIG
  );
  assert.deepEqual(result.streams, []);
});

test('TVDB: login, scheda serie e ricerca per nome', async () => {
  responder = (url, init) => {
    const u = decoded(url);
    if (u.includes('api4.thetvdb.com/v4/login')) {
      assert.equal(init.method, 'POST');
      assert.match(String(init.body), /"apikey":"tvdb-key"/);
      return { body: { data: { token: 'tvdb-tok' } } };
    }
    if (u.includes('api4.thetvdb.com/v4/series/81189')) {
      assert.equal((init.headers || {}).authorization, 'Bearer tvdb-tok');
      return { body: { data: { name: 'Breaking Bad', year: 2008 } } };
    }
    if (u.includes('/api/catalog?mode=search') && u.includes('q=Breaking Bad')) {
      return { body: { titles: [{ id: 1396, name: 'Breaking Bad', slug: 'breaking-bad', type: 'tv' }] } };
    }
    if (u.includes('/api/catalog?mode=title&title=1396-breaking-bad')) {
      return {
        body: {
          title: {
            id: 1396,
            name: 'Breaking Bad',
            slug: 'breaking-bad',
            type: 'tv',
            tmdb_id: 1396,
            imdb_id: 'tt0903747',
            seasons: [{ number: 1, episodes_count: 7 }],
          },
        },
      };
    }
    if (u.includes('vixsrc.to/api/tv/1396/1/1')) return { body: { src: '/embed/090?token=z' } };
    if (u.includes('vixsrc.to/embed/090')) {
      return {
        body: `<script>window.masterPlaylist = { params: { 'token': 'bb', 'expires': '190000', 'asn': '' }, url: 'https://vixsrc.to/playlist/090' }</script>`,
        ct: 'text/html',
      };
    }
    return null;
  };

  const result = await provider.handleRequest(
    req({ provider: 'tvdb', providerId: '81189', season: 1, episode: 1, isMovie: false }),
    { ...CONFIG, tvdbApiKey: 'tvdb-key', tvdbPin: 'pin-1' }
  );
  assert.equal(result.streams.length, 1);
  assert.equal(result.streams[0].url, 'https://vixsrc.to/playlist/090?token=bb&expires=190000&asn=');
});

test('playlistFromEmbed: masterPlaylist con parametri, fallback streams, HTML senza player', () => {
  assert.equal(
    playlistFromEmbed(EMBED_HTML),
    'https://vixsrc.to/playlist/214325?token=5232b8cf092d25edf09907ded7dfc672&expires=1803920832&asn='
  );
  assert.equal(
    playlistFromEmbed('<script>window.streams = [{"active":false,"url":"https://a/1"},{"active":true,"url":"https://a/2?cf=1"}];</script>'),
    'https://a/2?cf=1'
  );
  assert.equal(playlistFromEmbed('<html>niente</html>'), null);
});
