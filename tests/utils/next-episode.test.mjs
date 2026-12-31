import assert from 'node:assert/strict';
import { test } from 'node:test';

const { nextEpisodeId } = await import('../../dist/utils/next-episode.js');

// Il pre-cache dell'episodio successivo incrementa l'ultimo segmento dell'id.
// Un id senza episodio non ha un "successivo": incrementare l'ultimo numero
// scaldava un'altra opera.
test('nextEpisodeId incrementa l\'ultimo numero', () => {
  assert.equal(nextEpisodeId('tt123:1:5'), 'tt123:1:6');
  assert.equal(nextEpisodeId('tt123:1:9'), 'tt123:1:10');
  assert.equal(nextEpisodeId('tmdb:42:1:1'), 'tmdb:42:1:2');
  assert.equal(nextEpisodeId('tvdb:9:1:3'), 'tvdb:9:1:4');
  assert.equal(nextEpisodeId('tt123:1'), null, 'senza stagione non è un episodio completo');
});

test('nextEpisodeId non tocca i numeri in mezzo', () => {
  // Solo il numero finale: `1234567` non deve diventare `1234568`.
  assert.equal(nextEpisodeId('tt1234567:1:1'), 'tt1234567:1:2');
  assert.equal(nextEpisodeId('tmdb:42:3:9'), 'tmdb:42:3:10');
});

test('nextEpisodeId torna null se non c\'è un numero finale o manca l\'episodio', () => {
  assert.equal(nextEpisodeId('tt123:1:abc'), null);
  assert.equal(nextEpisodeId(''), null);
  // Un imdb id senza episodio incrementato era un altro film.
  assert.equal(nextEpisodeId('tt1234567'), null);
});
