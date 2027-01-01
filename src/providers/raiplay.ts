/**
 * RaiPlay (www.raiplay.it): film e serie TV.
 *
 * Ricerca interna `msearch`, JSON programma/stagioni per gli episodi; la
 * riproduzione passa da EasyProxy sul relinker Rai (`cont=<id>&output=62`).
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
  type ProviderCaches,
} from './core/index.js';
import { normalizeTitleKey, resolveTitleMeta, type TitleMeta } from './core/media-meta.js';
import { buildEasyProxyExtractorUrl } from '../utils/easyproxy.js';
import { lookupTitle } from '../catalog/matcher.js';
import { debug } from '../utils/logger.js';

const descriptor: ProviderDescriptor = {
  id: 'raiplay',
  label: 'RaiPlay',
  envEnabled: 'RAIPLAY_ENABLED',
  configKey: 'raiplayEnabled',
  domainsKey: 'raiplay',
  description: 'Film, serie e programmi',
  requiresProxy: true,
};

const caches: ProviderCaches = createCaches();
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const API_TIMEOUT_MS = 10000;
const PROXY_KEY = 'raiplay';
const SEARCH_PATH = '/atomatic/raiplay-search-service/api/v1/msearch';
const SEARCH_TEMPLATE_IN = '6470a982e4e0301afe1f81f1';
const SEARCH_TEMPLATE_OUT = '6516ac5d40da6c377b151642';
const RAI_RELINKER = 'https://mediapolisvod.rai.it/relinker/relinkerServlet.htm';
const MIN_SCORE = 55;

export interface RaiPlayCandidate {
  contentId: string;
  guid: string;
  title: string;
  seriesTitle: string;
  year: number | null;
  season: number | null;
  episode: number | null;
  duration: number;
  isClip: boolean;
}

interface RaiPlayCard {
  title: string;
  pathId: string;
  score: number;
}

function parseDuration(value: unknown): number {
  const parts = String(value || '').split(':').map(Number);
  return parts.length === 3 && parts.every(Number.isFinite) ? parts[0] * 3600 + parts[1] * 60 + parts[2] : 0;
}

function parseYear(value: unknown): number | null {
  const match = String(value || '').match(/\b(19|20)\d{2}\b/);
  return match ? Number(match[0]) : null;
}

function firstNumber(value: unknown): number | null {
  const match = String(value || '').match(/\d+/);
  return match ? Number(match[0]) : null;
}

function safeRaiPath(value: unknown): string | null {
  const path = String(value || '');
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('..') || path.includes('\\')) return null;
  return path;
}

function episodeFromTitle(value: unknown): number | null {
  const text = String(value || '');
  const sxe = text.match(/\bS\d{1,3}E(\d{1,4})\b/i);
  if (sxe) return Number(sxe[1]);
  const word = text.match(/\b(?:ep|episodio|puntata)\.?\s*(\d{1,4})\b/i);
  return word ? Number(word[1]) : null;
}

function scoreTitle(title: string, meta: TitleMeta): number {
  const found = normalizeTitleKey(title);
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

function buildQueries(meta: TitleMeta): string[] {
  const queries: string[] = [];
  for (const value of [meta.name, meta.originalName]) {
    const query = String(value || '').trim();
    if (!query) continue;
    const key = normalizeTitleKey(query);
    if (query && !queries.some((existing) => normalizeTitleKey(existing) === key)) queries.push(query);
  }
  return queries;
}

async function raiJson(path: string, base: string): Promise<any> {
  const safe = safeRaiPath(path);
  if (!safe) return null;
  return fetchResource(`${base}${safe}`, caches, {
    as: 'json',
    ttlMs: CACHE_TTL_MS,
    timeoutMs: API_TIMEOUT_MS,
    proxyProvider: PROXY_KEY,
    headers: {
      accept: 'application/json,text/plain,*/*',
      origin: base,
      referer: `${base}/`,
    },
  });
}

