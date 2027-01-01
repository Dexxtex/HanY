/**
 * Catalogo offline in memoria: caricato dal file su disco (`CATALOG_DIR`,
 * default `data`) e aggiornato da `remote.ts`. Il catalogo accelera i match
 * positivi, non dichiara mai che un titolo non esiste: se non c'è, il provider
 * ricade sulla ricerca live.
 */
import fs from 'node:fs';
import path from 'node:path';
import { normalizeTitleKey, yearOf, type TitleMeta } from '../providers/core/media-meta.js';
import type { CatalogEntry, CatalogFile, CatalogSite } from './types.js';

export const CATALOG_VERSION = 1;
export const CATALOG_STALE_MS = 36 * 60 * 60 * 1000;

interface CatalogState {
  file: CatalogFile | null;
  generatedAt: string | null;
  loadedAt: number;
  indexes: Map<CatalogSite, Map<string, CatalogEntry[]>>;
  byId: Map<CatalogSite, Map<string, CatalogEntry>>;
}

const emptyState = (): CatalogState => ({ file: null, generatedAt: null, loadedAt: 0, indexes: new Map(), byId: new Map() });
let state: CatalogState = emptyState();
let triedDiskLoad = false;

export function catalogDir(): string {
  return path.resolve(process.env.CATALOG_DIR || 'data');
}

export function catalogFilePath(): string {
  return path.join(catalogDir(), 'catalogs.json');
}

function isValidCatalogFile(value: unknown): value is CatalogFile {
  if (!value || typeof value !== 'object') return false;
  const file = value as Partial<CatalogFile>;
  return typeof file.version === 'number' && !!file.sites && typeof file.sites === 'object';
}

function buildIndex(entries: CatalogEntry[]): Map<string, CatalogEntry[]> {
  const index = new Map<string, CatalogEntry[]>();
  for (const entry of entries) {
    if (!entry || entry.id == null || !entry.name || !entry.slug) continue;
    const key = normalizeTitleKey(entry.name);
    if (!key) continue;
    const list = index.get(key);
    if (list) list.push(entry);
    else index.set(key, [entry]);
  }
  return index;
}

function stateFromFile(file: CatalogFile): CatalogState {
  const indexes = new Map<CatalogSite, Map<string, CatalogEntry[]>>();
  const byId = new Map<CatalogSite, Map<string, CatalogEntry>>();
  for (const [site, entries] of Object.entries(file.sites || {})) {
    if (!Array.isArray(entries)) continue;
    indexes.set(site as CatalogSite, buildIndex(entries));
    const idMap = new Map<string, CatalogEntry>();
    for (const entry of entries) {
      if (entry && entry.id != null) idMap.set(String(entry.id), entry);
    }
    byId.set(site as CatalogSite, idMap);
  }
  return {
    file,
    generatedAt: typeof file.generatedAt === 'string' ? file.generatedAt : null,
    loadedAt: Date.now(),
    indexes,
    byId,
  };
}

/** Legge `catalogs.json` da disco. Un file assente o corrotto lascia il catalogo vuoto. */
export function loadCatalogFromDisk(): boolean {
  triedDiskLoad = true;
  try {
    const raw = fs.readFileSync(catalogFilePath(), 'utf8');
    const parsed = JSON.parse(raw);
    if (!isValidCatalogFile(parsed)) return false;
    state = stateFromFile(parsed);
    return true;
  } catch {
    state = emptyState();
    return false;
  }
}

function ensureLoaded(): CatalogFile | null {
  if (!state.file && !triedDiskLoad) loadCatalogFromDisk();
  return state.file;
}

/** Da chiamare dopo che `remote.ts` ha scritto un file nuovo. */
export function reloadCatalog(): boolean {
  triedDiskLoad = false;
  return loadCatalogFromDisk();
}

function compareIds(a: CatalogEntry, b: CatalogEntry): number {
  const left = Number(a.id);
  const right = Number(b.id);
  if (Number.isFinite(left) && Number.isFinite(right)) return left - right;
  return String(a.id).localeCompare(String(b.id));
}

