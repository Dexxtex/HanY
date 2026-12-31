#!/usr/bin/env node
/**
 * Costruisce il catalogo offline di StreamingCommunity e lo scrive in
 * `CATALOG_OUT_DIR/catalogs.json` (default `data`).
 *
 * Fonte: `GET /api/catalog?mode=archive&page=N` (60 titoli a pagina).
 * Delta: l'API espone `originRevision`; se cambia si leggono le pagine
 * `sort=created_at` (dal più recente) finché non si ritrova un id noto, e si
 * uniscono alle voci esistenti. Un crawl completo (`--full`) gira una volta a
 * settimana per allineare anche modifiche e rimozioni.
 *
 * Uscita per la CI: `changed=true|false` in $GITHUB_OUTPUT.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const CATALOG_VERSION = 1;
export const DEFAULT_BASE_URL = 'https://streamingcornmunity.casa';
export const DEFAULT_INTERVAL_MS = 1000;
export const DELTA_MAX_PAGES = 20;
export const FULL_MAX_PAGES = 1000;
const FETCH_TIMEOUT_MS = 15000;

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Voce minima e stabile: solo i campi che servono al match/validazione. */
export function compactEntry(raw) {
  if (!raw || raw.id == null || !raw.name || !raw.slug) return null;
  const entry = {
    id: Number(raw.id),
    name: String(raw.name).trim(),
    slug: String(raw.slug).trim(),
    type: raw.type === 'tv' ? 'tv' : 'movie',
  };
  const date = String(raw.last_air_date || raw.last_air_date_it || '').match(/^\d{4}-\d{2}-\d{2}/);
  if (date) entry.lastAirDate = date[0];
  const seasons = Number(raw.seasons_count);
  if (Number.isFinite(seasons) && seasons > 0) entry.seasons = seasons;
  const score = Number(raw.score);
  if (Number.isFinite(score) && score > 0) entry.score = Math.round(score * 10) / 10;
  return entry;
}

export function mergeEntries(previous, fresh) {
  const map = new Map();
  for (const entry of previous || []) if (entry && entry.id != null) map.set(Number(entry.id), entry);
  for (const entry of fresh || []) if (entry && entry.id != null) map.set(Number(entry.id), entry);
  return [...map.values()].sort((a, b) => a.id - b.id);
}

export function buildCatalogFile({ entries, originRevision, generatedAt }) {
  const file = {
    version: CATALOG_VERSION,
    generatedAt: generatedAt || new Date().toISOString(),
    sites: { streamingcommunity: entries },
  };
  if (originRevision) file.originRevision = originRevision;
  return file;
}

export function entriesFromBody(body) {
  const titles = Array.isArray(body?.titles) ? body.titles : [];
  return titles.map(compactEntry).filter(Boolean);
}

function parseArgs(argv) {
  const args = { full: false, dryRun: false, maxPages: 0, previousFile: '', outDir: '' };
  for (const arg of argv) {
    if (arg === '--full') args.full = true;
    else if (arg === '--dry-run') args.dryRun = true;
    else if (arg.startsWith('--max-pages=')) args.maxPages = Number(arg.slice(12)) || 0;
    else if (arg.startsWith('--previous=')) args.previousFile = arg.slice(11);
    else if (arg.startsWith('--out=')) args.outDir = arg.slice(6);
  }
  return args;
}

