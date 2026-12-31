#!/usr/bin/env node
/**
 * Catalogo offline unico (StreamingCommunity + Guardaserie) scritto in
 * `CATALOG_OUT_DIR/catalogs.json` (default `data`).
 *
 * StreamingCommunity: `/api/catalog?mode=archive&page=N` (60/pagina); delta da
 * `originRevision` + `sort=created_at`; crawl completo a partizioni
 * `type × year` (e `score` per i bucket oltre il tetto di 1000 risultati).
 * Guardaserie: sitemap `serie-*.xml` (id = TMDB id, `lastmod`), 1 indice + 2 file.
 *
 * Le due fonti hanno delta indipendenti: se una non è cambiata si riusa il suo
 * blocco precedente. Uscita CI: `changed=true|false` in $GITHUB_OUTPUT.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  GS_DEFAULT_BASE_URL,
  GS_MIN_SERIES,
  parseGuardaserieSitemapIndex,
  parseGuardaserieSeriesSitemap,
} from './sync-guardaserie.mjs';

export const CATALOG_VERSION = 1;
export const DEFAULT_BASE_URL = 'https://streamingcornmunity.casa';
export const DEFAULT_INTERVAL_MS = 1000;
export const DELTA_MAX_PAGES = 20;
export const FULL_MAX_PAGES = 1000;
const FETCH_TIMEOUT_MS = 15000;

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Bucket `year` accettati dall'API: anni 2001+ e decenni 2000..1910. */
export function defaultYearFilters(nowYear = new Date().getUTCFullYear()) {
  const years = [];
  for (let year = nowYear; year >= 2001; year--) years.push(String(year));
  for (let year = 2000; year >= 1910; year -= 10) years.push(String(year));
  return years;
}

/** Voce StreamingCommunity minima e stabile. */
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

/** File di solo StreamingCommunity (usato dai test e come base). */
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

export function buildMergedCatalogFile({ streamingcommunity, guardaserie, originRevision, generatedAt, previous }) {
  const file = {
    ...(previous && typeof previous === 'object' ? previous : {}),
    version: CATALOG_VERSION,
    generatedAt: generatedAt || new Date().toISOString(),
    sites: {
      ...((previous && previous.sites) || {}),
      streamingcommunity,
      guardaserie,
    },
  };
  if (originRevision) file.originRevision = originRevision;
  return file;
}

function parseArgs(argv) {
  const args = { full: false, dryRun: false, maxPages: 0, previousFile: '', outDir: '', catalogFile: '' };
  for (const arg of argv) {
    if (arg === '--full') args.full = true;
    else if (arg === '--dry-run') args.dryRun = true;
    else if (arg.startsWith('--max-pages=')) args.maxPages = Number(arg.slice(12)) || 0;
    else if (arg.startsWith('--previous=')) args.previousFile = arg.slice(11);
    else if (arg.startsWith('--out=')) args.outDir = arg.slice(6);
    else if (arg.startsWith('--catalog=')) args.catalogFile = arg.slice(10);
  }
  return args;
}

