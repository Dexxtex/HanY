import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

// Fetch finto installato PRIMA dell'import del provider (fetch-resource lo cattura).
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

const { GuardaserieProvider, parseGuardaserieSearch } = await import('../../dist/providers/guardaserie.js');

const CONFIG = {
  enabled: true,
  proxyUrl: '',
  proxyPassword: '',
  tmdbApiKey: 'tmdb-test',
  tvdbApiKey: 'tvdb-key',
  tvdbPin: '',
};
const provider = new GuardaserieProvider();
const EMBED = `<script>window.masterPlaylist = { params: { 'token': 'gs-tok', 'expires': '999', 'asn': '' }, url: 'https://vixsrc.to/playlist/777' }</script>`;

function card(id, title) {
  return `<a class="cv" href="/serie-tv/${id}-${title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-streaming" title="${title}" data-id="1" data-voto="9,5"><div class="cv-t">${title}</div></a>`;
}
const SEARCH_BB = `<div class="grid">${card('1396', 'Breaking Bad')}${card('132158', 'Bangkok Breaking')}</div>`;

beforeEach(() => {
  calls.length = 0;
  responder = () => null;
});

test('parseGuardaserieSearch: card /serie-tv/<tmdbId>, dedup per id, entità decodificate', () => {
  const html = `<div class="grid">
    ${card('1396', 'Breaking Bad')}
    <a class="cv" href="/serie-tv/1396-breaking-bad-streaming" title="Breaking Bad (duplicato)"></a>
    <a class="cv" href="/serie-tv/4242-l-ultimo-streaming" title="L&#x27;ultimo"></a>
    <a class="cv" href="/film/99-qualcosa-streaming" title="Non una serie"></a>
    <a href="/serie-tv/1396-breaking-bad-streaming">senza title</a>
  </div>`;
  assert.deepEqual(parseGuardaserieSearch(html), [
    { tmdbId: '1396', title: 'Breaking Bad', link: '/serie-tv/1396-breaking-bad-streaming' },
    { tmdbId: '4242', title: "L'ultimo", link: '/serie-tv/4242-l-ultimo-streaming' },
  ]);
});

test('serie IMDb: TMDB find -> ricerca Guardaserie -> vixsrc col TMDB id', async () => {
  responder = (url) => {
    if (url.includes('api.themoviedb.org/3/find/tt0903747')) {
      return { body: { tv_results: [{ id: 1396, name: 'Breaking Bad', first_air_date: '2008-01-20' }] } };
    }
    if (url.includes('guardaseriex.fun/cerca?q=Breaking%20Bad')) return { body: SEARCH_BB, ct: 'text/html' };
    if (url.includes('vixsrc.to/api/tv/1396/1/1')) return { body: { src: '/embed/090?token=x' } };
    if (url.includes('vixsrc.to/embed/090')) return { body: EMBED, ct: 'text/html' };
    return null;
  };

  const result = await provider.handleRequest(
    { id: 'tt0903747:1:1', provider: 'imdb', providerId: 'tt0903747', season: 1, episode: 1, isMovie: false },
    CONFIG
  );
  assert.equal(result.streams.length, 1);
  assert.equal(result.streams[0].title, 'Breaking Bad ITA');
  assert.equal(result.streams[0].url, 'https://vixsrc.to/playlist/777?token=gs-tok&expires=999&asn=');
  assert.equal(calls.some((c) => c.url.includes('guardaseriex.fun/cerca?q=Breaking%20Bad')), true);
  assert.equal(calls.some((c) => c.url.includes('guardaseriex.fun/serie-tv')), false, 'la scheda GS non serve');
});

