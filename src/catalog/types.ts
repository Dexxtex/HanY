/**
 * Catalogo offline: forma del file pubblicato sul branch `data` e delle voci.
 * Una voce è il minimo che serve a trovare la scheda sul sito senza cercare.
 */
export type CatalogSite = 'streamingcommunity' | 'guardaserie' | 'altadefinizione' | 'mediaset' | 'raiplay';

export interface CatalogEntry {
  id: number | string;
  name: string;
  slug: string;
  type: 'movie' | 'tv';
  /** Data (YYYY-MM-DD): per i film è l'uscita; per le serie l'ultima messa in onda. */
  lastAirDate?: string;
  /** Ultima modifica dichiarata dalla sitemap (Guardaserie). */
  lastMod?: string;
  /** Anno d'uscita/inizio serie (Alta). */
  year?: number;
  /** IMDb id della scheda (Alta). */
  imdbId?: string;
  /** URL della scheda/JSON sul sito (Mediaset, RaiPlay). */
  pageUrl?: string;
  /** Numero di stagioni dichiarato dal sito (solo serie). */
  seasons?: number;
  score?: number;
}

export interface CatalogFile {
  version: number;
  generatedAt: string;
  originRevision?: string;
  sites: Partial<Record<CatalogSite, CatalogEntry[]>>;
}
