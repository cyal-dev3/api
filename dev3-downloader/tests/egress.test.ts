import assert from 'node:assert/strict';
import { createServer as createHttpServer, request } from 'node:http';
import { createServer, type AddressInfo, type Server } from 'node:net';
import { after, test } from 'node:test';
import { isPublicAddress, startEgressProxy } from '../src/core/egress.js';

const echo = createServer((socket) => socket.pipe(socket));
await listen(echo);
after(() => echo.close());
const echoPort = (echo.address() as AddressInfo).port;

function listen(server: Server) {
  return new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
}

/** Opens a tunnel and, if it is accepted, sends a word through it and returns what comes back. */
function tunnel(proxy: string, target: string) {
  const { hostname, port } = new URL(proxy);
  return new Promise<{ status?: number; echoed?: string }>((resolve, reject) => {
    request({ host: hostname, port, method: 'CONNECT', path: target, agent: false })
      .on('connect', ({ statusCode: status }, socket) => {
        if (status !== 200) return resolve({ status });
        socket.once('data', (data: Buffer) => {
          socket.destroy();
          resolve({ status, echoed: String(data) });
        });
        return socket.write('hello');
      })
      .on('error', reject)
      .end();
  });
}

test('isPublicAddress knows the private networks', () => {
  for (const address of [
    ...['127.0.0.1', '0.0.0.0', '10.1.2.3', '172.20.0.2', '192.168.1.1', '169.254.169.254'],
    ...['100.64.0.1', '255.255.255.255', '::1', '::', '::ffff:127.0.0.1', 'fd00::1', 'fe80::1'],
  ]) {
    assert.equal(isPublicAddress(address), false, address);
  }
  assert.equal(isPublicAddress('1.1.1.1'), true);
  assert.equal(isPublicAddress('2606:4700:4700::1111'), true);
});

test('refuses private addresses, other ports and plain HTTP', async () => {
  const proxy = await startEgressProxy({ upstream: '' });
  for (const target of [
    ...['127.0.0.1:443', 'localhost:443', '169.254.169.254:443', '[::1]:443'],
    ...['[::ffff:10.0.0.1]:443', '2130706433:443', '1.1.1.1:80', '1.1.1.1:6379', 'nonsense'],
  ]) {
    assert.equal((await tunnel(proxy, target)).status, 403, target);
  }
  const { hostname, port } = new URL(proxy);
  const status = await new Promise((resolve) => {
    request({ host: hostname, port, path: 'http://1.1.1.1/' }, (response) => {
      response.resume();
      resolve(response.statusCode);
    }).end();
  });
  assert.equal(status, 403);
});

test('connects to what is allowed', async () => {
  const proxy = await startEgressProxy({ port: echoPort, isAllowed: () => true, upstream: '' });
  assert.deepEqual(await tunnel(proxy, `localhost:${echoPort}`), { status: 200, echoed: 'hello' });
  assert.equal((await tunnel(proxy, 'does-not-exist.invalid:' + echoPort)).status, 403);
});

test('goes through the proxy of the machine, with the same limits', async () => {
  const asked: Array<{ path?: string; authorization?: string }> = [];
  const upstream = createHttpServer().on('connect', ({ url, headers }, socket) => {
    asked.push({ path: url, authorization: headers['proxy-authorization'] });
    socket.write('HTTP/1.1 200 OK\r\n\r\n');
    socket.pipe(socket);
  });
  await listen(upstream);
  const { port } = upstream.address() as AddressInfo;
  const proxy = await startEgressProxy({ upstream: `http://user:p%40ss@127.0.0.1:${port}` });

  // It does not resolve here, but it may on the other side.
  const target = 'only-resolves-outside.invalid:443';
  assert.deepEqual(await tunnel(proxy, target), { status: 200, echoed: 'hello' });
  assert.equal((await tunnel(proxy, 'localhost:443')).status, 403);
  assert.deepEqual(asked, [
    { path: target, authorization: `Basic ${Buffer.from('user:p@ss').toString('base64')}` },
  ]);
  upstream.close();
});
