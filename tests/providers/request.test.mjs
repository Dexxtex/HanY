import assert from 'node:assert/strict';
import { test } from 'node:test';

const { parseRequestId } = await import('../../dist/providers/request.js');

test('tt… nudo è un film imdb', () => {
  assert.deepEqual(parseRequestId('tt0133093'), {
    provider: 'imdb',
    providerId: 'tt0133093',
    season: null,
    episode: null,
    isMovie: true,
  });
});

test('tt…:S:E è un episodio con stagione, non un film', () => {
  assert.deepEqual(parseRequestId('tt0944947:1:5'), {
    provider: 'imdb',
    providerId: 'tt0944947',
    season: 1,
    episode: 5,
    isMovie: false,
  });
});

test('tt…:E è un episodio senza stagione, non un film', () => {
  assert.deepEqual(parseRequestId('tt0944947:5'), {
    provider: 'imdb',
    providerId: 'tt0944947',
    season: null,
    episode: 5,
    isMovie: false,
  });
});

test('imdb: esplicito accetta tt… con stagione ed episodio', () => {
  assert.deepEqual(parseRequestId('imdb:tt123:2:3'), {
    provider: 'imdb',
    providerId: 'tt123',
    season: 2,
    episode: 3,
    isMovie: false,
  });
});

test('tmdb: numero nudo è un film', () => {
  assert.deepEqual(parseRequestId('tmdb:42'), {
    provider: 'tmdb',
    providerId: '42',
    season: null,
    episode: null,
    isMovie: true,
  });
});

test('tmdb: con stagione ed episodio', () => {
  assert.deepEqual(parseRequestId('tmdb:42:2:3'), {
    provider: 'tmdb',
    providerId: '42',
    season: 2,
    episode: 3,
    isMovie: false,
  });
});

test('tvdb: con stagione ed episodio', () => {
  assert.deepEqual(parseRequestId('tvdb:9:1:3'), {
    provider: 'tvdb',
    providerId: '9',
    season: 1,
    episode: 3,
    isMovie: false,
  });
});

test('tvdb: numero nudo è un film', () => {
  assert.deepEqual(parseRequestId('tvdb:9'), {
    provider: 'tvdb',
    providerId: '9',
    season: null,
    episode: null,
    isMovie: true,
  });
});

test('gli id imdb arrivano minuscoli, tmdb/tvdb come stringa numerica', () => {
  assert.equal(parseRequestId('TT123')?.providerId, 'tt123');
  assert.equal(parseRequestId('tmdb:042')?.providerId, '042');
  assert.equal(parseRequestId('tvdb:007')?.providerId, '007');
});

test('id vuoti o non parsabili tornano null', () => {
  for (const raw of ['', '   ', null, undefined, 'pippo', 'pippo:1', 'tmdb:abc', 'tvdb:x:1:1']) {
    assert.equal(parseRequestId(raw), null, `atteso null per ${JSON.stringify(raw)}`);
  }
});

test('prefissi sconosciuti e numeri nudi non sono richieste valide', () => {
  assert.equal(parseRequestId('foo:1:2'), null);
  assert.equal(parseRequestId('bar:7'), null);
  assert.equal(parseRequestId('tmdb:tt123'), null, 'prefisso e forma devono coincidere');
  assert.equal(parseRequestId('1399'), null);
  assert.equal(parseRequestId('imdb:42'), null, 'imdb: richiede un id tt…');
  assert.equal(parseRequestId('tt123:abc'), null);
});
