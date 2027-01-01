#!/usr/bin/env node
/**
 * Catalogo offline unico (StreamingCommunity + Guardaserie + Alta + Mediaset + RaiPlay)
 * scritto in `CATALOG_OUT_DIR/catalogs.json` (default `data`).
 *
 * StreamingCommunity: `/api/catalog?mode=archive&page=N` (60/pagina); delta da
 * `originRevision` + `sort=created_at`; crawl completo a partizioni
 * `type × year` (e `score` per i bucket oltre il tetto di 1000 risultati).
 * Guardaserie: sitemap `serie-*.xml` (id = TMDB id, `lastmod`), 1 indice + 2 file.
 * Mediaset: feed ThePlatform serie + film (`byProgramType=movie`), scartando
 * le voci con diritti SVOD/Infinity.
 * RaiPlay: pagine categoria (`WashiContext`), solo programmi (film/serie) con
 * `path_id` JSON.
 *
 * Le fonti hanno delta indipendenti: se una non è cambiata si riusa il suo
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
export const ALTA_DEFAULT_BASE_URL = 'https://alta.altadefinizionex.boats';
export const ALTA_PAGE_SIZE = 60;
export const ALTA_DELTA_MAX_PAGES = 20;
export const ALTA_MIN_ENTRIES = 1000;
export const MEDIASET_FEED_BASE_URL = 'https://feed.entertainment.tv.theplatform.eu/f/PR1GhC';
export const MEDIASET_PAGE_SIZE = 500;
export const MEDIASET_MIN_ENTRIES = 1000;
export const RAIPLAY_DEFAULT_BASE_URL = 'https://www.raiplay.it';
export const RAIPLAY_MIN_ENTRIES = 1500;
export const RAIPLAY_CATEGORY_PAGES = [
  '/programmi',
  '/serieitaliane',
  '/serieinternazionali',
  '/film',
  '/sport',
  '/crime',
  '/original',
  '/documentari',
  '/bambini',
  '/teen',
  '/musica-e-teatro',
  '/techerai',
  '/scuola-e-learning',
  '/sostenibilita',
  '/raiitaly',
];
const FETCH_TIMEOUT_MS = 15000;

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function createProxyFetch(proxyUrl) {
  const proxy = String(proxyUrl || '').trim();
  if (!proxy) return null;
  if (/^socks/i.test(proxy)) {
    const [{ SocksProxyAgent }, nodeFetchModule] = await Promise.all([
      import('socks-proxy-agent'),
      import('node-fetch'),
    ]);
    const agent = new SocksProxyAgent(proxy);
    const nodeFetch = nodeFetchModule.default || nodeFetchModule;
    return (url, options = {}) => nodeFetch(url, { ...options, agent });
  }
  if (/^https?:\/\//i.test(proxy)) {
    const { ProxyAgent, fetch: undiciFetch } = await import('undici');
    const dispatcher = new ProxyAgent(proxy);
    return (url, options = {}) => undiciFetch(url, { ...options, dispatcher });
  }
  throw new Error('proxy non valido: serve socks5h://, socks5:// o http(s)://');
}

function redactProxyError(message, proxyUrl) {
  let text = String(message || '');
  const raw = String(proxyUrl || '').trim();
  if (raw) text = text.split(raw).join('[proxy]');
  return text
    .replace(/(socks5h?:\/\/)[^@\s/]+@/gi, '$1***@')
    .replace(/(https?:\/\/)[^@\s/]+@/gi, '$1***@');
}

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

/** Voce AltaDefinizione dal JSON di /api/v1/web/archive. */
export function compactAltaEntry(raw) {
  if (!raw || raw.id == null || !raw.title || !raw.slug) return null;
  const kind = String(raw.kind || '').toLowerCase();
  const entry = {
    id: Number(raw.id),
    name: String(raw.title).trim(),
    slug: String(raw.slug).trim(),
    type: kind === 'series' || kind === 'tv' ? 'tv' : 'movie',
  };
  const year = Number(raw.year);
  if (Number.isInteger(year) && year > 1900) entry.year = year;
  if (typeof raw.imdbId === 'string' && /^tt\d{4,12}$/.test(raw.imdbId)) entry.imdbId = raw.imdbId;
  const rating = Number(raw.rating);
  if (Number.isFinite(rating) && rating > 0) entry.score = Math.round(rating * 10) / 10;
  return entry;
}

