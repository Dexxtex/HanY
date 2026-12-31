import stremioAddonSdk from "stremio-addon-sdk";
const { addonBuilder, getRouter } = stremioAddonSdk;
import type { Manifest, Stream } from "stremio-addon-sdk";
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname } from 'node:path';
import * as fs from 'fs';
import * as path from 'path';
import express, { Request, Response as ExpressResponse, NextFunction } from 'express';
import { createHash } from 'node:crypto';
import { nextEpisodeId } from './utils/next-episode.js';
import {
    isValidConfigObject,
    normalizeBool,
    normalizeConfig,
    parseConfigFromArgs,
    providerCacheKey,
    providerConfigDigest,
    resolvePlaybackProxyUrl,
    type AddonConfig,
} from './config.js';
import {
    PROVIDERS,
    dispatchProvider,
    providerConfigKeys,
    providerManifestConfig,
} from './providers/registry.js';
import { parseRequestId } from './providers/request.js';
import type { ProviderConfigBase, ProviderRequest } from './types/provider.js';
import { collectProviderStreams } from './stream.js';
import { PROVIDER_TIMEOUT_MS, providerRequestStore } from './providers/core/fetch-resource.js';
import { cooldownSnapshot } from './providers/core/net-policy.js';
import { landingTemplate } from './landingPage.js';
import { debug, DEBUG_LEVEL } from './utils/logger.js';
import { unifyStreams, providerRank } from './utils/streamTitle.js';
import { sendHtmlResponse } from './utils/http.js';
import { detectPublicBaseUrl, withInstanceAssets } from './utils/public-url.js';
import { hasConfigSegment, withoutConfigHints } from './utils/manifest.js';
import { CATALOG_REFRESH_INTERVAL_MS, refreshCatalogFromUrl } from './catalog/remote.js';
import { getCatalogStatus, loadCatalogFromDisk } from './catalog/matcher.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

let warnedMissingTmdbKey = false;

/** Ordina gli stream per titolo (case-insensitive), in-place. */
function sortStreamsByPriority(streams: { url?: string; title?: string }[]): void {
    streams.sort((a, b) => {
        const titleA = (a.title || '').toString().toLowerCase();
        const titleB = (b.title || '').toString().toLowerCase();
        return titleA.localeCompare(titleB);
    });
}

const baseManifest: Manifest = {
    id: "org.stremio.hany",
    version: "0.1.0-beta.2",
    name: "HanY",
    description: "HanY - addon per film e serie TV",
    types: ["movie", "series"],
    idPrefixes: ["tt", "tmdb", "tvdb"],
    catalogs: [],
    // Il tipo `Manifest` dell'SDK dichiara `resources: string[]`, ma il protocollo
    // ammette anche `{name, types, idPrefixes}`: il cast copre il buco dei tipi.
    resources: [
        "stream",
        // Evento di riproduzione: Stremio lo manda a ogni addon che dichiara la
        // risorsa, con currentTime e duration in ms. La risposta non viene usata.
        { name: "player", types: ["movie", "series"], idPrefixes: ["tt", "tmdb", "tvdb"] },
    ] as any,
    behaviorHints: { configurable: true },
    config: [
        { key: "tmdbApiKey", title: "TMDB API Key", type: "password" },
        { key: "tvdbApiKey", title: "TVDB API Key", type: "password" },
        { key: "tvdbPin", title: "TVDB PIN (opzionale)", type: "password" },
        { key: "easyProxyUrl", title: "☂️ EasyProxy URL", type: "text" },
        { key: "easyProxyPassword", title: "EasyProxy Password (opzionale)", type: "password" },
        ...providerManifestConfig(),
    ],
};

