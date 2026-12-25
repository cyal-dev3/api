import type {
  DownloadEngine,
  DownloadRequest,
  DownloadResult,
  EngineStatus,
  Platform,
} from '../types/index.js';
import { CobaltEngine } from '../engines/cobalt.engine.js';
import { YtDlpEngine } from '../engines/ytdlp.engine.js';
import { createChildLogger } from '../utils/logger.js';
import { DownloaderError, ERROR_INFO, ErrorCode, mostSpecificError } from './errors.js';
import { detectPlatform } from './url.js';

const logger = createChildLogger('orchestrator');

const PHOTO_PLATFORMS: Platform[] = ['instagram', 'tiktok', 'twitter'];

export interface EngineAttempt {
  engine: string;
  error?: DownloaderError;
  durationMs: number;
}

export type OrchestratorResult =
  | { success: true; data: DownloadResult; engine: string; attempts: EngineAttempt[] }
  | { success: false; error: DownloaderError; attempts: EngineAttempt[] };

interface Job {
  promise: Promise<OrchestratorResult>;
  controller: AbortController;
  waiters: number;
}

export class Orchestrator {
  private readonly jobs = new Map<string, Job>();
  private stopping?: DownloaderError;

  constructor(
    private readonly engines: DownloadEngine[] = [new CobaltEngine(), new YtDlpEngine()]
  ) {}

  /** Identical requests in progress share one extraction, cancelled when nobody waits for it. */
  async download(request: DownloadRequest, signal?: AbortSignal): Promise<OrchestratorResult> {
    signal?.throwIfAborted();
    if (this.stopping) throw this.stopping;

    const key = JSON.stringify([request.url, request.quality, request.audioOnly]);
    let job = this.jobs.get(key);
    if (!job) {
      const controller = new AbortController();
      job = { promise: this.run(request, controller.signal), controller, waiters: 0 };
      this.jobs.set(key, job);
    }

    job.waiters++;
    try {
      return await abortable(job.promise, signal);
    } finally {
      if (--job.waiters === 0) {
        this.jobs.delete(key);
        job.controller.abort();
      }
    }
  }

  /** Makes every download fail from now on, those in progress included. */
  stop(): void {
    this.stopping = new DownloaderError(ErrorCode.OVERLOADED, 'The server is stopping');
    for (const { controller } of this.jobs.values()) controller.abort(this.stopping);
  }

  getEngineStatus(): Promise<EngineStatus[]> {
    return Promise.all(
      this.engines.map(async (engine) => ({
        name: engine.name,
        available: await engine.isAvailable(),
        platforms: engine.supportedPlatforms,
      }))
    );
  }

  private async run(request: DownloadRequest, signal: AbortSignal): Promise<OrchestratorResult> {
    const attempts: EngineAttempt[] = [];
    const platform = detectPlatform(request.url);

    // Every failure moves on to the next engine: each one covers cases the other cannot
    // (Cobalt has no cookies, yt-dlp has no photos), so none of them settles the matter.
    for (const engine of this.engines) {
      if (!engine.supportedPlatforms.includes(platform)) continue;
      const startTime = Date.now();
      try {
        if (!(await engine.isAvailable())) {
          throw new DownloaderError(ErrorCode.ENGINE_UNAVAILABLE, 'Engine unavailable');
        }
        const data = await engine.download(request, signal);
        attempts.push({ engine: engine.name, durationMs: Date.now() - startTime });
        return { success: true, data, engine: engine.name, attempts };
      } catch (cause) {
        signal.throwIfAborted();
        const error =
          cause instanceof DownloaderError
            ? cause
            : new DownloaderError(ErrorCode.DOWNLOAD_FAILED, String(cause), { cause });
        const durationMs = Date.now() - startTime;
        attempts.push({ engine: engine.name, error, durationMs });
        logger.warn(
          { engine: engine.name, code: error.code, detail: error.message, durationMs },
          'Engine failed'
        );
      }
    }

    const errors = attempts.flatMap(({ error }) => error ?? []);
    let error = mostSpecificError(errors);
    // Only Cobalt reads photos. If it failed for a passing reason, that yt-dlp found nothing
    // does not mean that there is nothing.
    const foundNothing =
      error.code === ErrorCode.INVALID_URL || error.code === ErrorCode.CONTENT_NOT_FOUND;
    if (foundNothing && PHOTO_PLATFORMS.includes(platform)) {
      error = errors.find(({ code }) => ERROR_INFO[code].retryable) ?? error;
    }
    return { success: false, error, attempts };
  }
}

function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason as Error);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}