function normalizeMediasetPageUrl(raw) {
  if (!raw) return null;
  let value = String(raw).trim();
  if (value.startsWith('//')) value = `https:${value}`;
  try {
    const url = new URL(value);
    if (!/^(?:www\.)?mediasetinfinity\.mediaset\.it$/i.test(url.hostname)) return null;
    return url.href;
  } catch {
    return null;
  }
}

/** Voce Mediaset dai feed ThePlatform (film o serie, senza diritti SVOD/Infinity). */
export function compactMediasetEntry(raw) {
  if (!raw) return null;
  const guid = String(raw.guid || '').trim().toUpperCase();
  if (!/^(?:F|SE)[A-Z0-9]+$/i.test(guid)) return null;
  const programType = String(raw.programType || '').toLowerCase();
  const type = programType === 'movie' ? 'movie' : programType === 'series' ? 'tv' : null;
  if (!type) return null;
  const rights = Array.isArray(raw['mediasetprogram$channelsRights']) ? raw['mediasetprogram$channelsRights'] : [];
  if (rights.some((right) => /SVOD|Infinity/i.test(String(right)))) return null;
  const rawPage = type === 'movie'
    ? (raw['mediasetprogram$videoPageUrl'] || raw['mediasetprogram$pageUrl'])
    : (raw['mediasetprogram$pageUrl'] || raw['mediasetprogram$videoPageUrl']);
  const pageUrl = normalizeMediasetPageUrl(rawPage);
  if (!pageUrl || !pageUrl.toUpperCase().includes(guid)) return null;
  const name = String(raw.title || '').trim();
  if (!name) return null;
  const slug = new URL(pageUrl).pathname.split('/').filter(Boolean).pop() || guid;
  const entry = { id: guid, name, slug, type, pageUrl };
  const year = Number(raw.year);
  if (Number.isInteger(year) && year > 1900) entry.year = year;
  return entry;
}

export function mergeMediasetEntries(entries) {
  const map = new Map();
  for (const entry of entries || []) {
    if (entry && entry.id != null) map.set(String(entry.id), entry);
  }
  return [...map.values()].sort((a, b) => String(a.id).localeCompare(String(b.id)));
}

/** Voce RaiPlay da card WashiContext/search: solo programmi/film, non raccolte. */
export function compactRaiplayEntry(raw, baseUrl = RAIPLAY_DEFAULT_BASE_URL) {
  if (!raw) return null;
  const pathId = String(raw.path_id || '').trim();
  if (!/^\/(?:programmi|film)\/.+\.json$/i.test(pathId)) return null;
  const rawType = String(raw.type || '').trim().toLowerCase();
  if (rawType && !rawType.includes('programma')) return null;
  const tipo = String(raw.tipo || '').trim().toLowerCase();
  if (tipo && tipo !== 'programma') return null;
  let name = String(raw.title || raw.titolo || raw.name || '').trim();
  if (!name) return null;
  let year;
  const rawYear = Number(raw.year);
  if (Number.isInteger(rawYear) && rawYear > 1900 && rawYear < 2100) year = rawYear;
  const yearMatch = name.match(/\s*\(((?:19|20)\d{2})\)\s*$/);
  if (yearMatch) {
    year = Number(yearMatch[1]);
    name = name.slice(0, yearMatch.index).trim();
  }
  const typology = String(raw.typology || raw.tipologia || '').trim().toLowerCase();
  const type = typology === 'film' ? 'movie' : 'tv';
  const slug = pathId.replace(/^\/+/, '').replace(/\.json$/i, '');
  const entry = {
    id: pathId,
    name,
    slug,
    type,
    pageUrl: `${String(baseUrl).replace(/\/+$/, '')}${pathId}`,
  };
  if (year) entry.year = year;
  return entry;
}

