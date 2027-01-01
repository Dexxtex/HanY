import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// /status.json: diagnostica runtime. I test avviano il server compilato in un
// processo separato perché le costanti della cache si leggono all'import.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const addonEntry = path.join(root, 'dist', 'addon.js');
const pkgVersion = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;

const SECRET_TMDB = 'tmdb-secret-123';
const SECRET_TVDB = 'tvdb-secret-456';
const SECRET_PIN = 'pin-secret-789';
const SECRET_PROXY = 'proxy-secret-012';

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let running = null;

after(async () => {
  if (running) await stopServer(running);
});

// Env pulito: nessuna variabile dell'ambiente di sviluppo deve cambiare
// l'esito del server di test.
function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(TMDB_|TVDB_|EASYPROXY_|CATALOG_|MAPPING_|PROVIDER_|DEBUG_LEVEL$|PROXY$|HOST_MAX_RPS$|PORT$)/.test(key)
      || /_ENABLED$/.test(key)) {
      delete env[key];
    }
  }
  return {
    ...env,
    TMDB_API_KEY: SECRET_TMDB,
    TVDB_API_KEY: SECRET_TVDB,
    TVDB_PIN: SECRET_PIN,
    EASYPROXY_URL: '',
    EASYPROXY_PASSWORD: SECRET_PROXY,
    CATALOG_DIR: path.join(os.tmpdir(), 'hany-test-catalog-vuoto'),
    CATALOG_URL: '',
    ...extra,
  };
}

async function startServer(extraEnv = {}) {
  const port = await freePort();
  const env = cleanEnv({ PORT: String(port), ...extraEnv });
  const child = spawn(process.execPath, [addonEntry], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (chunk) => { log += chunk; });
  child.stderr.on('data', (chunk) => { log += chunk; });

  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 15000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`server uscito (${child.exitCode}):\n${log}`);
    try {
      // /manifest.json esiste già: se /status.json è rotto il test fallisce sull'assert, non all'avvio.
      const res = await fetch(`${base}/manifest.json`);
      if (res.ok) {
        running = { base, child };
        return running;
      }
    } catch {}
    if (Date.now() > deadline) {
      child.kill();
      throw new Error(`server non avviato:\n${log}`);
    }
    await sleep(100);
  }
}

async function stopServer(server) {
  if (!server || server.child.exitCode !== null) return;
  const exited = new Promise((resolve) => server.child.once('exit', resolve));
  server.child.kill();
  await exited;
  if (running === server) running = null;
}

test('GET /status.json: shape con catalog, versione e cache', { timeout: 30000 }, async () => {
  const server = await startServer();
  try {
    const res = await fetch(`${server.base}/status.json`);
    const text = await res.text();
    const body = JSON.parse(text);

    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /^application\/json/);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.equal(res.headers.get('cache-control'), 'no-store');

    assert.deepEqual(Object.keys(body).sort(), ['addon', 'cache', 'catalog', 'cooldown', 'providers']);
    assert.equal('mapping' in body, false, 'mapping non fa più parte di /status.json');
    assert.deepEqual(body.catalog, {
      loaded: false,
      entries: 0,
      generatedAt: null,
      originRevision: null,
      stale: true,
    });

    assert.deepEqual(body.providers, ['streamingcommunity', 'guardaserie', 'altadefinizione', 'mediaset', 'raiplay']);
    assert.deepEqual(body.cooldown, [], 'nessun cooldown all\'avvio');
    assert.deepEqual(body.cache, {
      entries: 0,
      maxEntries: 5000,
      ttlMs: 15 * 60 * 1000,
      disabled: false,
    });

    assert.deepEqual(Object.keys(body.addon).sort(), ['uptimeMs', 'version']);
    assert.equal(body.addon.version, pkgVersion);
    assert.ok(Number.isInteger(body.addon.uptimeMs) && body.addon.uptimeMs >= 0);

    const manifest = await (await fetch(`${server.base}/manifest.json`)).json();
    assert.equal(manifest.id, 'org.stremio.hany');
    assert.equal(body.addon.version, manifest.version, 'la versione è quella servita dal manifest');

    for (const secret of [SECRET_TMDB, SECRET_TVDB, SECRET_PIN, SECRET_PROXY]) {
      assert.ok(!text.includes(secret), `segreto nel body: ${secret}`);
    }
  } finally {
    await stopServer(server);
  }
});

