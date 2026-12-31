/**
 * Helper condivisi dai provider: errori, numeri, URL, etichette e link media.
 */

// ─── Errors ────────────────────────────────────────────────

/**
 * True per gli errori di abort/timeout di fetch e undici (AbortError,
 * TimeoutError, "operation timed out", ...). Serve a distinguere un timeout
 * da un errore definitivo.
 */
export function isAbortOrTimeoutError(err: unknown): boolean {
  const e = err as { name?: unknown; message?: unknown } | null | undefined;
  return /timeout|abort/i.test(`${e?.name || ''} ${e?.message || ''}`);
}

/** Etichetta S/E: la stagione si stampa solo quando è nota. */
export function episodeTag(seasonNumber: number | null, episodeNumber: number | null): string {
  const s = seasonNumber != null ? `S${seasonNumber}` : '';
  const e = episodeNumber != null ? `E${episodeNumber}` : '';
  return `${s}${e}`;
}

/** Etichetta qualità per lo stream: FHD da 1080p in su, niente per il resto. */
export function qualityTag(height: number | null | undefined): string | null {
  return Number(height) >= 1080 ? 'FHD' : null;
}

// ─── Numeric helpers ────────────────────────────────────────

/**
 * Parse a value to a positive integer (> 0). Returns null otherwise.
 */
export function parsePositiveInt(value: any): number | null {
  const parsed = Number.parseInt(String(value || ''), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Normalize a requested episode number. Falls back to 1 if invalid.
 */
export function normalizeRequestedEpisode(value: any): number {
  const parsed = parsePositiveInt(value);
  return parsed || 1;
}

// ─── URL helpers ────────────────────────────────────────────

/**
 * Convert a relative or protocol-relative URL to absolute.
 * Uses the given baseUrl as the resolution base.
 */
export function toAbsoluteUrl(href: string | null | undefined, baseUrl: string): string | null {
  if (!href) return null;
  const trimmed = String(href).trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('//')) return `https:${trimmed}`;
  try {
    return new URL(trimmed, baseUrl).toString();
  } catch {
    return null;
  }
}

/**
 * Check if a URL/path points to a directly playable media file (.mp4 / .m3u8).
 */
function isDirectMediaPath(value: string | null | undefined): boolean {
  const text = String(value || '').trim();
  if (!text) return false;

  if (!/^https?:\/\//i.test(text)) {
    return /\.(?:mp4|m3u8)(?:[?#].*)?$/i.test(text);
  }

  try {
    const parsed = new URL(text);
    const path = String(parsed.pathname || '').toLowerCase();
    return path.endsWith('.mp4') || path.endsWith('.m3u8');
  } catch {
    return /\.(?:mp4|m3u8)(?:[?#].*)?$/i.test(text);
  }
}

/**
 * Normalize a raw URL to a playable media URL, resolving nested query-string redirects.
 * Returns null if the URL does not point to a playable media resource.
 *
 * @param rawUrl  - The URL to normalize
 * @param baseUrl - Base URL for resolving relative paths
 * @param depth   - Recursion depth (max 1)
 */
export function normalizePlayableMediaUrl(
  rawUrl: string | null | undefined,
  baseUrl: string,
  depth = 0
): string | null {
  const absolute = toAbsoluteUrl(rawUrl, baseUrl);
  if (!absolute) return null;
  if (isDirectMediaPath(absolute)) return absolute;
  if (depth >= 1) return null;

  let parsed: URL;
  try {
    parsed = new URL(absolute);
  } catch {
    return null;
  }

  const path = String(parsed.pathname || '').toLowerCase();
  if (path.endsWith('.mp4') || path.endsWith('.m3u8')) return parsed.toString();

  const nestedKeys = ['url', 'src', 'file', 'link', 'stream', 'id'];
  for (const key of nestedKeys) {
    const nested = parsed.searchParams.get(key);
    if (!nested) continue;

    let decoded = nested;
    try {
      decoded = decodeURIComponent(nested);
    } catch {
      decoded = nested;
    }

    const nestedUrl = normalizePlayableMediaUrl(decoded, baseUrl, depth + 1);
    if (nestedUrl) return nestedUrl;
  }

  return null;
}

/**
 * Normalize a host label from a URL for display purposes.
 */
export function normalizeHostLabel(url: string): string | null {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.replace(/^www\./, '').split('.')[0];
    return host.charAt(0).toUpperCase() + host.slice(1);
  } catch {
    return null;
  }
}

// ─── Scoring helpers ────────────────────────────────────────

/**
 * Dal punteggio di ogni scheda alla lista filtrata: tiene solo il punteggio
 * migliore, e niente se sotto soglia. La soglia arriva da fuori, così la regola
 * resta una sola.
 */
export function pickBestScored<T>(scored: { result: T; score: number }[], threshold: number): T[] {
  const best = scored.reduce((max, entry) => Math.max(max, entry.score), 0);
  return best >= threshold ? scored.filter((entry) => entry.score === best).map((entry) => entry.result) : [];
}

// ─── HTML/Media helpers ─────────────────────────────────────

/** Domini noti per servire contenuti rotti o bloccati. */
export const BLOCKED_DOMAINS: string[] = [];

/**
 * Collect playable media links from an HTML embed page.
 */
export function collectMediaLinksFromEmbedHtml(
  html: string,
  baseUrl: string
): { href: string; label: string }[] {
  const links: { href: string; label: string }[] = [];
  const seen = new Set<string>();

  function addLink(href: string, label: string): void {
    const playable = normalizePlayableMediaUrl(href, baseUrl);
    if (!playable || seen.has(playable)) return;
    seen.add(playable);
    links.push({ href: playable, label });
  }

  const raw = String(html || '');
  const variants = [raw, raw.replace(/\\\//g, '/')];

  for (const text of variants) {
    // Download URL
    const downloadRegex = /window\.downloadUrl\s*=\s*["']([^"']+)["']/gi;
    let match: RegExpExecArray | null;
    while ((match = downloadRegex.exec(text)) !== null) {
      addLink(match[1], 'Download diretto');
    }

    // Direct media URLs
    const directRegex = /https?:\/\/[^\s"'<>\\]+(?:\.mp4|\.m3u8)(?:[^\s"'<>\\]*)?/gi;
    while ((match = directRegex.exec(text)) !== null) {
      addLink(match[0], 'Player');
    }

    // URL-encoded media URLs
    const encodedUrlRegex = /https%3A%2F%2F[^\s"'<>\\]+/gi;
    while ((match = encodedUrlRegex.exec(text)) !== null) {
      try {
        addLink(decodeURIComponent(match[0]), 'Player');
      } catch {
        // ignore malformed encoded URLs
      }
    }

    // Attribute-based media URLs
    const fileRegex = /(?:file|src|url|link)\s*[:=]\s*["']([^"']+)["']/gi;
    while ((match = fileRegex.exec(text)) !== null) {
      addLink(match[1], 'Player');
    }
  }

  return links;
}
