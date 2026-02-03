import type {
  DownloadEngine,
  DownloadRequest,
  OrchestratorResult,
  EngineAttempt,
  Platform,
} from '../types/index.js';
import { CobaltEngine } from '../engines/cobalt.engine.js';
import { YtDlpEngine } from '../engines/ytdlp.engine.js';
import { createChildLogger } from '../utils/logger.js';
import { DownloaderError, InvalidUrlError } from './errors.js';

const logger = createChildLogger('orchestrator');

export class Orchestrator {
  private readonly engines: DownloadEngine[];

  constructor(engines?: DownloadEngine[]) {
    this.engines = engines ?? [new CobaltEngine(), new YtDlpEngine()];
  }

  async download(request: DownloadRequest): Promise<OrchestratorResult> {
    const platform = this.detectPlatform(request.url);
    logger.info({ url: request.url, platform }, 'Processing download request');

    if (platform === 'unknown') {
      logger.warn({ url: request.url }, 'Unknown platform');
    }

    const attempts: EngineAttempt[] = [];

    for (const engine of this.engines) {
      const startTime = Date.now();

      logger.info({ engine: engine.name }, 'Attempting download');

      try {
        const available = await engine.isAvailable();
        if (!available) {
          logger.warn({ engine: engine.name }, 'Engine not available, skipping');
          attempts.push({
            engine: engine.name,
            success: false,
            error: 'Engine unavailable',
            durationMs: Date.now() - startTime,
          });
          continue;
        }

        const response = await engine.download(request);

        attempts.push({
          engine: engine.name,
          success: response.success,
          error: response.error,
          durationMs: Date.now() - startTime,
        });

        if (response.success && response.data) {
          logger.info(
            {
              engine: engine.name,
              durationMs: Date.now() - startTime,
            },
            'Download successful'
          );

          return {
            success: true,
            data: response.data,
            engine: engine.name,
            attempts,
          };
        }

        if (!response.retryable) {
          logger.warn(
            { engine: engine.name, error: response.error },
            'Non-retryable error, stopping fallback chain'
          );
          break;
        }

        logger.info(
          { engine: engine.name, error: response.error },
          'Engine failed, trying next'
        );
      } catch (error) {
        const durationMs = Date.now() - startTime;
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';

        attempts.push({
          engine: engine.name,
          success: false,
          error: errorMessage,
          durationMs,
        });

        if (error instanceof DownloaderError && !error.retryable) {
          logger.warn(
            { engine: engine.name, error: errorMessage },
            'Non-retryable error encountered'
          );
          break;
        }

        logger.error(
          { engine: engine.name, error: errorMessage },
          'Engine threw exception, trying next'
        );
      }
    }

    logger.error({ attempts }, 'All engines failed');

    return {
      success: false,
      engine: 'none',
      attempts,
    };
  }

  detectPlatform(url: string): Platform {
    try {
      const urlObj = new URL(url);
      const host = urlObj.hostname.toLowerCase();

      if (host.includes('instagram.com') || host.includes('instagr.am')) {
        return 'instagram';
      }
      if (host.includes('tiktok.com') || host.includes('vm.tiktok.com')) {
        return 'tiktok';
      }
      if (
        host.includes('youtube.com') ||
        host.includes('youtu.be') ||
        host.includes('youtube-nocookie.com')
      ) {
        return 'youtube';
      }
      if (host.includes('twitter.com') || host.includes('x.com')) {
        return 'twitter';
      }

      return 'unknown';
    } catch {
      throw new InvalidUrlError(`Invalid URL: ${url}`);
    }
  }

  async getEngineStatus(): Promise<
    Array<{ name: string; available: boolean; platforms: Platform[] }>
  > {
    const statuses = await Promise.all(
      this.engines.map(async (engine) => ({
        name: engine.name,
        available: await engine.isAvailable(),
        platforms: engine.supportedPlatforms,
      }))
    );
    return statuses;
  }
}
