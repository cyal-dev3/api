import { execa } from 'execa';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  DownloadEngine,
  DownloadRequest,
  DownloadResult,
  Platform,
  RelayOptions,
} from '../types/index.js';
import { env } from '../config/env.js';
import { Availability } from '../core/availability.js';
import { startEgressProxy } from '../core/egress.js';
import { DownloaderError, ErrorCode } from '../core/errors.js';
import { Limiter } from '../core/limiter.js';
import { detectPlatform, resolveRedirects } from '../core/url.js';
import { createChildLogger } from '../utils/logger.js';

const logger = createChildLogger('ytdlp-engine');

const TIMEOUT_MS = 60_000;

/** First release with --js-runtimes; older ones reject the unknown option. */
const JS_RUNTIMES_VERSION = '2025.11.12';

interface YtDlpOutput {
  /** "url" and "url_transparent" are entries of a list, with the link of a page, not of a file. */
  _type?: string;
  id: string;
  title?: string;
  url?: string;
  ext?: string;
  protocol?: string;
  vcodec?: string | null;
  duration?: number;
  thumbnail?: string;
  filesize?: number;
  cookies?: string;
  http_headers?: Record<string, string>;
  /** Video and audio, when the platform keeps them apart. */
  requested_formats?: Array<{ url: string }>;
}

/**
 * This is a security limit: many of yt-dlp's 1700 extractors fetch an address taken from the
 * link, which would let callers reach the private network. It also halves yt-dlp's start-up.
 */
const EXTRACTORS = 'youtube.*,instagram.*,tiktok.*,vm.tiktok,twitter.*,-twitter:shortener';

// Where the platforms keep their files. The API fetches some of them itself, and must not do it
// with an address that the author of a post could have chosen.
const MEDIA_HOSTS =
  /(^|\.)(googlevideo\.com|tiktok\.com|tiktokcdn(-\w+)?\.com|tiktokv\.\w+|cdninstagram\.com|fbcdn\.net|twimg\.com)$/;

// Not "^=http": that includes the segments of a live stream, whose address is not a file.
const FILE = "[protocol~='^https?$']";
const SINGLE_FILE = `b${FILE}`;
const SEPARATE_TRACKS = `bv[vcodec^=avc1]${FILE}+ba[ext=m4a]${FILE}`;
const AUDIO = `ba[ext=m4a]${FILE}/ba${FILE}/b${FILE}`;

// The first match wins. Rate limits go first because yt-dlp words them as login problems.
const ERROR_PATTERNS: Array<[RegExp, ErrorCode]> = [
  [/not a bot|rate.?limit|too many requests|http error 429/i, ErrorCode.RATE_LIMITED],
  [
    /private|log ?in(to)?\b|sign in|registered users|members.only|age.restricted|requires authentication|not authorized|restricted video|content is unreachable/i,
    ErrorCode.CONTENT_PRIVATE,
  ],
  [/removed|deleted|terminated|no longer available/i, ErrorCode.CONTENT_DELETED],
  // yt-dlp also words this one as "Video unavailable", but the video exists.
  [/in your country|from your location|geo.?restrict/i, ErrorCode.DOWNLOAD_FAILED],
  [
    /http error 404|not found|does not exist|no video (?!formats)|(video|post|tweet|content) (is )?(unavailable|not available)/i,
    ErrorCode.CONTENT_NOT_FOUND,
  ],
  [/unsupported url|no suitable extractor/i, ErrorCode.INVALID_URL],
  [
    /timed out|failed to resolve|name resolution|connection (reset|refused|aborted)|(http error|tunnel connection failed:) 5\d\d/i,
    ErrorCode.NETWORK_ERROR,
  ],
];

export class YtDlpEngine implements DownloadEngine {
  public readonly name = 'yt-dlp';
  public readonly supportedPlatforms: Platform[] = ['instagram', 'tiktok', 'youtube', 'twitter'];

  private readonly availability = new Availability(() => this.probe(), 300_000, 15_000);
  private readonly limiter = new Limiter(env.YTDLP_CONCURRENCY, env.YTDLP_QUEUE);
  private hasJsRuntimes = true;
  private egressProxy?: Promise<string>;

  constructor(
    private readonly ytdlpPath: string = env.YTDLP_PATH,
    private readonly cookiesPath: string = env.COOKIES_PATH
  ) {}

  isAvailable(): Promise<boolean> {
    return this.availability.get();
  }