async function loadPrevious({ previousUrl, previousFile, catalogFile }) {
  try {
    if (previousFile && fs.existsSync(previousFile)) {
      return JSON.parse(fs.readFileSync(previousFile, 'utf8'));
    }
    if (previousFile === '' && catalogFile && fs.existsSync(catalogFile)) {
      return JSON.parse(fs.readFileSync(catalogFile, 'utf8'));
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
  const gsBaseUrl = String(
    options.guardaserieBaseUrl || process.env.GUARDASERIE_BASE_URL || GS_DEFAULT_BASE_URL
  ).replace(/\/+$/, '');
  const intervalMs = Number(options.intervalMs ?? process.env.CATALOG_INTERVAL_MS ?? DEFAULT_INTERVAL_MS);
  const outDir = options.outDir || process.env.CATALOG_OUT_DIR || 'data';
  const catalogFile = options.catalogFile || process.env.CATALOG_FILE || path.join(outDir, 'catalogs.json');
  const previousFile = options.previousFile ?? (process.env.CATALOG_PREVIOUS_FILE || '');
  const previousUrl = options.previousUrl ?? (process.env.CATALOG_PREVIOUS_URL || '');
  const full = Boolean(options.full);
  const dryRun = Boolean(options.dryRun);
  const maxPagesCap = Number(options.maxPages || 0) || FULL_MAX_PAGES;
  const minGsSeries = Number(options.minGsSeries ?? GS_MIN_SERIES);
  const log = options.log || ((...args) => console.log(...args));

  const previous = await loadPrevious({ previousUrl, previousFile, catalogFile });
  const previousSC = Array.isArray(previous?.sites?.streamingcommunity) ? previous.sites.streamingcommunity : [];
  const previousGS = Array.isArray(previous?.sites?.guardaserie) ? previous.sites.guardaserie : [];
  const previousRevision = previous?.originRevision || '';
  const previousSCJson = JSON.stringify(previousSC);
  const previousGSJson = JSON.stringify(previousGS);

  let requests = 0;
  const lastByHost = new Map();
  const request = async (url) => {
    const host = new URL(url).host;
    const last = lastByHost.get(host) ?? 0;
    const wait = intervalMs - (Date.now() - last);
    if (last > 0 && wait > 0) await sleep(wait);
    lastByHost.set(host, Date.now());
    requests += 1;
    const res = await fetch(url, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { 'user-agent': UA, accept: 'application/json,application/xml,text/xml,*/*;q=0.8', 'accept-language': 'it-IT,it;q=0.9' },
    });
    if (res.status === 403 || res.status === 429) {
      throw new Error(`HTTP ${res.status} su ${url}: stop immediato`);
    }
    if (!res.ok) throw new Error(`HTTP ${res.status} su ${url}`);
    return res;
  };

  // ---------------------------------------------------------------------------
  // StreamingCommunity
  // ---------------------------------------------------------------------------
  const fetchPageWith = async (params, page) => {
    const url = new URL('/api/catalog', baseUrl);
    url.searchParams.set('mode', 'archive');
    url.searchParams.set('page', String(page));
    for (const [key, value] of Object.entries(params || {})) {
      if (value !== undefined && value !== '') url.searchParams.set(key, value);
    }
    const res = await request(url.href);
    const body = await res.json();
    return {
      entries: entriesFromBody(body),
      revision: String(body?.originRevision || res.headers.get('x-catalog-origin-revision') || ''),
      hasMore: body?.hasMore !== false && (Array.isArray(body?.titles) ? body.titles.length > 0 : false),
      totalCount: Number(body?.totalCount) || 0,
    };
  };
  const fetchPage = (page, sort) => fetchPageWith(sort ? { sort } : {}, page);

  const fetchWholePartition = async (params, firstResult) => {
    const first = firstResult || (await fetchPageWith(params, 1));
    const collected = [...first.entries];
    const total = first.totalCount;
    const pages = Math.min(FULL_MAX_PAGES, Math.max(1, Math.ceil(total / 60)));
    for (let page = 2; page <= pages && collected.length < total; page++) {
      const next = await fetchPageWith(params, page);
      if (!next.entries.length) break;
      collected.push(...next.entries);
    }
    return collected;
  };

  // Prima pagina (dal più recente): dà la revisione corrente.
  const first = await fetchPage(1, 'created_at');
  const revision = first.revision;

  let scEntries;
  let scMode;
  if (!full && previousSC.length && previousRevision && revision === previousRevision) {
    scEntries = previousSC;
    scMode = 'unchanged';
    log(`streamingcommunity invariato (revisione ${revision})`);
  } else {
    const known = new Set(previousSC.map((entry) => Number(entry.id)));
    let deltaEntries = null;
    if (!full && previousSC.length) {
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
      if (!hitCap) {
        deltaEntries = mergeEntries(previousSC, fresh);
        log(`streamingcommunity delta: ${fresh.length} voci in ${page} pagine, ${deltaEntries.length} totali`);
      } else {
        log(`streamingcommunity delta oltre ${DELTA_MAX_PAGES} pagine: passo al crawl completo`);
      }
    }
    if (deltaEntries) {
      scEntries = deltaEntries;
      scMode = 'delta';
    } else {
      scMode = 'full';
      const years = options.years || defaultYearFilters();
      const collected = [];
      let bucketsDone = 0;
      for (const type of ['movie', 'tv']) {
        for (const year of years) {
          const firstBucket = await fetchPageWith({ type, year }, 1);
          const total = firstBucket.totalCount;
          bucketsDone += 1;
          if (!total) continue;
          if (total <= 1000) {
            collected.push(...(await fetchWholePartition({ type, year }, firstBucket)));
          } else {
            let sum = 0;
            for (let score = 1; score <= 10; score++) {
              const firstScore = await fetchPageWith({ type, year, score: String(score) }, 1);
              sum += firstScore.totalCount;
              if (firstScore.totalCount > 0) {
                collected.push(
                  ...(await fetchWholePartition({ type, year, score: String(score) }, firstScore))
                );
              }
            }
            if (sum !== total) {
              throw new Error(`partizione incompleta ${type} ${year}: score ${sum}/${total}`);
            }
          }
          if (bucketsDone % 12 === 0) log(`crawl completo: ${bucketsDone} bucket, ${collected.length} voci lette`);
        }
      }
      scEntries = mergeEntries([], collected);
      const globalTotal = Number(first.totalCount) || 0;
      if (globalTotal && scEntries.length < globalTotal) {
        throw new Error(`catalogo streamingcommunity incompleto: ${scEntries.length}/${globalTotal} voci`);
      }
      log(`streamingcommunity crawl completo: ${scEntries.length} voci da ${years.length * 2} bucket`);
    }
  }

  // ---------------------------------------------------------------------------
  // Guardaserie (sitemap: indice + serie-*.xml)
  // ---------------------------------------------------------------------------
  const gsIndexXml = await (await request(`${gsBaseUrl}/sitemap.xml`)).text();
  const gsSitemaps = parseGuardaserieSitemapIndex(gsIndexXml);
  if (!gsSitemaps.length) throw new Error('sitemap guardaserie senza serie-*.xml');
  const gsById = new Map();
  for (const url of gsSitemaps) {
    const xml = await (await request(url)).text();
    for (const entry of parseGuardaserieSeriesSitemap(xml)) gsById.set(entry.id, entry);
  }
  const gsEntries = [...gsById.values()].sort((a, b) => a.id - b.id);
  if (gsEntries.length < minGsSeries) {
    throw new Error(`catalogo guardaserie incompleto: ${gsEntries.length} serie (minimo ${minGsSeries})`);
  }
  const gsChanged = JSON.stringify(gsEntries) !== previousGSJson;
  log(`guardaserie: ${gsChanged ? 'aggiornato' : 'invariato'}, ${gsEntries.length} serie`);

  const scChanged = JSON.stringify(scEntries) !== previousSCJson;
  const changed = scChanged || gsChanged || !previous;
  if (changed && !dryRun) {
    const file = buildMergedCatalogFile({
      streamingcommunity: scEntries,
      guardaserie: gsEntries,
      originRevision: revision,
      previous,
    });
    fs.mkdirSync(path.dirname(path.resolve(catalogFile)), { recursive: true });
    const tmp = `${catalogFile}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(file)}\n`);
    fs.renameSync(tmp, catalogFile);
    log(`scritto ${catalogFile}: streamingcommunity ${scEntries.length}, guardaserie ${gsEntries.length}`);
  } else if (!changed) {
    log('nessuna modifica: file non riscritto');
  } else {
    log(`dry-run: streamingcommunity ${scEntries.length}, guardaserie ${gsEntries.length}`);
  }
  return {
    changed,
    mode: scMode,
    entries: scEntries.length + gsEntries.length,
    scEntries: scEntries.length,
    gsEntries: gsEntries.length,
    requests,
    revision,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const summary = await runSync({
    full: args.full,
    dryRun: args.dryRun,
    maxPages: args.maxPages,
    previousFile: args.previousFile || undefined,
    outDir: args.outDir || undefined,
    catalogFile: args.catalogFile || undefined,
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
