#!/usr/bin/env node
// Stands in for yt-dlp. The video ID in the URL picks the behaviour; every run is
// recorded in $FAKE_YTDLP_LOG as a line of JSON.
import { accessSync, appendFileSync, constants, readFileSync } from 'node:fs';

const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log(process.env.FAKE_YTDLP_VERSION ?? '2026.12.12');
  process.exit(0);
}

const url = args.at(-1);
const cookies = args.includes('--cookies') ? args[args.indexOf('--cookies') + 1] : undefined;
if (cookies) accessSync(cookies, constants.W_OK);
appendFileSync(
  process.env.FAKE_YTDLP_LOG,
  JSON.stringify({ args, url, cookies: cookies && readFileSync(cookies, 'utf8'), cookies_path: cookies }) + '\n'
);

const base = { id: 'x', title: 'Title: a/b', url: 'https://cdn.example/v', ext: 'mp4', protocol: 'https' };
const print = (extra) => console.log(JSON.stringify({ ...base, ...extra }));
const fail = (text, code = 1) => {
  console.error(text);
  process.exit(code);
};

const scenario = new URL(url).searchParams.get('v') ?? 'ok';
switch (scenario) {
  case 'ok':
    print();
    process.exit(101); // What --max-downloads does on success.
    break;
  case 'warned':
    print();
    fail('Traceback (most recent call last):\nOSError: [Errno 30] Read-only file system');
    break;
  case 'tiktok':
    print({
      url: 'https://v16.tiktokcdn-us.com/v',
      cookies: 'msToken=SECRET; Domain=.tiktok.com; tt_chain_token="abc=="; Domain=.tiktok.com; Path=/',
      http_headers: { 'User-Agent': 'UA', Referer: 'https://www.tiktok.com/', Accept: '*/*' },
    });
    break;
  case 'split':
    print({
      url: undefined,
      requested_formats: [
        { url: 'https://r1.googlevideo.com/video' },
        { url: 'https://r1.googlevideo.com/audio' },
      ],
    });
    break;
  case 'youtubeaudio':
    print({ url: 'https://r1.googlevideo.com/audio', ext: 'm4a', vcodec: 'none' });
    break;
  case 'elsewhere':
    print({ url: undefined, requested_formats: [{ url: 'https://10.0.0.1/' }, { url: 'x:y' }] });
    break;
  case 'needsjs':
    if (!args.includes('--js-runtimes')) fail('ERROR: [youtube] x: Requested format is not available');
    print();
    break;
  case 'audio':
    print({ ext: 'm4a', vcodec: 'none' });
    break;
  case 'feed':
    print({ _type: 'url', title: 'PRIVATE', url: 'https://www.youtube.com/watch?v=x' });
    break;
  case 'hls':
    print({ protocol: 'm3u8_native' });
    break;
  case 'slow':
    setTimeout(() => print(), 400);
    break;
  case 'hang':
    setTimeout(() => {}, 60_000);
    break;
  case 'silent':
    process.exit(1);
    break;
  default: {
    const texts = {
      private: 'ERROR: [youtube] x: Private video. Sign in if you have been granted access',
      removed: 'ERROR: [youtube] x: Video unavailable. This video has been removed by the uploader',
      login: 'ERROR: [TikTok] x: You do not have permission to view this post. Log into an account',
      blocked:
        'ERROR: [youtube] x: Video unavailable. This video contains content from SME, who has blocked it in your country on copyright grounds',
      unavailable: 'ERROR: [youtube] x: Video unavailable',
      bot: 'ERROR: [youtube] x: Sign in to confirm you’re not a bot. Use --cookies',
      limited: 'ERROR: [instagram] x: rate-limit reached or login required',
      unsupported: 'ERROR: No suitable extractor found for URL https://example.com/private',
      format: 'ERROR: [youtube] x: Requested format is not available. Use --list-formats',
      misleading: 'ERROR: [youtube] private404: The read operation timed out',
      unreachable:
        'ERROR: [youtube] x: Unable to download API page: (caused by ProxyError(Tunnel connection failed: 502 Bad Gateway))',
      leak: 'WARNING: skipping cookie file entry: sessionid SECRET\nERROR: [x] x: odd /app/path',
    };
    fail(texts[scenario]);
  }
}
