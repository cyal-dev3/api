import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface CobaltCall {
  headers: IncomingHttpHeaders;
  body: Record<string, unknown>;
}

/** A Cobalt whose answers each test decides. Tunnels: /tunnel?size=<bytes>[&status=<code>]. */
export async function startFakeCobalt() {
  const calls: CobaltCall[] = [];
  const state = {
    probes: 0,
    calls,
    reply: (response: ServerResponse) => json(response, 200, {}),
  };

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://cobalt');
    if (url.pathname === '/tunnel') {
      response.writeHead(Number(url.searchParams.get('status') ?? 200));
      response.end('x'.repeat(Number(url.searchParams.get('size'))));
    } else if (request.method === 'GET') {
      state.probes++;
      json(response, 200, { cobalt: {} });
    } else if (url.pathname !== '/' || request.url?.startsWith('//')) {
      response.writeHead(404).end('Cannot POST');
    } else {
      let raw = '';
      request.on('data', (chunk) => (raw += String(chunk)));
      request.on('end', () => {
        calls.push({ headers: request.headers, body: JSON.parse(raw) as Record<string, unknown> });
        state.reply(response);
      });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  return {
    state,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    answer(status: number, body: unknown, headers = {}) {
      state.reply = (response) => json(response, status, body, headers);
    },
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}

function json(response: ServerResponse, status: number, body: unknown, headers = {}) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
  response.end(JSON.stringify(body));
}
