import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { env } from '../src/config/env.js';
import { ErrorCode } from '../src/core/errors.js';
import { YtDlpEngine } from '../src/engines/ytdlp.engine.js';
import type { DownloadRequest } from '../src/types/index.js';

const FAKE = fileURLToPath(new URL('helpers/fake-ytdlp.mjs', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'dev3-test-'));
const log = join(dir, 'log');
process.env.FAKE_YTDLP_LOG = log;
after(() => rmSync(dir, { recursive: true }));

const engine = new YtDlpEngine(FAKE, join(dir, 'none.txt'));
const watch = (scenario: string, extra: Partial<DownloadRequest> = {}): DownloadRequest => ({
  url: `https://www.youtube.com/watch?v=${scenario}`,
  quality: 'best',
  audioOnly: false,
  ...extra,
});

interface Run {
  args: string[];
  cookies?: string;
  cookies_path?: string;
}
const lastRun = () =>
  JSON.parse(readFileSync(log, 'utf8').trim().split('\n').at(-1) ?? '') as Run;
const option = (name: string) => {
  const { args } = lastRun();
  return args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
};

test('succeeds with any exit code as long as there is output', async () => {
  const result = await engine.download(watch('ok'));
  assert.equal(result.url, 'https://cdn.example/v');
  assert.equal(result.filename, 'Title__a_b.mp4');
  assert.equal(result.relay, undefined);
  await engine.download(watch('warned'));
});

test('names the file after what it really is', async () => {
  const audio = await engine.download(watch('audio', { audioOnly: true }));
  assert.deepEqual([audio.type, audio.filename], ['audio', 'Title__a_b.m4a']);
  assert.match((await engine.download(watch('hls'))).filename, /\.m3u8$/);
});

test('keeps the TikTok token that its URL needs, and no other cookie', async () => {
  const { relay } = await engine.download(watch('tiktok'));
  assert.deepEqual(relay?.headers, {
    'User-Agent': 'UA',
    Referer: 'https://www.tiktok.com/',
    Cookie: 'tt_chain_token=abc==',
  });
});

test('the API serves the files that only it can open, and only from known hosts', async () => {
  const { url, filename, relay } = await engine.download(watch('split'));
  assert.equal(url, 'https://r1.googlevideo.com/video');
  assert.equal(relay?.audioUrl, 'https://r1.googlevideo.com/audio');
  assert.equal(relay?.chunked, true);
  assert.match(filename, /\.mp4$/);
  await assert.rejects(engine.download(watch('elsewhere')), { code: ErrorCode.DOWNLOAD_FAILED });
  const audio = await engine.download(watch('youtubeaudio', { audioOnly: true }));
  assert.deepEqual([audio.type, audio.relay?.chunked], ['audio', true]);
});

test('everything that yt-dlp does goes through the egress proxy', async () => {
  await engine.download(watch('ok'));
  assert.match(option('--proxy') ?? '', /^http:\/\/127\.0\.0\.1:\d+$/);
});

test('classifies failures and keeps warnings out of the message', async () => {
  for (const [scenario, code] of [
    ['private', ErrorCode.CONTENT_PRIVATE],
    ['login', ErrorCode.CONTENT_PRIVATE],
    ['blocked', ErrorCode.DOWNLOAD_FAILED],
    ['removed', ErrorCode.CONTENT_DELETED],
    ['unavailable', ErrorCode.CONTENT_NOT_FOUND],
    ['bot', ErrorCode.RATE_LIMITED],
    ['limited', ErrorCode.RATE_LIMITED],
    ['unsupported', ErrorCode.INVALID_URL],
    ['format', ErrorCode.DOWNLOAD_FAILED],
    ['misleading', ErrorCode.NETWORK_ERROR],
    ['unreachable', ErrorCode.NETWORK_ERROR],
    ['silent', ErrorCode.DOWNLOAD_FAILED],
  ] as const) {
    await assert.rejects(engine.download(watch(scenario)), { code }, scenario);
  }
  await assert.rejects(engine.download(watch('leak')), (error: Error) => {
    assert.doesNotMatch(error.message, /SECRET/);
    return true;
  });
});

test('only accepts and loads the main platforms', async (t) => {
  await engine.download(watch('ok'));
  const extractors = (option('--ies') ?? '').split(',');
  for (const name of ['default', 'all', '.*', 'generic', 'bluesky', 'vimeo', 'facebook']) {
    assert.ok(!extractors.some((pattern) => new RegExp(`^(${pattern})$`).test(name)), name);
  }
  assert.ok(extractors.includes('-twitter:shortener'));
  assert.equal(lastRun().args.at(-2), '--');

  // Neither directly nor through a short link.
  const runs = readFileSync(log, 'utf8');
  t.mock.method(globalThis, 'fetch', async () =>
    Response.redirect('http://169.254.169.254/latest/')
  );
  for (const url of ['https://vimeo.com/1?v=ok', 'http://127.0.0.1/?v=ok', 'https://t.co/x']) {
    await assert.rejects(engine.download(watch('ok', { url })), { code: ErrorCode.INVALID_URL });
  }
  assert.equal(readFileSync(log, 'utf8'), runs);
});

