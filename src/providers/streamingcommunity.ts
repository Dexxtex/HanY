/**
 * StreamingCommunity (casa base in config/domains.json).
 *
 * Ricerca e scheda arrivano dall'API del catalogo (`/api/catalog`); lo stream
 * da vixsrc.to: API -> embed -> playlist M3U8 firmata (token+expires).
 */
import type {
  ProviderConfigBase,
  ProviderDescriptor,
  ProviderRequest,
  ProviderStreamResult,
  StreamForStremio,
  StreamProvider,
} from '../types/provider.js';
import { createCaches, fetchResource, getProviderUrl, type ProviderCaches } from './core/index.js';
import { normalizeTitleKey, resolveTitleMeta, yearOf, type TitleMeta } from './core/media-meta.js';
import { debug } from '../utils/logger.js';
import { lookupTitle } from '../catalog/matcher.js';

const descriptor: ProviderDescriptor = {
  id: 'streamingcommunity',
  label: 'StreamingCommunity',
  envEnabled: 'STREAMINGCOMMUNITY_ENABLED',
  configKey: 'streamingcommunityEnabled',
  domainsKey: 'streamingcommunity',
};

const caches: ProviderCaches = createCaches();
const TTL = {
  search: 6 * 60 * 60 * 1000,
  detail: 6 * 60 * 60 * 1000,
  meta: 12 * 60 * 60 * 1000,
  play: 10 * 60 * 1000,
  tvdbToken: 24 * 60 * 60 * 1000,
};

const API_TIMEOUT_MS = 10000;
const PROXY_KEY = 'streamingcommunity';

interface ScSearchItem {
  id: number;
  name: string;
  slug: string;
  type?: string;
  release_date?: string;
  last_air_date?: string;
}

interface ScSeason {
  number: number;
  episodes_count?: number;
}

interface ScDetail {
  id: number;
  name: string;
  slug: string;
  type: string;
  tmdb_id?: number;
  imdb_id?: string;
  seasons?: ScSeason[];
}

async function searchCatalog(base: string, query: string): Promise<ScSearchItem[]> {
  const url = `${base}/api/catalog?mode=search&page=1&q=${encodeURIComponent(query)}`;
  const data = await fetchResource(url, caches, {
    as: 'json',
    ttlMs: TTL.search,
    timeoutMs: API_TIMEOUT_MS,
    proxyProvider: PROXY_KEY,
  });
  return Array.isArray(data?.titles) ? data.titles : [];
}

async function detailCatalog(base: string, item: ScSearchItem): Promise<ScDetail | null> {
  const url = `${base}/api/catalog?mode=title&title=${encodeURIComponent(`${item.id}-${item.slug}`)}`;
  const data = await fetchResource(url, caches, {
    as: 'json',
    ttlMs: TTL.detail,
    timeoutMs: API_TIMEOUT_MS,
    proxyProvider: PROXY_KEY,
  });
  return data?.title || null;
}

function candidateScore(item: ScSearchItem, meta: TitleMeta, kind: 'movie' | 'tv'): number {
  const found = normalizeTitleKey(item.name);
  const wanted = [meta.name, meta.originalName].map((v) => normalizeTitleKey(v)).filter(Boolean);
  if (!found || !wanted.length) return 0;
  let score = 0;
  for (const target of wanted) {
    if (found === target) score = Math.max(score, 100);
    else if (found.startsWith(target) || target.startsWith(found)) score = Math.max(score, 70);
    else if (found.includes(target) || target.includes(found)) score = Math.max(score, 55);
  }
  if (!score) return 0;
  // Nei risultati tv `last_air_date` è l'ultima messa in onda, non l'anno
  // d'inizio: il confronto per anno vale solo per i film.
  if (kind === 'movie' && meta.year) {
    const foundYear = yearOf(item.release_date || item.last_air_date);
    if (foundYear) {
      const diff = Math.abs(Number(meta.year) - Number(foundYear));
      if (diff === 0) score += 15;
      else if (diff <= 1) score += 5;
      else score -= Math.min(20, diff);
    }
  }
  return score;
}

async function findTitle(base: string, meta: TitleMeta, req: ProviderRequest): Promise<ScDetail | null> {
  const kind = req.isMovie ? 'movie' : 'tv';
  const queries = [...new Set([meta.name, meta.originalName].map((q) => String(q || '').trim()).filter(Boolean))];
  for (const query of queries) {
    const titles = await searchCatalog(base, query);
    const ranked = titles
      .filter((t) => t && t.type === kind && t.slug && t.id != null)
      .map((t) => ({ item: t, score: candidateScore(t, meta, kind) }))
      .filter((entry) => entry.score >= 45)
      .sort((a, b) => b.score - a.score);
    if (!ranked.length) continue;
    const detail = await detailCatalog(base, ranked[0].item);
    if (detail && detail.type === kind) return detail;
  }
  return null;
}

