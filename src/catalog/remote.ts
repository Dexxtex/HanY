/**
 * Aggiornamento del catalogo da `CATALOG_URL` (branch `data`, raw GitHub).
 * Un download al giorno grazie all'ETag; il file viene scritto in modo atomico
 * e l'indice in memoria ricostruito. Errori di rete non fermano l'addon.
 */
import { writeJsonAtomic } from '../utils/fs.js';
import { debug } from '../utils/logger.js';
import { catalogFilePath, reloadCatalog } from './matcher.js';
import type { CatalogFile } from './types.js';

export const CATALOG_REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 15000;
let lastEtag = '';

function isValidCatalog(value: unknown): value is CatalogFile {
  if (!value || typeof value !== 'object') return false;
  const file = value as Partial<CatalogFile>;
  return typeof file.version === 'number' && !!file.sites && typeof file.sites === 'object';
}

export async function refreshCatalogFromUrl(): Promise<boolean> {
  const url = String(process.env.CATALOG_URL || '').trim();
  if (!url) return false;
  try {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (lastEtag) headers['if-none-match'] = lastEtag;
    const response = await fetch(url, {
      headers,
      redirect: 'follow',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (response.status === 304) {
      debug(3, 'Catalog', 'non modificato (304)');
      return false;
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    if (!isValidCatalog(data)) throw new Error('formato catalogo non valido');
    const etag = response.headers.get('etag');
    if (etag) lastEtag = etag;
    writeJsonAtomic(catalogFilePath(), data);
    reloadCatalog();
    debug(2, 'Catalog', 'aggiornato', { generatedAt: data.generatedAt });
    return true;
  } catch (error) {
    debug(2, 'Catalog', 'refresh fallito', (error as any)?.message || String(error));
    return false;
  }
}
