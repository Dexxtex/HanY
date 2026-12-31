import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';

// Cache spenta prima dell'import: le costanti si leggono al load del modulo.
process.env.PROVIDER_CACHE_DISABLE = '1';
delete process.env.DEMO_ENABLED;
delete process.env.OTHER_ENABLED;

const { createBuilder } = await import('../../dist/addon.js');
const { PROVIDERS } = await import('../../dist/providers/registry.js');

const originalConsole = {
  log: console.log,
  warn: console.warn,
  error: console.error,
};

beforeEach(() => {
  console.log = () => {};
  console.warn = () => {};
  console.error = () => {};
});

afterEach(() => {
  console.log = originalConsole.log;
  console.warn = originalConsole.warn;
  console.error = originalConsole.error;
});

function makeProvider(id, label, envEnabled, configKey, calls) {
  return {
    descriptor: { id, label, envEnabled, configKey, domainsKey: id },
    handleRequest: async (req, config) => {
      calls.push({ id, req, config });
      return { streams: [{ title: `${label} 1080p`, url: `https://example.test/${id}.m3u8` }] };
    },
  };
}

const DEMO = (calls) => makeProvider('demo', 'Demo Source', 'DEMO_ENABLED', 'demoEnabled', calls);
const OTHER = (calls) => makeProvider('other', 'Other Source', 'OTHER_ENABLED', 'otherEnabled', calls);

// Registro e env vengono ripristinati a fine test: ogni caso parte pulito.
async function runStream({ providers, config = {}, env = {} }) {
  const originalProviders = PROVIDERS.slice();
  const savedEnv = {};
  for (const key of ['DEMO_ENABLED', 'OTHER_ENABLED']) {
    savedEnv[key] = process.env[key];
    const value = env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  PROVIDERS.length = 0;
  PROVIDERS.push(...providers);
  try {
    const builder = createBuilder();
    return await builder.getInterface().get('stream', 'movie', 'tt0133093', {}, config);
  } finally {
    PROVIDERS.length = 0;
    PROVIDERS.push(...originalProviders);
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('env DEMO_ENABLED=false spegne il provider anche con demoEnabled:true', async () => {
  const calls = [];
  const result = await runStream({
    providers: [DEMO(calls)],
    config: { demoEnabled: true },
    env: { DEMO_ENABLED: 'false' },
  });
  assert.deepEqual(result, { streams: [] });
  assert.equal(calls.length, 0, 'il provider spento non va chiamato');
});

test('env DEMO_ENABLED=false spegne anche la chiamata diretta senza config', async () => {
  const calls = [];
  const result = await runStream({
    providers: [DEMO(calls)],
    config: {},
    env: { DEMO_ENABLED: 'false' },
  });
  assert.deepEqual(result, { streams: [] });
  assert.equal(calls.length, 0);
});

test('env DEMO_ENABLED=true (o assente) con config senza flag provider abilita (direct API call)', async () => {
  for (const env of [{ DEMO_ENABLED: 'true' }, { DEMO_ENABLED: undefined }]) {
    const calls = [];
    const result = await runStream({
      providers: [DEMO(calls)],
      config: {},
      env,
    });
    assert.equal(calls.length, 1, `provider atteso con env ${JSON.stringify(env)}`);
    assert.equal(result.streams.length, 1);
    assert.equal(calls[0].config.enabled, true);
  }
});

test('env DEMO_ENABLED=true non forza la config utente demoEnabled:false', async () => {
  const calls = [];
  const result = await runStream({
    providers: [DEMO(calls)],
    config: { demoEnabled: false },
    env: { DEMO_ENABLED: 'true' },
  });
  assert.deepEqual(result, { streams: [] });
  assert.equal(calls.length, 0);
});

test('config con demoEnabled:false e altri flag provider presenti spegne il provider', async () => {
  const calls = [];
  const result = await runStream({
    providers: [DEMO(calls), OTHER(calls)],
    config: { demoEnabled: false, otherEnabled: true },
    env: { DEMO_ENABLED: undefined, OTHER_ENABLED: undefined },
  });
  assert.deepEqual(calls.map((c) => c.id), ['other']);
  assert.equal(result.streams.length, 1);
  assert.equal(result.streams[0].name, 'Other Source');
});

test('config demoEnabled:true accende il provider', async () => {
  for (const env of [{ DEMO_ENABLED: 'true' }, { DEMO_ENABLED: undefined }]) {
    const calls = [];
    const result = await runStream({
      providers: [DEMO(calls)],
      config: { demoEnabled: true },
      env,
    });
    assert.equal(calls.length, 1, `provider atteso con env ${JSON.stringify(env)}`);
    assert.equal(result.streams.length, 1);
    assert.equal(result.streams[0].name, 'Demo Source');
  }
});
