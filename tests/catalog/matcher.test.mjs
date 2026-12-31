import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const {
  lookupTitle,
  getCatalogStatus,
  loadCatalogFromDisk,
  reloadCatalog,
  __resetCatalogForTests,
} = await import('../../dist/catalog/matcher.js');

let dir;
const initialDir = process.env.CATALOG_DIR;

const entry = (overrides) => ({
  id: 1,
  name: 'Titolo',
  slug: 'titolo',
  type: 'movie',
  ...overrides,
});

function writeCatalog(entries, extra = {}) {
  const file = {
    version: 1,
    generatedAt: new Date().toISOString(),
    originRevision: 'rev-1',
    sites: { streamingcommunity: entries },
    ...extra,
  };
  fs.writeFileSync(path.join(dir, 'catalogs.json'), JSON.stringify(file));
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hany-catalog-'));
  process.env.CATALOG_DIR = dir;
  __resetCatalogForTests();
});

afterEach(() => {
  __resetCatalogForTests();
  process.env.CATALOG_DIR = initialDir;
  fs.rmSync(dir, { recursive: true, force: true });
});

test('file assente: nessun match e status non caricato', () => {
  assert.equal(lookupTitle('streamingcommunity', { name: 'Matrix' }, 'movie'), null);
  const status = getCatalogStatus();
  assert.deepEqual(status, {
    loaded: false,
    entries: 0,
    generatedAt: null,
    originRevision: null,
    stale: true,
  });
});

test('film: match esatto, anno che smista i remake, tipo obbligatorio', () => {
  writeCatalog([
    entry({ id: 1994, name: 'Matrix', slug: 'matrix', lastAirDate: '1999-03-30', score: 8.2 }),
    entry({ id: 9999, name: 'Matrix', slug: 'matrix-2021', lastAirDate: '2021-12-22', score: 7 }),
    entry({ id: 2008, name: 'Matrix Reloaded', slug: 'matrix-reloaded', lastAirDate: '2003-05-15' }),
  ]);

  assert.equal(lookupTitle('streamingcommunity', { name: 'Matrix', year: '1999' }, 'movie')?.id, 1994);
  assert.equal(lookupTitle('streamingcommunity', { name: 'Matrix', year: '2021' }, 'movie')?.id, 9999);
  assert.equal(lookupTitle('streamingcommunity', { name: 'Matrix', year: '1999' }, 'tv'), null);
  assert.equal(lookupTitle('streamingcommunity', { name: 'Matrix Reloaded' }, 'movie')?.id, 2008);
  assert.equal(lookupTitle('streamingcommunity', { name: 'Matrix Rivoluzioni' }, 'movie'), null);
});

test('serie: l\'anno non filtra (lastAirDate è l\'ultima messa in onda), stagioni esposte', () => {
  writeCatalog([
    entry({ id: 2270, name: 'Emily in Paris', slug: 'emily-in-paris', type: 'tv', lastAirDate: '2025-12-18', seasons: 4 }),
  ]);
  const hit = lookupTitle('streamingcommunity', { name: 'Emily in Paris', year: '2020' }, 'tv');
  assert.equal(hit?.id, 2270);
  assert.equal(hit?.seasons, 4);
  assert.equal(lookupTitle('streamingcommunity', { name: 'Emily in Paris' }, 'movie'), null);
});

test('match su titolo originale e normalizzazione (accenti, punteggiatura)', () => {
  writeCatalog([
    entry({ id: 50, name: "L'ultimo", slug: 'lultimo', lastAirDate: '2024-01-01' }),
    entry({ id: 51, name: 'Perché no', slug: 'perche-no', type: 'tv' }),
  ]);
  assert.equal(
    lookupTitle('streamingcommunity', { name: 'The Last', originalName: "L'ultimo" }, 'movie')?.id,
    50
  );
  assert.equal(lookupTitle('streamingcommunity', { name: 'perche no' }, 'tv')?.id, 51);
});

test('status: voci, revisione, generatedAt e stale col tempo', () => {
  const old = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
  writeCatalog([entry({ id: 1 }), entry({ id: 2, slug: 'due', type: 'tv' })], {
    generatedAt: old,
    originRevision: 'rev-old',
  });
  assert.equal(loadCatalogFromDisk(), true);
  const status = getCatalogStatus();
  assert.equal(status.loaded, true);
  assert.equal(status.entries, 2);
  assert.equal(status.generatedAt, old);
  assert.equal(status.originRevision, 'rev-old');
  assert.equal(status.stale, true);
  assert.equal(getCatalogStatus(72 * 60 * 60 * 1000).stale, false);
});

test('file corrotto: catalogo non caricato, nessun crash', () => {
  fs.writeFileSync(path.join(dir, 'catalogs.json'), '{non json');
  assert.equal(loadCatalogFromDisk(), false);
  assert.equal(lookupTitle('streamingcommunity', { name: 'Matrix' }, 'movie'), null);
});

test('reloadCatalog rilegge il file aggiornato', () => {
  writeCatalog([entry({ id: 1, name: 'Primo', slug: 'primo' })]);
  assert.equal(lookupTitle('streamingcommunity', { name: 'Primo' }, 'movie')?.id, 1);
  writeCatalog([entry({ id: 2, name: 'Secondo', slug: 'secondo' })]);
  assert.equal(lookupTitle('streamingcommunity', { name: 'Secondo' }, 'movie'), null, 'resta in memoria il vecchio');
  assert.equal(reloadCatalog(), true);
  assert.equal(lookupTitle('streamingcommunity', { name: 'Secondo' }, 'movie')?.id, 2);
  assert.equal(lookupTitle('streamingcommunity', { name: 'Primo' }, 'movie'), null);
});
