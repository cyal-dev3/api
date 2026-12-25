import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ErrorCode } from '../src/core/errors.js';
import { detectPlatform, resolveRedirects } from '../src/core/url.js';

test('detectPlatform matches whole domains, not fragments', () => {
  for (const [url, platform] of [
    ['https://www.youtube.com/watch?v=1', 'youtube'],
    ['https://youtu.be/1', 'youtube'],
    ['https://vm.tiktok.com/abc', 'tiktok'],
    ['https://X.com/a/status/1', 'twitter'],
    ['https://www.netflix.com/x', 'unknown'],
    ['https://evil-youtube.com/x', 'unknown'],
    ['https://youtube.com.evil.com/x', 'unknown'],
    ['https://youtube.com@evil.com/x', 'unknown'],
  ] as const) {
    assert.equal(detectPlatform(url), platform, url);
  }
});

test('resolveRedirects follows known short links and contacts no other host', async (t) => {
  const redirects: Record<string, string> = {
    'https://t.co/a': 'https://www.instagram.com/share/b',
    'https://www.instagram.com/share/b': '/reel/c/',
    'https://t.co/internal': 'http://169.254.169.254/latest/',
    'https://t.co/file': 'file:///etc/passwd',
    'https://t.co/loop': 'https://t.co/loop',
  };
  const { mock } = t.mock.method(globalThis, 'fetch', async (url: string) => {
    const location = redirects[url];
    assert.ok(location, `unexpected request to ${url}`);
    return new Response(null, { status: 302, headers: { location } });
  });

  assert.equal(await resolveRedirects('https://t.co/a'), 'https://www.instagram.com/reel/c/');
  assert.equal(await resolveRedirects('https://t.co/internal'), 'http://169.254.169.254/latest/');
  await assert.rejects(resolveRedirects('https://t.co/file'), { code: ErrorCode.INVALID_URL });

  mock.resetCalls();
  await resolveRedirects('https://t.co/loop');
  assert.equal(mock.callCount(), 3);

  mock.resetCalls();
  await resolveRedirects('https://www.instagram.com/p/1/');
  assert.equal(mock.callCount(), 0);
});