// Load custom configuration if available
function loadCustomConfig(): Manifest {
    try {
        const configPath = path.join(__dirname, '..', 'addon-config.json');

        if (fs.existsSync(configPath)) {
            const customConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));

            return {
                ...baseManifest,
                id: customConfig.addonId || baseManifest.id,
                name: customConfig.addonName || baseManifest.name,
                description: customConfig.addonDescription || baseManifest.description,
                version: customConfig.addonVersion || baseManifest.version,
                logo: customConfig.addonLogo || baseManifest.logo,
                icon: customConfig.addonLogo || baseManifest.icon,
                favicon: customConfig.addonFavicon || customConfig.addonLogo || baseManifest.logo,
                background: baseManifest.background
            };
        }
    } catch (error) {
        console.error('Error loading custom configuration:', error);
    }

    return baseManifest;
}

let globalBuilder: any;
let globalAddonInterface: any;
let globalRouter: any;

try {
    console.log('🔧 Initializing global router...');
    globalBuilder = createBuilder();
    globalAddonInterface = globalBuilder.getInterface();
    globalRouter = getRouter(globalAddonInterface);
    console.log('✅ Global router initialized successfully');
} catch (error) {
    console.error('❌ Errore nell\'inizializzazione del router:', error);
}

// Cache del fan-out: lo stesso id viene richiesto a ogni play (chiudi e riprendi,
// cambio stream) e ogni volta rifarebbe tutto il fan-out. La chiave include la
// config utente che cambia gli stream, così setup diversi non condividono voci.
//
// I valori in cache passano da JSON: senza, title/url restano viste slice
// dell'HTML di origine e la voce trattiene in heap la pagina intera.
// Disattivabile con PROVIDER_CACHE_DISABLE=1.
const PROVIDER_CACHE_TTL_MS = 15 * 60 * 1000;
const PROVIDER_CACHE_MAX_ENTRIES = 5000;
const PROVIDER_CACHE_DISABLED: boolean = (() => {
    try {
        const v = (process?.env?.PROVIDER_CACHE_DISABLE || '').toString().toLowerCase();
        return v === '1' || v === 'true' || v === 'on' || v === 'yes';
    } catch { return false; }
})();
// Una risposta vuota non è un guasto ma "questo titolo non c'è": cacharla
// evita di ripagare il fan-out a ogni play. Finestra corta: un titolo aggiunto
// al sito deve comparire presto.
const PROVIDER_NEGATIVE_TTL_MS = 5 * 60 * 1000;
const _providerStreamCache = new Map<string, { streams: Stream[]; ts: number; ttl: number }>();

function _providerCacheGet(type: string, id: string, configDigest: string): any[] | null {
    if (PROVIDER_CACHE_DISABLED) return null;
    const k = providerCacheKey(type, id, configDigest);
    const e = _providerStreamCache.get(k);
    if (!e) return null;
    if (Date.now() - e.ts > e.ttl) {
        _providerStreamCache.delete(k);
        return null;
    }
    return e.streams;
}
function _providerCacheSet(type: string, id: string, configDigest: string, streams: any[]): void {
    if (PROVIDER_CACHE_DISABLED) return;
    if (!Array.isArray(streams)) return;
    const ttl = streams.length === 0 ? PROVIDER_NEGATIVE_TTL_MS : PROVIDER_CACHE_TTL_MS;
    if (ttl <= 0) return;
    const k = providerCacheKey(type, id, configDigest);
    let toStore: any[];
    try {
        toStore = JSON.parse(JSON.stringify(streams));
    } catch (_e) {
        // Valori non serializzabili (es. Buffer in proxyHeaders): si copiano
        // solo i campi testuali, che sono quelli che trattengono gli slice.
        toStore = streams.map((s: any) => {
            if (!s || typeof s !== 'object') return s;
            const out: any = { ...s };
            for (const field of ['title', 'name', 'url', 'description']) {
                if (typeof out[field] === 'string' && out[field].length > 0) {
                    out[field] = Buffer.from(out[field], 'utf8').toString('utf8');
                }
            }
            return out;
        });
    }
    _providerStreamCache.delete(k);
    _providerStreamCache.set(k, { streams: toStore, ts: Date.now(), ttl });
    debug(3, 'Addon/Cache', 'store', { type, id, streams: toStore.length });
    // Limite di voci: prima le scadute, poi le più vecchie.
    if (_providerStreamCache.size > PROVIDER_CACHE_MAX_ENTRIES) {
        const now = Date.now();
        for (const [key, val] of _providerStreamCache) {
            if (now - val.ts > val.ttl) _providerStreamCache.delete(key);
        }
        if (_providerStreamCache.size > PROVIDER_CACHE_MAX_ENTRIES) {
            const keys = Array.from(_providerStreamCache.keys()).slice(0, _providerStreamCache.size - PROVIDER_CACHE_MAX_ENTRIES);
            for (const dk of keys) _providerStreamCache.delete(dk);
        }
    }
}

