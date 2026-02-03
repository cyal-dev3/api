import type {
  DownloadEngine,
  DownloadRequest,
  EngineResponse,
  CobaltApiResponse,
  Platform,
} from '../types/index.js';
import { env } from '../config/env.js';
import { createChildLogger } from '../utils/logger.js';
import {
  NetworkError,
  ContentPrivateError,
  ContentNotFoundError,
  EngineUnavailableError,
  parseErrorMessage,
  ErrorCode,
  DownloaderError,
} from '../core/errors.js';

const logger = createChildLogger('cobalt-engine');

export class CobaltEngine implements DownloadEngine {
  public readonly name = 'cobalt';
  public readonly supportedPlatforms: Platform[] = [
    'instagram',
    'tiktok',
    'youtube',
    'twitter',
  ];

  private readonly baseUrl: string;

  constructor(baseUrl?: string) {
    this.baseUrl = baseUrl ?? env.COBALT_URL;
  }

  async isAvailable(): Promise<boolean> {
    try {
      const response = await fetch(this.baseUrl, {
        method: 'GET',
        signal: AbortSignal.timeout(5000),
      });
      return response.ok;
    } catch {
      logger.warn({ baseUrl: this.baseUrl }, 'Cobalt service unavailable');
      return false;
    }
  }

  async download(request: DownloadRequest): Promise<EngineResponse> {
    logger.info({ url: request.url }, 'Starting Cobalt download');

    try {
      const response = await fetch(`${this.baseUrl}/`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          url: request.url,
          downloadMode: request.audioOnly ? 'audio' : 'auto',
          filenameStyle: 'basic',
        }),
        signal: AbortSignal.timeout(30000),
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new NetworkError(
          `Cobalt API returned ${response.status}: ${errorText}`,
          this.name
        );
      }

      const data = (await response.json()) as CobaltApiResponse;

      logger.debug({ status: data.status }, 'Cobalt response received');

      if (data.status === 'error') {
        return this.handleCobaltError(data.error ?? 'Unknown error');
      }

      const mediaUrl = this.extractMediaUrl(data);
      if (!mediaUrl) {
        return {
          success: false,
          error: 'No media URL found in Cobalt response',
          retryable: false,
        };
      }

      const filename = data.filename ?? this.generateFilename(request.url, data);

      logger.info({ filename, mediaUrl }, 'Cobalt download successful');

      return {
        success: true,
        data: {
          url: mediaUrl,
          type: request.audioOnly ? 'audio' : 'video',
          filename,
        },
        retryable: false,
      };
    } catch (error) {
      if (error instanceof DownloaderError) {
        return {
          success: false,
          error: error.message,
          retryable: error.retryable,
        };
      }

      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      logger.error({ error: errorMessage }, 'Cobalt download failed');

      if (errorMessage.includes('timeout') || errorMessage.includes('ECONNREFUSED')) {
        throw new EngineUnavailableError('Cobalt service timeout', this.name);
      }

      return {
        success: false,
        error: errorMessage,
        retryable: true,
      };
    }
  }

  private extractMediaUrl(data: CobaltApiResponse): string | undefined {
    if (data.status === 'tunnel' || data.status === 'redirect') {
      return data.url;
    }

    if (data.status === 'picker' && data.urls?.length) {
      const video = data.urls.find((u) => u.type === 'video');
      return video?.url ?? data.urls[0]?.url;
    }

    return undefined;
  }

  private handleCobaltError(errorMessage: string): EngineResponse {
    const code = parseErrorMessage(errorMessage);

    switch (code) {
      case ErrorCode.CONTENT_PRIVATE:
        throw new ContentPrivateError(errorMessage, this.name);
      case ErrorCode.CONTENT_DELETED:
      case ErrorCode.CONTENT_NOT_FOUND:
        throw new ContentNotFoundError(errorMessage, this.name);
      default:
        return {
          success: false,
          error: errorMessage,
          retryable: code === ErrorCode.NETWORK_ERROR || code === ErrorCode.RATE_LIMITED,
        };
    }
  }

  private generateFilename(url: string, data: CobaltApiResponse): string {
    const platform = this.detectPlatform(url);
    const timestamp = Date.now();
    const extension = data.status === 'tunnel' ? 'mp4' : 'mp4';
    return `${platform}_${timestamp}.${extension}`;
  }

  private detectPlatform(url: string): string {
    const host = new URL(url).hostname.toLowerCase();
    if (host.includes('instagram')) return 'instagram';
    if (host.includes('tiktok')) return 'tiktok';
    if (host.includes('youtube') || host.includes('youtu.be')) return 'youtube';
    if (host.includes('twitter') || host.includes('x.com')) return 'twitter';
    return 'media';
  }
}
