import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import { env } from '../src/config/env.js';
import { ErrorCode } from '../src/core/errors.js';
import { CobaltEngine } from '../src/engines/cobalt.engine.js';
import type { DownloadRequest } from '../src/types/index.js';
import { startFakeCobalt } from './helpers/fake-cobalt.js';

const cobalt = await startFakeCobalt();
after(() => cobalt.close());

const request: DownloadRequest = {
  url: 'https://www.instagram.com/p/1/',
  quality: 'best',
  audioOnly: false,
};
let engine: CobaltEngine;
beforeEach(() => {
  engine = new CobaltEngine(`${cobalt.url}/`); // The trailing slash must not matter.
});

const failure = (code: string, status = 400, headers = {}) =>
  cobalt.answer(status, { status: 'error', error: { code: `error.api.${code}` } }, headers);

test('sends the quality and mode with the values Cobalt accepts', async () => {
  cobalt.answer(200, { status: 'redirect', url: 'https://cdn/v', filename: 'v.mp4' });
  await engine.download({ ...request, quality: 'medium' });
  const body = cobalt.state.calls.at(-1)?.body;
  assert.equal(body?.videoQuality, '720');
  assert.equal(body?.downloadMode, 'auto');

  cobalt.answer(200, { status: 'redirect', url: 'https://cdn/a', filename: 'a.mp3' });
  await engine.download({ ...request, audioOnly: true });
  assert.equal(cobalt.state.calls.at(-1)?.body.videoQuality, 'max');
  assert.equal(cobalt.state.calls.at(-1)?.body.downloadMode, 'audio');
});

test('sends the API key only when there is one', async () => {
  cobalt.answer(200, { status: 'redirect', url: 'https://cdn/v', filename: 'v.mp4' });
  await engine.download(request);
  assert.equal(cobalt.state.calls.at(-1)?.headers.authorization, undefined);
  env.COBALT_API_KEY = 'k';
  await engine.download(request);
  delete env.COBALT_API_KEY;
  assert.equal(cobalt.state.calls.at(-1)?.headers.authorization, 'Api-Key k');
});

test('an answer without a URL is a failure, and carousels skip such items', async () => {
  for (const body of [
    { status: 'tunnel' },
    { status: 'redirect', url: '' },
    { status: 'picker', picker: [] },
    { status: 'picker', picker: [{ type: 'photo' }] },
  ]) {
    cobalt.answer(200, body);
    await assert.rejects(engine.download(request), { code: ErrorCode.DOWNLOAD_FAILED });
  }
  const picker = [{ type: 'video' }, { type: 'photo', url: 'https://cdn/1' }];
  cobalt.answer(200, { status: 'picker', picker });
  const { url, items } = await engine.download(request);
  assert.deepEqual([url, items?.length], ['https://cdn/1', 1]);
});

test('takes the media type from the file name', async () => {
  for (const [filename, type] of [
    ['a.mp4', 'video'],
    ['a.JPG', 'image'],
    ['a.mp3', 'audio'],
  ]) {
    cobalt.answer(200, { status: 'redirect', url: 'https://cdn/x', filename });
    assert.equal((await engine.download(request)).type, type);
  }
});

test('returns every item of a carousel and prefers a video as the main one', async () => {
  cobalt.answer(200, {
    status: 'picker',
    picker: [
      { type: 'photo', url: 'https://cdn/1' },
      { type: 'video', url: 'https://cdn/2', thumb: 'https://cdn/t' },
    ],
  });
  const result = await engine.download(request);
  assert.equal(result.url, 'https://cdn/2');
  assert.equal(result.relay, undefined);
  assert.match(result.filename, /^instagram_\d+\.mp4$/);
  assert.deepEqual(
    result.items?.map(({ type }) => type),
    ['image', 'video']
  );
});

test('its own addresses never leave as they are', async () => {
  const tunnel = (id: number) => `http://cobalt:9000/tunnel?id=${id}&sig=x`;
  const picker = [
    { type: 'photo', url: tunnel(1), thumb: tunnel(2) },
    { type: 'photo', url: tunnel(3), thumb: 'https://cdn/t' },
    { type: 'photo', url: tunnel(4) },
  ];
  cobalt.answer(200, { status: 'picker', picker, audio: tunnel(5) });
  const { items = [] } = await engine.download(request);
  assert.deepEqual(
    items.map(({ thumbnail }) => thumbnail),
    [undefined, 'https://cdn/t', undefined]
  );
  const audio = await engine.download({ ...request, audioOnly: true });
  for (const { url, relay } of [...items, audio]) {
    assert.ok(url.startsWith(`${cobalt.url}/tunnel?`));
    assert.deepEqual(relay, {});
  }
});

