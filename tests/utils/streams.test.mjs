import assert from 'node:assert/strict';
import { test } from 'node:test';
import http from 'node:http';
import { once } from 'node:events';
import { ProxyAgent } from 'undici';
import { buildEasyProxyExtractorUrl, buildEasyProxyHlsUrl, buildEasyProxyStreamUrl } from '../../dist/utils/easyproxy.js';
import { fetchResource, fetchWithTimeout } from '../../dist/providers/core/fetch-resource.js';
import { createCaches } from '../../dist/providers/core/cache.js';

// Flatten an error and its cause/aggregate chain into one searchable string.
function errorChainText(err, seen = new Set()) {
  if (!err || typeof err !== 'object' || seen.has(err)) return '';
  seen.add(err);
  const nested = [...(err.errors || []).map((e) => errorChainText(e, seen)), errorChainText(err.cause, seen)];
  return `${err.code || ''} ${err.message || ''} ${nested.join(' ')}`;
}

test('buildEasyProxyStreamUrl keeps a password with reserved characters as one value', () => {
  const url = buildEasyProxyStreamUrl(
    'https://cdn.example.com/video.mp4?token=abc',
    'http://easyproxy.local:7860/',
    'p&ss#word'
  );
  const parsed = new URL(url);
  assert.equal(parsed.origin, 'http://easyproxy.local:7860');
  assert.equal(parsed.pathname, '/proxy/stream');
  assert.equal(parsed.searchParams.get('api_password'), 'p&ss#word');
  assert.equal(parsed.searchParams.get('d'), 'https://cdn.example.com/video.mp4?token=abc');
  assert.equal(parsed.hash, '', 'reserved password characters must not become a fragment');

  const withoutPassword = new URL(buildEasyProxyStreamUrl('https://cdn.example.com/video.mp4', 'http://easyproxy.local:7860', ''));
  assert.equal(withoutPassword.searchParams.has('api_password'), false);
});

test('buildEasyProxyStreamUrl preserves the source URL and its query parameters', () => {
  const source = 'https://cdn.example.com/v.mp4?filename=My%20Video%20%231.mp4&token=xyz';
  const url = buildEasyProxyStreamUrl(source, 'http://easyproxy.local:7860', '');
  const parsed = new URL(url);
  assert.equal(parsed.pathname, '/proxy/stream');
  assert.equal(parsed.searchParams.get('d'), source);
  assert.equal(parsed.searchParams.get('filename'), null);
});

test('buildEasyProxyHlsUrl uses the HLS alias and forwards headers', () => {
  const url = buildEasyProxyHlsUrl(
    'https://cdn.example.com/master.m3u8?token=abc',
    'http://easyproxy.local:7860',
    'secret',
    { Origin: 'https://cdn.example.com', Referer: 'https://site.example/ep' }
  );
  const parsed = new URL(url);
  assert.equal(parsed.pathname, '/proxy/hls/manifest.m3u8');
  assert.equal(parsed.searchParams.get('d'), 'https://cdn.example.com/master.m3u8?token=abc');
  assert.equal(parsed.searchParams.get('api_password'), 'secret');
  assert.equal(parsed.searchParams.get('h_Origin'), 'https://cdn.example.com');
  assert.equal(parsed.searchParams.get('h_Referer'), 'https://site.example/ep');
});

test('buildEasyProxyExtractorUrl punta a /extractor/video.m3u8 con host, d e redirect_stream', () => {
  const url = buildEasyProxyExtractorUrl(
    'mediaset',
    'https://mediasetinfinity.mediaset.it/movie/esempio/esempio_F123456789012345',
    'http://easyproxy.local:7860/',
    'p&ss#word'
  );
  const parsed = new URL(url);
  assert.equal(parsed.origin, 'http://easyproxy.local:7860');
  assert.equal(parsed.pathname, '/extractor/video.m3u8');
  assert.equal(parsed.searchParams.get('host'), 'mediaset');
  assert.equal(
    parsed.searchParams.get('d'),
    'https://mediasetinfinity.mediaset.it/movie/esempio/esempio_F123456789012345'
  );
  assert.equal(parsed.searchParams.get('redirect_stream'), 'true');
  assert.equal(parsed.searchParams.get('api_password'), 'p&ss#word');
  assert.equal(parsed.hash, '');
});

