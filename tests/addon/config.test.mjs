import assert from 'node:assert/strict';
import { test } from 'node:test';

const {
  isValidConfigObject,
  normalizeBool,
  normalizeConfig,
  parseConfigFromArgs,
  providerCacheKey,
  providerConfigDigest,
  resolvePlaybackProxyUrl,
} = await import('../../dist/config.js');
const { PROVIDERS } = await import('../../dist/providers/registry.js');
const { hasConfigSegment, withoutConfigHints } = await import('../../dist/utils/manifest.js');

const DEMO_DESCRIPTOR = {
  id: 'demo',
  label: 'Demo Source',
  envEnabled: 'DEMO_ENABLED',
  configKey: 'demoEnabled',
  domainsKey: 'demo',
};

// Registra un provider finto per far vedere la sua chiave a `providerConfigKeys()`,
// poi ripristina il registro: gli altri file si aspettano `PROVIDERS` vuoto.
function withDemoProvider(fn) {
  const original = PROVIDERS.slice();
  PROVIDERS.push({ descriptor: DEMO_DESCRIPTOR, handleRequest: async () => ({ streams: [] }) });
  try {
    return fn();
  } finally {
    PROVIDERS.length = 0;
    PROVIDERS.push(...original);
  }
}

const digest = (overrides = {}) => providerConfigDigest({
  type: 'movie',
  id: 'tt0133093',
  proxyUrl: 'http://proxy.local',
  proxyPassword: 'password',
  tmdbApiKey: '',
  tvdbApiKey: '',
  tvdbPin: '',
  providers: { demoEnabled: true },
  ...overrides,
});

test('parseConfigFromArgs: JSON diretto', () => {
  const config = parseConfigFromArgs(JSON.stringify({
    directPlayback: 'false',
    easyProxyUrl: 'http://proxy.local/',
  }));
  assert.equal(config.directPlayback, false);
  assert.equal(config.easyProxyUrl, 'http://proxy.local');
});

test('parseConfigFromArgs: JSON URL-encoded', () => {
  const config = parseConfigFromArgs(encodeURIComponent(JSON.stringify({
    tvdbPin: ' 1234 ',
    easyProxyPassword: 'p@ss/word',
  })));
  assert.equal(config.tvdbPin, '1234');
  assert.equal(config.easyProxyPassword, 'p@ss/word');
});

test('parseConfigFromArgs: Base64', () => {
  const config = parseConfigFromArgs(
    Buffer.from(JSON.stringify({ tmdbApiKey: ' key ' }), 'utf8').toString('base64')
  );
  assert.equal(config.tmdbApiKey, 'key');
});

test('parseConfigFromArgs: Base64url senza padding (formato della landing)', () => {
  const payload = {
    directPlayback: true,
    easyProxyUrl: 'https://proxy.local/a?b=1&c=2',
    easyProxyPassword: 'p@ss/word+=',
  };
  const token = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const config = parseConfigFromArgs(token);
  assert.equal(config.directPlayback, true);
  assert.equal(config.easyProxyUrl, 'https://proxy.local/a?b=1&c=2');
  assert.equal(config.easyProxyPassword, 'p@ss/word+=');
});

test('parseConfigFromArgs: oggetto già parsato e ingressi non validi', () => {
  assert.deepEqual(parseConfigFromArgs({ directPlayback: 'on' }), { directPlayback: true });
  assert.deepEqual(parseConfigFromArgs(''), {});
  assert.deepEqual(parseConfigFromArgs(undefined), {});
  assert.deepEqual(parseConfigFromArgs('null'), {});
  assert.deepEqual(parseConfigFromArgs('[1,2]'), {});
  assert.deepEqual(parseConfigFromArgs('non json'), {});
  assert.deepEqual(parseConfigFromArgs(null), {});
});

test('parseConfigFromArgs: la chiave di un provider passa solo se è nel registro', () => {
  const raw = JSON.stringify({ demoEnabled: 'on' });
  assert.equal(parseConfigFromArgs(raw).demoEnabled, undefined);
  withDemoProvider(() => {
    assert.equal(parseConfigFromArgs(raw).demoEnabled, true);
  });
});

test('normalizeConfig: URL trim e slash finale, chiavi trim, password intatta', () => {
  const config = normalizeConfig({
    easyProxyUrl: '  https://proxy.local///  ',
    tmdbApiKey: '  tmdb-key  ',
    tvdbApiKey: '  tvdb-key  ',
    tvdbPin: '  1234  ',
    easyProxyPassword: '  p@ss word  ',
    sconosciuta: 'da scartare',
  });
  assert.equal(config.easyProxyUrl, 'https://proxy.local');
  assert.equal(config.tmdbApiKey, 'tmdb-key');
  assert.equal(config.tvdbApiKey, 'tvdb-key');
  assert.equal(config.tvdbPin, '1234');
  assert.equal(config.easyProxyPassword, '  p@ss word  ');
  assert.equal('sconosciuta' in config, false);
});

