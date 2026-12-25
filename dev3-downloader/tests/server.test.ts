import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { DownloaderError, ErrorCode } from '../src/core/errors.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { buildServer } from '../src/server.js';
import type { DownloadEngine } from '../src/types/index.js';

const URL_OK = 'https://www.youtube.com/watch?v=1';

function serverWith(download: DownloadEngine['download'], available = true, apiKey = '') {
  const engine = {
    name: 'fake',
    supportedPlatforms: ['youtube' as const, 'twitter' as const],
    download,
    isAvailable: async () => available,
  };
  return buildServer(new Orchestrator([engine]), apiKey);
}
const ok = async () => ({ url: 'https://cdn/v', type: 'video' as const, filename: 'v.mp4' });

/** Settles when the engine starts; the download then lasts until it is cancelled. */
function hangingEngine() {
  const state = { signal: undefined as AbortSignal | undefined, started: Promise.resolve() };
  let start = () => {};
  state.started = new Promise<void>((resolve) => (start = resolve));
  const download: DownloadEngine['download'] = (_request, signal) => {
    state.signal = signal;
    start();
    return new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason as Error));
    });
  };
  return { state, download };
}

const post = (app: ReturnType<typeof buildServer>, payload: object | string, headers = {}) =>
  app.inject({
    method: 'POST',
    url: '/v1/download',
    headers: { 'content-type': 'application/json', ...headers },
    payload,
  });

test('answers a download with the same shape as always', async () => {
  const response = await post(serverWith(ok), { url: URL_OK }, { 'x-request-id': 'abc-1' });
  assert.equal(response.statusCode, 200);
  const { meta, ...body } = response.json<{ meta: Record<string, unknown> }>();
  assert.deepEqual(body, {
    success: true,
    data: { url: 'https://cdn/v', type: 'video', filename: 'v.mp4' },
  });
  assert.equal(meta.engine, 'fake');
  assert.equal(meta.requestId, 'abc-1');
});

test('a bad request is a 4xx, not a 500', async () => {
  const app = serverWith(ok);
  assert.equal((await post(app, '{bad')).statusCode, 400);
  assert.equal((await post(app, { url: 'x'.repeat(20_000) })).statusCode, 413);
  assert.equal((await post(app, 'x', { 'content-type': 'text/csv' })).statusCode, 415);
  assert.equal((await app.inject('/nope')).statusCode, 404);
  for (const url of ['nope', 'file:///etc/passwd', 'ytsearch:cats', 'peertube:127.0.0.1:1']) {
    const response = await post(app, { url });
    assert.equal(response.statusCode, 400, url);
    assert.equal(response.json<{ error: { code: string } }>().error.code, 'VALIDATION_ERROR');
  }
});

test('with an API key, only requests that carry it get in', async () => {
  const app = serverWith(ok, true, 'a-long-enough-key');
  const status = async (headers: Record<string, string>) =>
    (await post(app, { url: URL_OK }, headers)).statusCode;

  assert.equal(await status({}), 401);
  assert.equal(await status({ authorization: 'Bearer wrong' }), 401);
  assert.equal(await status({ authorization: 'Bearer ' }), 401);
  assert.equal(await status({ authorization: 'a-long-enough-key' }), 401);
  assert.equal(await status({ authorization: 'Bearer a-long-enough-key' }), 200);
  // Refused before reading the body.
  assert.equal((await post(app, '{bad')).statusCode, 401);
  assert.equal((await app.inject('/health')).statusCode, 200);
});

test('cleans the link before using it', async () => {
  let received = '';
  const app = serverWith(async ({ url }) => {
    received = url;
    return ok();
  });
  const link = ' \nhttps://X.com/a/status/1?s=2#__youtubedl_smuggle=x ';
  assert.equal((await post(app, { url: link })).statusCode, 200);
  assert.equal(received, 'https://x.com/a/status/1?s=2');
});

test('every error code has the documented status', async () => {
  const documented: Record<ErrorCode, number> = {
    INVALID_URL: 400,
    CONTENT_PRIVATE: 403,
    CONTENT_NOT_FOUND: 404,
    CONTENT_DELETED: 410,
    RATE_LIMITED: 429,
    DOWNLOAD_FAILED: 500,
    NETWORK_ERROR: 502,
    ENGINE_UNAVAILABLE: 503,
    OVERLOADED: 503,
  };
  for (const [code, status] of Object.entries(documented)) {
    const app = serverWith(async () => {
      throw new DownloaderError(code as ErrorCode, '');
    });
    const response = await post(app, { url: URL_OK });
    assert.equal(response.statusCode, status, code);
    assert.equal('retry-after' in response.headers, status === 429 || status === 503, code);
  }
});

