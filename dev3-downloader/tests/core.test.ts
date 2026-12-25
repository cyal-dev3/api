import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Availability } from '../src/core/availability.js';
import { DownloaderError, ErrorCode, mostSpecificError } from '../src/core/errors.js';
import { Limiter } from '../src/core/limiter.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import type { DownloadEngine, DownloadRequest, Platform } from '../src/types/index.js';

const request: DownloadRequest = {
  url: 'https://www.youtube.com/watch?v=1',
  quality: 'best',
  audioOnly: false,
};

const MAIN: Platform[] = ['instagram', 'tiktok', 'youtube', 'twitter'];

function engine(
  name: string,
  download: DownloadEngine['download'],
  available = true,
  supportedPlatforms = MAIN
) {
  return { name, supportedPlatforms, download, isAvailable: async () => available };
}

const ok = async () => ({ url: 'https://cdn/v', type: 'video' as const, filename: 'v.mp4' });
const failWith = (code: ErrorCode) => async () => {
  throw new DownloaderError(code, code);
};

test('Limiter caps parallel tasks, queues the rest in order and rejects the overflow', async () => {
  const limiter = new Limiter(2, 2);
  const order: number[] = [];
  let active = 0;
  let peak = 0;
  const task = (id: number) =>
    limiter.run(async () => {
      order.push(id);
      peak = Math.max(peak, ++active);
      await sleep(10);
      active--;
    });

  const running = [1, 2, 3, 4].map(task);
  await assert.rejects(task(5), { code: ErrorCode.OVERLOADED });
  await Promise.all(running);
  assert.deepEqual(order, [1, 2, 3, 4]);
  assert.equal(peak, 2);
  await task(6); // Every slot was given back.
});

test('Limiter hands the slot of a finished task to a single waiter', async () => {
  const limiter = new Limiter(1, 5);
  let active = 0;
  let peak = 0;
  const task = () =>
    limiter.run(async () => {
      peak = Math.max(peak, ++active);
      await sleep(10);
      active--;
    });
  const first = task();
  const second = task();
  await first;
  await Promise.all([second, task()]);
  assert.equal(peak, 1);
});

test('Limiter frees the slot when a task fails and drops cancelled waiters', async () => {
  const limiter = new Limiter(1, 5);
  const controller = new AbortController();
  const failing = limiter.run(async () => {
    await sleep(10);
    throw new Error('boom');
  });
  const cancelled = limiter.run(async () => assert.fail('must not run'), controller.signal);
  const last = limiter.run(async () => 'done');
  controller.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  await assert.rejects(failing, /boom/);
  assert.equal(await last, 'done');
});

test('Availability shares one probe, remembers it and probes again on demand', async () => {
  let probes = 0;
  const availability = new Availability(async () => (probes++, true), 1000, 1000);
  await Promise.all([availability.get(), availability.get()]);
  await availability.get();
  assert.equal(probes, 1);
  availability.invalidate();
  await availability.get();
  assert.equal(probes, 2);
});

test('Availability forgets a failure sooner than a success', async () => {
  let probes = 0;
  const availability = new Availability(async () => (probes++, false), 10_000, 5);
  assert.equal(await availability.get(), false);
  await sleep(15);
  await availability.get();
  assert.equal(probes, 2);
});

test('mostSpecificError prefers a clear reason, then the latest', () => {
  const pick = (...codes: ErrorCode[]) =>
    mostSpecificError(codes.map((code) => new DownloaderError(code, ''))).code;
  const { CONTENT_PRIVATE, DOWNLOAD_FAILED, ENGINE_UNAVAILABLE, RATE_LIMITED } = ErrorCode;
  assert.equal(pick(CONTENT_PRIVATE, DOWNLOAD_FAILED), CONTENT_PRIVATE);
  assert.equal(pick(DOWNLOAD_FAILED, ENGINE_UNAVAILABLE), DOWNLOAD_FAILED);
  assert.equal(pick(CONTENT_PRIVATE, RATE_LIMITED), RATE_LIMITED);
  assert.equal(pick(), ENGINE_UNAVAILABLE);
});

