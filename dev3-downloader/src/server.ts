import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import Fastify, { type FastifyError, type FastifyReply, type FastifyRequest } from 'fastify';
import { env } from './config/env.js';
import { createDownloadHandler, createHealthHandler } from './controllers/download.controller.js';
import { createFileHandler } from './controllers/file.controller.js';
import { Limiter } from './core/limiter.js';
import { Links } from './core/links.js';
import { Orchestrator } from './core/orchestrator.js';
import { logger } from './utils/logger.js';

export function buildServer(orchestrator = new Orchestrator(), apiKey = env.API_KEY) {
  const app = Fastify({
    logger: false,
    bodyLimit: 16 * 1024,
    // To receive the request, not to answer it. Fastify's default is to wait forever, and Node
    // ignores requestTimeout unless headersTimeout (60 s by default) is shorter.
    requestTimeout: 30_000,
    http: { headersTimeout: 10_000 },
    genReqId: (request) => {
      const id = request.headers['x-request-id'];
      return typeof id === 'string' && /^[\w-]{1,64}$/.test(id) ? id : `req_${randomUUID()}`;
    },
  });

  const links = new Links(env.LINK_LIFESPAN * 1000);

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

  app.post(
    '/v1/download',
    { onRequest: apiKey ? requireApiKey(apiKey) : [] },
    createDownloadHandler(orchestrator, links)
  );

  // No key: whoever has the link may open it, in a browser too.
  app.route({
    method: ['GET', 'HEAD'],
    // The name is for whoever saves the file. Fastify limits the length of named parameters.
    url: '/v1/file/:id/*',
    handler: createFileHandler(links, new Limiter(env.MAX_TRANSFERS, 0)),
  });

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

function requireApiKey(apiKey: string) {
  // Hashed, so that the comparison takes the same time whatever the length and content.
  const digest = (text: string) => createHash('sha256').update(text).digest();
  const expected = digest(apiKey);

  return async (request: FastifyRequest, reply: FastifyReply) => {
    const given = /^Bearer (.+)$/i.exec(request.headers.authorization ?? '')?.[1] ?? '';
    if (timingSafeEqual(digest(given), expected)) return;
    return reply
      .status(401)
      .header('WWW-Authenticate', 'Bearer')
      .send({
        success: false,
        error: { code: 'UNAUTHORIZED', message: 'Missing or wrong API key' },
        meta: { requestId: request.id },
      });
  };
}
