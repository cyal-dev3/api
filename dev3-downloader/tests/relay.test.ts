import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { after, test } from 'node:test';
import { Links } from '../src/core/links.js';
import { ErrorCode } from '../src/core/errors.js';
import { openRelay } from '../src/core/relay.js';

const MB = 1024 * 1024;
const dir = mkdtempSync(join(tmpdir(), 'dev3-relay-'));
const files = new Map<string, Buffer>([
  ['/big', Buffer.alloc(25 * MB, 'abcdefghij')],
  ['/small', Buffer.from('0123456789')],
]);
const asked: IncomingMessage[] = [];

const host = createServer((request, response) => {
  asked.push(request);
  answer(request, response);
});
await new Promise<void>((resolve) => host.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${(host.address() as AddressInfo).port}`;
after(() => {
  host.closeAllConnections();
  host.close();
  rmSync(dir, { recursive: true });
});

function answer({ url = '', headers }: IncomingMessage, response: ServerResponse) {
  const [path = '', query] = url.split('?');
  const file = files.get(path);
  if (!file) return void response.writeHead(403).end('<html>');
  const [, from, to] = /^bytes=(\d+)-(\d*)$/.exec(headers.range ?? '') ?? [];
  if (!from) return void response.writeHead(200, { 'content-length': file.length }).end(file);
  const start = Number(from);
  if (query === 'breaks' && start > 0) return void response.writeHead(500).end();
  if (query === 'forgets' && start > 0) return void response.writeHead(200).end(file);
  if (start >= file.length) {
    return void response.writeHead(416, { 'content-range': `bytes */${file.length}` }).end('<html>');
  }
  const end = Math.min(to ? Number(to) : Infinity, file.length - 1);
  if (query === 'cut') {
    response.writeHead(206, { 'content-range': `bytes ${start}-${end}/${file.length}` });
    response.write(file.subarray(start, end / 2));
    return void setTimeout(() => response.destroy(), 100);
  }
  if (query === 'bare') {
    return void response
      .writeHead(206, { 'content-length': end - start + 1 })
      .end(file.subarray(start, end + 1));
  }
  return void response
    .writeHead(206, {
      'content-type': query === 'html' ? 'text/html' : 'video/mp4',
      'content-length': end - start + 1,
      'content-range': `bytes ${start}-${end}/${file.length}`,
    })
    .end(file.subarray(start, end + 1));
}

async function read(body: Readable) {
  const parts: Buffer[] = [];
  for await (const part of body) parts.push(Buffer.from(part as Uint8Array));
  return Buffer.concat(parts);
}
const signal = () => new AbortController().signal;

test('sends the headers that the host needs, and the range that the client wants', async () => {
  const relay = { headers: { Cookie: 'a=b' } };
  const file = { url: `${base}/small`, type: 'video' as const, relay };
  const { status, headers, body } = await openRelay(file, 'bytes=2-4', signal());
  assert.equal(status, 206);
  assert.equal(headers['content-range'], 'bytes 2-4/10');
  assert.equal(String(await read(body)), '234');
  assert.equal(asked.at(-1)?.headers.cookie, 'a=b');
});

test('asks for big files in chunks and puts them together', async () => {
  const file = { url: `${base}/big`, type: 'video' as const, relay: { chunked: true } };
  asked.length = 0;
  const { status, headers, body } = await openRelay(file, undefined, signal());
  assert.equal(status, 200);
  assert.equal(headers['content-length'], String(25 * MB));
  assert.ok((await read(body)).equals(files.get('/big') as Buffer));
  assert.equal(asked.length, 3);
});

test('serves any part of a chunked file', async () => {
  const file = { url: `${base}/big`, type: 'video' as const, relay: { chunked: true } };
  for (const [range, start, end] of [
    ['bytes=5-14', 5, 14],
    [`bytes=${9 * MB}-${21 * MB}`, 9 * MB, 21 * MB],
    [`bytes=${24 * MB}-`, 24 * MB, 25 * MB - 1],
  ] as const) {
    const { status, headers, body } = await openRelay(file, range, signal());
    assert.equal(status, 206);
    assert.equal(headers['content-range'], `bytes ${start}-${end}/${25 * MB}`);
    const content = await read(body);
    assert.equal(content.length, Number(headers['content-length']));
    assert.ok(content.equals((files.get('/big') as Buffer).subarray(start, end + 1)), range);
  }
});

test('a host that fails half way breaks the transfer instead of ending it', async () => {
  for (const how of ['breaks', 'forgets', 'cut']) {
    const relay = { chunked: true };
    const file = { url: `${base}/big?${how}`, type: 'video' as const, relay };
    const { body } = await openRelay(file, undefined, signal());
    await assert.rejects(read(body), how);
  }
});

test('tells whoever asks to go on from the end that there is nothing left', async () => {
  for (const relay of [{}, { chunked: true }]) {
    const file = { url: `${base}/small`, type: 'video' as const, relay };
    const { status, headers, body } = await openRelay(file, 'bytes=10-', signal());
    assert.equal(status, 416);
    assert.equal(headers['content-range'], 'bytes */10');
    assert.equal((await read(body)).length, 0);
  }
});

test('completes the partial answers of Cobalt, which browsers would not play', async () => {
  const file = { url: `${base}/small?bare`, type: 'video' as const, relay: {} };
  const range = async (value: string) => (await openRelay(file, value, signal())).headers;
  assert.equal((await range('bytes=0-'))['content-range'], 'bytes 0-9/10');
  assert.equal((await range('bytes=4-'))['content-range'], 'bytes 4-9/10');
  assert.equal((await range('bytes=2-4'))['content-range'], 'bytes 2-4/*');
  assert.equal((await openRelay(file, 'bytes=-5', signal())).status, 200);
});

test('a refusal is an error, and a page is never announced as such', async () => {
  const missing = { url: `${base}/missing`, type: 'video' as const, relay: {} };
  await assert.rejects(openRelay(missing, undefined, signal()), { code: ErrorCode.NETWORK_ERROR });

  const file = { url: `${base}/small?html`, type: 'video' as const, relay: { chunked: true } };
  const { headers, body } = await openRelay(file, undefined, signal());
  body.destroy();
  assert.equal(headers['content-type'], 'video/mp4');
});

test('joins the video and the audio of a post', async () => {
  const source = ['-v', 'error', '-f', 'lavfi', '-i'];
  const output = ['-t', '2', '-movflags', 'frag_keyframe+empty_moov', '-y'];
  const make = (name: string, input: string) => {
    execFileSync('ffmpeg', [...source, input, ...output, join(dir, name)]);
    files.set(`/${name}`, readFileSync(join(dir, name)));
  };
  make('video.mp4', 'testsrc=size=320x240:rate=25');
  make('audio.m4a', 'sine=frequency=440');

  const relay = { audioUrl: `${base}/audio.m4a`, chunked: true };
  const file = { url: `${base}/video.mp4`, type: 'video' as const, relay };
  const { headers, body } = await openRelay(file, undefined, signal());
  assert.equal(headers['content-length'], undefined);
  writeFileSync(join(dir, 'joined.mp4'), await read(body));

  const probe = ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0'];
  const streams = execFileSync('ffprobe', [...probe, join(dir, 'joined.mp4')]);
  assert.deepEqual(String(streams).trim().split(/\s+/).sort(), ['audio', 'video']);

  // The host leaves half way: the client must notice.
  const cut = { ...file, url: `${file.url}?cut` };
  await assert.rejects(read((await openRelay(cut, undefined, signal())).body));

  // Not a video.
  const broken = { ...file, url: `${base}/small` };
  await assert.rejects(read((await openRelay(broken, undefined, signal())).body));
});

test('links expire, and the oldest ones make room for the new ones', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const links = new Links(1000, 2);
  const file = { url: 'x', type: 'video' as const, relay: {}, filename: 'x' };
  const first = links.add(file);
  assert.equal(links.get(first), file);
  links.add(file);
  const third = links.add(file);
  assert.equal(links.get(first), undefined);
  assert.equal(links.get(third), file);
  t.mock.timers.tick(1000);
  assert.equal(links.get(third), undefined);
});
