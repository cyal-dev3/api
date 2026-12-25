import { lookup } from 'node:dns/promises';
import { createServer, request as httpRequest } from 'node:http';
import { BlockList, connect, isIP, isIPv6, type AddressInfo, type Socket } from 'node:net';

const privateNetworks = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 3],
] as const) {
  privateNetworks.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [
  ['::', 127],
  ['64:ff9b::', 96],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  privateNetworks.addSubnet(network, prefix, 'ipv6');
}

export function isPublicAddress(address: string): boolean {
  return !privateNetworks.check(address, isIPv6(address) ? 'ipv6' : 'ipv4');
}

interface EgressOptions {
  port?: number;
  isAllowed?: (address: string) => boolean;
  /** The proxy that this machine has to use to reach the internet, if any. */
  upstream?: string;
}

/**
 * Starts the proxy through which yt-dlp reaches the internet and resolves with its URL. It only
 * opens HTTPS connections to public addresses: a post can carry links that yt-dlp follows, and
 * without this they could lead to this machine or its private network.
 */
export function startEgressProxy({
  port = 443,
  isAllowed = isPublicAddress,
  upstream = process.env.HTTPS_PROXY || process.env.https_proxy,
}: EgressOptions = {}): Promise<string> {
  // Plain HTTP requests, which would arrive here, are refused.
  const server = createServer((_request, response) => response.writeHead(403).end());

  server.on('connect', (request, client: Socket, head: Buffer) => {
    client.on('error', () => client.destroy());
    const refuse = (status: string) => void client.end(`HTTP/1.1 ${status}\r\n\r\n`);
    const accept = (remote: Socket) => {
      remote.on('error', () => client.destroy());
      client.on('close', () => remote.destroy());
      client.write('HTTP/1.1 200 Connection established\r\n\r\n');
      remote.write(head);
      client.pipe(remote).pipe(client);
    };

    const [, host, requestedPort] = /^\[?([^\]]+?)\]?:(\d+)$/.exec(request.url ?? '') ?? [];
    if (!host || Number(requestedPort) !== port) {
      refuse('403 Forbidden');
      return;
    }
    resolveAll(host)
      .then((addresses) => {
        if (!addresses.every(isAllowed)) {
          refuse('403 Forbidden');
          return undefined;
        }
        // Behind another proxy, names may only resolve on its side. Without one, connect to the
        // addresses that were checked, not to the name: it could lead elsewhere by now.
        return upstream
          ? connectThrough(upstream, `${isIPv6(host) ? `[${host}]` : host}:${port}`)
          : connectToAny(addresses, port);
      })
      .then((remote) => remote && accept(remote))
      .catch(() => refuse('502 Bad Gateway'));
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    });
    server.unref();
  });
}

async function resolveAll(host: string): Promise<string[]> {
  if (isIP(host)) return [host];
  const addresses = await lookup(host, { all: true }).catch(() => []);
  return addresses.map(({ address }) => address);
}

async function connectToAny(addresses: string[], port: number): Promise<Socket> {
  let failure = new Error('No addresses');
  for (const address of addresses) {
    try {
      return await connectTo(address, port);
    } catch (error) {
      failure = error as Error;
    }
  }
  throw failure;
}

function connectTo(host: string, port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    // Short, to try several before yt-dlp gives up at 15 seconds.
    const socket = connect({ host, port, timeout: 3000 });
    socket.once('connect', () => resolve(socket.setTimeout(0)));
    socket.once('timeout', () => socket.destroy(new Error('Timed out')));
    socket.once('error', reject);
  });
}

function connectThrough(proxy: string, path: string): Promise<Socket> {
  const { hostname: host, port, username, password } = new URL(proxy);
  const credentials = `${decodeURIComponent(username)}:${decodeURIComponent(password)}`;
  const headers = username && {
    'Proxy-Authorization': `Basic ${Buffer.from(credentials).toString('base64')}`,
  };
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      ...{ host, port: port || 80, method: 'CONNECT', path },
      ...{ headers: headers || {}, timeout: 15_000 },
    });
    request.once('connect', ({ statusCode }, socket) => {
      if (statusCode === 200) return resolve(socket);
      socket.destroy();
      return reject(new Error(`The proxy answered ${statusCode}`));
    });
    request.once('timeout', () => request.destroy(new Error('Timed out')));
    request.once('error', reject);
    request.end();
  });
}
