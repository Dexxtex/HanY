import { debug } from './logger.js';

// --- TMDB Configuration ---
const TMDB_API_BASE_URL = "https://api.themoviedb.org/3";

// Un click IMDb chiede lo stesso /find a TVDB e a ogni provider: si tiene la
// risposta per un'ora. La chiave include la API key così due config utente non
// condividono un risultato (una chiave invalida non deve avvelenare quella valida).
const TMDB_FIND_CACHE_TTL_MS = 60 * 60 * 1000;
const TMDB_FIND_CACHE_MAX_ENTRIES = 500;

/**
 * Quello che serve di `/find`: l'id e il titolo ufficiale. Conservarli evita
 * che i provider rifacciano `/tv/{id}` per gli stessi dati.
 */
export interface TmdbFindSummary {
  id: string;
  title: string;
}

const EMPTY_SUMMARY: TmdbFindSummary = { id: '', title: '' };

const tmdbFindCache = new Map<string, { value: TmdbFindSummary; expires: number }>();
const tmdbInFlight = new Map<string, Promise<TmdbFindSummary>>();

function rememberTmdbId(key: string, value: TmdbFindSummary, ttlMs: number = TMDB_FIND_CACHE_TTL_MS): TmdbFindSummary {
  tmdbFindCache.delete(key);
  tmdbFindCache.set(key, { value, expires: Date.now() + ttlMs });
  if (tmdbFindCache.size > TMDB_FIND_CACHE_MAX_ENTRIES) {
    const now = Date.now();
    for (const [entryKey, entry] of tmdbFindCache) {
      if (entry.expires <= now) tmdbFindCache.delete(entryKey);
    }
    let excess = tmdbFindCache.size - TMDB_FIND_CACHE_MAX_ENTRIES;
    for (const entryKey of tmdbFindCache.keys()) {
      if (excess <= 0) break;
      tmdbFindCache.delete(entryKey);
      excess -= 1;
    }
  }
  return value;
}

// --- Type definitions for TMDB API responses ---
interface TmdbFindResult {
  id: number;
  title?: string;
  name?: string;
}

interface TmdbFindResponse {
  movie_results?: TmdbFindResult[];
  tv_results?: TmdbFindResult[];
}

function summaryOf(item: TmdbFindResult, kind: 'movie' | 'tv'): TmdbFindSummary {
  return {
    id: item.id.toString(),
    title: String((kind === 'tv' ? item.name : item.title) || ''),
  };
}

/**
 * `/find` in una sola richiesta: id e titolo ufficiale.
 * @param imdbId - ID IMDB (es. "tt13207736")
 * @param tmdbApiKey - API Key TMDB
 * @param preferredType - Tipo preferito: 'movie' o 'tv'
 * @returns il riassunto se trovato, altrimenti null
 */
export async function getTmdbSummaryFromImdbId(
  imdbId: string,
  tmdbApiKey?: string,
  preferredType?: 'movie' | 'tv'
): Promise<TmdbFindSummary | null> {
  if (!tmdbApiKey) return null;
  // L'id arriva dall'URL di Stremio già decodificato: senza encoding un
  // `tt1/../../x` riscrive il path TMDB e sposta la api_key su un altro endpoint.
  const findUrl = `${TMDB_API_BASE_URL}/find/${encodeURIComponent(imdbId)}?api_key=${encodeURIComponent(tmdbApiKey)}&external_source=imdb_id`;
  const cacheKey = `${imdbId}|${preferredType || ''}|${tmdbApiKey}`;
  const cachedResult = tmdbFindCache.get(cacheKey);
  if (cachedResult) {
    if (cachedResult.expires > Date.now()) {
      tmdbFindCache.delete(cacheKey);
      tmdbFindCache.set(cacheKey, cachedResult);
      return cachedResult.value.id ? cachedResult.value : null;
    }
    tmdbFindCache.delete(cacheKey);
  }

  const running = tmdbInFlight.get(cacheKey);
  if (running) {
    const shared = await running;
    return shared.id ? shared : null;
  }

  const promise = (async (): Promise<TmdbFindSummary> => {
    try {
      const response = await fetch(findUrl, { signal: (AbortSignal as any).timeout(10_000) });
      if (!response.ok) {
        console.error(`Failed to fetch TMDB ID for ${imdbId}: ${response.status}`);
        return EMPTY_SUMMARY;
      }
      const data = (await response.json()) as TmdbFindResponse;

      // Priorità intelligente: se preferredType è specificato, cerca prima quel tipo
      const movieResults = data.movie_results || [];
      const tvResults = data.tv_results || [];

      if (preferredType === 'tv' && tvResults.length > 0) {
        debug(2, 'TMDB', `[IMDB→TMDB] Preferred TV: ${imdbId} → TMDB ${tvResults[0].id} (${tvResults[0].name})`);
        return rememberTmdbId(cacheKey, summaryOf(tvResults[0], 'tv'));
      } else if (preferredType === 'movie' && movieResults.length > 0) {
        debug(2, 'TMDB', `[IMDB→TMDB] Preferred Movie: ${imdbId} → TMDB ${movieResults[0].id} (${movieResults[0].title})`);
        return rememberTmdbId(cacheKey, summaryOf(movieResults[0], 'movie'));
      }

      // Fallback: se preferredType non trova nulla, prova l'altro tipo
      if (movieResults.length > 0) {
        debug(3, 'TMDB', `[IMDB→TMDB] Fallback Movie: ${imdbId} → TMDB ${movieResults[0].id} (${movieResults[0].title})`);
        return rememberTmdbId(cacheKey, summaryOf(movieResults[0], 'movie'));
      } else if (tvResults.length > 0) {
        debug(3, 'TMDB', `[IMDB→TMDB] Fallback TV: ${imdbId} → TMDB ${tvResults[0].id} (${tvResults[0].name})`);
        return rememberTmdbId(cacheKey, summaryOf(tvResults[0], 'tv'));
      }

      console.warn(`No TMDB movie or TV results found for IMDb ID: ${imdbId}`);
      return rememberTmdbId(cacheKey, EMPTY_SUMMARY, 5 * 60 * 1000);
    } catch (error) {
      console.error(`Error fetching TMDB ID for ${imdbId}:`, error);
      return EMPTY_SUMMARY;
    }
  })();

  tmdbInFlight.set(cacheKey, promise);
  promise.finally(() => tmdbInFlight.delete(cacheKey));
  const summary = await promise;
  return summary.id ? summary : null;
}

/**
 * Ottieni TMDB ID da IMDB ID usando l'API ufficiale TMDB.
 * @param imdbId - ID IMDB (es. "tt13207736")
 * @param tmdbApiKey - API Key TMDB
 * @param preferredType - Tipo preferito: 'movie' o 'tv'
 * @returns TMDB ID se trovato, altrimenti null
 */
export async function getTmdbIdFromImdbId(imdbId: string, tmdbApiKey?: string, preferredType?: 'movie' | 'tv'): Promise<string | null> {
  if (!tmdbApiKey) {
    console.error("TMDB_API_KEY is not configured.");
    return null;
  }
  const summary = await getTmdbSummaryFromImdbId(imdbId, tmdbApiKey, preferredType);
  return summary?.id || null;
}
