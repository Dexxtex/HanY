/**
 * Risoluzione id di Stremio (IMDb/TMDB/TVDB) → titolo e anno.
 * Condivisa dai provider: le chiamate passano da fetchResource (pacing,
 * cooldown, proxy, timeout) e dalla cache in memoria.
 */
import type { ProviderConfigBase, ProviderRequest } from '../../types/provider.js';
import { createCaches, fetchResource, type ProviderCaches } from './index.js';

export interface TitleMeta {
  name: string;
  originalName?: string;
  year?: string;
  /** TMDB id quando la risoluzione lo conosce (find IMDb, id TMDB, TVDB remoteIds). */
  tmdbId?: string;
}

const caches: ProviderCaches = createCaches();
const TTL = {
  meta: 12 * 60 * 60 * 1000,
  tvdbToken: 24 * 60 * 60 * 1000,
};
const TIMEOUT_MS = 10000;

/** Chiave di confronto titoli: senza accenti, minuscola, solo alfanumerici. */
export function normalizeTitleKey(value: string | undefined): string {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function yearOf(value: unknown): string | undefined {
  const match = String(value || '').match(/^(\d{4})/);
  return match ? match[1] : undefined;
}

function metaFromTmdbItem(item: any, kind: 'movie' | 'tv'): TitleMeta | null {
  const name = String(kind === 'tv' ? item?.name || '' : item?.title || '').trim();
  const originalName = String(kind === 'tv' ? item?.original_name || '' : item?.original_title || '').trim();
  const year = yearOf(kind === 'tv' ? item?.first_air_date : item?.release_date);
  if (!name && !originalName) return null;
  const tmdbId = Number.isInteger(Number(item?.id)) && Number(item?.id) > 0 ? String(item.id) : undefined;
  return {
    name: name || originalName,
    originalName: originalName && originalName !== name ? originalName : undefined,
    year,
    tmdbId,
  };
}

async function tmdbFindByImdb(
  imdbId: string,
  kind: 'movie' | 'tv',
  apiKey: string,
  proxyProvider: string
): Promise<TitleMeta | null> {
  if (!apiKey) return null;
  const url = `https://api.themoviedb.org/3/find/${encodeURIComponent(imdbId)}?api_key=${encodeURIComponent(apiKey)}&external_source=imdb_id&language=it-IT`;
  const data = await fetchResource(url, caches, {
    as: 'json',
    ttlMs: TTL.meta,
    timeoutMs: TIMEOUT_MS,
    proxyProvider,
  });
  const list = kind === 'tv' ? data?.tv_results : data?.movie_results;
  const item = Array.isArray(list) ? list[0] : null;
  return item ? metaFromTmdbItem(item, kind) : null;
}

async function tmdbMetaById(
  kind: 'movie' | 'tv',
  id: string,
  apiKey: string,
  proxyProvider: string
): Promise<TitleMeta | null> {
  if (!apiKey) return null;
  const url = `https://api.themoviedb.org/3/${kind}/${encodeURIComponent(id)}?api_key=${encodeURIComponent(apiKey)}&language=it-IT`;
  const data = await fetchResource(url, caches, {
    as: 'json',
    ttlMs: TTL.meta,
    timeoutMs: TIMEOUT_MS,
    proxyProvider,
  });
  if (!data) return null;
  const meta = metaFromTmdbItem(data, kind);
  if (meta && !meta.tmdbId) meta.tmdbId = String(id);
  return meta;
}

let tvdbTokenCache: { token: string; key: string; expires: number } | null = null;

async function tvdbToken(cfg: ProviderConfigBase, proxyProvider: string): Promise<string | null> {
  if (!cfg.tvdbApiKey) return null;
  const cacheKey = `${cfg.tvdbApiKey}:${cfg.tvdbPin || ''}`;
  if (tvdbTokenCache && tvdbTokenCache.key === cacheKey && tvdbTokenCache.expires > Date.now()) {
    return tvdbTokenCache.token;
  }
  const body: Record<string, string> = { apikey: cfg.tvdbApiKey };
  if (cfg.tvdbPin) body.pin = cfg.tvdbPin;
  const data = await fetchResource('https://api4.thetvdb.com/v4/login', caches, {
    method: 'POST',
    as: 'json',
    ttlMs: 0,
    timeoutMs: TIMEOUT_MS,
    proxyProvider,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const token = String(data?.data?.token || '');
  if (!token) return null;
  tvdbTokenCache = { token, key: cacheKey, expires: Date.now() + TTL.tvdbToken };
  return token;
}

async function tvdbMeta(
  id: string,
  isMovie: boolean,
  cfg: ProviderConfigBase,
  proxyProvider: string
): Promise<TitleMeta | null> {
  const token = await tvdbToken(cfg, proxyProvider);
  if (!token) return null;
  const kind = isMovie ? 'movies' : 'series';
  const data = await fetchResource(`https://api4.thetvdb.com/v4/${kind}/${encodeURIComponent(id)}`, caches, {
    as: 'json',
    ttlMs: TTL.meta,
    timeoutMs: TIMEOUT_MS,
    proxyProvider,
    headers: { authorization: `Bearer ${token}` },
  });
  const item = data?.data;
  const name = String(item?.name || '').trim();
  if (!name) return null;
  let tmdbId: string | undefined;
  for (const remote of Array.isArray(item?.remoteIds) ? item.remoteIds : []) {
    const source = String(remote?.sourceName || remote?.type || '').toLowerCase();
    const value = String(remote?.id ?? '');
    if (/^\d+$/.test(value) && /(moviedb|tmdb)/.test(source)) {
      tmdbId = value;
      break;
    }
  }
  return { name, year: item?.year ? String(item.year) : undefined, tmdbId };
}

/** Titolo e anno del contenuto richiesto, risolti da TMDB o TVDB. */
export async function resolveTitleMeta(
  req: ProviderRequest,
  cfg: ProviderConfigBase,
  proxyProvider: string
): Promise<TitleMeta | null> {
  try {
    const kind = req.isMovie ? 'movie' : 'tv';
    if (req.provider === 'imdb') return await tmdbFindByImdb(req.providerId, kind, cfg.tmdbApiKey, proxyProvider);
    if (req.provider === 'tmdb') return await tmdbMetaById(kind, req.providerId, cfg.tmdbApiKey, proxyProvider);
    if (req.provider === 'tvdb') return await tvdbMeta(req.providerId, req.isMovie, cfg, proxyProvider);
  } catch {
    // Un errore di risoluzione non è un guasto del provider: si proverà altrove.
  }
  return null;
}
