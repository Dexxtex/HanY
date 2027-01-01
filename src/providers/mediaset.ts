/**
 * Mediaset Infinity (mediasetinfinity.mediaset.it): film e serie TV.
 *
 * Ricerca pubblica GraphQL (persisted query) e feed ThePlatform per gli episodi.
 * La riproduzione passa da EasyProxy: `/extractor/video.m3u8?host=mediaset&d=…`
 * risolve login, diritti e DRM lato proxy.
 */
import type {
  ProviderConfigBase,
  ProviderDescriptor,
  ProviderRequest,
  ProviderStreamResult,
  StreamProvider,
} from '../types/provider.js';
import {
  createCaches,
  fetchResource,
  getProviderUrl,
  parsePositiveInt,
  toAbsoluteUrl,
  type ProviderCaches,
} from './core/index.js';
import { normalizeTitleKey, resolveTitleMeta, type TitleMeta } from './core/media-meta.js';
import { buildEasyProxyExtractorUrl } from '../utils/easyproxy.js';
import { lookupTitle } from '../catalog/matcher.js';
import { debug } from '../utils/logger.js';

const descriptor: ProviderDescriptor = {
  id: 'mediaset',
  label: 'Mediaset Infinity',
  envEnabled: 'MEDIASET_ENABLED',
  configKey: 'mediasetEnabled',
  domainsKey: 'mediaset',
  description: 'Film, serie e programmi',
  requiresProxy: true,
};

const caches: ProviderCaches = createCaches();
const HASH_TTL_MS = 6 * 60 * 60 * 1000;
const SEARCH_TTL_MS = 6 * 60 * 60 * 1000;
const FEED_TTL_MS = 6 * 60 * 60 * 1000;
const TIMEOUT_MS = 10000;
const PAGE_TIMEOUT_MS = 15000;
const PROXY_KEY = 'mediaset';
const GRAPHQL_ENDPOINT = 'https://frontier.api-graph.mediaset.it/';
const FEED_BASE = 'https://feed.entertainment.tv.theplatform.eu/f/PR1GhC';
const SERIES_FEED = `${FEED_BASE}/mediaset-prod-all-series-v2`;
const PROGRAMS_FEED = `${FEED_BASE}/mediaset-prod-all-programs-v2`;
// Pagina pubblica che porta l'hashMap delle persisted query; l'hash di ricerca
// cambia a ogni deploy del sito, quindi si rilegge invece di fissarlo nel codice.
const HASH_PAGE_PATH = '/info/terms';
const MIN_SCORE = 60;

export interface MediasetCandidate {
  kind: 'movie' | 'series';
  guid: string;
  title: string;
  year?: number;
  pageUrl: string;
  paid: boolean;
}

interface RankedCandidate {
  candidate: MediasetCandidate;
  score: number;
}

const hashCache = new Map<string, { hash: string; expires: number }>();
const hashInflight = new Map<string, Promise<string | null>>();

function extractJsonObject(source: string, marker: string): string | null {
  const markerIndex = source.indexOf(marker);
  if (markerIndex < 0) return null;
  const start = source.indexOf('{', markerIndex + marker.length);
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < source.length; index += 1) {
    const char = source[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }
  return null;
}

function parseFlightChunks(flight: string): Map<string, string> {
  const chunks = new Map<string, string>();
  const buffer = Buffer.from(flight, 'utf8');
  const latin = buffer.toString('latin1');
  const header = /([0-9a-f]+):T([0-9a-f]+),/g;
  let match: RegExpExecArray | null;
  while ((match = header.exec(latin))) {
    const length = Number.parseInt(match[2], 16);
    if (!Number.isFinite(length)) continue;
    const start = match.index + match[0].length;
    chunks.set(match[1], buffer.subarray(start, start + length).toString('utf8'));
  }
  return chunks;
}