test('ignores request IDs that could forge log lines', async () => {
  const response = await post(serverWith(ok), { url: URL_OK }, { 'x-request-id': 'a b\tc' });
  assert.match(response.json<{ meta: { requestId: string } }>().meta.requestId, /^req_/);
});

test('failures carry the right status and never the detail of the engine', async () => {
  const app = serverWith(async () => {
    throw new DownloaderError(ErrorCode.RATE_LIMITED, 'sessionid SECRET', { retryAfter: 42 });
  });
  const response = await post(app, { url: URL_OK });
  assert.equal(response.statusCode, 429);
  assert.equal(response.headers['retry-after'], '42');
  assert.doesNotMatch(response.body, /SECRET/);
  const { error } = response.json<{ error: Record<string, unknown> }>();
  assert.equal(error.code, 'RATE_LIMITED');
  assert.equal(error.retryable, true);
});

test('gives links to itself for what clients cannot open, and serves them', async () => {
  const host = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'video/mp4' });
    response.end(`cookie ${request.headers.cookie}`);
  });
  await new Promise<void>((resolve) => host.listen(0, '127.0.0.1', resolve));
  const hidden = `http://127.0.0.1:${(host.address() as AddressInfo).port}/hidden`;
  const relay = { headers: { Cookie: 'token' } };
  const app = serverWith(
    async () => ({
      ...{ url: hidden, type: 'video' as const, filename: 'a ñ "b".mp4', relay },
      items: [
        { url: hidden, type: 'video' as const, relay },
        { url: 'https://cdn/2', type: 'image' as const },
      ],
    }),
    true,
    'a-long-enough-key'
  );
  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  const response = await fetch(`${address}/v1/download`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer a-long-enough-key' },
    body: JSON.stringify({ url: URL_OK }),
  });
  const text = await response.text();
  assert.doesNotMatch(text, /hidden|token|relay/);
  const { data } = JSON.parse(text) as { data: { url: string; items: Array<{ url: string }> } };
  assert.ok(data.url.startsWith(`${address}/v1/file/`));
  assert.equal(data.items[1]?.url, 'https://cdn/2');

  // Without the key: having the link is enough.
  const file = await fetch(data.url);
  assert.equal(file.status, 200);
  assert.equal(await file.text(), 'cookie token');
  assert.equal(file.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(
    file.headers.get('content-disposition'),
    "attachment; filename*=UTF-8''a%20%C3%B1%20%22b%22.mp4"
  );
  assert.equal((await fetch(data.url, { method: 'HEAD' })).status, 200);
  assert.equal((await fetch(data.items[0]?.url ?? '')).status, 200);
  assert.equal((await fetch(`${address}/v1/file/${randomUUID()}/x`)).status, 404);

  host.close();
  host.closeAllConnections();
  assert.equal((await fetch(data.url)).status, 502);
  await app.close();
});

test('does not wait forever for a request that never ends', () => {
  const { requestTimeout, headersTimeout } = serverWith(ok).server;
  assert.ok(requestTimeout > 0);
  assert.ok(headersTimeout < requestTimeout, 'otherwise Node ignores requestTimeout');
});

test('health says when no engine works', async () => {
  const status = async (available: boolean) =>
    (await serverWith(ok, available).inject('/health')).json<{ status: string }>().status;
  assert.equal(await status(true), 'ok');
  assert.equal(await status(false), 'degraded');
});

test('over a real connection, a client that waits gets its download', async () => {
  const app = serverWith(async (_request, signal) => {
    await sleep(100);
    signal?.throwIfAborted();
    return ok();
  });
  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  const response = await fetch(`${address}/v1/download`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: URL_OK }),
  });
  assert.equal(response.status, 200);
  assert.equal(((await response.json()) as { success: boolean }).success, true);
  await app.close();
});

test('a client that leaves cancels its download', async () => {
  const { state, download } = hangingEngine();
  const app = serverWith(download);
  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  const client = new AbortController();
  const response = fetch(`${address}/v1/download`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: URL_OK }),
    signal: client.signal,
  });
  await state.started;
  client.abort();
  await assert.rejects(response);
  await sleep(50);
  assert.equal(state.signal?.aborted, true);
  await app.close();
});

test('stopping the server answers the downloads in progress with 503', async () => {
  const { state, download } = hangingEngine();
  const app = serverWith(download);
  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  const response = fetch(`${address}/v1/download`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: URL_OK }),
  });
  await state.started;
  const start = Date.now();
  await app.close();
  assert.ok(Date.now() - start < 2000, 'a keep-alive connection must not delay the stop');
  const { status, headers } = await response;
  assert.equal(status, 503);
  assert.ok(headers.get('retry-after'));
});
