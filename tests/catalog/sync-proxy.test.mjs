import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { test } from 'node:test';

const { createProxyFetch } = await import('../../scripts/sync/sync-catalog.mjs');

test('createProxyFetch: socks5h instrada la richiesta attraverso un proxy SOCKS5', async (t) => {
  const sockets = new Set();
  const target = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('proxy-ok');
  });
  await new Promise((resolve) => target.listen(0, '127.0.0.1', resolve));
  t.after(() => target.close());
  const targetPort = target.address().port;

  let proxyHits = 0;
  const proxy = net.createServer((client) => {
    proxyHits += 1;
    sockets.add(client);
    client.on('close', () => sockets.delete(client));
    client.on('error', () => {});
    let buffer = Buffer.alloc(0);
    let stage = 0;
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (stage === 0) {
        if (buffer.length < 2) return;
        const methods = buffer[1];
        if (buffer.length < 2 + methods) return;
        client.write(Buffer.from([5, 0]));
        buffer = buffer.subarray(2 + methods);
        stage = 1;
      }
      if (stage === 1) {
        if (buffer.length < 4) return;
        const atyp = buffer[3];
        let host;
        let portStart;
        if (atyp === 1) {
          if (buffer.length < 10) return;
          host = `${buffer[4]}.${buffer[5]}.${buffer[6]}.${buffer[7]}`;
          portStart = 8;
        } else if (atyp === 3) {
          if (buffer.length < 5) return;
          const length = buffer[4];
          if (buffer.length < 5 + length + 2) return;
          host = buffer.subarray(5, 5 + length).toString('utf8');
          portStart = 5 + length;
        } else {
          client.destroy();
          return;
        }
        const port = buffer.readUInt16BE(portStart);
        const rest = buffer.subarray(portStart + 2);
        client.removeListener('data', onData);
        stage = 2;
        const upstream = net.connect(port, host, () => {
          sockets.add(upstream);
          upstream.on('close', () => sockets.delete(upstream));
          client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
          if (rest.length) upstream.write(rest);
          client.pipe(upstream);
          upstream.pipe(client);
        });
        upstream.on('error', () => client.destroy());
      }
    };
    client.on('data', onData);
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => proxy.close(resolve));
  });
  const proxyPort = proxy.address().port;

  const fetcher = await createProxyFetch(`socks5h://127.0.0.1:${proxyPort}`);
  const res = await fetcher(`http://127.0.0.1:${targetPort}/test`);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'proxy-ok');
  assert.equal(proxyHits, 1);
});

test('createProxyFetch: schema non supportato rifiutato', async () => {
  await assert.rejects(() => createProxyFetch('ftp://127.0.0.1:1'), /proxy non valido/);
});