test('normalizeConfig: URL vuoto, chiavi vuote e password vuota restano fuori', () => {
  const config = normalizeConfig({
    easyProxyUrl: '   ',
    tmdbApiKey: '',
    tvdbApiKey: '   ',
    tvdbPin: '',
  });
  assert.deepEqual(config, {});
  // La password vuota è un valore legittimo: non viene scartata come le chiavi.
  assert.equal(normalizeConfig({ easyProxyPassword: '' }).easyProxyPassword, '');
});

test('normalizeConfig: directPlayback e la chiave provider diventano booleani', () => {
  assert.equal(normalizeConfig({ directPlayback: 'true' }).directPlayback, true);
  assert.equal(normalizeConfig({ directPlayback: 0 }).directPlayback, false);
  assert.equal(normalizeConfig({ directPlayback: 'off' }).directPlayback, false);
  assert.equal(normalizeConfig({}).directPlayback, undefined);

  withDemoProvider(() => {
    assert.equal(normalizeConfig({ demoEnabled: 'on' }).demoEnabled, true);
    assert.equal(normalizeConfig({ demoEnabled: 1 }).demoEnabled, true);
    assert.equal(normalizeConfig({ demoEnabled: 'false' }).demoEnabled, false);
    assert.equal(normalizeConfig({ demoEnabled: 'garbage' }).demoEnabled, undefined);
  });
});

test('normalizeBool: 1 attiva, un valore ignoto resta undefined', () => {
  assert.equal(normalizeBool('1'), true);
  assert.equal(normalizeBool('off'), false);
  assert.equal(normalizeBool(null), undefined);
  assert.equal(normalizeBool('garbage'), undefined);
});

test('isValidConfigObject: solo oggetti semplici', () => {
  assert.equal(isValidConfigObject({}), true);
  assert.equal(isValidConfigObject(null), false);
  assert.equal(isValidConfigObject([]), false);
  assert.equal(isValidConfigObject('x'), false);
});

test('resolvePlaybackProxyUrl: link ed env hanno lo stesso peso, il link vince quando c’è', () => {
  assert.equal(resolvePlaybackProxyUrl(undefined, undefined, 'http://env.local/'), 'http://env.local');
  assert.equal(resolvePlaybackProxyUrl(false, 'http://mio.proxy:7860/', 'http://env.local'), 'http://mio.proxy:7860');
  assert.equal(resolvePlaybackProxyUrl(undefined, undefined, undefined), '');
});

test('resolvePlaybackProxyUrl: Direct spegne EasyProxy anche quando arriva dall’env', () => {
  assert.equal(resolvePlaybackProxyUrl(true, undefined, 'http://env.local'), '');
  assert.equal(resolvePlaybackProxyUrl(true, 'http://mio.proxy:7860', 'http://env.local'), '');
  assert.equal(resolvePlaybackProxyUrl('false', undefined, 'http://env.local'), 'http://env.local');
});

test('providerConfigDigest: stabile e SHA-256', () => {
  const a = digest();
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(a, digest());
});

test('providerConfigDigest: cambia con proxy, segreti, providers e id TVDB', () => {
  const base = digest();
  assert.notEqual(digest({ proxyUrl: 'http://altro.local' }), base);
  assert.notEqual(digest({ proxyPassword: 'altra' }), base);
  assert.notEqual(digest({ tmdbApiKey: 'tmdb' }), base);
  assert.notEqual(digest({ tvdbApiKey: 'tvdb' }), base);
  assert.notEqual(digest({ tvdbPin: '1234' }), base);
  assert.notEqual(digest({ providers: { demoEnabled: false } }), base);
  assert.notEqual(digest({ providers: { demoEnabled: true, altroEnabled: true } }), base);
  assert.notEqual(digest({ id: 'tvdb:9' }), base);
});

test('providerConfigDigest: le chiavi dei providers ordinate non contano', () => {
  const a = digest({ providers: { demoEnabled: true, altroEnabled: false } });
  const b = digest({ providers: { altroEnabled: false, demoEnabled: true } });
  assert.equal(a, b);
});

test('providerCacheKey: type, id e digest separano le voci', () => {
  const d1 = digest({ proxyPassword: 'password-a' });
  const d2 = digest({ proxyPassword: 'password-b' });
  const key = providerCacheKey('movie', 'tt0133093', d1);
  assert.equal(key, `movie|tt0133093|${d1}`);
  assert.notEqual(key, providerCacheKey('movie', 'tt0133093', d2));
  assert.notEqual(key, providerCacheKey('series', 'tt0133093', d1));
  assert.notEqual(key, providerCacheKey('movie', 'tt0000001', d1));
  assert.equal(key, providerCacheKey('movie', 'tt0133093', d1));
});

test('manifest installato: con la config nel percorso niente più "configurable"', () => {
  // Percorso senza config: il manifest resta configurabile.
  assert.equal(hasConfigSegment('/manifest.json'), false);
  // Percorso con config: va ripulito, altrimenti l'app propone la configurazione.
  assert.equal(hasConfigSegment('/abc123/manifest.json'), true);
  const cleaned = withoutConfigHints({ id: 'x', behaviorHints: { configurable: true, configurationRequired: true } });
  assert.deepEqual(cleaned.behaviorHints, {});
  // Senza behaviorHints non si rompe.
  assert.deepEqual(withoutConfigHints({ id: 'x' }), { id: 'x' });
});