test('GET /status.json: PROVIDER_CACHE_DISABLE=1 riflette la cache disabilitata', { timeout: 30000 }, async () => {
  const server = await startServer({ PROVIDER_CACHE_DISABLE: '1' });
  try {
    const res = await fetch(`${server.base}/status.json`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.cache, {
      entries: 0,
      maxEntries: 5000,
      ttlMs: 15 * 60 * 1000,
      disabled: true,
    });
  } finally {
    await stopServer(server);
  }
});

test('GET /manifest.json: film e serie, idPrefixes, risorse e config', { timeout: 30000 }, async () => {
  const server = await startServer();
  try {
    const res = await fetch(`${server.base}/manifest.json`);
    assert.equal(res.status, 200);
    const manifest = await res.json();

    assert.equal(manifest.id, 'org.stremio.hany');
    assert.equal(manifest.version, pkgVersion);
    assert.equal(manifest.name, 'HanY');
    assert.deepEqual(manifest.types, ['movie', 'series']);
    assert.deepEqual(manifest.idPrefixes, ['tt', 'tmdb', 'tvdb']);

    assert.ok(Array.isArray(manifest.resources));
    assert.ok(manifest.resources.includes('stream'));
    const player = manifest.resources.find((r) => r && typeof r === 'object');
    assert.deepEqual(player, {
      name: 'player',
      types: ['movie', 'series'],
      idPrefixes: ['tt', 'tmdb', 'tvdb'],
    });

    assert.deepEqual(
      manifest.config.map((field) => field.key),
      ['tmdbApiKey', 'tvdbApiKey', 'tvdbPin', 'easyProxyUrl', 'easyProxyPassword', 'streamingcommunityEnabled', 'guardaserieEnabled', 'altadefinizioneEnabled', 'mediasetEnabled', 'raiplayEnabled']
    );
    const checkbox = manifest.config.find((field) => field.type === 'checkbox');
    assert.equal(checkbox.key, 'streamingcommunityEnabled');
    assert.equal(checkbox.title, 'Enable StreamingCommunity');
    assert.equal('stremioAddonsConfig' in manifest, false);
    assert.equal(manifest.behaviorHints.configurable, true);

    // Con la config nel percorso il manifest non si dichiara più configurabile.
    const token = Buffer.from(JSON.stringify({ directPlayback: true }), 'utf8').toString('base64url');
    const installedRes = await fetch(`${server.base}/${token}/manifest.json`);
    assert.equal(installedRes.status, 200);
    const installed = await installedRes.json();
    assert.equal(installed.id, 'org.stremio.hany');
    assert.equal('configurable' in (installed.behaviorHints || {}), false);
    assert.equal('configurationRequired' in (installed.behaviorHints || {}), false);
    assert.deepEqual(
      installed.config.map((field) => field.key),
      ['tmdbApiKey', 'tvdbApiKey', 'tvdbPin', 'easyProxyUrl', 'easyProxyPassword', 'streamingcommunityEnabled', 'guardaserieEnabled', 'altadefinizioneEnabled', 'mediasetEnabled', 'raiplayEnabled']
    );
  } finally {
    await stopServer(server);
  }
});

test('GET stream e landing: lista vuota senza provider e home 200', { timeout: 30000 }, async () => {
  const server = await startServer();
  try {
    const streamRes = await fetch(`${server.base}/stream/movie/tt0133093.json`);
    const streamText = await streamRes.text();
    assert.equal(streamRes.status, 200);
    assert.equal(streamText, '{"streams":[]}');

    const homeRes = await fetch(`${server.base}/`);
    const html = await homeRes.text();
    assert.equal(homeRes.status, 200);
    assert.match(homeRes.headers.get('content-type') || '', /^text\/html/);
    assert.ok(html.includes('HanY'));
    assert.ok(html.includes('__HANY_PAGE_DATA__'));
  } finally {
    await stopServer(server);
  }
});