export function mergeRaiplayEntries(entries) {
  const map = new Map();
  for (const entry of entries || []) {
    if (entry && entry.id != null) map.set(String(entry.id), entry);
  }
  return [...map.values()].sort((a, b) => String(a.id).localeCompare(String(b.id)));
}

export function buildMergedCatalogFile({ streamingcommunity, guardaserie, altadefinizione, mediaset, raiplay, originRevision, generatedAt, previous }) {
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
  if (altadefinizione) file.sites.altadefinizione = altadefinizione;
  if (mediaset) file.sites.mediaset = mediaset;
  if (raiplay) file.sites.raiplay = raiplay;
  if (originRevision) file.originRevision = originRevision;
  return file;
}

async function crawlRaiPlayPages(request, baseUrl, pages, log) {
  const byId = new Map();
  for (const page of pages) {
    const res = await request(`${baseUrl}${page}`, {
      headers: { accept: 'text/html,application/xhtml+xml,*/*;q=0.8' },
    });
    const html = await res.text();
    const match = html.match(/window\.WashiContext\s*=\s*(\{[\s\S]*?\});?\s*<\/script>/);
    if (!match) throw new Error(`RaiPlay ${page}: WashiContext assente`);
    let context;
    try {
      context = JSON.parse(match[1]);
    } catch {
      throw new Error(`RaiPlay ${page}: WashiContext non valido`);
    }
    const walk = (value) => {
      if (!value || typeof value !== 'object') return;
      if (Array.isArray(value)) {
        for (const item of value) walk(item);
        return;
      }
      if (typeof value.path_id === 'string') {
        const entry = compactRaiplayEntry(value, baseUrl);
        if (entry) {
          const existing = byId.get(entry.id);
          if (!existing || (existing.type !== 'movie' && entry.type === 'movie')) byId.set(entry.id, entry);
        }
      }
      for (const child of Object.values(value)) walk(child);
    };
    walk(context.fasce);
    log(`catalogo RaiPlay: ${page} → ${byId.size} voci`);
  }
  return [...byId.values()].sort((a, b) => String(a.id).localeCompare(String(b.id)));
}