// === PRE-CACHE DELL'EPISODIO SUCCESSIVO ===
// Stremio manda gli eventi player con currentTime e duration: vicino alla fine
// si scalda la voce di cache del successivo, così il click successivo è un hit.
// Il pre-cache non aggiunge una risoluzione: sposta indietro quella che il click
// avrebbe fatto.
const PRIME_AT = 0.9;
/** Una voce per episodio: gli eventi sono molti, il pre-cache uno. */
const primed = new Set<string>();
const PRIMED_MAX = 100;
/** Ultima config vista da una richiesta di stream: se l'evento player arriva
 *  senza config, il pre-cache usa questa. L'addon è di un solo utente. */
let lastStreamConfig: any = null;

function configDigest(config: any): string {
    try {
        return createHash('sha1').update(JSON.stringify(config || {})).digest('hex').slice(0, 8);
    } catch { return '-'; }
}

/** Scalda la cache dell'episodio successivo. */
async function primeEpisode(addonInterface: any, type: string, nextId: string, config: any): Promise<boolean> {
    try {
        // `get` sta sull'interfaccia (`builder.js:80-82`), non sul builder.
        const { streams } = await addonInterface.get('stream', type, nextId, {}, config);
        // Il successo va loggato: senza, dai log si vedono solo i fallimenti e
        // non si sa quante volte il pre-cache ha davvero scaldato qualcosa.
        if (streams?.length) {
            console.log(`[player] pre-cache ok per ${nextId}: ${streams.length} stream`);
            return true;
        }
        console.log(`[player] pre-cache vuoto per ${nextId}: episodio futuro o errore a monte (vedi log del provider)`);
        return false;
    } catch (err: any) {
        console.log(`[player] pre-cache fallito per ${nextId}: ${err?.message || err}`);
        return false;
    }
}

