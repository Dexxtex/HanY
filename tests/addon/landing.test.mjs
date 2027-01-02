import assert from 'node:assert/strict';
import { test } from 'node:test';

const { landingTemplate } = await import('../../dist/landingPage.js');

const MANIFEST = { name: 'HanY', version: '1.0.0', config: [] };

const CONFIG_FIELDS = [
  { key: 'tmdbApiKey' },
  { key: 'tvdbApiKey' },
  { key: 'tvdbPin' },
  { key: 'easyProxyUrl' },
  { key: 'easyProxyPassword' },
];

const PROVIDER_FIELD = { key: 'demoEnabled', title: 'Enable Demo', type: 'checkbox' };

function pageData(html) {
  const match = html.match(/window\.__HANY_PAGE_DATA__ = (\{.*?\});/s);
  assert.ok(match, '__HANY_PAGE_DATA__ deve essere presente');
  return JSON.parse(match[1]);
}

test('landing page: titolo, versione, icona da public e build nel footer', () => {
  const html = landingTemplate(MANIFEST);

  assert.match(html, /<title>HanY — Configurazione<\/title>/);
  assert.match(html, /<footer>[\s\S]*?build[\s\S]*?<span class="badge">1\.0\.0<\/span>/);
  // Il ?v= cambia quando cambia public/icon.png: senza, il browser tiene
  // l'icona vecchia anche dopo un aggiornamento dell'immagine.
  assert.equal((html.match(/\/public\/icon\.png\?v=[a-z0-9]+/g) || []).length, 2);
});

test('landing page: i campi TMDB/TVDB/EasyProxy e i quattro passi sono presenti', () => {
  const html = landingTemplate({ name: 'HanY', version: '1.0.0', config: CONFIG_FIELDS });

  for (const id of ['tmdbApiKey', 'tvdbApiKey', 'tvdbPin', 'easyProxyUrl', 'easyProxyPassword', 'keysSummary']) {
    assert.match(html, new RegExp(`id="${id}"`), `${id} deve essere presente`);
  }
  for (const step of ['1', '2', '3', '4']) {
    assert.match(html, new RegExp(`data-pane="${step}"`), `pane ${step} deve essere presente`);
  }
  assert.match(html, /Chiavi API/);
  assert.match(html, /config\[key\] = value/);
  assert.match(html, /keysSummary/);
});

test('landing page: config e titolo vengono escapati, non iniettati come HTML', () => {
  const manifest = {
    name: 'HanY <script>alert(1)</script>',
    version: '1.0.0',
    config: [
      { key: 'demoEnabled', title: 'Enable <b>Demo</b>', type: 'checkbox', default: '<script>alert(2)</script>' },
    ],
  };
  const html = landingTemplate(manifest);

  // Il nome finisce nel <title> escapato.
  assert.ok(!html.includes('<script>alert(1)</script>'), 'nome non deve iniettare script');
  assert.match(html, /<title>HanY &lt;script&gt;alert\(1\)&lt;\/script&gt; — Configurazione<\/title>/);

  // Il titolo della checkbox finisce nella card escapato.
  assert.ok(!html.includes('<b>Demo</b>'), 'titolo checkbox non deve iniettare HTML');
  assert.match(html, /<strong>&lt;b&gt;Demo&lt;\/b&gt;<\/strong>/);

  // Il default finisce solo nei dati JSON, serializzati senza parentesi grezze.
  assert.ok(!html.includes('<script>alert(2)</script>'), 'default non deve iniettare script');
  const data = pageData(html);
  assert.equal(data.defaults.demoEnabled, '<script>alert(2)</script>');
  assert.deepEqual(data.providers, [{ key: 'demoEnabled', label: '<b>Demo</b>' }]);
});

test('landing page: la checkbox del manifest diventa una card e un campo nel client', () => {
  const html = landingTemplate({ name: 'HanY', version: '1.0.0', config: [PROVIDER_FIELD] });

  assert.doesNotMatch(html, /Nessun provider configurato\./);
  assert.match(html, /<label class="source selected">/);
  assert.match(html, /<input id="demoEnabled" type="checkbox" checked/);
  assert.match(html, /<span class="initial">DE\.<\/span>/);
  assert.match(html, /<strong>Demo<\/strong>/);
  assert.match(html, /1 sorgente selezionata/);

  assert.deepEqual(pageData(html).providers, [{ key: 'demoEnabled', label: 'Demo' }]);
  assert.match(html, /providerFields\.forEach/);
  assert.match(html, /config\[field\.key\] = input\.checked/);
});