/** Estrae l'hash della persisted query `GetSearchPage` dal payload RSC della pagina. */
export function extractMediasetSearchHash(html: string): string | null {
  let flight = '';
  const pushRe = /self\.__next_f\.push\(\[1,("(?:\\.|[^"\\])*")\]\)/g;
  let match: RegExpExecArray | null;
  while ((match = pushRe.exec(html))) {
    try {
      flight += JSON.parse(match[1]);
    } catch {
      /* push non JSON: si prova con gli altri */
    }
  }
  if (!flight) return null;

  const rawHashMap = extractJsonObject(flight, '"hashMap":');
  if (!rawHashMap) return null;
  let hashMap: Record<string, unknown>;
  try {
    hashMap = JSON.parse(rawHashMap);
  } catch {
    return null;
  }

  const chunks = parseFlightChunks(flight);
  for (const [hash, value] of Object.entries(hashMap)) {
    if (typeof value !== 'string') continue;
    const ref = value.match(/^\$([0-9a-f]+)$/i);
    const document = ref ? chunks.get(ref[1]) || '' : value;
    if (/query\s+GetSearchPage\b/.test(document)) return hash;
  }
  return null;
}

async function getMediasetSearchHash(base: string): Promise<string | null> {
  const cached = hashCache.get(base);
  if (cached && cached.expires > Date.now()) return cached.hash;
  const pending = hashInflight.get(base);
  if (pending) return pending;

  const task = (async () => {
    const html = await fetchResource(`${base}${HASH_PAGE_PATH}`, caches, {
      ttlMs: 0,
      timeoutMs: PAGE_TIMEOUT_MS,
      proxyProvider: PROXY_KEY,
      headers: { accept: 'text/html,application/xhtml+xml,*/*;q=0.8' },
    });
    if (typeof html !== 'string') return null;
    const hash = extractMediasetSearchHash(html);
    if (hash) hashCache.set(base, { hash, expires: Date.now() + HASH_TTL_MS });
    return hash;
  })();
  hashInflight.set(base, task);
  try {
    return await task;
  } finally {
    hashInflight.delete(base);
  }
}

function searchRequestUrls(query: string, hash: string): string {
  const url = new URL(GRAPHQL_ENDPOINT);
  url.searchParams.set('extensions', JSON.stringify({ persistedQuery: { version: 1, sha256Hash: hash } }));
  url.searchParams.set(
    'variables',
    JSON.stringify({ first: 30, property: 'search', query, uxReference: 'filteredSearch' })
  );
  return url.toString();
}

async function fetchSearchResponse(query: string, hash: string, base: string): Promise<any> {
  return fetchResource(searchRequestUrls(query, hash), caches, {
    as: 'json',
    ttlMs: SEARCH_TTL_MS,
    timeoutMs: TIMEOUT_MS,
    proxyProvider: PROXY_KEY,
    headers: {
      accept: '*/*',
      origin: base,
      referer: `${base}/`,
      'x-m-platform': 'WEB',
      'x-m-property': 'MPLAY',
      'x-m-app-version': '1.10.0',
    },
  });
}

function hasGraphqlErrors(data: any): boolean {
  return Array.isArray(data?.errors) && data.errors.length > 0;
}

function collectSearchItems(data: any): any[] {
  const items: any[] = [];
  const seen = new Set<string>();
  const visit = (value: unknown): void => {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry);
      return;
    }
    const node = value as Record<string, unknown>;
    const typename = String(node.__typename || '');
    if ((typename === 'VideoItem' || typename === 'SeriesItem') && typeof node.guid === 'string') {
      if (!seen.has(node.guid)) {
        seen.add(node.guid);
        items.push(node);
      }
    }
    for (const child of Object.values(node)) visit(child);
  };
  visit(data?.data?.getSearchPage);
  return items;
}

async function searchMediasetItems(query: string, base: string): Promise<any[]> {
  let hash = await getMediasetSearchHash(base);
  if (!hash) return [];
  let data = await fetchSearchResponse(query, hash, base);
  if (hasGraphqlErrors(data)) {
    hashCache.delete(base);
    const refreshed = await getMediasetSearchHash(base);
    if (refreshed && refreshed !== hash) {
      hash = refreshed;
      data = await fetchSearchResponse(query, hash, base);
    }
  }
  if (hasGraphqlErrors(data)) {
    debug(2, 'Mediaset', 'ricerca GraphQL con errori', data.errors?.[0]?.message || '');
    return [];
  }
  return collectSearchItems(data);
}

function validPageUrl(value: unknown, base: string): string | null {
  if (typeof value !== 'string') return null;
  const absolute = toAbsoluteUrl(value, base);
  if (!absolute) return null;
  try {
    const url = new URL(absolute);
    const baseHost = new URL(base).hostname.toLowerCase();
    const host = url.hostname.toLowerCase();
    if (host !== baseHost && host !== `www.${baseHost}`) return null;
    return url.toString();
  } catch {
    return null;
  }
}

function yearFromDescription(value: unknown): number | undefined {
  const match = String(value || '').match(/\b(19|20)\d{2}\b/);
  return match ? Number(match[0]) : undefined;
}