export function createBuilder() {
    const manifest = loadCustomConfig();
    const builder = new addonBuilder(manifest);

    // === HANDLER PLAYER (eventi di riproduzione) ===
    // Stremio manda action=start|pause|stop con currentTime e duration: serve a
    // sapere quando un episodio sta per finire, per scaldare il successivo.
    // `defineResourceHandler` esiste nel runtime dell'SDK (builder.js:59) ma non
    // nei suoi tipi: il cast è l'unico modo senza un .d.ts nostro.
    (builder as any).defineResourceHandler('player', async ({ type, id, extra, config }: any) => {
        const action = String(extra?.action || '');
        const currentTime = Number(extra?.currentTime);
        const duration = Number(extra?.duration);
        const pct = duration > 0 ? currentTime / duration : 0;
        const cfg = config && Object.keys(config).length ? config : lastStreamConfig;
        console.log(`[player] ${type}/${id} ${action} ${(pct * 100).toFixed(0)}% cfg=${configDigest(cfg)}`);

        if (type !== 'series') return {};
        if (pct < PRIME_AT) return {};
        const next = nextEpisodeId(id);
        if (!next || primed.has(next)) return {};
        primed.add(next);
        if (primed.size > PRIMED_MAX) primed.delete(primed.values().next().value as string);
        // In sottofondo: la risposta a Stremio non aspetta la risoluzione.
        void primeEpisode(builder.getInterface(), type, next, cfg).then((ok) => {
            // Il pre-cache fallito o vuoto si riprova al prossimo evento: restare
            // in `primed` lo spegne per tutta la vita del processo.
            if (!ok) primed.delete(next);
        });
        return {};
    });

    // === HANDLER STREAM ===
    builder.defineStreamHandler(
        async ({
            id,
            type,
            config: requestConfig
        }: {
            id: string;
            type: string;
            config?: any;
        }): Promise<{
            streams: Stream[];
        }> => {
            // Se l'evento player arriva senza config, il pre-cache usa l'ultima
            // vista: una richiesta senza config non la cancella, altrimenti il
            // pre-cache parte con la config del server invece che dell'utente.
            if (requestConfig && Object.keys(requestConfig).length) lastStreamConfig = requestConfig;
            try {
                // Nomi italiani degli endpoint: film→movie, serie→series.
                const normalizedType = type === 'film' ? 'movie' : type === 'serie' ? 'series' : type;

                // `type` è un segmento URL e finisce nella chiave della cache del
                // fan-out: senza il confronto col manifest, ogni variante inventata
                // crea una chiave nuova e rifà le richieste ai provider.
                if (!baseManifest.types.includes(normalizedType)) {
                    debug(2, 'Addon', 'tipo non dichiarato nel manifest', { type: normalizedType });
                    return { streams: [] };
                }

                const requestStarted = Date.now();
                debug(1, 'Addon', 'stream request', { type: normalizedType, id });

                // La config viene solo dalla richiesta: quella del server è separata
                // e una cache globale la contaminerebbe con quella di altri utenti.
                let config: AddonConfig = {};
                if (requestConfig && typeof requestConfig === 'string') {
                    // L'SDK può passare la config come stringa grezza (base64/JSON).
                    try {
                        const parsed = parseConfigFromArgs(requestConfig);
                        if (isValidConfigObject(parsed) && Object.keys(parsed).length > 0) {
                            config = normalizeConfig(parsed);
                        }
                    } catch {
                        // Ignore unparseable raw config
                    }
                } else if (requestConfig && typeof requestConfig === 'object' && isValidConfigObject(requestConfig) && Object.keys(requestConfig).length > 0) {
                    config = normalizeConfig(requestConfig);
                }

                // Chiamata diretta all'API (nessuna config utente): tutti i provider
                // rispondono, così `curl /stream/...` è un modo per provare l'addon.
                const hasAnyProviderSetting = providerConfigKeys().some(k => (config as any)[k] !== undefined);
                const isDirectAPICall = !hasAnyProviderSetting;

                // EasyProxy: stessa regola delle altre variabili condivise con l'env
                // (chiave del link, altrimenti EASYPROXY_URL). La modalità Direct
                // della landing la disattiva in modo esplicito, env compreso.
                const easyProxyUrl = resolvePlaybackProxyUrl(
                    config.directPlayback,
                    config.easyProxyUrl,
                    process.env.EASYPROXY_URL
                );

                // La password del server si usa quando il proxy attivo è quello del server:
                // un proxy personalizzato dell'utente usa solo la propria password.
                // Non è un confine di sicurezza: `EASYPROXY_URL` è pubblicato in chiaro
                // sulla landing, quindi chi legge `/` può chiedere lo stesso proxy e
                // ottenere la password del server. Per tenerla privata va tolto il
                // fallback, non cambiato questo confronto.
                const isServerProxy = Boolean(
                    easyProxyUrl &&
                    process.env.EASYPROXY_URL &&
                    easyProxyUrl.replace(/\/+$/, '') === process.env.EASYPROXY_URL.trim().replace(/\/+$/, '')
                );
                const easyProxyPassword = easyProxyUrl
                    ? String(config.easyProxyPassword || (isServerProxy ? process.env.EASYPROXY_PASSWORD : '') || '')
                    : '';

                const tmdbKey = String(config.tmdbApiKey || process.env.TMDB_API_KEY || '').trim();
                const tvdbApiKey = String(config.tvdbApiKey || process.env.TVDB_API_KEY || '').trim();
                const tvdbPin = String(config.tvdbPin || process.env.TVDB_PIN || '').trim();

                if (!tmdbKey && !warnedMissingTmdbKey) {
                    warnedMissingTmdbKey = true;
                    console.warn('[Config] TMDB_API_KEY missing: title resolution fallbacks are disabled');
                }

                const parsed = parseRequestId(id);

                // L'env è solo un kill switch: `false` toglie il provider, `true` o
                // assente lasciano decidere la configurazione dell'utente.
                const envFlag = (name: string) => normalizeBool(process.env[name]);
                const enabledBy = (envName: string, fromConfig: boolean | undefined) =>
                    envFlag(envName) === false ? false : (isDirectAPICall || fromConfig === true);

                const providerEnabled: Record<string, boolean> = Object.fromEntries(
                    PROVIDERS.map(p => [
                        p.descriptor.id,
                        !!enabledBy(p.descriptor.envEnabled, (config as any)[p.descriptor.configKey]),
                    ])
                );

                debug(2, 'Addon', 'providers resolved', {
                    directApiCall: isDirectAPICall,
                    enabled: providerEnabled,
                    easyProxyPlayback: !!easyProxyUrl,
                    scrapingProxy: !!process.env.PROXY,
                });

                const allStreams: Stream[] = [];
                let _providerConfigSig = '';
                let providerFailure = false;

                if (parsed) {
                    // La chiave di cache si costruisce dai valori normalizzati che
                    // arrivano davvero ai provider: è il digest SHA-256 a evitare
                    // collisioni tra configurazioni diverse.
                    _providerConfigSig = providerConfigDigest({
                        type: normalizedType,
                        id,
                        proxyUrl: easyProxyUrl,
                        proxyPassword: easyProxyPassword,
                        tmdbApiKey: tmdbKey,
                        tvdbApiKey,
                        tvdbPin,
                        providers: providerEnabled,
                    });

                    const _cachedStreams = _providerCacheGet(normalizedType, id, _providerConfigSig);
                    if (_cachedStreams) {
                        debug(2, 'Addon', 'provider cache hit', { type: normalizedType, id, streams: _cachedStreams.length });
                        // Anche la cache hit è un esito: senza questa riga il caso
                        // "nessuno stream" dalla cache negativa spariva dai log.
                        console.log(`[stream] ${normalizedType}/${id} → ${_cachedStreams.length} stream in ${Date.now() - requestStarted}ms (cache)`);
                        return { streams: _cachedStreams };
                    }
                    debug(3, 'Addon', 'provider cache miss', { type: normalizedType, id });

                    const providerRequest: ProviderRequest = {
                        id,
                        provider: parsed.provider,
                        providerId: parsed.providerId,
                        season: parsed.season,
                        episode: parsed.episode,
                        isMovie: parsed.isMovie,
                    };
                    const providerPromises: Promise<Stream[]>[] = [];

                    debug(2, 'Addon', 'provider fan-out', {
                        id,
                        season: providerRequest.season,
                        episode: providerRequest.episode,
                        isMovie: providerRequest.isMovie,
                    });

                    const runProvider = async (name: string, enabled: boolean, handler: () => Promise<{ streams: Stream[] }>, streamName: string, timeoutMs: number | null = PROVIDER_TIMEOUT_MS): Promise<Stream[]> => {
                        if (!enabled) {
                            debug(3, 'Provider', 'disabled', name);
                            return [];
                        }
                        const startedAt = Date.now();
                        debug(2, 'Provider', 'start', name);
                        // Lo store vive quanto il provider-run: fetchResource marca
                        // `failed` quando una fetch provider-site fallisce, e legge
                        // `signal` per annullare le fetch rimaste in coda.
                        const controller = new AbortController();
                        const store: { failed: boolean; signal?: AbortSignal } = { failed: false, signal: controller.signal };
                        try {
                            let result: { streams: Stream[] } | undefined;

                            if (timeoutMs !== null && timeoutMs > 0) {
                                let timer: ReturnType<typeof setTimeout> | undefined;
                                const timeoutPromise = new Promise<{ streams: Stream[] }>((_, reject) => {
                                    timer = setTimeout(() => {
                                        // Il race senza abort lasciava l'handler a girare:
                                        // annullarlo è il punto, non un dettaglio.
                                        controller.abort();
                                        reject(new Error(`${name} timeout after ${timeoutMs}ms`));
                                    }, timeoutMs);
                                });
                                try {
                                    result = await Promise.race([providerRequestStore.run(store, () => handler()), timeoutPromise]);
                                } finally {
                                    if (timer !== undefined) clearTimeout(timer);
                                }
                            } else {
                                result = await providerRequestStore.run(store, () => handler());
                            }

                            if (store.failed) {
                                // L'handler che è ripartito da un fallback interno ha
                                // consegnato la lista: la marcatura era recuperata, e
                                // cachare il risultato non nasconde nulla. Restare
                                // spenti faceva ripagare il fan-out a ogni play.
                                if (result && result.streams?.length) store.failed = false;
                                else providerFailure = true;
                            }

                            if (result && result.streams) {
                                const prepared = result.streams.map(s => ({ ...s, name: (s as any).name || streamName } as Stream));
                                const streams = unifyStreams(prepared, streamName);
                                debug(2, 'Provider', 'done', { name, streams: streams.length, ms: Date.now() - startedAt });
                                return streams;
                            }
                        } catch (error) {
                            providerFailure = true;
                            const message = (error as any)?.message || String(error);
                            const ms = Date.now() - startedAt;
                            // Un timeout è atteso e non merita uno stack: i campi sì,
                            // sempre.
                            if (/timeout after \d+ms/.test(message)) console.warn(`🚨 ${name} timeout (${ms}ms): ${message}`);
                            else console.error(`🚨 ${name} error (${ms}ms): ${message}`, error);
                        }
                        return [];
                    };
                    const scheduleProviderRun = (
                        name: string,
                        enabled: boolean,
                        handler: () => Promise<{ streams: Stream[] }>,
                        streamName: string,
                        timeoutMs: number | null = PROVIDER_TIMEOUT_MS
                    ): void => {
                        providerPromises.push(runProvider(name, enabled, handler, streamName, timeoutMs));
                    };

                    for (const provider of PROVIDERS) {
                        const { descriptor } = provider;
                        const enabled = enabledBy(descriptor.envEnabled, (config as any)[descriptor.configKey]);
                        const providerConfig: ProviderConfigBase = {
                            enabled,
                            proxyUrl: easyProxyUrl,
                            proxyPassword: easyProxyPassword,
                            tmdbApiKey: tmdbKey,
                            tvdbApiKey,
                            tvdbPin,
                        };
                        scheduleProviderRun(
                            descriptor.id,
                            enabled,
                            () => dispatchProvider(provider, providerRequest, providerConfig),
                            descriptor.label
                        );
                    }

                    // Si aspettano tutti: consegnare una lista tagliata toglie i
                    // provider lenti. L'attesa sta in stream.ts.
                    allStreams.push(...(await collectProviderStreams(providerPromises)));
                }

                // === ORDINAMENTO STREAM ===
                // Prima per titolo, poi per ordine dei provider: a parità di titolo
                // vince l'ordine del registro.
                try {
                    if (allStreams.length > 1) {
                        sortStreamsByPriority(allStreams);
                        debug(3, 'Addon', 'stream ordinati per titolo', { streams: allStreams.length });
                    }
                } catch (sortErr) {
                    debug(3, 'Addon', 'Errore ordinamento titoli:', String((sortErr as any)?.message || sortErr));
                }
                try {
                    allStreams.sort((a, b) => providerRank((a.name || a.title || '').toString()) - providerRank((b.name || b.title || '').toString()));
                } catch {
                    // Lista non ordinata: non cambia l'esito.
                }

                // Una riga per richiesta, sempre: senza, "non vedo stream per X"
                // non lascia traccia né dell'arrivo né dell'esito.
                console.log(`[stream] ${normalizedType}/${id} → ${allStreams.length} stream in ${Date.now() - requestStarted}ms`);
                // Zero stream con un cooldown attivo non è "titolo assente": va detto,
                // altrimenti l'operatore cerca un problema di risoluzione che non c'è.
                if (allStreams.length === 0) {
                    const cooling = cooldownSnapshot();
                    if (cooling.length) {
                        console.warn(`[stream] nessuno stream e ${cooling.length} uscite in cooldown: ${cooling.map((c) => c.exitKey).join(', ')}`);
                    }
                }
                // Una lista parziale non va in cache: nasconderebbe il guasto per
                // tutta la finestra.
                if (!providerFailure && _providerConfigSig && parsed) {
                    _providerCacheSet(normalizedType, id, _providerConfigSig, allStreams);
                }
                return { streams: allStreams };
            } catch (error) {
                console.error('Stream extraction failed:', error);
                return { streams: [] };
            }
        }
    );

    return builder;
}