test('an audio request never succeeds with a picture or a video', async () => {
  const audio = { ...request, audioOnly: true };
  cobalt.answer(200, { status: 'redirect', url: 'https://cdn/1', filename: 'a.jpg' });
  await assert.rejects(engine.download(audio), { code: ErrorCode.DOWNLOAD_FAILED });

  const picker = [{ type: 'photo', url: 'https://cdn/1' }];
  cobalt.answer(200, { status: 'picker', picker });
  await assert.rejects(engine.download(audio), { code: ErrorCode.DOWNLOAD_FAILED });

  cobalt.answer(200, { status: 'picker', picker, audio: 'https://cdn/a', audioFilename: 'a.mp3' });
  assert.equal((await engine.download(audio)).url, 'https://cdn/a');
});

test('classifies Cobalt errors by their code, whatever the HTTP status', async () => {
  for (const [code, expected] of [
    ['content.post.private', ErrorCode.CONTENT_PRIVATE],
    ['content.video.age', ErrorCode.CONTENT_PRIVATE],
    ['content.paid', ErrorCode.CONTENT_PRIVATE],
    ['fetch.rate', ErrorCode.RATE_LIMITED],
    ['youtube.login', ErrorCode.ENGINE_UNAVAILABLE],
    ['auth.key.missing', ErrorCode.ENGINE_UNAVAILABLE],
    ['content.post.unavailable', ErrorCode.DOWNLOAD_FAILED],
    ['link.invalid', ErrorCode.DOWNLOAD_FAILED],
  ] as const) {
    failure(code);
    await assert.rejects(engine.download(request), { code: expected }, code);
  }
  // Nobody else covers the other sites, so there it is final.
  failure('link.invalid');
  await assert.rejects(engine.download({ ...request, url: 'https://example.com/1' }), {
    code: ErrorCode.INVALID_URL,
  });
  failure('rate_exceeded', 429, { 'retry-after': '60' });
  await assert.rejects(engine.download(request), { code: ErrorCode.RATE_LIMITED, retryAfter: 60 });
});

test('statuses that need work on the client are failures', async () => {
  cobalt.answer(200, { status: 'local-processing', tunnel: ['https://cdn/1'] });
  await assert.rejects(engine.download(request), { code: ErrorCode.DOWNLOAD_FAILED });
});

test('does not keep the body of an answer that is not JSON', async () => {
  cobalt.state.reply = (response) => {
    response.writeHead(502, { 'content-type': 'text/html' }).end('<html>secret</html>');
  };
  await assert.rejects(engine.download(request), {
    code: ErrorCode.NETWORK_ERROR,
    message: 'Cobalt returned 502',
  });
});

test('checks that the tunnels that can be empty have data, through the internal address', async () => {
  const youtube = { ...request, url: 'https://youtu.be/1' };
  const tunnel = (query: string, { url, audioOnly } = youtube) => {
    cobalt.answer(200, {
      status: 'tunnel',
      url: `http://public.invalid/tunnel?sig=x&${query}`,
      filename: audioOnly ? 'a.mp3' : 'v.mp4',
    });
    return engine.download({ ...request, url, audioOnly });
  };
  const { url, relay } = await tunnel('size=2000');
  assert.equal(url, `${cobalt.url}/tunnel?sig=x&size=2000`);
  assert.deepEqual(relay, {});
  await assert.rejects(tunnel('size=0'), { code: ErrorCode.DOWNLOAD_FAILED });
  await assert.rejects(tunnel('size=2000&status=404'), { code: ErrorCode.DOWNLOAD_FAILED });
  // What TikTok sends when it does not want to: a compressed nothing.
  const tiktok = { ...request, url: 'https://www.tiktok.com/@a/video/1' };
  await assert.rejects(tunnel('size=20', tiktok), { code: ErrorCode.DOWNLOAD_FAILED });
  await tunnel('size=0&status=429'); // Cobalt's own limit says nothing about the file.

  const audio = { ...request, audioOnly: true };
  await assert.rejects(tunnel('size=0', audio), { code: ErrorCode.DOWNLOAD_FAILED });
  await tunnel('size=0', request); // Other videos are not checked.
});

test('remembers that Cobalt is up and probes again after a failed connection', async () => {
  const probes = cobalt.state.probes;
  await engine.isAvailable();
  await engine.isAvailable();
  assert.equal(cobalt.state.probes, probes + 1);

  cobalt.state.reply = (response) => void response.destroy();
  await assert.rejects(engine.download(request), { code: ErrorCode.NETWORK_ERROR });
  await engine.isAvailable();
  assert.equal(cobalt.state.probes, probes + 2);

  assert.equal(await new CobaltEngine('http://127.0.0.1:1').isAvailable(), false);
});