test('buildEasyProxy* returns the raw URL when EasyProxy is not configured', () => {
  assert.equal(
    buildEasyProxyStreamUrl('https://cdn.example/x.mp4', '', ''),
    'https://cdn.example/x.mp4'
  );
  assert.equal(
    buildEasyProxyHlsUrl('https://cdn.example/x.m3u8', '', ''),
    'https://cdn.example/x.m3u8'
  );
  assert.equal(
    buildEasyProxyExtractorUrl('mediaset', 'https://mediasetinfinity.mediaset.it/video/x_F123', '', ''),
    'https://mediasetinfinity.mediaset.it/video/x_F123'
  );
});

test('fetchResource usa PROXY_<PROVIDER> (se indicato), poi PROXY, poi il diretto', async (t) => {
  const saved = { PROXY: process.env.PROXY, PROXY_DEMO: process.env.PROXY_DEMO };
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const target = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('target-ok');
  });
  target.listen(0, '127.0.0.1');
  await once(target, 'listening');
  t.after(() => target.close());

  const targetBase = `http://127.0.0.1:${target.address().port}`;
  let globalHits = 0;
  let demoHits = 0;
  let demoFails = false;
  let globalFails = false;

  const forward = (req, res) => {
    const url = new URL(req.url);
    const upstream = http.request(
      { host: url.hostname, port: url.port, path: url.pathname + url.search, method: req.method, headers: req.headers },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode, upstreamRes.headers);
        upstreamRes.pipe(res);
      }
    );
    upstream.on('error', () => {
      res.writeHead(502);
      res.end('upstream-fail');
    });
    req.pipe(upstream);
  };

  const globalProxy = http.createServer((req, res) => {
    globalHits += 1;
    if (globalFails) {
      res.writeHead(502);
      res.end('global-fail');
      return;
    }
    forward(req, res);
  });
  globalProxy.listen(0, '127.0.0.1');
  await once(globalProxy, 'listening');
  t.after(() => globalProxy.close());

  const demoProxy = http.createServer((req, res) => {
    demoHits += 1;
    if (demoFails) {
      res.writeHead(502);
      res.end('demo-fail');
      return;
    }
    forward(req, res);
  });
  demoProxy.listen(0, '127.0.0.1');
  await once(demoProxy, 'listening');
  t.after(() => demoProxy.close());

  process.env.PROXY = `http://127.0.0.1:${globalProxy.address().port}`;
  process.env.PROXY_DEMO = `http://127.0.0.1:${demoProxy.address().port}`;

  assert.equal(
    await fetchResource(`${targetBase}/demo-a`, createCaches(), { proxyProvider: 'demo', timeoutMs: 5000 }),
    'target-ok'
  );
  assert.equal(demoHits, 1, 'PROXY_DEMO deve essere il primo hop');
  assert.equal(globalHits, 0, 'PROXY non deve essere usato se PROXY_DEMO risponde');

  // Senza proxyProvider la chiave del provider non entra nella catena: si usa PROXY.
  assert.equal(
    await fetchResource(`${targetBase}/demo-b`, createCaches(), { timeoutMs: 5000 }),
    'target-ok'
  );
  assert.equal(demoHits, 1, 'PROXY_DEMO non è globale');
  assert.equal(globalHits, 1, 'senza proxyProvider si parte da PROXY');

  demoFails = true;
  assert.equal(
    await fetchResource(`${targetBase}/demo-fallback`, createCaches(), { proxyProvider: 'demo', timeoutMs: 5000 }),
    'target-ok'
  );
  assert.equal(demoHits, 2, 'PROXY_DEMO deve essere tentato per primo anche se fallisce');
  assert.equal(globalHits, 2, 'PROXY deve essere il secondo hop');

  demoFails = false;
  demoHits = 0;
  globalHits = 0;
  assert.equal(
    await fetchResource(`${targetBase}/cdn-demo`, createCaches(), {
      proxyProvider: 'demo',
      timeoutMs: 5000,
    }),
    'target-ok',
    'proxyProvider applica la catena anche a un host CDN'
  );
  assert.equal(demoHits, 1);
  assert.equal(globalHits, 0);

  demoFails = true;
  globalFails = true;
  assert.equal(
    await fetchResource(`${targetBase}/demo-direct`, createCaches(), { proxyProvider: 'demo', timeoutMs: 5000 }),
    'target-ok',
    'con entrambi i proxy non raggiungibili si deve usare il diretto'
  );

  delete process.env.PROXY;
  delete process.env.PROXY_DEMO;
  demoHits = 0;
  globalHits = 0;
  assert.equal(
    await fetchResource(`${targetBase}/demo-no-proxy`, createCaches(), { proxyProvider: 'demo', timeoutMs: 5000 }),
    'target-ok',
    'senza proxy configurati si deve andare diretti'
  );
  assert.equal(demoHits + globalHits, 0);
});

