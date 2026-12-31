/**
 * Barrel delle utility condivise dai provider.
 *
 * Usage:
 *   import { fetchResource, createCaches, getProviderUrl, ... } from './core';
 */

// Cache utilities
export {
  getCached,
  setCached,
  createCaches,
  invalidateCached,
  type CacheEntry,
} from './cache.js';

// Fetch with cache + inflight dedup
export {
  fetchResource,
  markProviderFetchFailure,
  fetchWithTimeout,
  DEFAULT_USER_AGENT,
  DEFAULT_FETCH_TIMEOUT,
  PROVIDER_TIMEOUT_MS,
  type ProviderCaches,
  type FetchResourceOptions,
  proxyAgentFor,
} from './fetch-resource.js';

// Provider URL resolution
export {
  getProviderUrl,
} from './provider-urls.js';

// Shared helpers
export {
  isAbortOrTimeoutError,
  parsePositiveInt,
  normalizeRequestedEpisode,
  toAbsoluteUrl,
  normalizePlayableMediaUrl,
  normalizeHostLabel,
  pickBestScored,
  collectMediaLinksFromEmbedHtml,
  episodeTag,
  qualityTag,
  BLOCKED_DOMAINS,
} from './helpers.js';