  async download(request: DownloadRequest, signal?: AbortSignal): Promise<DownloadResult> {
    const url = await resolveRedirects(request.url, signal);
    if (!this.supportedPlatforms.includes(detectPlatform(url))) {
      throw new DownloaderError(ErrorCode.INVALID_URL, 'The link leads to another site');
    }
    const extract = (options?: { js: boolean }) =>
      this.limiter.run(() => this.extract(url, request, signal, options), signal);

    const isYouTube = detectPlatform(url) === 'youtube';
    const output = await extract().catch((error: unknown) => {
      // Solving YouTube's JavaScript challenge gives more ways in, but takes twice as long.
      const mayHelp =
        error instanceof DownloaderError &&
        [ErrorCode.DOWNLOAD_FAILED, ErrorCode.RATE_LIMITED].includes(error.code);
      if (!isYouTube || !this.hasJsRuntimes || !mayHelp) throw error;
      return extract({ js: true });
    });
    return toResult(output);
  }

  private async probe(): Promise<boolean> {
    const { stdout, failed, timedOut, shortMessage } = await execa(this.ytdlpPath, ['--version'], {
      timeout: 5000,
      reject: false,
    });
    // A slow answer means a busy machine, not a missing binary.
    if (timedOut) return true;
    if (failed) {
      logger.warn({ detail: shortMessage }, 'yt-dlp not available');
      return false;
    }
    this.hasJsRuntimes = stdout.trim() >= JS_RUNTIMES_VERSION;
    logger.info({ version: stdout.trim() }, 'yt-dlp available');
    return true;
  }

  private async extract(
    url: string,
    request: DownloadRequest,
    signal?: AbortSignal,
    { js } = { js: false }
  ): Promise<YtDlpOutput & { url: string }> {
    const cookies = await this.copyCookies();
    try {
      this.egressProxy ??= startEgressProxy();
      const args = this.buildArgs(url, request, cookies?.file, js);
      args.unshift('--proxy', await this.egressProxy);
      const result = await execa(this.ytdlpPath, args, {
        timeout: TIMEOUT_MS,
        cancelSignal: signal,
        reject: false,
      });

      // Output first: yt-dlp exits with an error after a good extraction for several reasons,
      // --max-downloads (101) being the usual one.
      const output = parseOutput(result.stdout);
      if (output) return output;

      signal?.throwIfAborted();
      if (result.timedOut) {
        throw new DownloaderError(ErrorCode.NETWORK_ERROR, 'yt-dlp timed out');
      }
      if (result.code === 'ENOENT' || result.code === 'EACCES') {
        this.availability.invalidate();
        throw new DownloaderError(ErrorCode.ENGINE_UNAVAILABLE, `yt-dlp: ${result.code}`);
      }
      throw parseError(result.stderr);
    } finally {
      await cookies?.remove();
    }
  }

  /**
   * yt-dlp rewrites its cookies file on exit: it crashes if the file is read-only, and
   * parallel runs sharing it lose cookies. Each run gets its own copy.
   */
  private async copyCookies() {
    let content: Buffer;
    try {
      content = await readFile(this.cookiesPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        logger.warn({ err: error }, 'Cookies file ignored');
      }
      return undefined;
    }
    const dir = await mkdtemp(join(tmpdir(), 'ytdlp-'));
    const file = join(dir, 'cookies.txt');
    await writeFile(file, content, { mode: 0o600 });
    return { file, remove: () => rm(dir, { recursive: true, force: true }) };
  }

  private buildArgs(
    url: string,
    request: DownloadRequest,
    cookiesFile: string | undefined,
    js: boolean
  ): string[] {
    const args = [
      '--ignore-config',
      '--dump-json',
      '--no-warnings',
      '--no-playlist',
      // Only one item is used: stop at the first of the list that works.
      '--ignore-errors',
      ...['--playlist-items', '1:5'],
      ...['--max-downloads', '1'],
      ...['--socket-timeout', '15'],
      ...['--ies', EXTRACTORS],
    ];

    // With a session, lists are not followed: they include the private ones of its account
    // (history, watch later, likes), which any client could then read item by item.
    if (cookiesFile) args.push('--cookies', cookiesFile, '--flat-playlist');

    // YouTube's single file is 360p at most. Elsewhere, as a last resort, whatever there is, such
    // as a playlist; YouTube's only work from here.
    const isYouTube = detectPlatform(url) === 'youtube';
    const formats = isYouTube
      ? [SEPARATE_TRACKS, SINGLE_FILE]
      : [SINGLE_FILE, SEPARATE_TRACKS, 'b'];

    // "res" is the smaller side, so it also works for vertical video, and it only sorts, so
    // there is always a match.
    if (request.audioOnly) {
      args.push('-f', isYouTube ? AUDIO : `${AUDIO}/ba`, '-S', 'res:360');
    } else {
      args.push('-f', formats.join('/'));
      if (request.quality === 'medium') args.push('-S', 'res:720');
      if (request.quality === 'low') args.push('-S', 'res:480');
    }

    // With a session, YouTube gives nothing without solving its challenge.
    if (this.hasJsRuntimes && (js || cookiesFile)) {
      args.push('--js-runtimes', `node:${process.execPath}`);
    }

    return [...args, '--', url];
  }
}

