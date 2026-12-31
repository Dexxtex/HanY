import assert from 'node:assert/strict';
import { test } from 'node:test';

const { exitKeyFor, isCoolingDown, cooldownFor, hostOf, minHostIntervalMs, setMinHostIntervalMs } = await import(
  '../../dist/providers/core/net-policy.js'
);

// La politica di rete decide quando e se una richiesta può partire: qui non
// si fa nessuna richiesta.

test('la chiave del cooldown separa le uscite: un 403 via proxy non spegne il diretto', () => {
  const host = 'demo.test';
  assert.notEqual(exitKeyFor('DEMO_PROXY', host), exitKeyFor(undefined, host));
  assert.equal(exitKeyFor(undefined, host), `diretto:${host}`);
});

test('un 403 mette in pausa solo quell\'uscita', () => {
  const host = 'example.test';
  const viaProxy = exitKeyFor('DEMO_PROXY', host);
  const diretto = exitKeyFor(undefined, host);
  cooldownFor(viaProxy, 403);
  assert.equal(isCoolingDown(viaProxy), true);
  assert.equal(isCoolingDown(diretto), false, 'il diretto resta libero');
});

test('un 429 dura meno di un 403', () => {
  const a = exitKeyFor('A', 'h1');
  const b = exitKeyFor('B', 'h1');
  const now = Date.now();
  cooldownFor(a, 403, now);
  cooldownFor(b, 429, now);
  assert.equal(isCoolingDown(a, now + 5 * 60 * 1000), true, 'il 403 dura 10 minuti');
  assert.equal(isCoolingDown(b, now + 5 * 60 * 1000), false, 'il 429 dura 1 minuto');
});

test('hostOf non lancia su un URL rotto', () => {
  assert.equal(hostOf('non-un-url'), '');
  assert.equal(hostOf('https://example.test/x'), 'example.test');
});

test('il pacing parte da 2 req/s (500 ms) e il setter serve solo ai test', () => {
  // Default 2 req/s per host: il tetto è per host, non per istanza, quindi più
  // container sullo stesso IP si sommano. `tests/setup.mjs` lo spegne per tutta
  // la suite: qui si riparte da zero.
  setMinHostIntervalMs(null);
  assert.equal(minHostIntervalMs(), 500);
  setMinHostIntervalMs(5);
  assert.equal(minHostIntervalMs(), 5);
  setMinHostIntervalMs(null);
  assert.equal(minHostIntervalMs(), 500);
});

test('HOST_MAX_RPS: piu alto = piu veloce, limitato a 1-8 req/s', () => {
  setMinHostIntervalMs(null);
  const read = (value) => {
    if (value === undefined) delete process.env.HOST_MAX_RPS;
    else process.env.HOST_MAX_RPS = value;
    return 1000 / minHostIntervalMs();
  };
  try {
    assert.equal(read('2'), 2);
    assert.equal(read('4'), 4);
    assert.equal(read('8'), 8);
    // Sopra 8 si ferma a 8: è il tetto supportato.
    assert.equal(read('16'), 8);
    assert.equal(read('99'), 8);
    // Sotto 1 si ferma a 1: sotto, il provider andrebbe in timeout.
    assert.equal(read('0.5'), 1);
    // Un valore invalido torna al default, non accelera.
    assert.equal(read('0'), 2);
    assert.equal(read('-1'), 2);
    assert.equal(read('abc'), 2);
    assert.equal(read(''), 2);
  } finally {
    delete process.env.HOST_MAX_RPS;
    setMinHostIntervalMs(null);
  }
});