test('i proxy valgono appena sono impostati, senza interruttore', async (t) => {
  const savedProxy = process.env.PROXY;
  t.after(() => {
    if (savedProxy === undefined) delete process.env.PROXY;
    else process.env.PROXY = savedProxy;
  });

  const target = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('direct');
  });
  target.listen(0, '127.0.0.1');
  await once(target, 'listening');
  t.after(() => target.close());

  let proxyHits = 0;
  const proxy = http.createServer((req, res) => {
    proxyHits += 1;
    req.resume();
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('proxied');
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => proxy.close());

  process.env.PROXY = `http://127.0.0.1:${proxy.address().port}`;

  const body = await fetchResource(`http://127.0.0.1:${target.address().port}/direct`, createCaches(), { timeoutMs: 5000 });
  assert.equal(body, 'proxied');
  assert.equal(proxyHits, 1, 'PROXY impostato deve essere usato senza altri flag');
});

test('fetchWithTimeout routes requests through a real forward proxy', async (t) => {
  const target = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('through-proxy');
  });
  target.listen(0, '127.0.0.1');
  await once(target, 'listening');
  const targetUrl = `http://127.0.0.1:${target.address().port}/`;

  let forwarded = 0;
  let connects = 0;
  // Minimal forward proxy: absolute-form GET in, CONNECT counted and refused.
  const proxy = http.createServer((req, res) => {
    forwarded += 1;
    const url = new URL(req.url);
    const upstream = http.request(
      { host: url.hostname, port: url.port, path: url.pathname + url.search, method: req.method, headers: req.headers },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode, upstreamRes.headers);
        upstreamRes.pipe(res);
      }
    );
    upstream.on('error', () => {
      res.writeHead(502);
      res.end('bad gateway');
    });
    req.pipe(upstream);
  });
  proxy.on('connect', (_req, socket) => {
    connects += 1;
    socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');

  const agent = new ProxyAgent(`http://127.0.0.1:${proxy.address().port}`);
  t.after(() => {
    agent.close();
    proxy.close();
    target.close();
  });

  // http://: undici sends an absolute-form request through the proxy.
  const direct = await fetchWithTimeout(targetUrl, {});
  assert.equal(direct.status, 200, 'native fetch branch still works');
  const res = await fetchWithTimeout(targetUrl, { agent }, 5000);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'through-proxy');
  assert.equal(forwarded, 1, 'one request must reach the proxy');

  // https://: undici tunnels with CONNECT. The stub refuses, so the fetch rejects,
  // but the CONNECT reaching the proxy proves the dispatcher was used.
  await assert.rejects(fetchWithTimeout('https://example.invalid/', { agent }, 3000), (err) => {
    assert.doesNotMatch(errorChainText(err), /UND_ERR_INVALID_ARG/, 'the ProxyAgent dispatcher must be accepted');
    return true;
  });
  assert.equal(connects, 1, 'one CONNECT must reach the proxy');
});