function toCandidate(item: any, base: string): MediasetCandidate | null {
  const typename = String(item?.__typename || '');
  const cardLink = item?.cardLink && typeof item.cardLink === 'object' ? item.cardLink : {};
  const referenceType = String(cardLink.referenceType || '').toLowerCase();
  const pageUrl = validPageUrl(cardLink.value || item?.url, base);
  const title = String(item?.cardTitle || item?.title || '').trim();
  const guid = String(item?.guid || '').trim();
  if (!pageUrl || !title || !guid) return null;

  let kind: MediasetCandidate['kind'] | null = null;
  if (typename === 'SeriesItem' || referenceType === 'series' || /^SE\d+$/i.test(guid)) {
    kind = 'series';
  } else if (
    typename === 'VideoItem'
    && (referenceType === 'movie' || /\/movie\//i.test(pageUrl))
  ) {
    kind = 'movie';
  }
  if (!kind) return null;

  const channelLabels = Array.isArray(item?.channelLabels) ? item.channelLabels : [];
  const yearValue = Number(item?.year);
  return {
    kind,
    guid,
    title,
    year: Number.isFinite(yearValue) && yearValue > 1900
      ? yearValue
      : (kind === 'movie' ? yearFromDescription(item?.description) : undefined),
    pageUrl,
    paid: channelLabels.length > 0,
  };
}

function scoreTitle(candidateTitle: string, meta: TitleMeta): number {
  const found = normalizeTitleKey(candidateTitle);
  if (!found) return 0;
  const wanted = [meta.name, meta.originalName].map((value) => normalizeTitleKey(value)).filter(Boolean);
  let score = 0;
  for (const target of wanted) {
    if (found === target) score = Math.max(score, 100);
    else if (found.startsWith(target) || target.startsWith(found)) score = Math.max(score, 70);
    else if (found.includes(target) || target.includes(found)) score = Math.max(score, 55);
  }
  return score;
}

function scoreMovie(candidate: MediasetCandidate, meta: TitleMeta): number {
  let score = scoreTitle(candidate.title, meta);
  if (!score) return 0;
  const metaYear = Number(meta.year);
  if (Number.isFinite(metaYear) && candidate.year) {
    const difference = Math.abs(metaYear - candidate.year);
    if (difference === 0) score += 15;
    else if (difference <= 1) score += 5;
    else score -= 15;
  }
  return Math.max(0, score);
}

function buildQueries(meta: TitleMeta): string[] {
  const queries: string[] = [];
  for (const value of [meta.name, meta.originalName]) {
    const query = String(value || '').trim();
    if (query && !queries.includes(query)) queries.push(query);
  }
  return queries;
}

async function findCandidates(
  meta: TitleMeta,
  kind: MediasetCandidate['kind'],
  base: string
): Promise<RankedCandidate[]> {
  const ranked = new Map<string, RankedCandidate>();
  for (const query of buildQueries(meta)) {
    const items = await searchMediasetItems(query, base);
    for (const item of items) {
      const candidate = toCandidate(item, base);
      if (!candidate || candidate.kind !== kind || candidate.paid) continue;
      const score = kind === 'movie' ? scoreMovie(candidate, meta) : scoreTitle(candidate.title, meta);
      if (score < MIN_SCORE) continue;
      const existing = ranked.get(candidate.guid);
      if (!existing || score > existing.score) ranked.set(candidate.guid, { candidate, score });
    }
    const best = Math.max(0, ...[...ranked.values()].map((entry) => entry.score));
    if (best >= 90) break;
  }
  return [...ranked.values()].sort((left, right) => right.score - left.score);
}

function isPaidEntry(entry: any): boolean {
  const rights = entry?.['mediasetprogram$channelsRights'];
  if (!Array.isArray(rights) || rights.length === 0) return false;
  return rights.some((right: unknown) => /SVOD|Infinity/i.test(String(right)));
}

function episodeFromTitle(value: unknown): number | null {
  const match = String(value || '').match(/\b(?:ep|episodio|puntata)\.?\s*(\d{1,4})\b/i);
  return match ? Number(match[1]) : null;
}

async function resolveEpisodePage(
  seriesGuid: string,
  season: number,
  episode: number,
  base: string
): Promise<string | null> {
  const seriesUrl = new URL(SERIES_FEED);
  seriesUrl.searchParams.set('byGuid', seriesGuid);
  seriesUrl.searchParams.set('range', '1-1');
  const seriesData = await fetchResource(seriesUrl.toString(), caches, {
    as: 'json',
    ttlMs: FEED_TTL_MS,
    timeoutMs: TIMEOUT_MS,
    proxyProvider: PROXY_KEY,
  });
  const series = Array.isArray(seriesData?.entries) ? seriesData.entries[0] : null;
  const seasons = Array.isArray(series?.seriesTvSeasons) ? series.seriesTvSeasons : [];
  const seasonRow = seasons.find((row: any) => Number(row?.tvSeasonNumber) === Number(season));
  if (!seasonRow?.id) return null;

  const episodesUrl = new URL(PROGRAMS_FEED);
  episodesUrl.searchParams.set('byTvSeasonId', String(seasonRow.id));
  episodesUrl.searchParams.set('sort', ':publishInfo_lastPublished|asc,tvSeasonEpisodeNumber|asc');
  episodesUrl.searchParams.set('range', '1-600');
  const episodesData = await fetchResource(episodesUrl.toString(), caches, {
    as: 'json',
    ttlMs: FEED_TTL_MS,
    timeoutMs: TIMEOUT_MS,
    proxyProvider: PROXY_KEY,
  });
  const entries = Array.isArray(episodesData?.entries) ? episodesData.entries : [];
  const match = entries.find((entry: any) => {
    if (isPaidEntry(entry)) return false;
    const number = parsePositiveInt(entry?.tvSeasonEpisodeNumber);
    if (number != null) return number === Number(episode);
    return episodeFromTitle(entry?.title) === Number(episode);
  });
  if (!match) return null;
  return validPageUrl(
    match['mediasetprogram$videoPageUrl'] || match['mediasetprogram$pageUrl'],
    base
  );
}

function streamResult(name: string, pageUrl: string, config: ProviderConfigBase): ProviderStreamResult {
  return {
    streams: [
      {
        title: `${name} ITA`,
        url: buildEasyProxyExtractorUrl('mediaset', pageUrl, config.proxyUrl, config.proxyPassword),
        behaviorHints: {},
      },
    ],
  };
}

export class MediasetProvider implements StreamProvider {
  readonly descriptor = descriptor;

  async handleRequest(req: ProviderRequest, config: ProviderConfigBase): Promise<ProviderStreamResult> {
    if (!config.proxyUrl) {
      debug(2, 'Mediaset', 'EasyProxy non configurato');
      return { streams: [] };
    }
    if (!req.isMovie && (req.season == null || req.episode == null)) return { streams: [] };
    const base = getProviderUrl(descriptor.domainsKey);
    if (!base) {
      debug(2, 'Mediaset', 'dominio non configurato');
      return { streams: [] };
    }

    try {
      const meta = await resolveTitleMeta(req, config, PROXY_KEY);
      if (!meta) return { streams: [] };
      const kind = req.isMovie ? 'movie' : 'series';
      const catalogHit = lookupTitle('mediaset', meta, req.isMovie ? 'movie' : 'tv');
      if (catalogHit) {
        if (kind === 'movie') {
          const pageUrl = validPageUrl(catalogHit.pageUrl, base);
          if (pageUrl) {
            const name = meta.name || catalogHit.name;
            debug(2, 'Mediaset', 'stream pronto', {
              name,
              guid: String(catalogHit.id),
              source: 'catalog',
            });
            return streamResult(name, pageUrl, config);
          }
        } else if (typeof catalogHit.id === 'string' && /^SE\d+$/i.test(catalogHit.id)) {
          const pageUrl = await resolveEpisodePage(
            catalogHit.id,
            req.season as number,
            req.episode as number,
            base
          );
          if (pageUrl) {
            const name = meta.name || catalogHit.name;
            debug(2, 'Mediaset', 'stream pronto', {
              name,
              guid: catalogHit.id,
              season: req.season,
              episode: req.episode,
              source: 'catalog',
            });
            return streamResult(name, pageUrl, config);
          }
        }
      }

      const ranked = await findCandidates(meta, kind, base);
      if (req.isMovie) {
        const chosen = ranked.find((entry) => entry.score >= MIN_SCORE);
        if (!chosen) return { streams: [] };
        const name = meta.name || chosen.candidate.title;
        debug(2, 'Mediaset', 'stream pronto', {
          name,
          guid: chosen.candidate.guid,
          source: 'search',
        });
        return streamResult(name, chosen.candidate.pageUrl, config);
      }

      for (const entry of ranked.slice(0, 3)) {
        const pageUrl = await resolveEpisodePage(
          entry.candidate.guid,
          req.season as number,
          req.episode as number,
          base
        );
        if (!pageUrl) continue;
        const name = meta.name || entry.candidate.title;
        debug(2, 'Mediaset', 'stream pronto', {
          name,
          guid: entry.candidate.guid,
          season: req.season,
          episode: req.episode,
          source: 'search',
        });
        return streamResult(name, pageUrl, config);
      }
      return { streams: [] };
    } catch (error) {
      debug(2, 'Mediaset', 'errore', (error as any)?.message || String(error));
      return { streams: [] };
    }
  }
}