// Server Express (minimale)
const app = express();

// Serve la cartella public.
app.use(
    '/public',
    express.static(path.join(__dirname, '..', 'public'), { dotfiles: 'allow' /* Express 5: preserve v4 behavior */ })
);

// Manifest con icona e sfondo presi da questa istanza: un repo GitHub privato
// non può ospitarli (i raw URL rispondono 404 ai client Stremio/Nuvio).
app.use((req: Request, res: ExpressResponse, next: NextFunction) => {
    if (!req.path.endsWith('/manifest.json')) return next();
    const baseUrl = detectPublicBaseUrl({
        host: req.get('host'),
        forwardedHost: req.get('x-forwarded-host'),
        forwardedPort: req.get('x-forwarded-port'),
        forwardedProto: req.get('x-forwarded-proto'),
        protocol: req.protocol,
    }) || `${req.protocol}://${req.get('host') || ''}`;
    const manifest = withInstanceAssets(loadCustomConfig() as Record<string, unknown>, baseUrl);
    // Con la config nel percorso il manifest non è più "configurabile": senza
    // questo l'app desktop apre la configurazione invece di installare.
    if (hasConfigSegment(req.path)) {
        const installed = withoutConfigHints(manifest);
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.type('application/json').send(JSON.stringify(installed));
        return;
    }
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.type('application/json').send(JSON.stringify(manifest));
});

