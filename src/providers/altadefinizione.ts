/**
 * AltaDefinizione (alta.altadefinizionex.boats): film e serie TV.
 *
 * Ricerca via API interna del sito (`/api/v1/web/archive?q=…`, risposta
 * `{items,count}` con `title`, `year`, `kind`, `slug` e `imdbId`). Lo stream
 * arriva da vixsrc con l'IMDb id dell'item: il player del sito
 * (`v.vidxgo.co`) risponde con una challenge JavaScript Cloudflare non
 * risolvibile lato server.
 */
import type {
  ProviderConfigBase,
  ProviderDescriptor,
  ProviderRequest,
  ProviderStreamResult,
  StreamProvider,
} from '../types/provider.js';
import { createCaches, fetchResource, getProviderUrl, type ProviderCaches } from './core/index.js';
import { normalizeTitleKey, resolveTitleMeta, type TitleMeta } from './core/media-meta.js';
import { resolveVixsrcStream } from './core/vixsrc.js';
import { lookupTitle } from '../catalog/matcher.js';
import { debug } from '../utils/logger.js';

const descriptor: ProviderDescriptor = {
  id: 'altadefinizione',
  label: 'AltaDefinizione',
  envEnabled: 'ALTADEFINIZIONE_ENABLED',
  configKey: 'altadefinizioneEnabled',
  domainsKey: 'altadefinizione',
  description: 'Film e serie TV',
};

const caches: ProviderCaches = createCaches();
const SEARCH_TTL_MS = 6 * 60 * 60 * 1000;
const API_TIMEOUT_MS = 15000;
const PROXY_KEY = 'altadefinizione';

export interface AltaArchiveItem {
  id: number;
  slug: string;
  title: string;
  year?: number | string | null;
  kind?: string;
  imdbId?: string;
  rating?: string | number;
}

async function searchAlta(base: string, query: string): Promise<AltaArchiveItem[]> {
  const url = `${base}/api/v1/web/archive?q=${encodeURIComponent(query)}&limit=30&offset=0&count=1`;
  const data = await fetchResource(url, caches, {
    as: 'json',
    ttlMs: SEARCH_TTL_MS,
    timeoutMs: API_TIMEOUT_MS,
    proxyProvider: PROXY_KEY,
    headers: { accept: 'application/json' },
  });
  return Array.isArray(data?.items) ? data.items : [];
}

function kindMatches(item: AltaArchiveItem, isMovie: boolean): boolean {
  const kind = String(item.kind || '').toLowerCase();
  if (isMovie) return kind === 'movie' || kind === 'film';
  return kind === 'series' || kind === 'tv';
}

function scoreItem(item: AltaArchiveItem, meta: TitleMeta, isMovie: boolean): number {
  if (!kindMatches(item, isMovie)) return 0;
  const found = normalizeTitleKey(item.title);
  const wanted = [meta.name, meta.originalName].map((v) => normalizeTitleKey(v)).filter(Boolean);
  if (!found || !wanted.length) return 0;
  let score = 0;
  for (const target of wanted) {
    if (found === target) score = Math.max(score, 100);
    else if (found.startsWith(target) || target.startsWith(found)) score = Math.max(score, 70);
    else if (found.includes(target) || target.includes(found)) score = Math.max(score, 55);
  }
  if (!score) return 0;
  const itemYear = Number(item.year);
  const metaYear = Number(meta.year);
  if (Number.isFinite(itemYear) && Number.isFinite(metaYear)) {
    const diff = Math.abs(itemYear - metaYear);
    if (diff === 0) score += 15;
    else if (diff <= 1) score += 5;
    else score -= Math.min(20, diff);
  }
  return score;
}

export class AltaDefinizioneProvider implements StreamProvider {
  readonly descriptor = descriptor;

  async handleRequest(req: ProviderRequest, config: ProviderConfigBase): Promise<ProviderStreamResult> {
    if (!req.isMovie && (req.season == null || req.episode == null)) return { streams: [] };
    const base = getProviderUrl(descriptor.domainsKey);
    const vixBase = getProviderUrl('vixsrc');
    if (!base || !vixBase) {
      debug(2, 'AltaDefinizione', 'domini non configurati');
      return { streams: [] };
    }
    try {
      const meta = await resolveTitleMeta(req, config, PROXY_KEY);
      if (!meta) return { streams: [] };

      // Catalogo: match titolo+anno -> imdbId già pronto, nessuna ricerca API.
      const kind = req.isMovie ? 'movie' : 'tv';
      const catalogHit = lookupTitle('altadefinizione', meta, kind);
      let videoId = '';
      let displayTitle = meta.name;
      if (catalogHit && /^tt\d{4,12}$/.test(String(catalogHit.imdbId || ''))) {
        videoId = String(catalogHit.imdbId);
        displayTitle = meta.name || catalogHit.name;
      } else {
        const queries = [
          ...new Set([meta.name, meta.originalName].map((q) => String(q || '').trim()).filter(Boolean)),
        ];
        let chosen: AltaArchiveItem | null = null;
        for (const query of queries) {
          const items = await searchAlta(base, query);
          const ranked = items
            .map((item) => ({ item, score: scoreItem(item, meta, req.isMovie) }))
            .filter((entry) => entry.score >= 45 && /^tt\d{4,12}$/.test(String(entry.item.imdbId || '')))
            .sort((a, b) => b.score - a.score);
          if (ranked.length) {
            chosen = ranked[0].item;
            break;
          }
        }
        if (!chosen || !chosen.imdbId) return { streams: [] };
        videoId = chosen.imdbId;
        displayTitle = meta.name || chosen.title;
      }

      let url: string | null = null;
      try {
        url = await resolveVixsrcStream(vixBase, videoId, req.isMovie, req.season, req.episode, PROXY_KEY);
      } catch (error) {
        // Episodio/stagione inesistente: vixsrc risponde 404/403 e fetchResource lancia.
        const message = String((error as any)?.message || error);
        if (/HTTP (403|404|429)/.test(message)) return { streams: [] };
        throw error;
      }
      if (!url) return { streams: [] };

      const name = displayTitle;
      debug(2, 'AltaDefinizione', 'stream pronto', {
        name,
        imdbId: videoId,
        season: req.season,
        episode: req.episode,
        source: catalogHit ? 'catalog' : 'search',
      });
      return {
        streams: [
          {
            title: `${name} ITA`,
            url,
            behaviorHints: { headers: { Referer: `${vixBase}/` } },
          },
        ],
      };
    } catch (error) {
      debug(2, 'AltaDefinizione', 'errore', (error as any)?.message || String(error));
      return { streams: [] };
    }
  }
}