test('every failure of an engine falls through to the next one', async () => {
  for (const code of Object.values(ErrorCode)) {
    const result = await new Orchestrator([
      engine('first', failWith(code)),
      engine('second', ok),
    ]).download(request);
    assert.ok(result.success, code);
    assert.equal(result.engine, 'second');
    assert.equal(result.attempts[0]?.error?.code, code);
  }
});

test('an unavailable engine is skipped and an unexpected exception does not escape', async () => {
  const result = await new Orchestrator([
    engine('down', async () => assert.fail('must not run'), false),
    engine('broken', async () => {
      throw new TypeError('bug');
    }),
  ]).download(request);
  assert.ok(!result.success);
  assert.equal(result.error.code, ErrorCode.DOWNLOAD_FAILED);
  assert.deepEqual(
    result.attempts.map(({ error }) => error?.code),
    [ErrorCode.ENGINE_UNAVAILABLE, ErrorCode.DOWNLOAD_FAILED]
  );
});

test('a photo that Cobalt could not try is not reported as missing', async () => {
  const run = async (url: string, first: ErrorCode, second: ErrorCode) => {
    const engines = [engine('cobalt', failWith(first)), engine('yt-dlp', failWith(second))];
    const result = await new Orchestrator(engines).download({ ...request, url });
    assert.ok(!result.success);
    return result.error.code;
  };
  const { CONTENT_NOT_FOUND, DOWNLOAD_FAILED, ENGINE_UNAVAILABLE, INVALID_URL, RATE_LIMITED } =
    ErrorCode;
  const photo = 'https://www.tiktok.com/@a/photo/1';
  assert.equal(await run(photo, RATE_LIMITED, INVALID_URL), RATE_LIMITED);
  assert.equal(await run(photo, ENGINE_UNAVAILABLE, CONTENT_NOT_FOUND), ENGINE_UNAVAILABLE);
  assert.equal(await run(photo, DOWNLOAD_FAILED, CONTENT_NOT_FOUND), CONTENT_NOT_FOUND);
  // YouTube has no photos: there, yt-dlp is right.
  assert.equal(await run(request.url, ENGINE_UNAVAILABLE, CONTENT_NOT_FOUND), CONTENT_NOT_FOUND);
});

test('an engine only gets the links of its platforms', async () => {
  const engines = [
    engine('cobalt', failWith(ErrorCode.ENGINE_UNAVAILABLE), true, [...MAIN, 'other']),
    engine('yt-dlp', async () => assert.fail('must not run')),
  ];
  const result = await new Orchestrator(engines).download({ ...request, url: 'https://vimeo.com/1' });
  assert.ok(!result.success);
  assert.equal(result.attempts.length, 1);
  assert.equal(result.error.code, ErrorCode.ENGINE_UNAVAILABLE);
});

test('after stop, new downloads fail at once', async () => {
  const orchestrator = new Orchestrator([engine('any', async () => assert.fail('must not run'))]);
  orchestrator.stop();
  await assert.rejects(orchestrator.download(request), { code: ErrorCode.OVERLOADED });
});

test('identical requests share one extraction and different ones do not', async () => {
  let runs = 0;
  const orchestrator = new Orchestrator([
    engine('slow', async () => {
      runs++;
      await sleep(20);
      return ok();
    }),
  ]);
  await Promise.all([1, 2, 3].map(() => orchestrator.download({ ...request })));
  assert.equal(runs, 1);
  await Promise.all([
    orchestrator.download(request),
    orchestrator.download({ ...request, audioOnly: true }),
    orchestrator.download({ ...request, quality: 'low' }),
  ]);
  assert.equal(runs, 4);
});

test('a shared extraction survives one client leaving and stops when the last one does', async () => {
  let engineSignal: AbortSignal | undefined;
  const orchestrator = new Orchestrator([
    engine('hang', (_request, signal) => {
      engineSignal = signal;
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason as Error));
      });
    }),
  ]);
  const [a, b] = [new AbortController(), new AbortController()];
  const first = orchestrator.download(request, a.signal);
  const second = orchestrator.download(request, b.signal);
  await sleep(5);

  a.abort();
  await assert.rejects(first, { name: 'AbortError' });
  assert.equal(engineSignal?.aborted, false);

  b.abort();
  await assert.rejects(second, { name: 'AbortError' });
  assert.equal(engineSignal?.aborted, true);
});