// Diagnostica runtime: niente config utente, segreti o valori di env.
// Prima del middleware qui sotto per non passare dal parsing config e dal
// router Stremio (che farebbe next() → 404).
app.get('/status.json', (_req: Request, res: ExpressResponse) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'no-store');
    res.type('application/json').send(JSON.stringify({
        addon: {
            version: loadCustomConfig().version,
            uptimeMs: Math.round(process.uptime() * 1000),
        },
        providers: PROVIDERS.map(p => p.descriptor.id),
        catalog: getCatalogStatus(),
        // Quale uscita è in pausa e fino a quando: senza, "siamo sotto WAF?"
        // si poteva solo dedurre da righe d'errore a livello 2.
        cooldown: cooldownSnapshot(),
        cache: {
            entries: _providerStreamCache.size,
            maxEntries: PROVIDER_CACHE_MAX_ENTRIES,
            ttlMs: PROVIDER_CACHE_TTL_MS,
            disabled: PROVIDER_CACHE_DISABLED,
        },
    }));
});

// ✅ Middleware semplificato che usa sempre il router globale
app.use((req: Request, res: ExpressResponse, next: NextFunction) => {
    debug(3, 'Addon', `Incoming request: ${req.method}`);

    const configString = req.path.split('/')[1];
    debug(4, 'Addon', `Config segment length: ${configString ? configString.length : 0}`);

    // La config viaggia nel segmento di URL: qui si parsa una volta sola, senza
    // scriverla in uno stato globale condiviso con gli altri utenti.
    if (configString && configString.length > 10 && !configString.startsWith('stream') && !configString.startsWith('meta') && !configString.startsWith('manifest')) {
        const parsedConfig = parseConfigFromArgs(configString);
        // VALIDAZIONE: Object.keys() su null/array/string/number causa crash
        if (!isValidConfigObject(parsedConfig)) {
            debug(3, 'Addon', `⚠️ Invalid config type in URL: ${typeof parsedConfig}, ignoring`);
        } else if (Object.keys(parsedConfig).length > 0) {
            debug(3, 'Addon', '🔧 Found valid config in URL (NOT updating global cache - user-specific)');

            // L'SDK Stremio fa JSON.parse() diretto sul segmento: se la config era
            // Base64, l'URL va riscritto con JSON perché l'SDK la legga.
            if (!configString.startsWith('{') && !configString.startsWith('%7B')) {
                const jsonConfig = JSON.stringify(parsedConfig);
                const encodedJsonConfig = encodeURIComponent(jsonConfig);
                const oldPath = req.path;
                const newPath = oldPath.replace(`/${configString}`, `/${encodedJsonConfig}`);
                req.url = req.url.replace(oldPath, newPath);
                // NOTE: req.path è read-only, ma il router Stremio SDK usa req.url, quindi basta riscrivere quello
                // Invalida la cache interna di Express per forzare il re-parsing
                (req as any)._parsedUrl = undefined;
                debug(4, 'Addon', '[Base64→JSON] Configuration segment rewritten');
            }
        }
    }

    if (!globalRouter) {
        console.log('🔧 Initializing global router...');
        globalBuilder = createBuilder();
        globalAddonInterface = globalBuilder.getInterface();
        globalRouter = getRouter(globalAddonInterface);
        console.log('✅ Global router initialized');
    }

    globalRouter(req, res, next);
});

