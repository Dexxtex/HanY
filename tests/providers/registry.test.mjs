import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

const { PROVIDERS, providerDescriptors, providerManifestConfig, providerConfigKeys, dispatchProvider } = await import(
  '../../dist/providers/registry.js'
);

// Registro reale all'avvio: i test possono svuotarlo, dopo si ripristina.
const initialProviders = [...PROVIDERS];

function demoProvider(id, label, onRequest) {
  return {
    descriptor: {
      id,
      label,
      envEnabled: `${id.toUpperCase()}_ENABLED`,
      configKey: `${id}Enabled`,
      domainsKey: id,
    },
    handleRequest: onRequest || (async () => ({ streams: [] })),
  };
}

afterEach(() => {
  PROVIDERS.splice(0, PROVIDERS.length, ...initialProviders);
});

test('registro reale: StreamingCommunity, Guardaserie, AltaDefinizione, Mediaset e RaiPlay con descriptor, checkbox e chiavi', () => {
  assert.deepEqual(providerDescriptors(), [
    {
      id: 'streamingcommunity',
      label: 'StreamingCommunity',
      envEnabled: 'STREAMINGCOMMUNITY_ENABLED',
      configKey: 'streamingcommunityEnabled',
      domainsKey: 'streamingcommunity',
      description: 'Film e serie TV',
    },
    {
      id: 'guardaserie',
      label: 'Guardaserie',
      envEnabled: 'GUARDASERIE_ENABLED',
      configKey: 'guardaserieEnabled',
      domainsKey: 'guardaserie',
      description: 'Serie TV',
    },
    {
      id: 'altadefinizione',
      label: 'AltaDefinizione',
      envEnabled: 'ALTADEFINIZIONE_ENABLED',
      configKey: 'altadefinizioneEnabled',
      domainsKey: 'altadefinizione',
      description: 'Film e serie TV',
    },
    {
      id: 'mediaset',
      label: 'Mediaset Infinity',
      envEnabled: 'MEDIASET_ENABLED',
      configKey: 'mediasetEnabled',
      domainsKey: 'mediaset',
      description: 'Film, serie e programmi',
      requiresProxy: true,
    },
    {
      id: 'raiplay',
      label: 'RaiPlay',
      envEnabled: 'RAIPLAY_ENABLED',
      configKey: 'raiplayEnabled',
      domainsKey: 'raiplay',
      description: 'Film, serie e programmi',
      requiresProxy: true,
    },
  ]);
  assert.deepEqual(providerManifestConfig(), [
    { key: 'streamingcommunityEnabled', title: 'Enable StreamingCommunity', type: 'checkbox' },
    { key: 'guardaserieEnabled', title: 'Enable Guardaserie', type: 'checkbox' },
    { key: 'altadefinizioneEnabled', title: 'Enable AltaDefinizione', type: 'checkbox' },
    { key: 'mediasetEnabled', title: 'Enable Mediaset Infinity', type: 'checkbox' },
    { key: 'raiplayEnabled', title: 'Enable RaiPlay', type: 'checkbox' },
  ]);
  assert.deepEqual(providerConfigKeys(), ['streamingcommunityEnabled', 'guardaserieEnabled', 'altadefinizioneEnabled', 'mediasetEnabled', 'raiplayEnabled']);
});

test('i provider registrati guidano descriptor, checkbox e chiavi config', () => {
  PROVIDERS.length = 0;
  PROVIDERS.push(
    demoProvider('demo', 'Demo Source'),
    demoProvider('altro', 'Altro Source')
  );

  assert.deepEqual(providerDescriptors(), [
    { id: 'demo', label: 'Demo Source', envEnabled: 'DEMO_ENABLED', configKey: 'demoEnabled', domainsKey: 'demo' },
    { id: 'altro', label: 'Altro Source', envEnabled: 'ALTRO_ENABLED', configKey: 'altroEnabled', domainsKey: 'altro' },
  ]);
  assert.deepEqual(providerManifestConfig(), [
    { key: 'demoEnabled', title: 'Enable Demo Source', type: 'checkbox' },
    { key: 'altroEnabled', title: 'Enable Altro Source', type: 'checkbox' },
  ]);
  assert.deepEqual(providerConfigKeys(), ['demoEnabled', 'altroEnabled']);
});

test('dispatchProvider passa richiesta e config al provider e restituisce il risultato', async () => {
  PROVIDERS.length = 0;
  const calls = [];
  const result = { streams: [{ title: 'Demo', url: 'https://demo.test/stream.mp4' }] };
  PROVIDERS.push(demoProvider('demo', 'Demo Source', async (req, config) => {
    calls.push([req, config]);
    return result;
  }));

  const req = {
    id: 'tt0133093',
    provider: 'imdb',
    providerId: 'tt0133093',
    season: null,
    episode: null,
    isMovie: true,
  };
  const config = {
    enabled: true,
    proxyUrl: 'http://easyproxy.local:7860',
    proxyPassword: 'secret',
    tmdbApiKey: 'k',
    tvdbApiKey: '',
    tvdbPin: '',
  };

  const out = await dispatchProvider(PROVIDERS[0], req, config);
  assert.equal(out, result);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], [req, config]);
});
