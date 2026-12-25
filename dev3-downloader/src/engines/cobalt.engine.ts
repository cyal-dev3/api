import { extname } from 'node:path';
import type {
  DownloadEngine,
  DownloadRequest,
  DownloadResult,
  MediaItem,
  MediaType,
  Platform,
  Quality,
} from '../types/index.js';
import { env } from '../config/env.js';
import { Availability } from '../core/availability.js';
import { DownloaderError, ErrorCode } from '../core/errors.js';
import { detectPlatform } from '../core/url.js';

interface PickerItem {
  type: 'photo' | 'video' | 'gif';
  url?: string;
  thumb?: string;
}

type CobaltResponse =
  | { status: 'tunnel' | 'redirect'; url?: string; filename?: string }
  | { status: 'picker'; picker: PickerItem[]; audio?: string; audioFilename?: string }
  | { status: 'local-processing' }
  | { status: 'error'; error: { code: string } };

const VIDEO_QUALITY: Record<Quality, string> = { best: 'max', medium: '720', low: '480' };

/** In bytes. No video or audio is this small. */
const SMALLEST_FILE = 1024;

const EXTENSION: Record<MediaType, string> = { video: 'mp4', audio: 'mp3', image: 'jpg' };

// Codes without their "error.api." prefix. "unavailable" and "fetch.empty" are left out on
// purpose: Cobalt also answers them for posts that exist but that it could not read.
const ERROR_CODES: Array<[RegExp, ErrorCode]> = [
  [/^content\.(\w+\.)?(private|age|paid)$/, ErrorCode.CONTENT_PRIVATE],
  [/^(rate_exceeded|fetch\.rate)$/, ErrorCode.RATE_LIMITED],
  [/^(auth\.|youtube\.(login|token_expired|no_session_tokens))/, ErrorCode.ENGINE_UNAVAILABLE],
];

export class CobaltEngine implements DownloadEngine {
  public readonly name = 'cobalt';
  public readonly supportedPlatforms: Platform[] = [
    'instagram',
    'tiktok',
    'youtube',
    'twitter',
    'other',
  ];

  private readonly baseUrl: string;
  private readonly availability = new Availability(() => this.probe(), 30_000, 5_000);

  constructor(baseUrl: string = env.COBALT_URL) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  isAvailable(): Promise<boolean> {
    return this.availability.get();
  }

  async download(request: DownloadRequest, signal?: AbortSignal): Promise<DownloadResult> {
    const response = await this.request(request, signal);
    const result = this.toResult(response, request);

    // The rest are not worth the wait: their tunnels fail with a proper error status.
    const canBeEmpty =
      request.audioOnly || ['youtube', 'tiktok'].includes(detectPlatform(request.url));
    if (response.status === 'tunnel' && canBeEmpty) {
      await this.assertTunnelHasData(result.url, signal);
    }
    return result;
  }

  private async probe(): Promise<boolean> {
    try {
      const response = await fetch(this.baseUrl, { signal: AbortSignal.timeout(2000) });
      await response.body?.cancel();
      return response.ok;
    } catch {
      return false;
    }
  }

  private async request(
    request: DownloadRequest,
    signal?: AbortSignal
  ): Promise<Exclude<CobaltResponse, { status: 'error' }>> {
    let response: Response;
    let body: CobaltResponse;
    try {
      response = await fetch(`${this.baseUrl}/`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...(env.COBALT_API_KEY && { Authorization: `Api-Key ${env.COBALT_API_KEY}` }),
        },
        body: JSON.stringify({
          url: request.url,
          downloadMode: request.audioOnly ? 'audio' : 'auto',
          videoQuality: VIDEO_QUALITY[request.quality],
          filenameStyle: 'basic',
          convertGif: false,
        }),
        signal: withTimeout(15_000, signal),
      });