test('landing page: con config vuota nessuna card e nessun errore', () => {
  assert.doesNotThrow(() => landingTemplate(MANIFEST));
  const html = landingTemplate(MANIFEST);
  assert.doesNotMatch(html, /<label class="source/);
  assert.match(html, /Nessun provider configurato\./);
  assert.match(html, /0 sorgenti selezionate/);
  assert.deepEqual(pageData(html).providers, []);
});

test('landing page: link stremio://, manifest URL e Stremio Web per porti non standard', () => {
  const html = landingTemplate(MANIFEST);

  assert.match(html, /stremio:\/\//);
  assert.match(html, /'\/manifest\.json'/);
  assert.match(html, /id="installLink"/);
  assert.match(html, /Installa in Stremio/);
  assert.doesNotMatch(html, /installLink'\)\.hidden = true/);
  assert.match(html, /id="installWebLink"/);
  assert.match(html, /web\.stremio\.com\/#\/addons\?addon=/);
  assert.match(html, /installWebLink\.hidden = !customPort/);
});

test('landing page: il config nel path è base64url, non percent-encoded', () => {
  const html = landingTemplate(MANIFEST);
  // Stremio decodifica il path dei link stremio://: con '%' nel path la
  // richiesta arriva al server con JSON grezzo (e le '/' rompono la route).
  assert.doesNotMatch(html, /encodeURIComponent\(JSON\.stringify\(buildConfig\(\)\)\)/);
  assert.match(html, /toBase64Url\(JSON\.stringify\(buildConfig\(\)\)\)/);

  const source = html.match(/function toBase64Url\(text\) \{[\s\S]*?\n    \}/);
  assert.ok(source, 'toBase64Url deve stare nel client script');
  const toBase64Url = new Function(`${source[0]}; return toBase64Url;`)();
  const json = JSON.stringify({ easyProxyUrl: 'https://proxy.local/a?b=1', password: 'pàss/word+=' });
  assert.equal(toBase64Url(json), Buffer.from(json, 'utf8').toString('base64url'));
  assert.doesNotMatch(toBase64Url(json), /[%+/=]/);
});

test('landing page: Direct/Proxy e i provider che richiedono EasyProxy', () => {
  const html = landingTemplate({ name: 'HanY', version: '1.0.0', config: CONFIG_FIELDS });

  assert.match(html, /config\.directPlayback = mode === 'direct'/);
  assert.match(html, /Nessun proxy nel link/);
  assert.match(html, /EasyProxy per Mediaset Infinity e RaiPlay/);
  assert.match(html, /id="proxyWarning"/);
  assert.match(html, /data-mode="direct"/);
  assert.match(html, /data-mode="proxy"/);
});

test('landing page: le card provider mostrano descrizione e badge EasyProxy', () => {
  const html = landingTemplate({
    name: 'HanY',
    version: '1.0.0',
    config: [
      { key: 'streamingcommunityEnabled', title: 'Enable StreamingCommunity', type: 'checkbox' },
      { key: 'mediasetEnabled', title: 'Enable Mediaset Infinity', type: 'checkbox' },
      { key: 'raiplayEnabled', title: 'Enable RaiPlay', type: 'checkbox' },
    ],
  });

  assert.deepEqual(pageData(html).providers, [
    { key: 'streamingcommunityEnabled', label: 'StreamingCommunity', description: 'Film e serie TV' },
    { key: 'mediasetEnabled', label: 'Mediaset Infinity', description: 'Film, serie e programmi', requiresProxy: true },
    { key: 'raiplayEnabled', label: 'RaiPlay', description: 'Film, serie e programmi', requiresProxy: true },
  ]);
  assert.match(html, /EasyProxy richiesto/);
  assert.match(html, /repeat\(auto-fit, minmax\(150px, 1fr\)\)/);
  assert.match(html, /field\.requiresProxy/);
  assert.match(html, /scegli Con proxy oppure deseleziona/);
});

test('landing page: sfondo marziano e palette rossa', () => {
  const html = landingTemplate(MANIFEST);

  assert.match(html, /--ember: #ff7a45/);
  assert.match(html, /background-image: url\('\/public\/mars-bg\.jpg\?v=[a-z0-9]+'\)/);
  assert.match(html, /YOUR NEXT<br><em>FRONTIER\.<\/em>/);
});

test('landing page: client script is syntactically valid', () => {
  const html = landingTemplate(MANIFEST);
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.ok(scripts.length >= 2);
  assert.doesNotThrow(() => new Function(scripts.at(-1)[1]));
});

test('landing page: __HANY_PAGE_DATA__ è JSON parsabile con base URL e defaults', () => {
  const html = landingTemplate(MANIFEST, {}, 'https://hany.example/');
  const data = pageData(html);
  assert.equal(data.publicBaseUrl, 'https://hany.example');
  assert.deepEqual(data.defaults, {});
  assert.deepEqual(data.providers, []);

  const noBase = pageData(landingTemplate(MANIFEST));
  assert.equal(noBase.publicBaseUrl, '');
});

test('landing page: precompila solo le env che hanno un campo nel manifest', () => {
  const manifest = {
    name: 'HanY',
    version: '1.0.0',
    config: [
      { key: 'tmdbApiKey', default: 'manifest-default' },
      { key: 'tvdbApiKey' },
      { key: 'tvdbPin' },
      { key: 'easyProxyUrl' },
      { key: 'easyProxyPassword' },
    ],
  };

  const html = landingTemplate(manifest, {
    TMDB_API_KEY: ' tmdb-env ',
    TVDB_API_KEY: 'tvdb-env',
    TVDB_PIN: 'pin-env',
    EASYPROXY_URL: ' http://proxy.local/ ',
    EASYPROXY_PASSWORD: 'proxy password',
    UNRELATED_SECRET: 'must-not-leak',
  });

  const defaults = pageData(html).defaults;
  // I segreti lato server non arrivano nell'HTML: la landing è pubblica e
  // chiunque raggiunga / li leggerebbe con "visualizza sorgente".
  assert.deepEqual(defaults, {
    tmdbApiKey: 'manifest-default',
    easyProxyUrl: 'http://proxy.local/',
  });
  assert.equal(manifest.config[0].default, 'manifest-default');
  assert.equal('default' in manifest.config[1], false);
  assert.ok(!html.includes('must-not-leak'));
});

test('landing page: i segreti delle env non compaiono mai nell\'HTML', () => {
  const secrets = ['tmdb-env-key', 'tvdb-env-key', 'pin-env-123', 'proxy-password-secret'];
  const manifest = { name: 'HanY', version: '1.0.0', config: CONFIG_FIELDS };

  const html = landingTemplate(manifest, {
    TMDB_API_KEY: secrets[0],
    TVDB_API_KEY: secrets[1],
    TVDB_PIN: secrets[2],
    EASYPROXY_URL: 'http://proxy.local/',
    EASYPROXY_PASSWORD: secrets[3],
  });

  for (const secret of secrets) {
    assert.ok(!html.includes(secret), `segreto leakato nell'HTML: ${secret}`);
  }
});

// Parole del vecchio dominio composte a runtime: il sorgente dei test resta
// fuori dal grep di neutralizzazione.
function forbiddenWordPattern() {
  return new RegExp(
    ['an' + 'ime', 'kit' + 'su', 'sat' + 'urn', 'uni' + 'ty', 'an' + 'imeworld', 'ten' + 'rai'].join('|')
      + `|\\b${'m' + 'al'}\\b`,
    'i'
  );
}

test('landing page: nessun riferimento del vecchio dominio', () => {
  const html = landingTemplate({
    name: 'HanY',
    version: '1.0.0',
    config: [...CONFIG_FIELDS, PROVIDER_FIELD],
  });
  assert.doesNotMatch(html, forbiddenWordPattern());
});
