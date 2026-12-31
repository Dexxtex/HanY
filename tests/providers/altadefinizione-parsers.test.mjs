import assert from 'node:assert/strict';
import { test } from 'node:test';

const {
  parseAltaSearch,
  parseAltaDetail,
  buildAltaEmbedUrl,
  flightTextFromHtml,
} = await import('../../dist/providers/altadefinizione-parsers.js');

function flightScript(flightText) {
  return `<script>self.__next_f.push([1,${JSON.stringify(flightText)}])</script>`;
}

function seriesHtml({ withPlayer = true } = {}) {
  const flight = `0:{"title":{"seasons":[{"number":1,"name":"Stagione 1","episodes":[{"number":1},{"number":2},{"number":3}]},{"number":2,"name":"Stagione 2","episodes":[{"number":1},{"number":2}]}],"downloadsEnabled":true}}`;
  return `<!DOCTYPE html><html><head><title>Demo Streaming - Serie TV</title></head><body>
    <h1 class="visually-hidden">Demo Serie</h1>
    <div class="trailer"><iframe src="https://v.vidxgo.co/9876543?content=trailer&amp;player=false" title="Trailer"></iframe></div>
    ${withPlayer ? '<iframe src="https://v.vidxgo.co/9876543/1/1?se=0" allowFullScreen referrerPolicy="origin" title="Demo Serie - Player"></iframe>' : ''}
    ${flightScript(flight)}
  </body></html>`;
}

function filmHtml() {
  const flight = `0:{"title":{"seasons":[],"downloadsEnabled":false}}`;
  return `<!DOCTYPE html><html><body>
    <h1 class="visually-hidden">Demo Film</h1>
    <iframe src="https://v.vidxgo.co/1234567" allowFullScreen referrerPolicy="origin" title="Demo Film - Player"></iframe>
    ${flightScript(flight)}
  </body></html>`;
}

test('parseAltaSearch: legge title/kind/year/href dalle card e ignora il resto', () => {
  const html = `
    <div class="movie" data-title="Non è una card valida" data-link="/x"></div>
    <a href="/azione/45821-the-fix-streaming.html" data-title="The Fix" data-id="45821" data-kind="movie" data-year="2026" data-imdb="5.8">
      <img src="x.jpg" alt="The Fix"/>
    </a>
    <a href="/serie-tv/27174-from-streaming.html" data-title="FROM" data-id="27174" data-kind="series" data-year="2022">
      <img src="y.jpg" alt="FROM"/>
    </a>
    <a href="/serie-tv/27174-from-streaming.html" data-title="FROM" data-id="27174" data-kind="series" data-year="2022">duplicato</a>
    <a href="/drammatico/45032-l&#x27;ultimo-streaming.html" data-title="L&#x27;ultimo" data-id="45032" data-kind="movie" data-year="2024">entità</a>
  `;
  const cards = parseAltaSearch(html);
  assert.equal(cards.length, 3, 'duplicati per link rimossi');
  assert.deepEqual(cards[0], {
    title: 'The Fix',
    link: '/azione/45821-the-fix-streaming.html',
    id: '45821',
    kind: 'movie',
    year: '2026',
  });
  assert.equal(cards[1].title, 'FROM');
  assert.equal(cards[1].kind, 'series');
  assert.equal(cards[2].title, "L'ultimo", 'entità HTML decodificate');
});

test('parseAltaDetail: serie con stagioni, player distinto dal trailer', () => {
  const detail = parseAltaDetail(seriesHtml());
  assert.deepEqual(detail, {
    name: 'Demo Serie',
    embedId: '9876543',
    isSeries: true,
    seasons: [
      { number: 1, episodeCount: 3 },
      { number: 2, episodeCount: 2 },
    ],
  });
});

test('parseAltaDetail: film con seasons vuoto e iframe senza stagione', () => {
  const detail = parseAltaDetail(filmHtml());
  assert.deepEqual(detail, {
    name: 'Demo Film',
    embedId: '1234567',
    isSeries: false,
    seasons: [],
  });
});

test('parseAltaDetail: senza iframe player non è una scheda valida', () => {
  assert.equal(parseAltaDetail(seriesHtml({ withPlayer: false })), null);
  assert.equal(parseAltaDetail('<html><body><h1>Solo titolo</h1></body></html>'), null);
});

test('flightTextFromHtml: concatena più blocchi e ignora quelli rotti', () => {
  const html = `<script>self.__next_f.push([1,"a"])</script><script>self.__next_f.push([1,"b\\"c"])</script>`;
  const text = flightTextFromHtml(html);
  assert.equal(text, 'ab"c');
});

test('buildAltaEmbedUrl: film, episodio, stagione o episodio inesistente', () => {
  const series = parseAltaDetail(seriesHtml());
  const film = parseAltaDetail(filmHtml());
  assert.equal(buildAltaEmbedUrl('https://v.vidxgo.co/', film, null, null), 'https://v.vidxgo.co/1234567');
  assert.equal(buildAltaEmbedUrl('https://v.vidxgo.co', series, 2, 1), 'https://v.vidxgo.co/9876543/2/1?se=0');
  assert.equal(buildAltaEmbedUrl('https://v.vidxgo.co', series, 3, 1), null, 'stagione 3 assente');
  assert.equal(buildAltaEmbedUrl('https://v.vidxgo.co', series, 1, 4), null, 'episodio 4 oltre i 3 della stagione');
  assert.equal(buildAltaEmbedUrl('https://v.vidxgo.co', series, null, null), null, 'serie senza stagione/episodio');
  assert.equal(buildAltaEmbedUrl('', film, null, null), null);
});
