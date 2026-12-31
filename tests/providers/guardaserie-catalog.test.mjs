import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const catalogDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hany-gs-catalog-'));
fs.writeFileSync(
  path.join(catalogDir, 'catalogs.json'),
  JSON.stringify({
    version: 1,
    generatedAt: new Date().toISOString(),
    sites: {
      guardaserie: [{ id: 1396, name: 'breaking bad', slug: 'breaking-bad', type: 'tv', lastMod: '2026-12-05' }],
    },
  })
);
const initialCatalogDir = process.env.CATALOG_DIR;
process.env.CATALOG_DIR = catalogDir;
process.env.CATALOG_URL = '';

const calls = [];
const EMBED = `<script>window.masterPlaylist = { params: { 'token': 'gs', 'expires': '1', 'asn': '' }, url: 'https://vixsrc.to/playlist/1' }</script>`;
globalThis.fetch = async (input) => {
  const url = typeof input === 'string' ? input : String(input?.url || input);
  calls.push(url);
  if (url.includes('api.themoviedb.org/3/find/tt0903747')) {
    return new Response(
      JSON.stringify({ tv_results: [{ id: 1396, name: 'Breaking Bad', first_air_date: '2008-01-20' }] }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  }
  if (url.includes('vixsrc.to/api/tv/1396/1/1')) {
    return new Response(JSON.stringify({ src: '/embed/090?token=x' }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (url.includes('vixsrc.to/embed/090')) {
    return new Response(EMBED, { status: 200, headers: { 'content-type': 'text/html' } });
  }
  throw new Error(`fetch inatteso: ${url}`);
};

const { GuardaserieProvider } = await import('../../dist/providers/guardaserie.js');
const { __resetCatalogForTests } = await import('../../dist/catalog/matcher.js');

after(() => {
  process.env.CATALOG_DIR = initialCatalogDir;
  __resetCatalogForTests();
  fs.rmSync(catalogDir, { recursive: true, force: true });
});

test('catalogo Guardaserie: match per TMDB id e nessuna ricerca sul sito', async () => {
  __resetCatalogForTests();
  const provider = new GuardaserieProvider();
  const result = await provider.handleRequest(
    { id: 'tt0903747:1:1', provider: 'imdb', providerId: 'tt0903747', season: 1, episode: 1, isMovie: false },
    { enabled: true, proxyUrl: '', proxyPassword: '', tmdbApiKey: 'k', tvdbApiKey: '', tvdbPin: '' }
  );
  assert.equal(result.streams.length, 1);
  assert.equal(result.streams[0].title, 'Breaking Bad ITA');
  assert.equal(calls.some((u) => u.includes('guardaseriex.fun')), false, 'la ricerca GS non va chiamata col catalogo');
  assert.equal(calls.some((u) => u.includes('vixsrc.to/api/tv/1396/1/1')), true);
});
