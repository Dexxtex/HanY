/**
 * Parsing dell'id Stremio in arrivo.
 * Forme supportate:
 *   tt123, tt123:5, tt123:2:5            (IMDb)
 *   imdb:tt123[:S:E]
 *   tmdb:123, tmdb:123:2:5, tvdb:9:1:3
 * Un numero solo dopo l'id = episodio senza stagione; nessun numero = film.
 * Dipende solo da questo file: si testa senza caricare il server.
 */

export interface ParsedRequestId {
  provider: 'imdb' | 'tmdb' | 'tvdb';
  providerId: string;
  season: number | null;
  episode: number | null;
  isMovie: boolean;
}

function parsePositiveInt(value: unknown): number | null {
  const n = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function build(
  provider: ParsedRequestId['provider'],
  providerId: string,
  season: number | null,
  episode: number | null,
  isMovie: boolean
): ParsedRequestId {
  return { provider, providerId, season, episode, isMovie };
}

export function parseRequestId(rawId: string | null | undefined): ParsedRequestId | null {
  let value = String(rawId || '').trim();
  if (!value) return null;
  try {
    value = decodeURIComponent(value);
  } catch {
    // tieni il valore originale
  }

  const match = value.match(/^(?:(imdb|tmdb|tvdb):)?(tt\d+|\d+)(?::(\d+))?(?::(\d+))?$/i);
  if (!match) return null;

  const explicitPrefix = (match[1] || '').toLowerCase();
  const rawTarget = match[2].toLowerCase();
  const isImdb = rawTarget.startsWith('tt');
  const provider: ParsedRequestId['provider'] = isImdb
    ? 'imdb'
    : (explicitPrefix === 'tmdb' || explicitPrefix === 'tvdb' ? explicitPrefix : null) as ParsedRequestId['provider'];
  // Il prefisso esplicito non può contraddire la forma dell'id; numeri senza
  // prefisso non hanno una fonte.
  if (!provider) return null;
  if (explicitPrefix && explicitPrefix !== provider) return null;

  const hasSecond = match[4] !== undefined;
  const season = hasSecond ? parsePositiveInt(match[3]) : null;
  const episode = hasSecond ? parsePositiveInt(match[4]) : match[3] !== undefined ? parsePositiveInt(match[3]) : null;
  const isMovie = match[3] === undefined;

  return build(provider, rawTarget, season, episode, isMovie);
}
