/**
 * Resolver vixsrc.to condiviso: dall'id (TMDB o IMDb) alla playlist M3U8
 * firmata. Usato da StreamingCommunity e da Guardaserie (player alternativo).
 */
import { createCaches, fetchResource, type ProviderCaches } from './index.js';

const caches: ProviderCaches = createCaches();
const TTL_PLAY_MS = 10 * 60 * 1000;
const API_TIMEOUT_MS = 10000;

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

/**
 * Dato l'id vixsrc (TMDB numerico o IMDb `tt…`) restituisce la playlist M3U8.
 * `proxyProvider` sceglie il primo hop `PROXY_<ID>` (poi `PROXY`).
 */
export async function resolveVixsrcStream(
  vixBase: string,
  videoId: string,
  isMovie: boolean,
  season: number | null,
  episode: number | null,
  proxyProvider: string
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
    ttlMs: TTL_PLAY_MS,
    timeoutMs: API_TIMEOUT_MS,
    proxyProvider,
    headers,
  });
  const src = typeof payload?.src === 'string' ? payload.src : '';
  if (!src) return null;
  const embedUrl = src.startsWith('http') ? src : `${vixBase}${src.startsWith('/') ? '' : '/'}${src}`;
  const html = await fetchResource(embedUrl, caches, {
    ttlMs: TTL_PLAY_MS,
    timeoutMs: API_TIMEOUT_MS,
    proxyProvider,
    headers: { ...headers, accept: 'text/html,application/xhtml+xml,*/*;q=0.8' },
  });
  if (typeof html !== 'string') return null;
  const playlist = playlistFromEmbed(html);
  if (!playlist) return null;
  return playlist.startsWith('/') ? `${vixBase}${playlist}` : playlist;
}
