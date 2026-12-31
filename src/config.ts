/**
 * config.ts
 * Parsing e normalizzazione della config utente + chiave della cache provider.
 * Estratto da addon.ts per poterlo importare nei test senza avviare il server.
 */

import { createHash } from 'node:crypto';
import { debug } from './utils/logger.js';
import { providerConfigKeys } from './providers/registry.js';

export interface AddonConfig {
    tmdbApiKey?: string;
    tvdbApiKey?: string;
    tvdbPin?: string;
    easyProxyUrl?: string;
    easyProxyPassword?: string;
    /** Scelta Direct della landing: la riproduzione ignora EasyProxy, anche quello dell'env. */
    directPlayback?: boolean;
    /** Checkbox dei provider: le chiavi arrivano dal registro. */
    [key: string]: unknown;
}

// Validazione: verifica che un valore JSON sia un oggetto config valido (non null, non array)
export function isValidConfigObject(value: unknown): value is Record<string, unknown> {
    return (
        typeof value === 'object' &&
        value !== null &&
        !Array.isArray(value)
    );
}

// Helper: normalizza un valore booleano da qualsiasi formato.
// Restituisce undefined se il valore non è riconoscibile come booleano.
export function normalizeBool(val: unknown): boolean | undefined {
    if (val === undefined || val === null) return undefined;
    if (typeof val === 'boolean') return val;
    if (typeof val === 'number') return val !== 0;
    const s = String(val).toLowerCase().trim();
    if (s === 'true' || s === '1' || s === 'on' || s === 'yes') return true;
    if (s === 'false' || s === '0' || s === 'off' || s === 'no') return false;
    return undefined;
}

/**
 * Proxy di riproduzione effettivo. Stesso peso per link ed env: vince il valore
 * del link, EASYPROXY_URL riempie solo quando il link non lo porta. La modalità
 * Direct della landing (directPlayback) spegne tutto, env compreso.
 */
export function resolvePlaybackProxyUrl(
    directPlayback: unknown,
    configUrl: unknown,
    envUrl: string | undefined
): string {
    if (normalizeBool(directPlayback) === true) return '';
    const fromLink = typeof configUrl === 'string' ? configUrl.trim() : '';
    return (fromLink || envUrl || '').trim().replace(/\/+$/, '');
}

// Normalizzazione: converte tutti i valori booleani/stringhe in booleani effettivi
// e normalizza URL rimuovendo trailing slash.
// Gestisce il caso problematico dove "false" come stringa diventa truthy.
export function normalizeConfig(raw: Record<string, unknown>): AddonConfig {
    const result: AddonConfig = {};
    const providerKeys = new Set(providerConfigKeys());
    for (const [key, value] of Object.entries(raw)) {
        if (key === 'easyProxyUrl') {
            // Solo URL: rimuovi trailing slash
            if (typeof value === 'string') {
                const str = value.trim().replace(/\/+$/, '');
                if (str) result[key] = str;
            }
        } else if (key === 'tmdbApiKey' || key === 'tvdbApiKey' || key === 'tvdbPin') {
            // Chiavi API: trimma ma non toccare slash
            if (typeof value === 'string') {
                const str = value.trim();
                if (str) result[key] = str;
            }
        } else if (key === 'easyProxyPassword') {
            // Password: preserva ESATTAMENTE come fornita (niente trim, niente replace)
            if (typeof value === 'string') {
                result[key] = value;
            }
        } else if (key === 'directPlayback' || providerKeys.has(key)) {
            // Normalizza booleani da qualsiasi formato (stringa, numero, bool)
            const normalized = normalizeBool(value);
            if (normalized !== undefined) result[key] = normalized;
        }
        // Altrimenti ignora campi non riconosciuti
    }
    return result;
}

