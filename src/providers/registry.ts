/**
 * Registro dei provider.
 *
 * Un provider nuovo si aggiunge qui: `PROVIDERS.push(new EsempioProvider())`.
 * Manifest, landing, config e fan-out leggono questo elenco, quindi non
 * servono modifiche a `addon.ts`, `config.ts` o `landingPage.ts`.
 */
import type {
  ProviderConfigBase,
  ProviderDescriptor,
  ProviderRequest,
  ProviderStreamResult,
  StreamProvider,
} from '../types/provider.js';
import { StreamingCommunityProvider } from './streamingcommunity.js';
import { GuardaserieProvider } from './guardaserie.js';
import { AltaDefinizioneProvider } from './altadefinizione.js';
import { MediasetProvider } from './mediaset.js';
import { RaiPlayProvider } from './raiplay.js';

/** Registro dei provider attivi; l'ordine è quello di priorità degli stream. */
export const PROVIDERS: StreamProvider[] = [
  new StreamingCommunityProvider(),
  new GuardaserieProvider(),
  new AltaDefinizioneProvider(),
  new MediasetProvider(),
  new RaiPlayProvider(),
];

/** Provider abilitati: è il kill switch d'ambiente `*_ENABLED=false` a vincere. */
export function providerDescriptors(): ProviderDescriptor[] {
  return PROVIDERS.map((p) => p.descriptor);
}

/** Checkbox provider da mettere nel manifest: `config` li mostra in Stremio. */
export function providerManifestConfig(): { key: string; title: string; type: 'checkbox' }[] {
  return PROVIDERS.map((p) => ({
    key: p.descriptor.configKey,
    title: `Enable ${p.descriptor.label}`,
    type: 'checkbox' as const,
  }));
}

/** Chiavi booleane delle checkbox provider (per la normalizzazione config). */
export function providerConfigKeys(): string[] {
  return PROVIDERS.map((p) => p.descriptor.configKey);
}

/** Dispatch unico: ogni provider decide da sé se sa rispondere all'id. */
export function dispatchProvider(
  provider: StreamProvider,
  req: ProviderRequest,
  config: ProviderConfigBase
): Promise<ProviderStreamResult> {
  return provider.handleRequest(req, config);
}
