import type { Platform } from '../types/index.js';
import { DownloaderError, ErrorCode } from './errors.js';

const PLATFORM_HOSTS: Record<Exclude<Platform, 'other'>, string[]> = {
  instagram: ['instagram.com', 'instagr.am'],
  tiktok: ['tiktok.com'],
  youtube: ['youtube.com', 'youtu.be', 'youtube-nocookie.com'],
  twitter: ['twitter.com', 'x.com', 't.co'],
};

const REDIRECT_HOSTS = ['instagr.am', 't.co', 'm.tiktok.com', 'lite.tiktok.com'];
const MAX_REDIRECTS = 3;

const matchesHost = (host: string, domain: string) =>
  host === domain || host.endsWith(`.${domain}`);

export function detectPlatform(url: string): Platform {
  const host = new URL(url).hostname;
  for (const [platform, domains] of Object.entries(PLATFORM_HOSTS)) {
    if (domains.some((domain) => matchesHost(host, domain))) return platform as Platform;
  }
  return 'other';
}

function isRedirectOnly(url: string): boolean {
  const { hostname, pathname } = new URL(url);
  return (
    REDIRECT_HOSTS.some((domain) => matchesHost(hostname, domain)) ||
    (matchesHost(hostname, 'instagram.com') && pathname.startsWith('/share/'))
  );
}

/**
 * Follows the links that are nothing but a redirect, which yt-dlp only does with its generic
 * extractor. Only their known hosts are contacted: where they lead is not, just returned.
 */
export async function resolveRedirects(url: string, signal?: AbortSignal): Promise<string> {
  let current = url;
  for (let hop = 0; hop < MAX_REDIRECTS && isRedirectOnly(current); hop++) {
    const timeout = AbortSignal.timeout(5000);
    let location: string | null;
    try {
      const response = await fetch(current, {
        redirect: 'manual',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      location = response.headers.get('location');
      await response.body?.cancel();
    } catch (error) {
      signal?.throwIfAborted();
      throw new DownloaderError(ErrorCode.NETWORK_ERROR, 'Could not resolve the short link', {
        cause: error,
      });
    }
    if (!location) break;

    current = URL.parse(location, current)?.href ?? '';
    if (!/^https?:/.test(current)) {
      throw new DownloaderError(ErrorCode.INVALID_URL, 'The short link does not lead to a page');
    }
  }
  return current;
}
