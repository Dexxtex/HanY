import type { Stream } from 'stremio-addon-sdk';

/** Descrizione di un provider: tutto ciò che serve al manifest, alla landing e
 *  al dispatch. Un provider nuovo si registra in `providers/registry.ts`. */
export interface ProviderDescriptor {
  /** Chiave breve: 'esempio'. */
  id: string;
  /** Etichetta mostrata nei badge degli stream. */
  label: string;
  /** Variabile d'ambiente: `false` spegne il provider (kill switch). */
  envEnabled: string;
  /** Chiave booleana nella config utente (checkbox del manifest). */
  configKey: string;
  /** Chiave in `config/domains.json`. */
  domainsKey: string;
  /** Testo breve mostrato nella landing. */
  description?: string;
  /** Richiede EasyProxy per produrre stream. */
  requiresProxy?: boolean;
}

/** Config normalizzata che arriva a ogni provider. */
export interface ProviderConfigBase {
  enabled: boolean;
  proxyUrl: string;
  proxyPassword: string;
  tmdbApiKey: string;
  tvdbApiKey: string;
  tvdbPin: string;
}

/** Richiesta già parsata: `id` è l'id Stremio completo. */
export interface ProviderRequest {
  id: string;
  provider: 'imdb' | 'tmdb' | 'tvdb';
  providerId: string;
  season: number | null;
  episode: number | null;
  isMovie: boolean;
}

export interface StreamForStremio {
  title: string;
  url: string;
  name?: string;
  behaviorHints: {
    notWebReady?: boolean;
    headers?: Record<string, string>;
    bingeGroup?: string;
    /** Marcatore interno: viene tolto prima di consegnare lo stream. */
    proxyHeaders?: Record<string, unknown>;
  };
  isSyntheticFhd?: boolean;
}

export interface ProviderStreamResult {
  streams: StreamForStremio[];
}

export interface StreamProvider {
  readonly descriptor: ProviderDescriptor;
  handleRequest(
    req: ProviderRequest,
    config: ProviderConfigBase
  ): Promise<ProviderStreamResult>;
}

export type { Stream };
