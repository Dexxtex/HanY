/**
 * Parser delle pagine di AltaDefinizione (tema React/Next con payload RSC).
 * Funzioni pure, testabili senza rete.
 */
import { decodeHtmlEntities, htmlToText } from '../utils/html.js';

export interface AltaCard {
  title: string;
  link: string;
  id: string;
  kind: string;
  year?: string;
}

export interface AltaSeason {
  number: number;
  episodeCount: number;
}

export interface AltaDetail {
  name: string;
  /** Id numerico del player (parte numerica dell'IMDb, senza `tt`). */
  embedId: string;
  isSeries: boolean;
  seasons: AltaSeason[];
}

function attr(tag: string, name: string): string | undefined {
  const match = tag.match(new RegExp(`${name}\\s*=\\s*"([^"]*)"`, 'i'));
  return match ? decodeHtmlEntities(match[1]) : undefined;
}

/** Risultati di `/search?story=...`: le card serie/film hanno data-* sul link. */
export function parseAltaSearch(html: string): AltaCard[] {
  const out: AltaCard[] = [];
  const seen = new Set<string>();
  const anchorRe = /<a\b[^>]*>/g;
  let match: RegExpExecArray | null;
  while ((match = anchorRe.exec(html))) {
    const tag = match[0];
    const title = attr(tag, 'data-title');
    const link = attr(tag, 'href');
    const kind = attr(tag, 'data-kind');
    if (!title || !link || !kind) continue;
    if (!/-(movie|series)$/.test(kind.replace(/[^a-z]/gi, '').toLowerCase()) && !/streaming\.html/.test(link)) {
      continue;
    }
    if (!link.includes('-streaming.html') || seen.has(link)) continue;
    seen.add(link);
    out.push({
      title,
      link,
      id: attr(tag, 'data-id') || '',
      kind,
      year: attr(tag, 'data-year'),
    });
  }
  return out;
}

/** Concatena i payload RSC (`self.__next_f.push([1,"…"])`) della pagina. */
export function flightTextFromHtml(html: string): string {
  let out = '';
  const re = /self\.__next_f\.push\(\[1,("[\s\S]*?")\]\)<\/script>/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html))) {
    try {
      out += JSON.parse(match[1]);
    } catch {
      // blocco non decodificabile: si salta
    }
  }
  return out;
}

function arrayAt(text: string, index: number): string | null {
  const start = text.indexOf('[', index);
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
    } else if (c === '"') {
      inString = true;
    } else if (c === '[' || c === '{') {
      depth += 1;
    } else if (c === ']' || c === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

function seasonsFromFlight(flight: string): AltaSeason[] {
  const marker = flight.indexOf('"seasons":');
  if (marker < 0) return [];
  const raw = arrayAt(flight, marker);
  if (!raw) return [];
  try {
    const list = JSON.parse(raw);
    if (!Array.isArray(list)) return [];
    return list
      .filter((s: any) => Number.isInteger(Number(s?.number)))
      .map((s: any) => ({
        number: Number(s.number),
        episodeCount: Array.isArray(s.episodes) ? s.episodes.length : Number(s.episodes_count) || 0,
      }));
  } catch {
    return [];
  }
}

function titleFromHtml(html: string): string | null {
  const h1 = html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i);
  if (h1) {
    const text = htmlToText(h1[1]).trim();
    if (text) return text;
  }
  return null;
}

/** Scheda film o serie: nome, id del player e stagioni con numero di episodi. */
export function parseAltaDetail(html: string): AltaDetail | null {
  const name = titleFromHtml(html);
  if (!name) return null;

  // Iframe del player: `v.vidxgo.co/<id>` (film) o `/<id>/<S>/<E>?se=0` (serie).
  // Il trailer ha `player=false` sullo stesso host e va scartato.
  let embedId = '';
  let isSeries = false;
  const iframeRe = /<iframe\b[^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = iframeRe.exec(html))) {
    const tag = match[0];
    if (/player\s*=\s*false|content\s*=\s*trailer/i.test(tag)) continue;
    const src = attr(tag, 'src') || '';
    const withEp = src.match(/v\.vidxgo\.co\/(\d+)\/(\d+)\/(\d+)/i);
    if (withEp) {
      embedId = withEp[1];
      isSeries = true;
      break;
    }
    const film = src.match(/v\.vidxgo\.co\/(\d+)(?:[/?]|$)/i);
    if (film) {
      embedId = film[1];
      isSeries = false;
      break;
    }
  }
  if (!embedId) return null;

  const seasons = seasonsFromFlight(flightTextFromHtml(html));
  return {
    name,
    embedId,
    isSeries: isSeries || seasons.length > 0,
    seasons,
  };
}

/** URL del player per il film o per l'episodio richiesto. */
export function buildAltaEmbedUrl(embedBase: string, detail: AltaDetail, season: number | null, episode: number | null): string | null {
  const base = String(embedBase || '').replace(/\/+$/, '');
  if (!base) return null;
  if (!detail.isSeries) return `${base}/${detail.embedId}`;
  if (season == null || episode == null) return null;
  const target = detail.seasons.find((s) => s.number === season);
  if (!target) return null;
  if (target.episodeCount > 0 && episode > target.episodeCount) return null;
  return `${base}/${detail.embedId}/${season}/${episode}?se=0`;
}