debug(1, 'Addon', 'debug level', DEBUG_LEVEL);

// Landing page per configurazione web
app.get('/', (req: Request, res: ExpressResponse) => {
    try {
        const manifest = loadCustomConfig();
        const publicBaseUrl = detectPublicBaseUrl({
            host: req.get('host'),
            forwardedHost: req.get('x-forwarded-host'),
            forwardedPort: req.get('x-forwarded-port'),
            forwardedProto: req.get('x-forwarded-proto'),
            protocol: req.protocol,
        });
        void sendHtmlResponse(req, res, landingTemplate(manifest, process.env, publicBaseUrl));
    } catch (e) {
        console.error('[Landing] error:', (e as any)?.message || e);
        res.status(500).send('Errore caricamento landing page');
    }
});

// Avvia il server Express solo se questo modulo è l'entry point. Importarlo da
// un test non deve legare una porta: è la condizione per provare il fan-out a
// comportamento invece che con una regex.
const isEntryPoint = Boolean(process.argv[1]) && pathToFileURL(process.argv[1]).href === import.meta.url;

const PORT = parseInt(process.env.PORT || '7010', 10);
const server = isEntryPoint ? app.listen(PORT, '0.0.0.0', () => {
    console.log(`🚀 HanY addon listening on http://0.0.0.0:${PORT}`);
    // Catalogo offline: subito la copia su disco (se c'è), poi refresh in
    // background e ogni 6 h (ETag: un download al giorno).
    loadCatalogFromDisk();
    void refreshCatalogFromUrl();
    setInterval(() => void refreshCatalogFromUrl(), CATALOG_REFRESH_INTERVAL_MS).unref();
}) : null;

let isShuttingDown = false;
const onShutdown = (signal: string) => {
    if (isShuttingDown) process.exit(0);
    isShuttingDown = true;
    debug(1, 'Server', `Ricevuto segnale ${signal}, chiusura server...`);
    const forceTimer = setTimeout(() => process.exit(0), 5000);
    forceTimer.unref();
    (server as any)?.closeIdleConnections?.();
    if (!server) process.exit(0);
    server.close(() => process.exit(0));
};
process.on('SIGTERM', () => onShutdown('SIGTERM'));
process.on('SIGINT', () => onShutdown('SIGINT'));
