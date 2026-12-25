import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { env } from '../config/env.js';
import type { Links } from '../core/links.js';
import type { EngineAttempt, Orchestrator } from '../core/orchestrator.js';
import { DownloaderError, ERROR_INFO } from '../core/errors.js';
import { detectPlatform } from '../core/url.js';
import type { DownloadResult, MediaItem } from '../types/index.js';
import { createChildLogger } from '../utils/logger.js';

const logger = createChildLogger('download-controller');

const DEFAULT_RETRY_AFTER = 10;

const downloadBodySchema = z.object({
  url: z
    .string()
    .trim()
    .url('Invalid URL format')
    .regex(/^https?:\/\//i, 'Only http and https URLs are supported')
    // Normalised, and without the fragment: yt-dlp reads internal options from it.
    .transform((url) => {
      const { origin, pathname, search } = new URL(url);
      return `${origin}${pathname}${search}`;
    }),
  quality: z.enum(['best', 'medium', 'low']).optional().default('best'),
  audioOnly: z.boolean().optional().default(false),
});

export function createDownloadHandler(orchestrator: Orchestrator, links: Links) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const requestId = request.id;
    const startTime = Date.now();

    const validation = downloadBodySchema.safeParse(request.body);

    if (!validation.success) {
      return reply.status(400).send({
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Invalid request body',
          details: validation.error.issues,
        },
        meta: { requestId },
      });
    }

    const { url, quality, audioOnly } = validation.data;
    const context = {
      requestId,
      platform: detectPlatform(url),
      host: new URL(url).hostname,
      quality,
      audioOnly,
    };

    // Not request.signal: on a POST it fires as soon as the body has been read.
    const client = new AbortController();
    reply.raw.once('close', () => {
      if (!reply.raw.writableEnded) client.abort();
    });

    let error: DownloaderError;
    let attempts: EngineAttempt[] = [];
    try {
      const result = await orchestrator.download({ url, quality, audioOnly }, client.signal);

      if (result.success) {
        const durationMs = Date.now() - startTime;
        logger.info({ ...context, engine: result.engine, durationMs }, 'Download resolved');
        return reply.send({
          success: true,
          data: toPublic(result.data, links, env.PUBLIC_URL || `${request.protocol}://${request.host}`),
          meta: { engine: result.engine, requestId, durationMs },
        });
      }
      ({ error, attempts } = result);
    } catch (cause) {
      if (client.signal.aborted) {
        logger.info({ ...context, durationMs: Date.now() - startTime }, 'Client disconnected');
        return reply.send();
      }
      if (!(cause instanceof DownloaderError)) throw cause;
      error = cause;
    }

    const durationMs = Date.now() - startTime;
    logger.warn({ ...context, code: error.code, durationMs }, 'Download failed');

    const { status, message, retryable } = ERROR_INFO[error.code];
    if (status === 429 || status === 503) {
      void reply.header('Retry-After', error.retryAfter ?? DEFAULT_RETRY_AFTER);
    }
    return reply.status(status).send({
      success: false,
      error: { code: error.code, message, retryable, attempts: attempts.map(describeAttempt) },
      meta: { requestId, durationMs },
    });
  };
}

/** Replaces what clients cannot open by themselves with links to this API. */
function toPublic({ items, ...file }: DownloadResult, links: Links, baseUrl: string) {
  const publish = <T extends MediaItem>({ relay, ...item }: T, filename: string) => {
    if (!relay) return item;
    const id = links.add({ url: item.url, type: item.type, relay, filename });
    return { ...item, url: `${baseUrl}/v1/file/${id}/${encodeURIComponent(filename)}` };
  };
  return {
    ...publish(file, file.filename),
    items: items?.map((item, index) => publish(item, `${index + 1}_${file.filename}`)),
  };
}

export function createHealthHandler(orchestrator: Orchestrator) {
  return async () => {
    const engines = await orchestrator.getEngineStatus();
    return {
      status: engines.some(({ available }) => available) ? 'ok' : 'degraded',
      timestamp: new Date().toISOString(),
      engines,
    };
  };
}

function describeAttempt({ engine, error, durationMs }: EngineAttempt) {
  return {
    engine,
    success: !error,
    code: error?.code,
    error: error && ERROR_INFO[error.code].message,
    durationMs,
  };
}