test('asks for a single file and stops at the first item of a list', async () => {
  await engine.download(watch('ok'));
  // For YouTube, nothing but files: its playlists would only open from here.
  const file = String.raw`\[protocol~='\^https\?\$'\]`;
  assert.match(option('-f') ?? '', new RegExp(`^bv\\[vcodec\\^=avc1\\]${file}.*/b${file}$`));
  assert.equal(option('-S'), undefined);
  assert.equal(option('--playlist-items'), '1:5');
  assert.equal(option('--max-downloads'), '1');
  for (const flag of ['--ignore-config', '--ignore-errors', '--no-playlist']) {
    assert.ok(lastRun().args.includes(flag), flag);
  }
  await engine.download(watch('ok', { url: 'https://x.com/a/status/1?v=ok' }));
  assert.match(option('-f') ?? '', /^b\[.*\/b$/);
  await engine.download(watch('ok', { quality: 'medium' }));
  assert.equal(option('-S'), 'res:720');
  await engine.download(watch('ok', { quality: 'low' }));
  assert.equal(option('-S'), 'res:480');
  await engine.download(watch('ok', { audioOnly: true }));
  assert.match(option('-f') ?? '', /^ba\[ext=m4a\].*\]$/);
});

test('only uses the JavaScript runtime when YouTube fails without it, or with a session', async () => {
  await engine.download(watch('ok'));
  assert.equal(option('--js-runtimes'), undefined);
  await engine.download(watch('needsjs'));
  assert.equal(option('--js-runtimes'), `node:${process.execPath}`);

  // It would not change these.
  await assert.rejects(engine.download(watch('private')));
  assert.equal(option('--js-runtimes'), undefined);
  await assert.rejects(engine.download(watch('format', { url: 'https://x.com/a/status/1?v=format' })));
  assert.equal(option('--js-runtimes'), undefined);

  const cookies = join(dir, 'session.txt');
  writeFileSync(cookies, 'jar');
  await new YtDlpEngine(FAKE, cookies).download(watch('ok', { audioOnly: true }));
  assert.equal(option('--js-runtimes'), `node:${process.execPath}`);
});

test('runs no more processes than allowed', async () => {
  const controller = new AbortController();
  const busy = new YtDlpEngine(FAKE, join(dir, 'none.txt'));
  const running = Array.from({ length: env.YTDLP_CONCURRENCY + env.YTDLP_QUEUE }, () =>
    busy.download(watch('hang'), controller.signal)
  );
  const settled = Promise.allSettled(running);
  await assert.rejects(busy.download(watch('ok')), { code: ErrorCode.OVERLOADED });
  controller.abort();
  assert.ok((await settled).every(({ status }) => status === 'rejected'));
});

test('does not pass --js-runtimes to a yt-dlp that would reject it', async () => {
  process.env.FAKE_YTDLP_VERSION = '2025.10.22';
  const old = new YtDlpEngine(FAKE, join(dir, 'none.txt'));
  assert.equal(await old.isAvailable(), true);
  delete process.env.FAKE_YTDLP_VERSION;
  await assert.rejects(old.download(watch('needsjs')));
  assert.equal(option('--js-runtimes'), undefined);
});

test('gives each run a writable copy of the cookies and deletes it', async () => {
  const cookies = join(dir, 'cookies.txt');
  writeFileSync(cookies, 'jar');
  chmodSync(cookies, 0o444);
  const withCookies = new YtDlpEngine(FAKE, cookies);
  await withCookies.download(watch('ok'));
  await assert.rejects(withCookies.download(watch('private')));
  const run = lastRun();
  assert.equal(run.cookies, 'jar');
  assert.notEqual(run.cookies_path, cookies);
  assert.equal(existsSync(run.cookies_path ?? ''), false);
});

test('with a session, lists are not followed nor their entries returned', async () => {
  const cookies = join(dir, 'account.txt');
  writeFileSync(cookies, 'jar');
  const withSession = new YtDlpEngine(FAKE, cookies);
  await assert.rejects(withSession.download(watch('feed')), { code: ErrorCode.INVALID_URL });
  assert.ok(lastRun().args.includes('--flat-playlist'));

  await engine.download(watch('ok'));
  assert.ok(!lastRun().args.includes('--flat-playlist'));
});

test('a missing binary is reported as an unavailable engine', async () => {
  const missing = new YtDlpEngine(join(dir, 'nope'));
  assert.equal(await missing.isAvailable(), false);
  await assert.rejects(missing.download(watch('ok')), { code: ErrorCode.ENGINE_UNAVAILABLE });
});

test('cancelling kills the process instead of waiting for it', async () => {
  const start = Date.now();
  await assert.rejects(engine.download(watch('hang'), AbortSignal.timeout(300)), {
    name: 'TimeoutError',
  });
  assert.ok(Date.now() - start < 3000);
});