function entryYear(entry: CatalogEntry): number | null {
  if (entry.year != null && Number.isFinite(Number(entry.year))) return Number(entry.year);
  const year = yearOf(entry.lastAirDate);
  return year ? Number(year) : null;
}

/**
 * Match esatto per titolo normalizzato (nome o titolo originale), filtrato per
 * tipo. Per i film l'anno smista i remake (tolleranza 1 anno); per le serie
 * `lastAirDate` è l'ultima messa in onda, non l'anno d'inizio: non si usa.
 */
export function lookupTitle(
  site: CatalogSite,
  meta: TitleMeta,
  kind: 'movie' | 'tv'
): CatalogEntry | null {
  const file = ensureLoaded();
  if (!file) return null;
  const index = state.indexes.get(site);
  if (!index) return null;

  const keys = new Set(
    [meta.name, meta.originalName].map((value) => normalizeTitleKey(value)).filter(Boolean)
  );
  if (!keys.size) return null;

  const candidates: CatalogEntry[] = [];
  for (const key of keys) {
    for (const entry of index.get(key) || []) {
      if (entry.type !== kind) continue;
      if (!candidates.includes(entry)) candidates.push(entry);
    }
  }
  if (!candidates.length) return null;

  let filtered = candidates;
  if (meta.year) {
    const wantedYear = Number(yearOf(meta.year));
    if (Number.isFinite(wantedYear)) {
      filtered = candidates.filter((entry) => {
        // Per le serie l'anno si usa solo se il catalogo lo dichiara come anno
        // d'inizio (campo `year`, es. Alta); `lastAirDate` di StreamingCommunity
        // è l'ultima messa in onda e non va usato per filtrare.
        if (kind === 'tv' && entry.year == null) return true;
        const year = entryYear(entry);
        return year === null || Math.abs(year - wantedYear) <= 1;
      });
    }
  }
  if (!filtered.length) return null;

  filtered.sort((a, b) => {
    const yearA = entryYear(a);
    const yearB = entryYear(b);
    if (kind === 'movie' && meta.year && yearA !== null && yearB !== null) {
      const diff = Math.abs(yearA - Number(meta.year)) - Math.abs(yearB - Number(meta.year));
      if (diff) return diff;
    }
    const scoreDiff = Number(b.score || 0) - Number(a.score || 0);
    if (scoreDiff) return scoreDiff;
    return compareIds(a, b);
  });
  return filtered[0] || null;
}

/** Voce per id esatto (Guardaserie: l'id è il TMDB id della serie). */
export function lookupById(site: CatalogSite, id: string | number): CatalogEntry | null {
  const file = ensureLoaded();
  if (!file) return null;
  const numeric = Number(id);
  if (!Number.isInteger(numeric) || numeric <= 0) return null;
  return state.byId.get(site)?.get(String(numeric)) || null;
}

export interface CatalogStatus {
  loaded: boolean;
  entries: number;
  generatedAt: string | null;
  originRevision: string | null;
  stale: boolean;
}

export function getCatalogStatus(staleMs: number = CATALOG_STALE_MS): CatalogStatus {
  const file = ensureLoaded();
  if (!file) return { loaded: false, entries: 0, generatedAt: null, originRevision: null, stale: true };
  let entries = 0;
  for (const list of Object.values(file.sites || {})) {
    if (Array.isArray(list)) entries += list.length;
  }
  const generatedAt = state.generatedAt;
  const generatedMs = generatedAt ? Date.parse(generatedAt) : NaN;
  const stale = !Number.isFinite(generatedMs) || Date.now() - generatedMs > staleMs;
  return {
    loaded: true,
    entries,
    generatedAt,
    originRevision: file.originRevision || null,
    stale,
  };
}

/** Solo per i test: azzera lo stato e obbliga una nuova lettura da disco. */
export function __resetCatalogForTests(): void {
  state = emptyState();
  triedDiskLoad = false;
}
