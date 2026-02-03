import { execa } from 'execa';
import { existsSync } from 'node:fs';
import type {
  DownloadEngine,
  DownloadRequest,
  EngineResponse,
  Platform,
  YtDlpJsonOutput,
} from '../types/index.js';
import { env } from '../config/env.js';
import { createChildLogger } from '../utils/logger.js';
import {
  NetworkError,
  ContentPrivateError,
  ContentDeletedError,
  ContentNotFoundError,
  EngineUnavailableError,
  parseErrorMessage,
  ErrorCode,
} from '../core/errors.js';

const logger = createChildLogger('ytdlp-engine');

export class YtDlpEngine implements DownloadEngine {
  public readonly name = 'yt-dlp';
  public readonly supportedPlatforms: Platform[] = [
    'instagram',
    'tiktok',
    'youtube',
    'twitter',
  ];

  private readonly ytdlpPath: string;
  private readonly cookiesPath: string;

  constructor(ytdlpPath?: string, cookiesPath?: string) {
    this.ytdlpPath = ytdlpPath ?? env.YTDLP_PATH;
    this.cookiesPath = cookiesPath ?? env.COOKIES_PATH;
  }

  async isAvailable(): Promise<boolean> {
    try {
      const { stdout } = await execa(this.ytdlpPath, ['--version'], {
        timeout: 5000,
      });
      logger.debug({ version: stdout.trim() }, 'yt-dlp version');
      return true;
    } catch {
      logger.warn('yt-dlp binary not available');
      return false;
    }
  }

  async download(request: DownloadRequest): Promise<EngineResponse> {
    logger.info({ url: request.url }, 'Starting yt-dlp download');

    const args = this.buildArgs(request);

    try {
      const { stdout, stderr } = await execa(this.ytdlpPath, args, {
        timeout: 120000,
        reject: false,
      });

      if (stderr && this.isErrorOutput(stderr)) {
        return this.handleYtDlpError(stderr);
      }

      const jsonOutput = this.parseJsonOutput(stdout);
      if (!jsonOutput) {
        return {
          success: false,
          error: 'Failed to parse yt-dlp output',
          retryable: false,
        };
      }

      const mediaUrl = this.extractMediaUrl(jsonOutput);
      if (!mediaUrl) {
        return {
          success: false,
          error: 'No media URL found in yt-dlp output',
          retryable: false,
        };
      }

      const filename = this.generateFilename(jsonOutput, request);

      logger.info({ filename, title: jsonOutput.title }, 'yt-dlp download successful');

      return {
        success: true,
        data: {
          url: mediaUrl,
          type: request.audioOnly ? 'audio' : 'video',
          filename,
          duration: jsonOutput.duration,
          thumbnail: jsonOutput.thumbnail,
          size: jsonOutput.filesize,
        },
        retryable: false,
      };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      logger.error({ error: errorMessage }, 'yt-dlp execution failed');

      if (errorMessage.includes('ENOENT')) {
        throw new EngineUnavailableError('yt-dlp binary not found', this.name);
      }

      return {
        success: false,
        error: errorMessage,
        retryable: true,
      };
    }
  }

  private buildArgs(request: DownloadRequest): string[] {
    const args: string[] = [
      '--dump-json',
      '--no-download',
      '--no-warnings',
      '--no-playlist',
      '--ignore-errors',
    ];

    if (existsSync(this.cookiesPath)) {
      args.push('--cookies', this.cookiesPath);
      logger.debug('Using cookies file');
    }

    if (request.audioOnly) {
      args.push('-f', 'bestaudio');
    } else {
      const formatMap: Record<string, string> = {
        best: 'bestvideo+bestaudio/best',
        medium: 'bestvideo[height<=720]+bestaudio/best[height<=720]',
        low: 'bestvideo[height<=480]+bestaudio/best[height<=480]',
      };
      args.push('-f', formatMap[request.quality ?? 'best']);
    }

    args.push(request.url);

    return args;
  }

  private parseJsonOutput(stdout: string): YtDlpJsonOutput | null {
    try {
      const lines = stdout.trim().split('\n');
      const jsonLine = lines.find((line) => line.startsWith('{'));
      if (!jsonLine) return null;
      return JSON.parse(jsonLine) as YtDlpJsonOutput;
    } catch {
      logger.error('Failed to parse yt-dlp JSON output');
      return null;
    }
  }

  private extractMediaUrl(output: YtDlpJsonOutput): string | undefined {
    if (output._type === 'playlist' && output.entries?.length) {
      return output.entries[0]?.url ?? output.entries[0]?.urls;
    }
    return output.url ?? output.urls;
  }

  private isErrorOutput(stderr: string): boolean {
    const errorIndicators = ['ERROR', 'error:', 'failed', 'Unable to'];
    return errorIndicators.some((indicator) =>
      stderr.toLowerCase().includes(indicator.toLowerCase())
    );
  }

  private handleYtDlpError(stderr: string): EngineResponse {
    const code = parseErrorMessage(stderr);

    switch (code) {
      case ErrorCode.CONTENT_PRIVATE:
        throw new ContentPrivateError(stderr, this.name);
      case ErrorCode.CONTENT_DELETED:
        throw new ContentDeletedError(stderr, this.name);
      case ErrorCode.CONTENT_NOT_FOUND:
        throw new ContentNotFoundError(stderr, this.name);
      case ErrorCode.NETWORK_ERROR:
        throw new NetworkError(stderr, this.name);
      default:
        return {
          success: false,
          error: stderr,
          retryable: false,
        };
    }
  }

  private generateFilename(output: YtDlpJsonOutput, request: DownloadRequest): string {
    const title = this.sanitizeFilename(output.title || output.id);
    const ext = request.audioOnly ? 'mp3' : output.ext || 'mp4';
    return `${title}.${ext}`;
  }

  private sanitizeFilename(name: string): string {
    return name
      .replace(/[<>:"/\\|?*]/g, '_')
      .replace(/\s+/g, '_')
      .substring(0, 200);
  }
}