export function parseConfigFromArgs(args: any): AddonConfig {
    const config: AddonConfig = {};

    // Se non ci sono args o sono vuoti, ritorna configurazione vuota
    if (!args || args === '' || args === 'undefined' || args === 'null') {
        debug(4, 'Addon', 'No configuration provided, using defaults');
        return config;
    }

    // Se la configurazione è già un oggetto, validalo e normalizzalo
    if (typeof args === 'object' && args !== null) {
        if (!isValidConfigObject(args)) {
            debug(4, 'Addon', 'Configuration object invalid (array or non-object)');
            return config;
        }
        debug(4, 'Addon', 'Configuration provided as valid object');
        return normalizeConfig(args as Record<string, unknown>);
    }

    if (typeof args === 'string') {
        debug(4, 'Addon', `Config string length: ${args.length}`);

        // PASSO 1: Prova JSON diretto
        try {
            const parsed = JSON.parse(args);
            debug(4, 'Addon', 'Configuration parsed as direct JSON');
            if (!isValidConfigObject(parsed)) {
                debug(4, 'Addon', 'Parsed JSON is not a valid config object');
                return config;
            }
            return normalizeConfig(parsed);
        } catch (error) {
            debug(4, 'Addon', 'Not direct JSON, trying other methods');
        }

        // PASSO 2: Gestione URL encoded
        let decodedArgs = args;
        if (args.includes('%')) {
            try {
                decodedArgs = decodeURIComponent(args);
                debug(4, 'Addon', 'URL-decoded configuration');

                // Prova JSON dopo URL decode
                try {
                    const parsed = JSON.parse(decodedArgs);
                    debug(4, 'Addon', 'Configuration parsed from URL-decoded JSON');
                    if (!isValidConfigObject(parsed)) {
                        debug(4, 'Addon', 'URL-decoded JSON is not a valid config object');
                        return config;
                    }
                    return normalizeConfig(parsed);
                } catch (innerError) {
                    debug(4, 'Addon', 'URL-decoded content is not valid JSON');
                }
            } catch (error) {
                debug(4, 'Addon', 'URL decoding failed');
            }
        }

        // PASSO 3: Gestione Base64 (standard e url-safe: '-', '_')
        if (decodedArgs.startsWith('eyJ') || /^[A-Za-z0-9+\/_-]+$/.test(decodedArgs)) {
            try {
                // Fix per caratteri = che potrebbero essere URL encoded
                const base64Fixed = decodedArgs
                    .replace(/-/g, '+')
                    .replace(/_/g, '/')
                    .replace(/%3D/g, '=')
                    .replace(/=+$/, ''); // Rimuove eventuali = alla fine

                // Assicura che la lunghezza sia multipla di 4 aggiungendo = se necessario
                let paddedBase64 = base64Fixed;
                while (paddedBase64.length % 4 !== 0) {
                    paddedBase64 += '=';
                }

                debug(4, 'Addon', 'Trying base64 decode');
                const decoded = Buffer.from(paddedBase64, 'base64').toString('utf-8');
                debug(4, 'Addon', `Base64 decoded length: ${decoded.length}`);

                if (decoded.includes('{') && decoded.includes('}')) {
                    try {
                        const parsed = JSON.parse(decoded);
                        debug(4, 'Addon', 'Configuration parsed from Base64');
                        if (!isValidConfigObject(parsed)) {
                            debug(4, 'Addon', 'Base64 JSON is not a valid config object');
                            return config;
                        }
                        return normalizeConfig(parsed);
                    } catch (jsonError) {
                        debug(4, 'Addon', 'Base64 content is not valid JSON');

                        // Prova a estrarre JSON dalla stringa decodificata.
                        // indexOf/lastIndexOf e non /({.*})/: su un segmento lungo
                        // senza parentesi il backtracking costa decine di ms di event loop.
                        const firstBrace = decoded.indexOf('{');
                        const lastBrace = decoded.lastIndexOf('}');
                        const extractedJson = firstBrace !== -1 && lastBrace > firstBrace
                            ? decoded.slice(firstBrace, lastBrace + 1)
                            : '';
                        if (extractedJson) {
                            try {
                                const parsed = JSON.parse(extractedJson);
                                debug(4, 'Addon', 'Extracted JSON from Base64 decoded string');
                                if (!isValidConfigObject(parsed)) {
                                    debug(4, 'Addon', 'Extracted JSON is not a valid config object');
                                    return config;
                                }
                                return normalizeConfig(parsed);
                            } catch (extractError) {
                                debug(4, 'Addon', 'Extracted JSON parsing failed');
                            }
                        }
                    }
                }
            } catch (error) {
                debug(4, 'Addon', 'Base64 decoding failed');
            }
        }

        debug(4, 'Addon', 'All parsing methods failed, using default configuration');
    }

    return config;
}

export function providerCacheKey(type: string, id: string, configDigest: string): string {
    // Il digest della config effettiva tiene separate le voci: password o flag
    // diversi che cambiano gli stream non condividono la cache.
    return `${type}|${id}|${configDigest}`;
}

export interface ProviderCacheConfigInput {
    type: string;
    id: string;
    proxyUrl: string;
    proxyPassword: string;
    tmdbApiKey: string;
    tvdbApiKey: string;
    tvdbPin: string;
    providers: Record<string, boolean>;
}

/** SHA-256 della config che influenza gli stream: password diverse, entry diverse. */
export function providerConfigDigest(input: ProviderCacheConfigInput): string {
    const secretHash = (value: string): string => value
        ? createHash('sha256').update(value).digest('hex').slice(0, 16)
        : '';
    // Chiavi ordinate: lo stesso set di provider deve dare lo stesso digest a
    // prescindere dall'ordine del registro.
    const providers: Record<string, boolean> = {};
    for (const key of Object.keys(input.providers || {}).sort()) {
        providers[key] = !!input.providers[key];
    }
    return createHash('sha256').update(JSON.stringify({
        type: input.type,
        proxyUrl: input.proxyUrl || '',
        proxyPswHash: secretHash(input.proxyPassword),
        tmdbKeyHash: secretHash(input.tmdbApiKey),
        tvdbKeyHash: secretHash(input.tvdbApiKey),
        tvdbPinHash: secretHash(input.tvdbPin),
        providers,
        tvdb: input.id.startsWith('tvdb:'),
    })).digest('hex');
}
