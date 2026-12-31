#!/usr/bin/env node
/**
 * Catalogo Guardaserie dalle sitemap: 1 indice + 2 file `serie-*.xml`.
 * Le voci sono `{ id, name, slug, type:'tv', lastMod? }` dove `id` è il TMDB id
 * (presente nell'URL `/serie-tv/<id>-<slug>-streaming`).
 *
 * Il risultato viene FUSO nel `catalogs.json` esistente (conserva gli altri
 * siti, es. streamingcommunity) e scritto in modo atomico.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const GS_MIN_SERIES = 5000;
export const GS_DEFAULT_BASE_URL = 'https://guardaseriex.fun';
export const GS_DEFAULT_INTERVAL_MS = 1000;
const FETCH_TIMEOUT_MS = 15000;
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function parseGuardaserieSitemapIndex(xml) {
  const out = [];
  const re = /<loc>\s*([^<]+?)\s*<\/loc>/g;
  let match;
  while ((match = re.exec(String(xml || '')))) {
    const url = match[1];
    if (/\/sitemap\/serie-\d+\.xml$/i.test(url)) out.push(url);
  }
  return out;
}

export function parseGuardaserieSeriesSitemap(xml) {
  const out = [];
  const blockRe = /<url>([\s\S]*?)<\/url>/g;
  let match;
  while ((match = blockRe.exec(String(xml || '')))) {
    const block = match[1];
    const loc = (block.match(/<loc>\s*([^<]+?)\s*<\/loc>/) || [])[1] || '';
    const idMatch = loc.match(/\/serie-tv\/(\d+)-([a-z0-9-]+)-streaming\/?$/i);
    if (!idMatch) continue;
    const id = Number(idMatch[1]);
    if (!Number.isInteger(id) || id <= 0) continue;
    const slug = idMatch[2];
    const entry = { id, name: slug.replace(/-/g, ' '), slug, type: 'tv' };
    const lastmod = (block.match(/<lastmod>\s*([^<]+?)\s*<\/lastmod>/) || [])[1] || '';
    const date = lastmod.match(/^\d{4}-\d{2}-\d{2}/);
    if (date) entry.lastMod = date[0];
    out.push(entry);
  }
  return out;
}

export function mergeGuardaserieIntoCatalog(existing, entries, generatedAt) {
  const base = existing && typeof existing === 'object' && existing.sites ? existing : {};
  return {
    ...base,
    version: Number(base.version) || 1,
    generatedAt: generatedAt || new Date().toISOString(),
    sites: {
      ...(base.sites || {}),
      guardaserie: entries,
    },
  };
}

export async function runGuardaserieSync(options = {}) {
  const baseUrl = String(options.baseUrl || process.env.GUARDASERIE_BASE_URL || GS_DEFAULT_BASE_URL).replace(/\/+$/, '');
  const intervalMs = Number(options.intervalMs ?? process.env.CATALOG_INTERVAL_MS ?? GS_DEFAULT_INTERVAL_MS);
  const catalogFile = options.catalogFile || process.env.CATALOG_FILE || 'data/catalogs.json';
  const minSeries = Number(options.minSeries ?? GS_MIN_SERIES);
  const dryRun = Boolean(options.dryRun);
  const log = options.log || ((...args) => console.log(...args));

  let requests = 0;
  let lastRequestAt = 0;
  const request = async (url) => {
    const wait = intervalMs - (Date.now() - lastRequestAt);
    if (requests > 0 && wait > 0) await sleep(wait);
    lastRequestAt = Date.now();
    requests += 1;
    const res = await fetch(url, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { 'user-agent': UA, accept: 'application/xml,text/xml,*/*;q=0.8' },
    });
    if (res.status === 403 || res.status === 429) {
      throw new Error(`HTTP ${res.status} su ${url}: stop immediato`);
    }
    if (!res.ok) throw new Error(`HTTP ${res.status} su ${url}`);
    return res.text();
  };

  const indexXml = await request(`${baseUrl}/sitemap.xml`);
  const sitemaps = parseGuardaserieSitemapIndex(indexXml);
  if (!sitemaps.length) throw new Error('sitemap index senza serie-*.xml');

  const byId = new Map();
  for (const url of sitemaps) {
    const xml = await request(url);
    for (const entry of parseGuardaserieSeriesSitemap(xml)) byId.set(entry.id, entry);
  }
  const entries = [...byId.values()].sort((a, b) => a.id - b.id);
  if (entries.length < minSeries) {
    throw new Error(`catalogo guardaserie incompleto: ${entries.length} serie (minimo ${minSeries})`);
  }

  let existing = null;
  if (fs.existsSync(catalogFile)) {
    try {
      existing = JSON.parse(fs.readFileSync(catalogFile, 'utf8'));
    } catch (error) {
      throw new Error(`catalog file illeggibile (${catalogFile}): ${error?.message || error}`);
    }
  }
  const previous = Array.isArray(existing?.sites?.guardaserie) ? existing.sites.guardaserie : null;
  if (previous && JSON.stringify(previous) === JSON.stringify(entries)) {
    log(`guardaserie invariato: ${entries.length} serie`);
    return { changed: false, entries: entries.length, requests };
  }

  if (!dryRun) {
    const merged = mergeGuardaserieIntoCatalog(existing, entries);
    fs.mkdirSync(path.dirname(path.resolve(catalogFile)), { recursive: true });
    const tmp = `${catalogFile}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(merged)}\n`);
    fs.renameSync(tmp, catalogFile);
    log(`scritto ${catalogFile}: guardaserie ${entries.length} serie`);
  } else {
    log(`dry-run: guardaserie ${entries.length} serie`);
  }
  return { changed: true, entries: entries.length, requests };
}

async function main() {
  const args = process.argv.slice(2);
  const options = {};
  for (const arg of args) {
    if (arg === '--dry-run') options.dryRun = true;
    else if (arg.startsWith('--catalog=')) options.catalogFile = arg.slice(10);
    else if (arg.startsWith('--min=')) options.minSeries = Number(arg.slice(6)) || undefined;
  }
  const summary = await runGuardaserieSync(options);
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(
      process.env.GITHUB_OUTPUT,
      `changed=${summary.changed}\nentries=${summary.entries}\nrequests=${summary.requests}\n`
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`sync guardaserie fallito: ${error?.message || error}`);
    process.exit(1);
  });
}