test('serie TMDB: match esatto per id; id diverso in ricerca = nessuno stream', async () => {
  responder = (url) => {
    if (url.includes('api.themoviedb.org/3/tv/82596?')) {
      return { body: { name: 'Emily in Paris', original_name: 'Emily in Paris', first_air_date: '2020-10-02' } };
    }
    if (url.includes('guardaseriex.fun/cerca?q=Emily%20in%20Paris')) {
      return { body: `<a class="cv" href="/serie-tv/82596-emily-in-paris-streaming" title="Emily in Paris"></a>`, ct: 'text/html' };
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

  calls.length = 0;
  responder = (url) => {
    if (url.includes('api.themoviedb.org/3/tv/777001?')) {
      return { body: { name: 'Serie Diversa', first_air_date: '2020-01-01' } };
    }
    if (url.includes('guardaseriex.fun/cerca')) {
      return { body: `<a class="cv" href="/serie-tv/999-serie-diversa-streaming" title="Serie Diversa"></a>`, ct: 'text/html' };
    }
    return null;
  };
  const wrong = await provider.handleRequest(
    { id: 'tmdb:777001:1:1', provider: 'tmdb', providerId: '777001', season: 1, episode: 1, isMovie: false },
    CONFIG
  );
  assert.deepEqual(wrong.streams, []);
  assert.equal(calls.some((c) => c.url.includes('vixsrc.to')), false);
});

test('serie TVDB: remoteIds dà il TMDB id; senza remoteIds si usa il titolo', async () => {
  responder = (url, init) => {
    if (url.includes('api4.thetvdb.com/v4/login')) return { body: { data: { token: 'tvdb-tok' } } };
    if (url.includes('api4.thetvdb.com/v4/series/81189')) {
      assert.equal((init.headers || {}).authorization, 'Bearer tvdb-tok');
      return { body: { data: { name: 'Breaking Bad', year: 2008, remoteIds: [{ id: '1396', sourceName: 'TheMovieDB.com' }] } } };
    }
    if (url.includes('api4.thetvdb.com/v4/series/555')) {
      return { body: { data: { name: 'Serie Solo Nome', year: 2010, remoteIds: [] } } };
    }
    if (url.includes('guardaseriex.fun/cerca?q=Breaking%20Bad')) return { body: SEARCH_BB, ct: 'text/html' };
    if (url.includes('guardaseriex.fun/cerca?q=Serie%20Solo%20Nome')) {
      return { body: `<a class="cv" href="/serie-tv/4444-serie-solo-nome-streaming" title="Serie Solo Nome"></a>`, ct: 'text/html' };
    }
    if (url.includes('vixsrc.to/api/tv/1396/1/1')) return { body: { src: '/embed/090?token=x' } };
    if (url.includes('vixsrc.to/embed/090')) return { body: EMBED, ct: 'text/html' };
    if (url.includes('vixsrc.to/api/tv/4444/2/1')) return { body: { src: '/embed/090?token=x' } };
    return null;
  };

  const byRemote = await provider.handleRequest(
    { id: 'tvdb:81189:1:1', provider: 'tvdb', providerId: '81189', season: 1, episode: 1, isMovie: false },
    CONFIG
  );
  assert.equal(byRemote.streams.length, 1);

  const byTitle = await provider.handleRequest(
    { id: 'tvdb:555:2:1', provider: 'tvdb', providerId: '555', season: 2, episode: 1, isMovie: false },
    CONFIG
  );
  assert.equal(byTitle.streams.length, 1);
  assert.equal(calls.some((c) => c.url.includes('vixsrc.to/api/tv/4444/2/1')), true);
});

test('film, stagione mancante o nessun risultato: nessuno stream e nessuna chiamata inutile', async () => {
  const movie = await provider.handleRequest(
    { id: 'tt0133093', provider: 'imdb', providerId: 'tt0133093', season: null, episode: null, isMovie: true },
    CONFIG
  );
  assert.deepEqual(movie.streams, []);
  assert.equal(calls.length, 0);

  const noSeason = await provider.handleRequest(
    { id: 'tmdb:1396', provider: 'tmdb', providerId: '1396', season: null, episode: null, isMovie: false },
    CONFIG
  );
  assert.deepEqual(noSeason.streams, []);
  assert.equal(calls.length, 0);

  responder = (url) => {
    if (url.includes('api.themoviedb.org/3/tv/31337?')) {
      return { body: { name: 'Titolo Introvabile', first_air_date: '2020-01-01' } };
    }
    if (url.includes('guardaseriex.fun/cerca')) return { body: '<div class="grid"></div>', ct: 'text/html' };
    return null;
  };
  const missing = await provider.handleRequest(
    { id: 'tmdb:31337:1:1', provider: 'tmdb', providerId: '31337', season: 1, episode: 1, isMovie: false },
    CONFIG
  );
  assert.deepEqual(missing.streams, []);
  assert.equal(calls.some((c) => c.url.includes('vixsrc.to')), false);
});