async function crawlMediasetFeed(request, baseUrl, feedName, params, label) {
  const items = [];
  let start = 1;
  let total = 0;
  let seen = 0;
  for (;;) {
    const url = new URL(`${baseUrl}/${feedName}`);
    for (const [key, value] of Object.entries(params || {})) {
      if (value !== undefined && value !== '') url.searchParams.set(key, String(value));
    }
    url.searchParams.set('range', `${start}-${start + MEDIASET_PAGE_SIZE - 1}`);
    if (start === 1) url.searchParams.set('count', 'true');
    const res = await request(url.href);
    const body = await res.json();
    if (start === 1) {
      total = Number(body?.totalResults) || 0;
      if (!total) throw new Error(`feed ${label} senza totalResults`);
    }
    const entries = Array.isArray(body?.entries) ? body.entries : [];
    if (!entries.length) break;
    seen += entries.length;
    for (const entry of entries) {
      const compact = compactMediasetEntry(entry);
      if (compact) items.push(compact);
    }
    start += entries.length;
    if (start > total) break;
  }
  if (seen < total) throw new Error(`feed ${label} incompleto: ${seen}/${total}`);
  return { entries: items, seen, total };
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
  const skipSites = new Set(
    String(options.skipSites ?? process.env.CATALOG_SKIP_SITES ?? '')
      .split(',')
      .map((site) => site.trim().toLowerCase())
      .filter(Boolean)
  );
  const altaBaseUrl = String(
    options.altaBaseUrl || process.env.ALTADEFINIZIONE_BASE_URL || ALTA_DEFAULT_BASE_URL
  ).replace(/\/+$/, '');
  const minAltaEntries = Number(options.minAltaEntries ?? ALTA_MIN_ENTRIES);
  const mediasetFeedBaseUrl = String(
    options.mediasetBaseUrl || process.env.MEDIASET_FEED_BASE_URL || MEDIASET_FEED_BASE_URL
  ).replace(/\/+$/, '');
  const minMediasetEntries = Number(options.minMediasetEntries ?? MEDIASET_MIN_ENTRIES);
  const raiplayBaseUrl = String(
    options.raiplayBaseUrl || process.env.RAIPLAY_BASE_URL || RAIPLAY_DEFAULT_BASE_URL
  ).replace(/\/+$/, '');
  const minRaiplayEntries = Number(options.minRaiplayEntries ?? RAIPLAY_MIN_ENTRIES);
  const raiplayPages = Array.isArray(options.raiplayPages) && options.raiplayPages.length
    ? options.raiplayPages.map(String)
    : [...RAIPLAY_CATEGORY_PAGES];
  const guardaserieProxyUrl = String(
    options.guardaserieProxyUrl ?? process.env.GUARDASERIE_PROXY_URL ?? process.env.CATALOG_PROXY_URL ?? ''
  ).trim();
  const log = options.log || ((...args) => console.log(...args));

  const previous = await loadPrevious({ previousUrl, previousFile, catalogFile });
  const previousSC = Array.isArray(previous?.sites?.streamingcommunity) ? previous.sites.streamingcommunity : [];
  const previousGS = Array.isArray(previous?.sites?.guardaserie) ? previous.sites.guardaserie : [];
  const previousAlta = Array.isArray(previous?.sites?.altadefinizione) ? previous.sites.altadefinizione : [];
  const previousMediaset = Array.isArray(previous?.sites?.mediaset) ? previous.sites.mediaset : [];
  const previousRaiplay = Array.isArray(previous?.sites?.raiplay) ? previous.sites.raiplay : [];
  const previousRevision = previous?.originRevision || '';
  const previousSCJson = JSON.stringify(previousSC);
  const previousGSJson = JSON.stringify(previousGS);
  const previousAltaJson = JSON.stringify(previousAlta);
  const previousMediasetJson = JSON.stringify(previousMediaset);
  const previousRaiplayJson = JSON.stringify(previousRaiplay);

  let requests = 0;
  const lastByHost = new Map();
  const request = async (url, options = {}) => {
    const host = new URL(url).host;
    const last = lastByHost.get(host) ?? 0;
    const wait = intervalMs - (Date.now() - last);
    if (last > 0 && wait > 0) await sleep(wait);
    lastByHost.set(host, Date.now());
    requests += 1;
    const fetchImpl = options.proxyFetch || fetch;
    let res;
    try {
      res = await fetchImpl(url, {
        method: options.method || 'GET',
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        headers: {
          'user-agent': UA,
          accept: 'application/json,application/xml,text/xml,*/*;q=0.8',
          'accept-language': 'it-IT,it;q=0.9',
          ...(options.headers || {}),
        },
        body: options.body,
      });
    } catch (error) {
      if (options.proxyFetch) {
        throw new Error(redactProxyError(error?.message || String(error), guardaserieProxyUrl));
      }
      throw error;
    }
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
  let gsEntries;
  let gsChanged = false;
  if (skipSites.has('guardaserie')) {
    gsEntries = previousGS;
    log(`guardaserie: saltato (CATALOG_SKIP_SITES), ${gsEntries.length} serie precedenti mantenute`);
  } else {
    const gsProxyFetch = guardaserieProxyUrl ? await createProxyFetch(guardaserieProxyUrl) : null;
    if (gsProxyFetch) log('guardaserie: proxy configurato');
    const gsRequest = (url) => request(url, { proxyFetch: gsProxyFetch });
    const gsIndexXml = await (await gsRequest(`${gsBaseUrl}/sitemap.xml`)).text();
    const gsSitemaps = parseGuardaserieSitemapIndex(gsIndexXml);
    if (!gsSitemaps.length) throw new Error('sitemap guardaserie senza serie-*.xml');
    const gsById = new Map();
    for (const url of gsSitemaps) {
      const xml = await (await gsRequest(url)).text();
      for (const entry of parseGuardaserieSeriesSitemap(xml)) gsById.set(entry.id, entry);
    }
    gsEntries = [...gsById.values()].sort((a, b) => a.id - b.id);
    if (gsEntries.length < minGsSeries) {
      throw new Error(`catalogo guardaserie incompleto: ${gsEntries.length} serie (minimo ${minGsSeries})`);
    }
    gsChanged = JSON.stringify(gsEntries) !== previousGSJson;
    log(`guardaserie: ${gsChanged ? 'aggiornato' : 'invariato'}, ${gsEntries.length} serie`);
  }

  // ---------------------------------------------------------------------------
  // AltaDefinizione (/api/v1/web/archive, 60 per pagina, sort=data-di-aggiunta)
  // ---------------------------------------------------------------------------
  const fetchAltaPage = async (offset, withCount) => {
    const url = new URL('/api/v1/web/archive', altaBaseUrl);
    url.searchParams.set('limit', String(ALTA_PAGE_SIZE));
    url.searchParams.set('offset', String(offset));
    url.searchParams.set('sort', 'data-di-aggiunta');
    if (withCount) url.searchParams.set('count', '1');
    const res = await request(url.href);
    const body = await res.json();
    return {
      items: (Array.isArray(body?.items) ? body.items : []).map(compactAltaEntry).filter(Boolean),
      count: Number(body?.count) || 0,
    };
  };
  const firstAlta = await fetchAltaPage(0, true);
  const altaCount = firstAlta.count;
  const previousAltaIds = new Set(previousAlta.map((entry) => Number(entry.id)));
  let altaEntries;
  let altaMode;
  if (
    !full &&
    previousAlta.length &&
    altaCount === previousAlta.length &&
    firstAlta.items.every((entry) => previousAltaIds.has(Number(entry.id)))
  ) {
    altaEntries = previousAlta;
    altaMode = 'unchanged';
  } else {
    let delta = null;
    if (!full && previousAlta.length && firstAlta.items.some((entry) => !previousAltaIds.has(Number(entry.id)))) {
      const fresh = [...firstAlta.items];
      let pageItems = firstAlta.items;
      let offset = 0;
      let pages = 1;
      let hitCap = false;
      while (pageItems.some((entry) => !previousAltaIds.has(Number(entry.id)))) {
        if (pages >= ALTA_DELTA_MAX_PAGES) {
          hitCap = true;
          break;
        }
        offset += ALTA_PAGE_SIZE;
        if (offset >= altaCount) break;
        const next = await fetchAltaPage(offset, false);
        if (!next.items.length) break;
        pages += 1;
        pageItems = next.items;
        fresh.push(...pageItems);
      }
      if (!hitCap) {
        const merged = mergeEntries(previousAlta, fresh);
        if (merged.length === altaCount) {
          delta = merged;
          log(`altadefinizione delta: ${pages} pagine, ${merged.length} voci`);
        }
      }
    }
    if (delta) {
      altaEntries = delta;
      altaMode = 'delta';
    } else {
      altaMode = 'full';
      const collected = [...firstAlta.items];
      for (let offset = ALTA_PAGE_SIZE; offset < altaCount; offset += ALTA_PAGE_SIZE) {
        const page = await fetchAltaPage(offset, false);
        if (!page.items.length) break;
        collected.push(...page.items);
        if ((offset / ALTA_PAGE_SIZE) % 50 === 0) log(`crawl Alta: offset ${offset}, ${collected.length} voci`);
      }
      altaEntries = mergeEntries([], collected);
      if (altaCount && altaEntries.length < altaCount) {
        throw new Error(`catalogo altadefinizione incompleto: ${altaEntries.length}/${altaCount} voci`);
      }
      log(`altadefinizione crawl completo: ${altaEntries.length} voci`);
    }
  }
  if (altaEntries.length < minAltaEntries) {
    throw new Error(`catalogo altadefinizione incompleto: ${altaEntries.length} voci (minimo ${minAltaEntries})`);
  }
  const altaChanged = JSON.stringify(altaEntries) !== previousAltaJson;
  log(`altadefinizione: ${altaChanged ? 'aggiornato' : 'invariato'}, ${altaEntries.length} voci (${altaMode})`);

  // ---------------------------------------------------------------------------
  // Mediaset Infinity (feed ThePlatform serie + film, solo voci free)
  // ---------------------------------------------------------------------------
  const mediasetSeriesFeed = await crawlMediasetFeed(
    request,
    mediasetFeedBaseUrl,
    'mediaset-prod-all-series-v2',
    {},
    'mediaset serie'
  );
  const mediasetMoviesFeed = await crawlMediasetFeed(
    request,
    mediasetFeedBaseUrl,
    'mediaset-prod-all-programs-v2',
    { byProgramType: 'movie' },
    'mediaset film'
  );
  const mediasetEntries = mergeMediasetEntries([
    ...mediasetSeriesFeed.entries,
    ...mediasetMoviesFeed.entries,
  ]);
  if (mediasetEntries.length < minMediasetEntries) {
    throw new Error(`catalogo mediaset incompleto: ${mediasetEntries.length} voci (minimo ${minMediasetEntries})`);
  }
  const mediasetChanged = JSON.stringify(mediasetEntries) !== previousMediasetJson;
  log(
    `mediaset: ${mediasetChanged ? 'aggiornato' : 'invariato'}, ${mediasetEntries.length} voci ` +
    `(${mediasetSeriesFeed.seen}/${mediasetSeriesFeed.total} serie, ${mediasetMoviesFeed.seen}/${mediasetMoviesFeed.total} film letti)`
  );

  // ---------------------------------------------------------------------------
  // RaiPlay (pagine categoria WashiContext, solo programmi/film)
  // ---------------------------------------------------------------------------
  const raiplayEntries = await crawlRaiPlayPages(request, raiplayBaseUrl, raiplayPages, log);
  if (raiplayEntries.length < minRaiplayEntries) {
    throw new Error(`catalogo raiplay incompleto: ${raiplayEntries.length} voci (minimo ${minRaiplayEntries})`);
  }
  const raiplayChanged = JSON.stringify(raiplayEntries) !== previousRaiplayJson;
  log(`raiplay: ${raiplayChanged ? 'aggiornato' : 'invariato'}, ${raiplayEntries.length} voci`);

  const scChanged = JSON.stringify(scEntries) !== previousSCJson;
  const changed = scChanged || gsChanged || altaChanged || mediasetChanged || raiplayChanged || !previous;
  if (changed && !dryRun) {
    const file = buildMergedCatalogFile({
      streamingcommunity: scEntries,
      guardaserie: gsEntries,
      altadefinizione: altaEntries,
      mediaset: mediasetEntries,
      raiplay: raiplayEntries,
      originRevision: revision,
      previous,
    });
    fs.mkdirSync(path.dirname(path.resolve(catalogFile)), { recursive: true });
    const tmp = `${catalogFile}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(file)}\n`);
    fs.renameSync(tmp, catalogFile);
    log(`scritto ${catalogFile}: streamingcommunity ${scEntries.length}, guardaserie ${gsEntries.length}, altadefinizione ${altaEntries.length}, mediaset ${mediasetEntries.length}, raiplay ${raiplayEntries.length}`);
  } else if (!changed) {
    log('nessuna modifica: file non riscritto');
  } else {
    log(`dry-run: streamingcommunity ${scEntries.length}, guardaserie ${gsEntries.length}, altadefinizione ${altaEntries.length}, mediaset ${mediasetEntries.length}, raiplay ${raiplayEntries.length}`);
  }
  return {
    changed,
    mode: scMode,
    entries: scEntries.length + gsEntries.length + altaEntries.length + mediasetEntries.length + raiplayEntries.length,
    scEntries: scEntries.length,
    gsEntries: gsEntries.length,
    altaEntries: altaEntries.length,
    mediasetEntries: mediasetEntries.length,
    raiplayEntries: raiplayEntries.length,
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
