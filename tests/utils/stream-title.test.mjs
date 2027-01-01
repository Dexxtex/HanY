import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

const { unifyStreams, providerRank } = await import('../../dist/utils/streamTitle.js');
const { PROVIDERS } = await import('../../dist/providers/registry.js');

function demoProvider(id, label) {
  return {
    descriptor: {
      id,
      label,
      envEnabled: `${id.toUpperCase()}_ENABLED`,
      configKey: `${id}Enabled`,
      domainsKey: id,
    },
    handleRequest: async () => ({ streams: [] }),
  };
}

afterEach(() => {
  PROVIDERS.length = 0;
});

test('unifyStreams: apre con 🎞️, pulisce il bullet SUB e chiude con la riga proxy', () => {
  const [out] = unifyStreams([{
    title: 'Demo Titolo ▪ SUB ▪ S1E5',
    url: 'https://stream.example/720p.m3u8',
  }], 'Demo Source');

  assert.equal(out.title, '🎞️ Demo Titolo ▪ S1E5\n🎧 SUB\n🛡️ Proxy (OFF)');
  assert.equal(out.name, 'Demo Source', 'senza name il fallback è l\'etichetta del provider');
  assert.equal(out.behaviorHints.bingeGroup, 'demosource-std-sub');
});

test('unifyStreams: ITA dichiarato e proxy rilevato dal path EasyProxy', () => {
  const [out] = unifyStreams([{
    title: 'Demo Show ▪ ITA ▪ S1E1',
    url: 'https://epx.example/proxy/stream.mp4',
    behaviorHints: { notWebReady: true, proxyHeaders: { request: {} } },
  }], 'Demo Source');

  assert.equal(out.title, '🎞️ Demo Show ▪ S1E1\n🎧 ITA\n🛡️ Proxy (ON)');
  assert.equal(out.name, 'Demo Source');
  assert.equal(out.behaviorHints.bingeGroup, 'demosource-proxy-ita');
  assert.equal(out.behaviorHints.notWebReady, undefined, 'notWebReady rimosso quando il proxy è attivo');
  assert.equal(out.behaviorHints.proxyHeaders, undefined, 'proxyHeaders rimosso quando il proxy è attivo');
});

test('unifyStreams: proxy rilevato da api_password= nell\'URL', () => {
  const [out] = unifyStreams([{
    title: 'Demo Show S1E1',
    url: 'https://cdn.example/stream.mp4?api_password=secret',
  }], 'Demo Source');

  assert.equal(out.title, '🎞️ Demo Show S1E1\n🎧 SUB\n🛡️ Proxy (ON)');
  assert.equal(out.behaviorHints.bingeGroup, 'demosource-proxy-sub');
});

test('unifyStreams: proxy rilevato dal path extractor EasyProxy', () => {
  const [out] = unifyStreams([{
    title: 'Demo Show S1E1',
    url: 'http://proxy.local:7860/extractor/video.m3u8?host=mediaset&d=https%3A%2F%2Fexample.test',
  }], 'Demo Source');

  assert.equal(out.title, '🎞️ Demo Show S1E1\n🎧 SUB\n🛡️ Proxy (ON)');
  assert.equal(out.behaviorHints.bingeGroup, 'demosource-proxy-sub');
});

test('unifyStreams: marker, 💾 size/res e icona lock nel titolo', () => {
  const raw = ['[ITA] Demo Titolo 🔓', '💾 1.58Gb • 1080p'].join('\n');
  const [out] = unifyStreams([{
    title: raw,
    url: 'https://cdn.example/demo.mp4',
    name: 'Demo Source 🅕🅗🅓',
    behaviorHints: { notWebReady: true },
  }], 'Demo Source');

  assert.equal(out.title, '🎞️ Demo Titolo\n🎧 ITA\n📦 1.58GB 🖥️ 1080p\n🛡️ Proxy (OFF)');
  // Il nome del provider passa intatto: anche il badge resta nel nome.
  assert.equal(out.name, 'Demo Source 🅕🅗🅓');
  assert.deepEqual(out.behaviorHints, { notWebReady: true, bingeGroup: 'demosource-std-ita' });
});

test('unifyStreams: solo risoluzione quando non c\'è la riga size', () => {
  const [out] = unifyStreams([{
    title: 'Demo Show S1E1\n1080p',
    url: 'https://cdn.example/demo.mp4',
  }], 'Demo Source');

  assert.equal(out.title, '🎞️ Demo Show S1E1\n🎧 SUB\n🖥️ 1080p\n🛡️ Proxy (OFF)');
});

test('unifyStreams: senza marcatore resta SUB, multi e dub sono ITA', () => {
  const [sub] = unifyStreams([{
    title: 'Demo Show ▪ S1E1',
    url: 'https://cdn.example/s1e1.mp4',
  }], 'Demo Source');
  assert.equal(sub.title, '🎞️ Demo Show ▪ S1E1\n🎧 SUB\n🛡️ Proxy (OFF)');
  assert.equal(sub.behaviorHints.bingeGroup, 'demosource-std-sub');

  const [multi] = unifyStreams([{
    title: 'Demo Show [MULTI] S1E1',
    url: 'https://cdn.example/s1e1-multi.mp4',
  }], 'Demo Source');
  assert.equal(multi.title.split('\n')[1], '🎧 ITA');
  assert.equal(multi.behaviorHints.bingeGroup, 'demosource-std-ita');

  const [dub] = unifyStreams([{
    title: 'Demo Show [DUB]',
    url: 'https://cdn.example/s1e1-dub.mp4',
  }], 'Demo Source');
  assert.equal(dub.title.split('\n')[1], '🎧 ITA');
  assert.equal(dub.behaviorHints.bingeGroup, 'demosource-std-ita');
});

test('unifyStreams: nessun dangling bracket con [SUB ITA] e deduplica URL identici', () => {
  const [first, ...rest] = unifyStreams([
    { title: 'Demo Titolo ▪ [SUB ITA] ▪ S01E01', url: 'https://cdn.example/s1e1.mp4' },
    { title: 'Demo Titolo duplicato', url: 'https://cdn.example/s1e1.mp4' },
    { title: 'Demo Titolo 2', url: 'https://cdn.example/s1e2.mp4' },
  ], 'Demo Source');

  assert.equal(first.title.split('\n')[0], '🎞️ Demo Titolo ▪ S01E01');
  assert.equal(rest.length, 1, 'solo lo stream con URL diverso sopravvive');
  assert.equal(rest[0].url, 'https://cdn.example/s1e2.mp4');
});

test('providerRank: senza provider registrati tutti valgono 50', () => {
  assert.equal(providerRank('Demo Source'), 50);
  assert.equal(providerRank('Qualunque'), 50);
  assert.equal(providerRank(''), 50);
});

test('providerRank: con il registro segue l\'ordine di PROVIDERS, case-insensitive', () => {
  PROVIDERS.push(demoProvider('demo', 'Demo Source'), demoProvider('altro', 'Altro Source'));

  assert.equal(providerRank('Demo Source'), 1);
  assert.equal(providerRank('demo source'), 1);
  assert.equal(providerRank('  ALTRO SOURCE '), 2);
  assert.equal(providerRank('Sconosciuto'), 50);
});