/** Estrae la playlist M3U8 firmata dall'HTML dell'embed vixsrc. */
export function playlistFromEmbed(html: string): string | null {
  const start = html.indexOf('window.masterPlaylist');
  if (start >= 0) {
    const block = html.slice(start, start + 1200);
    const url = block.match(/url:\s*['"]([^'"]+)['"]/);
    if (url) {
      const params = new URLSearchParams();
      const token = block.match(/['"]token['"]:\s*['"]([^'"]*)['"]/);
      const expires = block.match(/['"]expires['"]:\s*['"]([^'"]*)['"]/);
      const asn = block.match(/['"]asn['"]:\s*['"]([^'"]*)['"]/);
      if (token) params.set('token', token[1]);
      if (expires) params.set('expires', expires[1]);
      if (asn) params.set('asn', asn[1]);
      const query = params.toString();
      return query ? `${url[1]}?${query}` : url[1];
    }
  }
  const streamsMatch = html.match(/window\.streams\s*=\s*(\[[\s\S]*?\])\s*;/);
  if (streamsMatch) {
    try {
      const list = JSON.parse(streamsMatch[1]);
      const pick = Array.isArray(list) ? list.find((s: any) => s?.active) || list[0] : null;
      if (pick && typeof pick.url === 'string' && pick.url) return pick.url;
    } catch {
      /* HTML inatteso: nessuno stream */
    }
  }
  return null;
}

function detailVideoId(detail: ScDetail): string {
  const tmdbId = Number(detail.tmdb_id);
  if (Number.isInteger(tmdbId) && tmdbId > 0) return String(tmdbId);
  return typeof detail.imdb_id === 'string' && /^tt\d{7,12}$/.test(detail.imdb_id) ? detail.imdb_id : '';
}

async function resolveVixsrcById(
  vixBase: string,
  videoId: string,
  isMovie: boolean,
  season: number | null,
  episode: number | null
): Promise<string | null> {
  if (!videoId) return null;
  const headers = { referer: `${vixBase}/`, origin: vixBase };
  let apiUrl: string;
  if (isMovie) {
    apiUrl = `${vixBase}/api/movie/${encodeURIComponent(videoId)}?autoplay=true&lang=it`;
  } else {
    if (season == null || episode == null) return null;
    apiUrl = `${vixBase}/api/tv/${encodeURIComponent(videoId)}/${season}/${episode}?autoplay=true&lang=it`;
  }
  const payload = await fetchResource(apiUrl, caches, {
    as: 'json',
    ttlMs: TTL.play,
    timeoutMs: API_TIMEOUT_MS,
    proxyProvider: PROXY_KEY,
    headers,
  });
  const src = typeof payload?.src === 'string' ? payload.src : '';
  if (!src) return null;
  const embedUrl = src.startsWith('http') ? src : `${vixBase}${src.startsWith('/') ? '' : '/'}${src}`;
  const html = await fetchResource(embedUrl, caches, {
    ttlMs: TTL.play,
    timeoutMs: API_TIMEOUT_MS,
    proxyProvider: PROXY_KEY,
    headers: { ...headers, accept: 'text/html,application/xhtml+xml,*/*;q=0.8' },
  });
  if (typeof html !== 'string') return null;
  const playlist = playlistFromEmbed(html);
  if (!playlist) return null;
  return playlist.startsWith('/') ? `${vixBase}${playlist}` : playlist;
}

function streamsFor(
  name: string,
  url: string,
  vixBase: string,
  req: ProviderRequest,
  source: 'catalog' | 'live'
): ProviderStreamResult {
  const streams: StreamForStremio[] = [
    {
      title: `${name} ITA`,
      url,
      behaviorHints: { headers: { Referer: `${vixBase}/` } },
    },
  ];
  debug(2, 'StreamingCommunity', 'stream pronto', {
    name,
    season: req.season,
    episode: req.episode,
    source,
  });
  return { streams };
}

export class StreamingCommunityProvider implements StreamProvider {
  readonly descriptor = descriptor;

  async handleRequest(req: ProviderRequest, config: ProviderConfigBase): Promise<ProviderStreamResult> {
    const base = getProviderUrl(descriptor.domainsKey);
    const vixBase = getProviderUrl('vixsrc');
    if (!base || !vixBase) {
      debug(2, 'StreamingCommunity', 'domini non configurati');
      return { streams: [] };
    }
    try {
      const meta = await resolveTitleMeta(req, config, PROXY_KEY);
      if (!meta) return { streams: [] };
      if (!req.isMovie && (req.season == null || req.episode == null)) return { streams: [] };

      // Catalogo: match esatto per titolo. Con un id Stremio già utilizzabile
      // da vixsrc (IMDb/TMDB) si salta ricerca e scheda del sito.
      const kind = req.isMovie ? 'movie' : 'tv';
      const cached = lookupTitle('streamingcommunity', meta, kind);
      if (cached) {
        if (!req.isMovie && cached.seasons != null && req.season! > cached.seasons) return { streams: [] };
        const directId = req.provider === 'imdb' || req.provider === 'tmdb' ? req.providerId : '';
        if (directId) {
          try {
            const url = await resolveVixsrcById(vixBase, directId, req.isMovie, req.season, req.episode);
            if (url) return streamsFor(cached.name, url, vixBase, req, 'catalog');
          } catch (error) {
            const message = String((error as any)?.message || error);
            // Titolo/episodio inesistente: la ricerca live non aggiungerebbe nulla.
            if (/HTTP (403|404|429)/.test(message)) return { streams: [] };
            debug(2, 'StreamingCommunity', 'catalogo diretto fallito, provo live', message);
          }
        }
      }

      const detail = await findTitle(base, meta, req);
      if (!detail) return { streams: [] };
      if (!req.isMovie) {
        const season = (detail.seasons || []).find((s) => Number(s.number) === req.season);
        if (!season) return { streams: [] };
        if (Number.isFinite(Number(season.episodes_count)) && req.episode! > Number(season.episodes_count)) {
          return { streams: [] };
        }
      }
      const url = await resolveVixsrcById(vixBase, detailVideoId(detail), req.isMovie, req.season, req.episode);
      if (!url) return { streams: [] };
      return streamsFor(detail.name, url, vixBase, req, 'live');
    } catch (error) {
      debug(2, 'StreamingCommunity', 'errore', (error as any)?.message || String(error));
      return { streams: [] };
    }
  }
}
