import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyError } from 'fastify';
import { createDownloadHandler, createHealthHandler } from './controllers/download.controller.js';
import { Orchestrator } from './core/orchestrator.js';
import { logger } from './utils/logger.js';

export function buildServer(orchestrator = new Orchestrator()) {
  const app = Fastify({
    logger: false,
    bodyLimit: 16 * 1024,
    genReqId: (request) => {
      const id = request.headers['x-request-id'];
      return typeof id === 'string' && /^[\w-]{1,64}$/.test(id) ? id : `req_${randomUUID()}`;
    },
  });

  app.addHook('onResponse', async (request, reply) => {
    logger.debug(
      {
        method: request.method,
        url: request.url,
        statusCode: reply.statusCode,
        requestId: request.id,
        responseTime: reply.elapsedTime,
      },
      'Request completed'
    );
  });

  // Fastify runs this before it waits for the requests in progress.
  let closing = false;
  app.addHook('preClose', async () => {
    closing = true;
    orchestrator.stop();
  });

  // Otherwise the last connections stay open, and the process alive, for over a minute.
  app.addHook('onSend', async (_request, reply) => {
    if (closing) void reply.header('Connection', 'close');
  });

  app.setErrorHandler<FastifyError>(async (error, request, reply) => {
    const meta = { requestId: request.id };

    // Malformed JSON, body too large, wrong content type...
    if (error.statusCode && error.statusCode < 500) {
      return reply.status(error.statusCode).send({
        success: false,
        error: { code: 'BAD_REQUEST', message: error.message },
        meta,
      });
    }

    logger.error({ err: error, ...meta }, 'Unhandled error');
    return reply.status(500).send({
      success: false,
      error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred' },
      meta,
    });
  });

  app.setNotFoundHandler(async (request, reply) =>
    reply.status(404).send({
      success: false,
      error: { code: 'NOT_FOUND', message: 'Route not found' },
      meta: { requestId: request.id },
    })
  );

  app.get('/health', createHealthHandler(orchestrator));

  app.post('/v1/download', createDownloadHandler(orchestrator));

  app.get('/', async () => ({
    name: 'dev3-downloader',
    version: '1.0.0',
    endpoints: {
      download: 'POST /v1/download',
      health: 'GET /health',
    },
  }));

  return app;
}