function parseOutput(stdout: string): (YtDlpOutput & { url: string }) | undefined {
  let isList = false;
  for (const line of stdout.split('\n')) {
    if (!line.startsWith('{')) continue;
    try {
      const output = JSON.parse(line) as YtDlpOutput;
      const url = output.url ?? output.requested_formats?.[0]?.url;
      if (output._type?.startsWith('url')) isList = true;
      else if (url) return { ...output, url };
    } catch {
      // A run that was cut short can leave half a line.
    }
  }
  if (isList) {
    throw new DownloaderError(ErrorCode.INVALID_URL, 'Lists are not followed with a session');
  }
  return undefined;
}

function parseError(stderr: string): DownloaderError {
  // Warnings can quote lines of the cookies file.
  const lines = stderr.split('\n').filter((line) => line.trim() && !line.startsWith('WARNING:'));
  const detail = lines.slice(-3).join('\n').slice(0, 500);

  // IDs and links can contain any word, "404" included.
  const text = (lines.findLast((line) => line.startsWith('ERROR:')) ?? '')
    .replace(/\[[^\]]+\] [^\s:]+:/, '')
    .replace(/https?:\/\/\S+/g, '');
  const code =
    ERROR_PATTERNS.find(([pattern]) => pattern.test(text))?.[1] ?? ErrorCode.DOWNLOAD_FAILED;

  return new DownloaderError(code, detail || 'yt-dlp returned no media');
}

function toResult(output: YtDlpOutput & { url: string }): DownloadResult {
  const isPlaylist = output.protocol?.startsWith('m3u8');
  const audioUrl = output.requested_formats?.[1]?.url;
  const cookie = tiktokCookie(output);
  // Not the site of the link: a post on X can lead to a video on YouTube.
  const isYouTube = new URL(output.url).hostname.endsWith('.googlevideo.com');

  let relay: RelayOptions | undefined;
  // YouTube only gives its files to the address that asked for them.
  if (!isPlaylist && (isYouTube || audioUrl || cookie)) {
    for (const url of [output.url, audioUrl ?? output.url]) {
      const { protocol, hostname } = new URL(url);
      if (protocol !== 'https:' || !MEDIA_HOSTS.test(hostname)) {
        throw new DownloaderError(ErrorCode.DOWNLOAD_FAILED, `Unexpected host: ${hostname}`);
      }
    }
    relay = { headers: requestHeaders(output, cookie), audioUrl, chunked: isYouTube };
  }

  const extension = isPlaylist ? 'm3u8' : audioUrl ? 'mp4' : (output.ext ?? 'mp4');
  return {
    url: output.url,
    type: output.vcodec === 'none' ? 'audio' : 'video',
    filename: `${sanitizeFilename(output.title || output.id)}.${extension}`,
    size: output.filesize ?? undefined,
    duration: output.duration ?? undefined,
    thumbnail: output.thumbnail ?? undefined,
    relay,
  };
}

/**
 * TikTok ties its URLs to a cookie it hands out with the page. No other cookie is used: the
 * rest may belong to the session in COOKIES_PATH.
 */
function tiktokCookie({ cookies }: YtDlpOutput): string | undefined {
  const token = cookies?.match(/(?:^|; )tt_chain_token="?([^";]+)/)?.[1];
  return token && `tt_chain_token=${token}`;
}

function requestHeaders({ http_headers }: YtDlpOutput, cookie?: string): Record<string, string> {
  return {
    ...(http_headers?.['User-Agent'] && { 'User-Agent': http_headers['User-Agent'] }),
    ...(http_headers?.Referer && { Referer: http_headers.Referer }),
    ...(cookie && { Cookie: cookie }),
  };
}

function sanitizeFilename(name: string): string {
  const clean = name.replace(/[<>:"/\\|?*\p{Cc}]/gu, '_').replace(/\s+/g, '_');
  // By code point, so that an emoji is not cut in half.
  return [...clean].slice(0, 100).join('');
}
