import type { FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { Orchestrator } from '../core/orchestrator.js';
import { createChildLogger } from '../utils/logger.js';
import { DownloaderError, ErrorCode } from '../core/errors.js';

const logger = createChildLogger('download-controller');

const downloadBodySchema = z.object({
  url: z.string().url('Invalid URL format'),
  quality: z.enum(['best', 'medium', 'low']).optional().default('best'),
  audioOnly: z.boolean().optional().default(false),
});

type DownloadBody = z.infer<typeof downloadBodySchema>;

const orchestrator = new Orchestrator();

export async function downloadHandler(
  request: FastifyRequest<{ Body: DownloadBody }>,
  reply: FastifyReply
) {
  const requestId = request.id;
  const startTime = Date.now();

  logger.info({ requestId, body: request.body }, 'Download request received');

  const validation = downloadBodySchema.safeParse(request.body);

  if (!validation.success) {
    logger.warn({ requestId, errors: validation.error.errors }, 'Validation failed');

    return reply.status(400).send({
      success: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Invalid request body',
        details: validation.error.errors,
      },
    });
  }

  const { url, quality, audioOnly } = validation.data;

  try {
    const result = await orchestrator.download({ url, quality, audioOnly });

    const durationMs = Date.now() - startTime;
    logger.info(
      {
        requestId,
        success: result.success,
        engine: result.engine,
        durationMs,
      },
      'Download request completed'
    );

    if (!result.success) {
      const lastAttempt = result.attempts[result.attempts.length - 1];
      const statusCode = determineStatusCode(lastAttempt?.error);

      return reply.status(statusCode).send({
        success: false,
        error: {
          code: 'DOWNLOAD_FAILED',
          message: lastAttempt?.error ?? 'All download engines failed',
          attempts: result.attempts.map((a) => ({
            engine: a.engine,
            success: a.success,
            error: a.error,
            durationMs: a.durationMs,
          })),
        },
        meta: {
          requestId,
          durationMs,
        },
      });
    }

    return reply.status(200).send({
      success: true,
      data: {
        url: result.data!.url,
        type: result.data!.type,
        filename: result.data!.filename,
        size: result.data!.size,
        duration: result.data!.duration,
        thumbnail: result.data!.thumbnail,
      },
      meta: {
        engine: result.engine,
        requestId,
        durationMs,
      },
    });
  } catch (error) {
    const durationMs = Date.now() - startTime;

    if (error instanceof DownloaderError) {
      logger.error(
        {
          requestId,
          code: error.code,
          message: error.message,
          engine: error.engine,
          durationMs,
        },
        'Download error'
      );

      const statusCode = mapErrorCodeToStatus(error.code);

      return reply.status(statusCode).send({
        success: false,
        error: {
          code: error.code,
          message: error.message,
          retryable: error.retryable,
        },
        meta: {
          requestId,
          durationMs,
        },
      });
    }

    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    logger.error({ requestId, error: errorMessage, durationMs }, 'Unexpected error');

    return reply.status(500).send({
      success: false,
      error: {
        code: 'INTERNAL_ERROR',
        message: 'An unexpected error occurred',
      },
      meta: {
        requestId,
        durationMs,
      },
    });
  }
}

export async function healthHandler(_request: FastifyRequest, reply: FastifyReply) {
  const engines = await orchestrator.getEngineStatus();

  return reply.status(200).send({
    status: 'ok',
    timestamp: new Date().toISOString(),
    engines,
  });
}

function determineStatusCode(errorMessage?: string): number {
  if (!errorMessage) return 500;

  const lowerError = errorMessage.toLowerCase();

  if (lowerError.includes('private') || lowerError.includes('login')) {
    return 403;
  }
  if (lowerError.includes('not found') || lowerError.includes('deleted')) {
    return 404;
  }
  if (lowerError.includes('rate limit')) {
    return 429;
  }

  return 500;
}

function mapErrorCodeToStatus(code: ErrorCode): number {
  const statusMap: Record<ErrorCode, number> = {
    [ErrorCode.NETWORK_ERROR]: 502,
    [ErrorCode.CONTENT_PRIVATE]: 403,
    [ErrorCode.CONTENT_DELETED]: 410,
    [ErrorCode.CONTENT_NOT_FOUND]: 404,
    [ErrorCode.INVALID_URL]: 400,
    [ErrorCode.RATE_LIMITED]: 429,
    [ErrorCode.ENGINE_UNAVAILABLE]: 503,
    [ErrorCode.PARSE_ERROR]: 500,
    [ErrorCode.DOWNLOAD_FAILED]: 500,
    [ErrorCode.UNKNOWN_ERROR]: 500,
  };

  return statusMap[code] ?? 500;
}
