import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { Readable, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { MediaType, RelayOptions } from '../types/index.js';
import { DownloaderError, ErrorCode } from './errors.js';

/** Same as yt-dlp: YouTube slows down whoever asks for more than this at once. */
const CHUNK_SIZE = 10 * 1024 * 1024;

const MIME: Record<MediaType, string> = {
  video: 'video/mp4',
  audio: 'audio/mpeg',
  image: 'image/jpeg',
};

export interface RelayFile {
  url: string;
  type: MediaType;
  relay: RelayOptions;
}

export interface RelayResponse {
  status: number;
  headers: Record<string, string>;
  body: Readable;
}

/** Opens a file to be sent to a client. Nothing is stored: it is read as the client takes it. */
export async function openRelay(
  file: RelayFile,
  range: string | undefined,
  signal: AbortSignal
): Promise<RelayResponse> {
  const { url, type, relay } = file;
  if (relay.audioUrl) {
    const [video, audio] = await Promise.all([
      openChunks(url, relay.headers, undefined, signal),
      openChunks(relay.audioUrl, relay.headers, undefined, signal),
    ]);
    return {
      status: 200,
      headers: { 'content-type': MIME.video },
      body: Readable.from(merge(video.body, audio.body, signal)),
    };
  }

  let response: RelayResponse;
  try {
    const open = relay.chunked ? openChunks : openWhole;
    response = await open(url, relay.headers, range, signal);
  } catch (error) {
    // Asked to go on from the end: it is how downloaders find out that they have it all.
    const answer = error instanceof DownloaderError && error.cause;
    if (!range || !(answer instanceof Response) || answer.status !== 416) throw error;
    const total = answer.headers.get('content-range');
    return {
      status: 416,
      headers: total ? { 'content-range': total } : {},
      body: Readable.from([]),
    };
  }
  // What comes from outside is only ever announced as media, never as a page.
  if (!/^(video|audio|image)\//.test(response.headers['content-type'] ?? '')) {
    response.headers['content-type'] = MIME[type];
  }
  return response;
}

async function openWhole(
  url: string,
  headers: Record<string, string> | undefined,
  range: string | undefined,
  signal: AbortSignal
): Promise<RelayResponse> {
  const { simple, from, to } = parseRange(range);
  const response = await request(url, { ...headers, ...(simple && { Range: simple }) }, signal);
  const kept: Record<string, string> = {};
  for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
    const value = response.headers.get(name);
    if (value) kept[name] = value;
  }
  // The length of a compressed answer is not that of what `fetch` gives.
  if (response.headers.has('content-encoding')) delete kept['content-length'];

  // Cobalt drops this header, and browsers do not play a partial answer without it.
  const length = Number(kept['content-length']);
  if (response.status === 206 && !kept['content-range'] && length) {
    const end = Number(from) + length;
    kept['content-range'] = `bytes ${from}-${end - 1}/${to ? '*' : end}`;
  }
  return {
    status: response.status,
    headers: kept,
    body: response.body ? Readable.fromWeb(response.body) : Readable.from([]),
  };
}

async function openChunks(
  url: string,
  headers: Record<string, string> | undefined,
  range: string | undefined,
  signal: AbortSignal
): Promise<RelayResponse> {
  const { from, to } = parseRange(range);
  const start = Number(from ?? 0);
  const lastWanted = to ? Number(to) : Infinity;

  const get = (position: number) =>
    request(
      url,
      { ...headers, Range: `bytes=${position}-${Math.min(position + CHUNK_SIZE - 1, lastWanted)}` },
      signal
    );

  let response = await get(start);
  const total = Number(/\/(\d+)$/.exec(response.headers.get('content-range') ?? '')?.[1]);
  if (response.status !== 206 || !total) {
    await response.body?.cancel();
    throw new DownloaderError(ErrorCode.NETWORK_ERROR, 'The host ignored the requested range');
  }
  const last = Math.min(lastWanted, total - 1);

  async function* read(): AsyncGenerator<Uint8Array> {
    let position = start;
    for (;;) {
      const before = position;
      if (response.body) {
        for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
          position += chunk.length;
          if (position > last + 1) throw new Error('The host sent too much');
          yield chunk;
        }
      }
      if (position > last) return;
      if (position === before) throw new Error('The host sent an empty chunk');
      response = await get(position);
      if (response.status !== 206) throw new Error('The host ignored the requested range');
    }
  }

  return {
    status: from ? 206 : 200,
    headers: {
      'content-type': response.headers.get('content-type') ?? '',
      'content-length': String(last - start + 1),
      'accept-ranges': 'bytes',
      ...(from && { 'content-range': `bytes ${start}-${last}/${total}` }),
    },
    body: Readable.from(read()),
  };
}

/** Other forms of Range are rare, and answering them with the whole file is allowed. */
function parseRange(range = '') {
  const [simple, from, to] = /^bytes=(\d+)-(\d*)$/.exec(range) ?? [];
  return { simple, from, to };
}

/** Joins both tracks without converting them. */
async function* merge(
  video: Readable,
  audio: Readable,
  signal: AbortSignal
): AsyncGenerator<Buffer> {
  const ffmpeg = spawn(
    'ffmpeg',
    [
      ...['-v', 'error', '-i', 'pipe:3', '-i', 'pipe:4', '-map', '0:v:0', '-map', '1:a:0'],
      ...['-c', 'copy', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1'],
    ],
    { stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'], signal, killSignal: 'SIGKILL' }
  );
  // First of all: if it cannot even start, the rest of its properties are missing.
  ffmpeg.on('error', () => {});
  const [, output, errors, videoInput, audioInput] = ffmpeg.stdio as [
    null,
    Readable,
    Readable,
    Writable,
    Writable,
  ];
  // If ffmpeg dies, its inputs may still fail after `pipeline` has reported the first error.
  for (const input of [videoInput, audioInput]) input.on('error', () => {});

  let detail = '';
  errors.on('data', (chunk: Buffer) => (detail = (detail + String(chunk)).slice(-500)));

  const done = Promise.all([
    once(ffmpeg, 'close').then(([code]) => {
      if (code !== 0) throw new Error(`ffmpeg ended with ${code}: ${detail}`);
    }),
    pipeline(video, videoInput),
    pipeline(audio, audioInput),
  ]);
  done.catch(() => ffmpeg.kill('SIGKILL'));

  try {
    yield* output as AsyncIterable<Buffer>;
    // A failure has to break the transfer: a short file would look like a good one.
    await done;
  } finally {
    ffmpeg.kill('SIGKILL');
  }
}

async function request(
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal
): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { ...headers, 'Accept-Encoding': 'identity' },
      signal,
    });
  } catch (cause) {
    signal.throwIfAborted();
    throw new DownloaderError(ErrorCode.NETWORK_ERROR, `Relay failed: ${String(cause)}`, { cause });
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new DownloaderError(ErrorCode.NETWORK_ERROR, `The host answered ${response.status}`, {
      cause: response,
    });
  }
  return response;
}