async function searchProgramCards(query: string, meta: TitleMeta, base: string): Promise<RaiPlayCard[]> {
  const data = await fetchResource(`${base}${SEARCH_PATH}`, caches, {
    method: 'POST',
    as: 'json',
    ttlMs: CACHE_TTL_MS,
    timeoutMs: API_TIMEOUT_MS,
    proxyProvider: PROXY_KEY,
    headers: {
      'content-type': 'application/json',
      accept: 'application/json,text/plain,*/*',
      origin: base,
      referer: `${base}/`,
    },
    body: JSON.stringify({
      templateIn: SEARCH_TEMPLATE_IN,
      templateOut: SEARCH_TEMPLATE_OUT,
      params: { param: query, from: null, sort: 'relevance', onlyVideoQuery: false },
    }),
  });
  const rawCards = Array.isArray(data?.agg?.titoli?.cards) ? data.agg.titoli.cards : [];
  const seen = new Set<string>();
  const cards: RaiPlayCard[] = [];
  for (const raw of rawCards) {
    const pathId = String(raw?.path_id || '');
    if (!/^\/(?:programmi|collezioni|film)\/.+\.json$/i.test(pathId) || seen.has(pathId)) continue;
    const title = String(raw?.titolo || '').trim();
    if (!title) continue;
    seen.add(pathId);
    const score = scoreTitle(title, meta);
    if (score >= MIN_SCORE) cards.push({ title, pathId, score });
  }
  return cards.sort((left, right) => right.score - left.score).slice(0, 3);
}

function collectVideoItems(value: unknown, out: any[] = []): any[] {
  if (!value || typeof value !== 'object') return out;
  if (Array.isArray(value)) {
    for (const entry of value) collectVideoItems(entry, out);
    return out;
  }
  const node = value as Record<string, unknown>;
  if (typeof node.video_url === 'string' && node.video_url) out.push(node);
  for (const child of Object.values(node)) collectVideoItems(child, out);
  return out;
}

/** Normalizza una voce video RaiPlay (film o episodio) e ne estrae il `cont`. */
export function normalizeRaiVideo(
  video: any,
  seriesTitle: string,
  year: number | null,
  targetType: 'movie' | 'series',
  base: string
): RaiPlayCandidate | null {
  const rawUrl = String(video?.video_url || video?.video?.content_url || '');
  let contentId = '';
  try {
    const url = new URL(rawUrl, base);
    contentId = url.searchParams.get('cont') || '';
  } catch {
    return null;
  }
  if (!/^[A-Za-z0-9._~+/=-]{8,512}$/.test(contentId)) return null;
  const name = String(video?.name || '').trim();
  const episodeTitle = String(video?.episode_title || video?.toptitle || '').trim();
  const title = targetType === 'movie' ? (name || seriesTitle) : (episodeTitle || name || seriesTitle);
  const duration = parseDuration(video?.duration ?? video?.video?.duration);
  const typeText = `${video?.forma || ''} ${video?.type || ''} ${name}`;
  const isClip = /clip|extra|trailer|promo|backstage/i.test(typeText) || (duration > 0 && duration < 600);
  return {
    contentId,
    guid: String(video?.id || contentId),
    title,
    seriesTitle,
    year,
    season: parsePositiveInt(video?.season),
    episode: parsePositiveInt(video?.episode),
    duration,
    isClip,
  };
}

function programTitle(program: any, card: RaiPlayCard): string {
  const info = program?.program_info || program?.collection_info || {};
  return String(info.name || info.title || card.title || '').trim();
}

function programYear(program: any): number | null {
  const info = program?.program_info || program?.collection_info || {};
  return parseYear(info.year);
}

async function resolveMovie(card: RaiPlayCard, base: string): Promise<RaiPlayCandidate | null> {
  const program = await raiJson(card.pathId, base);
  if (!program || !program.first_item_path) return null;
  const video = await raiJson(String(program.first_item_path), base);
  if (!video) return null;
  const candidate = normalizeRaiVideo(video, programTitle(program, card), programYear(program), 'movie', base);
  return candidate && !candidate.isClip ? candidate : null;
}

async function resolveSeries(
  card: RaiPlayCard,
  season: number,
  episode: number,
  base: string
): Promise<RaiPlayCandidate | null> {
  const program = await raiJson(card.pathId, base);
  if (!program) return null;
  const seriesTitle = programTitle(program, card);
  const year = programYear(program);
  const matchingSets: { block: any; set: any }[] = [];
  for (const block of Array.isArray(program.blocks) ? program.blocks : []) {
    if (String(block?.type || '') !== 'RaiPlay Multimedia Block') continue;
    if (/clip|extra|trailer|promo/i.test(String(block?.name || ''))) continue;
    for (const set of Array.isArray(block?.sets) ? block.sets : []) {
      if (firstNumber(set?.name) === season) matchingSets.push({ block, set });
    }
  }
  const basePath = card.pathId.replace(/\.json$/i, '');
  for (const { block, set } of matchingSets.slice(0, 3)) {
    const setPath = safeRaiPath(set?.path_id)
      || `${basePath}/${encodeURIComponent(String(block?.id || ''))}/${encodeURIComponent(String(set?.id || ''))}/episodes.json`;
    const payload = await raiJson(setPath, base);
    if (!payload) continue;
    for (const item of collectVideoItems(payload)) {
      const itemEpisode = parsePositiveInt(item.episode) ?? episodeFromTitle(item.name || item.title);
      if (itemEpisode !== episode) continue;
      const itemSeason = parsePositiveInt(item.season);
      if (itemSeason != null && itemSeason !== season) continue;
      const candidate = normalizeRaiVideo(item, seriesTitle, year, 'series', base);
      if (!candidate || candidate.isClip) continue;
      candidate.season = season;
      candidate.episode = episode;
      return candidate;
    }
  }
  return null;
}