async function loadPrevious({ previousUrl, previousFile }) {
  try {
    if (previousFile && fs.existsSync(previousFile)) {
      return JSON.parse(fs.readFileSync(previousFile, 'utf8'));
    }
    if (previousUrl) {
      const res = await fetch(previousUrl, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    }
  } catch (error) {
    console.warn(`catalogo precedente non leggibile: ${error?.message || error}`);
  }
  return null;
}

export async function runSync(options = {}) {
  const baseUrl = String(options.baseUrl || process.env.CATALOG_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const intervalMs = Number(options.intervalMs ?? process.env.CATALOG_INTERVAL_MS ?? DEFAULT_INTERVAL_MS);
  const outDir = options.outDir || process.env.CATALOG_OUT_DIR || 'data';
  const previousFile = options.previousFile ?? (process.env.CATALOG_PREVIOUS_FILE || '');
  const previousUrl = options.previousUrl ?? (process.env.CATALOG_PREVIOUS_URL || '');
  const full = Boolean(options.full);
  const dryRun = Boolean(options.dryRun);
  const maxPagesCap = Number(options.maxPages || 0) || (full ? FULL_MAX_PAGES : FULL_MAX_PAGES);
  const log = options.log || ((...args) => console.log(...args));

  const previous = await loadPrevious({ previousUrl, previousFile });
  const previousEntries = Array.isArray(previous?.sites?.streamingcommunity)
    ? previous.sites.streamingcommunity
    : [];
  const previousRevision = previous?.originRevision || '';
  const previousJson = previous ? JSON.stringify(previousEntries) : '';

  let requests = 0;
  let lastRequestAt = 0;
  const request = async (url) => {
    const wait = intervalMs - (Date.now() - lastRequestAt);
    if (requests > 0 && wait > 0) await sleep(wait);
    lastRequestAt = Date.now();
    requests += 1;
    const res = await fetch(url, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { 'user-agent': UA, accept: 'application/json', 'accept-language': 'it-IT,it;q=0.9' },
    });
    if (res.status === 403 || res.status === 429) {
      throw new Error(`HTTP ${res.status} su ${url}: stop immediato`);
    }
    if (!res.ok) throw new Error(`HTTP ${res.status} su ${url}`);
    return res;
  };

  const fetchPage = async (page, sort) => {
    const url = new URL('/api/catalog', baseUrl);
    url.searchParams.set('mode', 'archive');
    url.searchParams.set('page', String(page));
    if (sort) url.searchParams.set('sort', sort);
    const res = await request(url.href);
    const body = await res.json();
    return {
      entries: entriesFromBody(body),
      revision: String(body?.originRevision || res.headers.get('x-catalog-origin-revision') || ''),
      hasMore: body?.hasMore !== false && (Array.isArray(body?.titles) ? body.titles.length > 0 : false),
    };
  };

  // Prima pagina (dal più recente): dà la revisione corrente.
  const first = await fetchPage(1, 'created_at');
  const revision = first.revision;

  if (!full && previousEntries.length && previousRevision && revision === previousRevision) {
    log(`catalogo invariato (revisione ${revision})`);
    return { changed: false, mode: 'unchanged', entries: previousEntries.length, requests };
  }

  let entries;
  let mode;
  if (!full && previousEntries.length) {
    mode = 'delta';
    const known = new Set(previousEntries.map((entry) => Number(entry.id)));
    const fresh = [...first.entries];
    let page = 1;
    let pageEntries = first.entries;
    let hasMore = first.hasMore;
    let hitCap = false;
    while (pageEntries.some((entry) => !known.has(Number(entry.id))) && hasMore) {
      if (page >= DELTA_MAX_PAGES) {
        hitCap = true;
        break;
      }
      page += 1;
      const next = await fetchPage(page, 'created_at');
      pageEntries = next.entries;
      hasMore = next.hasMore;
      fresh.push(...pageEntries);
    }
    if (hitCap) {
      log(`delta oltre ${DELTA_MAX_PAGES} pagine: passo al crawl completo`);
      mode = 'full';
    } else {
      entries = mergeEntries(previousEntries, fresh);
      log(`delta: ${fresh.length} voci lette in ${page} pagine, ${entries.length} totali`);
    }
  }
  if (!entries) {
    mode = 'full';
    // Il crawl completo usa la sequenza di default (senza sort): la pagina 1
    // letta con created_at non è la stessa sequenza.
    let page = 1;
    const firstDefault = await fetchPage(1);
    const collected = [...firstDefault.entries];
    let hasMore = firstDefault.hasMore;
    while (hasMore && page < maxPagesCap) {
      page += 1;
      const next = await fetchPage(page);
      collected.push(...next.entries);
      hasMore = next.hasMore;
      if (page % 50 === 0) log(`crawl completo: pagina ${page}, ${collected.length} voci`);
    }
    entries = mergeEntries([], collected);
    log(`crawl completo: ${entries.length} voci in ${page} pagine`);
  }

  const entriesJson = JSON.stringify(entries);
  const changed = entriesJson !== previousJson;
  if (changed && !dryRun) {
    const file = buildCatalogFile({ entries, originRevision: revision });
    const target = path.join(outDir, 'catalogs.json');
    fs.mkdirSync(outDir, { recursive: true });
    const tmp = `${target}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(file)}\n`);
    fs.renameSync(tmp, target);
    log(`scritto ${target}: ${entries.length} voci, revisione ${revision}`);
  } else if (!changed) {
    log('nessuna modifica alle voci: file non riscritto');
  } else {
    log(`dry-run: ${entries.length} voci, cambiamento=${changed}`);
  }
  return { changed, mode, entries: entries.length, requests, revision };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const summary = await runSync({
    full: args.full,
    dryRun: args.dryRun,
    maxPages: args.maxPages,
    previousFile: args.previousFile || undefined,
    outDir: args.outDir || undefined,
  });
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(
      process.env.GITHUB_OUTPUT,
      `changed=${summary.changed}\nmode=${summary.mode}\nentries=${summary.entries}\nrequests=${summary.requests}\n`
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`sync catalogo fallito: ${error?.message || error}`);
    process.exit(1);
  });
}