      // Errors come as JSON with a 4xx/5xx status; anything else is not Cobalt answering.
      if (!response.headers.get('content-type')?.includes('application/json')) {
        await response.body?.cancel();
        throw new DownloaderError(ErrorCode.NETWORK_ERROR, `Cobalt returned ${response.status}`);
      }
      body = (await response.json()) as CobaltResponse;
    } catch (error) {
      if (error instanceof DownloaderError) throw error;
      signal?.throwIfAborted();
      this.availability.invalidate();
      throw new DownloaderError(ErrorCode.NETWORK_ERROR, `Cobalt request failed: ${String(error)}`, {
        cause: error,
      });
    }

    if (body.status === 'error') {
      const code = body.error.code.replace(/^error\.api\./, '');
      // On the main platforms it only means that Cobalt does not know that kind of link.
      const unsupported =
        /^(link\.|service\.(unsupported|disabled))/.test(code) &&
        detectPlatform(request.url) === 'other';
      throw new DownloaderError(
        unsupported
          ? ErrorCode.INVALID_URL
          : (ERROR_CODES.find(([pattern]) => pattern.test(code))?.[1] ?? ErrorCode.DOWNLOAD_FAILED),
        `Cobalt error: ${code}`,
        { retryAfter: Number(response.headers.get('retry-after')) || undefined }
      );
    }
    return body;
  }

  private toResult(
    response: Exclude<CobaltResponse, { status: 'error' }>,
    { url, audioOnly }: DownloadRequest
  ): DownloadResult {
    const fallbackName = (type: MediaType) =>
      `${detectPlatform(url)}_${Date.now()}.${EXTENSION[type]}`;

    if (response.status === 'tunnel' || response.status === 'redirect') {
      const type = response.filename
        ? mediaTypeOf(response.filename)
        : audioOnly
          ? 'audio'
          : 'video';
      if (response.url && (!audioOnly || type === 'audio')) {
        const filename = response.filename ?? fallbackName(type);
        return { ...this.locate(response.url), type, filename };
      }
    } else if (response.status === 'picker' && audioOnly) {
      if (response.audio) {
        const filename = response.audioFilename ?? fallbackName('audio');
        return { ...this.locate(response.audio), type: 'audio', filename };
      }
    } else if (response.status === 'picker') {
      // Cobalt leaves out the url of the photos whose format it does not know.
      const items = response.picker.flatMap(({ type, url, thumb }): MediaItem[] => {
        if (!url) return [];
        // Clients cannot open Cobalt's own addresses.
        const thumbnail = thumb && !this.locate(thumb).relay ? thumb : undefined;
        return [{ ...this.locate(url), type: type === 'photo' ? 'image' : 'video', thumbnail }];
      });
      const main = items.find(({ type }) => type === 'video') ?? items[0];
      if (main) return { ...main, filename: fallbackName(main.type), items };
    }

    throw new DownloaderError(
      ErrorCode.DOWNLOAD_FAILED,
      `Cobalt has no ${audioOnly ? 'audio' : 'media'} in its "${response.status}" response`
    );
  }

  /** Cobalt's tunnels are for this API only, at the address it already uses for Cobalt. */
  private locate(url: string): Pick<MediaItem, 'url' | 'relay'> {
    const { pathname, search, searchParams } = new URL(url);
    if (pathname !== '/tunnel' || !searchParams.has('sig')) return { url };
    return { url: `${new URL(this.baseUrl).origin}${pathname}${search}`, relay: {} };
  }

  /**
   * When a platform blocks Cobalt, or it cannot convert the audio (always, with TikTok on
   * 11.7), the tunnel still answers 200, but with nothing, or next to nothing, in it.
   */
  private async assertTunnelHasData(tunnelUrl: string, signal?: AbortSignal): Promise<void> {
    let empty: boolean;
    try {
      const response = await fetch(tunnelUrl, { signal: withTimeout(8000, signal) });
      let size = 0;
      if (response.ok && response.body) {
        // Leaving the loop cancels the rest of the download.
        for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
          size += chunk.length;
          if (size >= SMALLEST_FILE) break;
        }
      }
      // 429 is Cobalt's limit on this server, not a problem with the file.
      empty = response.status !== 429 && size < SMALLEST_FILE;
    } catch {
      signal?.throwIfAborted();
      return; // Slow is not the same as empty.
    }
    if (empty) throw new DownloaderError(ErrorCode.DOWNLOAD_FAILED, 'The Cobalt tunnel is empty');
  }
}

function withTimeout(ms: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function mediaTypeOf(filename: string): MediaType {
  const extension = extname(filename).toLowerCase();
  if (/^\.(jpe?g|png|webp|gif|heic|avif)$/.test(extension)) return 'image';
  if (/^\.(mp3|m4a|ogg|opus|wav)$/.test(extension)) return 'audio';
  return 'video';
}