function catalogCard(entry: { id: number | string; name: string; pageUrl?: string }): RaiPlayCard | null {
  let pathId = '';
  if (typeof entry.pageUrl === 'string' && entry.pageUrl) {
    try {
      const url = new URL(entry.pageUrl);
      if (/(^|\.)raiplay\.it$/i.test(url.hostname)) pathId = safeRaiPath(url.pathname) || '';
    } catch {
      pathId = '';
    }
  }
  if (!pathId && typeof entry.id === 'string') pathId = safeRaiPath(entry.id) || '';
  if (!/^\/(?:programmi|film)\/.+\.json$/i.test(pathId)) return null;
  return { title: entry.name, pathId, score: 100 };
}

function streamResult(name: string, contentId: string, config: ProviderConfigBase): ProviderStreamResult {
  const relinker = new URL(RAI_RELINKER);
  relinker.searchParams.set('cont', contentId);
  relinker.searchParams.set('output', '62');
  return {
    streams: [
      {
        title: `${name} ITA`,
        url: buildEasyProxyExtractorUrl('raiplay', relinker.href, config.proxyUrl, config.proxyPassword),
        behaviorHints: {},
      },
    ],
  };
}

export class RaiPlayProvider implements StreamProvider {
  readonly descriptor = descriptor;

  async handleRequest(req: ProviderRequest, config: ProviderConfigBase): Promise<ProviderStreamResult> {
    if (!config.proxyUrl) {
      debug(2, 'RaiPlay', 'EasyProxy non configurato');
      return { streams: [] };
    }
    if (!req.isMovie && (req.season == null || req.episode == null)) return { streams: [] };
    const base = getProviderUrl(descriptor.domainsKey);
    if (!base) {
      debug(2, 'RaiPlay', 'dominio non configurato');
      return { streams: [] };
    }

    try {
      const meta = await resolveTitleMeta(req, config, PROXY_KEY);
      if (!meta) return { streams: [] };
      const catalogHit = lookupTitle('raiplay', meta, req.isMovie ? 'movie' : 'tv');
      if (catalogHit) {
        const card = catalogCard(catalogHit);
        if (card) {
          const candidate = req.isMovie
            ? await resolveMovie(card, base)
            : await resolveSeries(card, req.season as number, req.episode as number, base);
          if (candidate) {
            const name = meta.name || candidate.seriesTitle || candidate.title;
            debug(2, 'RaiPlay', 'stream pronto', {
              name,
              contentId: candidate.contentId,
              season: req.season,
              episode: req.episode,
              source: 'catalog',
            });
            return streamResult(name, candidate.contentId, config);
          }
        }
      }

      const cards: RaiPlayCard[] = [];
      for (const query of buildQueries(meta)) {
        const found = await searchProgramCards(query, meta, base);
        for (const card of found) {
          if (!cards.some((entry) => entry.pathId === card.pathId)) cards.push(card);
        }
        if (cards.some((entry) => entry.score >= 90)) break;
      }
      cards.sort((left, right) => right.score - left.score);

      for (const card of cards.slice(0, 3)) {
        const candidate = req.isMovie
          ? await resolveMovie(card, base)
          : await resolveSeries(card, req.season as number, req.episode as number, base);
        if (!candidate) continue;
        const name = meta.name || candidate.seriesTitle || candidate.title;
        debug(2, 'RaiPlay', 'stream pronto', {
          name,
          contentId: candidate.contentId,
          season: req.season,
          episode: req.episode,
          source: 'easyproxy',
        });
        return streamResult(name, candidate.contentId, config);
      }
      return { streams: [] };
    } catch (error) {
      debug(2, 'RaiPlay', 'errore', (error as any)?.message || String(error));
      return { streams: [] };
    }
  }
}
