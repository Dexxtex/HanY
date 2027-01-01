/**
 * Guardaserie (guardaseriex.fun): solo serie TV.
 *
 * La ricerca (`/cerca?q=`) restituisce card con il link `/serie-tv/<tmdbId>-<slug>`;
 * lo stream arriva dal player alternativo del sito, cioè vixsrc.to con il TMDB id
 * (`/api/tv/<tmdbId>/<stagione>/<episodio>`). La scheda episodio non serve.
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
import { lookupById } from '../catalog/matcher.js';
import { decodeHtmlEntities } from '../utils/html.js';
import { debug } from '../utils/logger.js';

const descriptor: ProviderDescriptor = {
  id: 'guardaserie',
  label: 'Guardaserie',
  envEnabled: 'GUARDASERIE_ENABLED',
  configKey: 'guardaserieEnabled',
  domainsKey: 'guardaserie',
  description: 'Serie TV',
};

const caches: ProviderCaches = createCaches();
const SEARCH_TTL_MS = 6 * 60 * 60 * 1000;
const API_TIMEOUT_MS = 10000;
const PROXY_KEY = 'guardaserie';

export interface GuardaserieCard {
  tmdbId: string;
  title: string;
  link: string;
}

function attr(tag: string, name: string): string | undefined {
  const match = tag.match(new RegExp(`${name}\\s*=\\s*"([^"]*)"`, 'i'));
  return match ? match[1] : undefined;
}

/** Card dei risultati di ricerca: `/serie-tv/<tmdbId>-<slug>-streaming`. */
export function parseGuardaserieSearch(html: string): GuardaserieCard[] {
  const out: GuardaserieCard[] = [];
  const seen = new Set<string>();
  const tagRe = /<a\b[^>]*>/g;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(html))) {
    const tag = match[0];
    const href = attr(tag, 'href') || '';
    const idMatch = href.match(/^\/serie-tv\/(\d+)-[a-z0-9-]+-streaming\/?$/i);
    if (!idMatch) continue;
    const title = decodeHtmlEntities(attr(tag, 'title') || '').trim();
    if (!title || seen.has(idMatch[1])) continue;
    seen.add(idMatch[1]);
    out.push({ tmdbId: idMatch[1], title, link: href });
  }
  return out;
}

async function searchGuardaserie(base: string, query: string): Promise<GuardaserieCard[]> {
  const url = `${base}/cerca?q=${encodeURIComponent(query)}`;
  const html = await fetchResource(url, caches, {
    ttlMs: SEARCH_TTL_MS,
    timeoutMs: API_TIMEOUT_MS,
    proxyProvider: PROXY_KEY,
    headers: { accept: 'text/html,application/xhtml+xml,*/*;q=0.8' },
  });
  return typeof html === 'string' ? parseGuardaserieSearch(html) : [];
}

function pickCard(cards: GuardaserieCard[], meta: TitleMeta): GuardaserieCard | null {
  if (!cards.length) return null;
  // Il sito usa i TMDB id: con l'id noto il match è esatto e non ambiguo.
  if (meta.tmdbId) return cards.find((card) => card.tmdbId === meta.tmdbId) || null;

  const wanted = [meta.name, meta.originalName].map((v) => normalizeTitleKey(v)).filter(Boolean);
  let best: { card: GuardaserieCard; score: number } | null = null;
  for (const card of cards) {
    const key = normalizeTitleKey(card.title);
    if (!key) continue;
    let score = 0;
    for (const target of wanted) {
      if (key === target) score = Math.max(score, 100);
      else if (key.startsWith(target) || target.startsWith(key)) score = Math.max(score, 70);
    }
    if (score && (!best || score > best.score)) best = { card, score };
  }
  return best ? best.card : null;
}

export class GuardaserieProvider implements StreamProvider {
  readonly descriptor = descriptor;

  async handleRequest(req: ProviderRequest, config: ProviderConfigBase): Promise<ProviderStreamResult> {
    if (req.isMovie) return { streams: [] };
    if (req.season == null || req.episode == null) return { streams: [] };
    const base = getProviderUrl(descriptor.domainsKey);
    const vixBase = getProviderUrl('vixsrc');
    if (!base || !vixBase) {
      debug(2, 'Guardaserie', 'domini non configurati');
      return { streams: [] };
    }
    try {
      const meta = await resolveTitleMeta(req, config, PROXY_KEY);
      if (!meta) return { streams: [] };

      // Catalogo: l'id è il TMDB id della serie (dall'URL della sitemap). Se la
      // serie è in catalogo si salta la ricerca sul sito.
      let tmdbId = '';
      let cardTitle = meta.name || '';
      const catalogHit = meta.tmdbId ? lookupById('guardaserie', meta.tmdbId) : null;
      if (catalogHit) {
        tmdbId = String(catalogHit.id);
        cardTitle = meta.name || catalogHit.name;
      } else {
        const queries = [
          ...new Set([meta.name, meta.originalName].map((q) => String(q || '').trim()).filter(Boolean)),
        ];
        let card: GuardaserieCard | null = null;
        for (const query of queries) {
          card = pickCard(await searchGuardaserie(base, query), meta);
          if (card) break;
        }
        if (!card) return { streams: [] };
        tmdbId = card.tmdbId;
        cardTitle = card.title;
      }

      const url = await resolveVixsrcStream(vixBase, tmdbId, false, req.season, req.episode, PROXY_KEY);
      if (!url) return { streams: [] };

      const name = meta.name || cardTitle;
      debug(2, 'Guardaserie', 'stream pronto', {
        name,
        tmdbId,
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
      debug(2, 'Guardaserie', 'errore', (error as any)?.message || String(error));
      return { streams: [] };
    }
  }
}
