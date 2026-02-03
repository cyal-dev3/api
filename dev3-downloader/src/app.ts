import Fastify from 'fastify';
import { env } from './config/env.js';
import { logger } from './utils/logger.js';
import { downloadHandler, healthHandler } from './controllers/download.controller.js';

const app = Fastify({
  logger: false,
  requestIdHeader: 'x-request-id',
  genReqId: () => `req_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`,
});

app.addHook('onRequest', async (request) => {
  logger.info(
    {
      method: request.method,
      url: request.url,
      requestId: request.id,
    },
    'Incoming request'
  );
});

app.addHook('onResponse', async (request, reply) => {
  logger.info(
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

app.setErrorHandler(async (error, request, reply) => {
  logger.error(
    {
      err: error,
      requestId: request.id,
    },
    'Unhandled error'
  );

  return reply.status(500).send({
    success: false,
    error: {
      code: 'INTERNAL_ERROR',
      message: 'An unexpected error occurred',
    },
    meta: {
      requestId: request.id,
    },
  });
});

app.get('/health', healthHandler);

app.post('/v1/download', downloadHandler);

app.get('/', async () => {
  return {
    name: 'dev3-downloader',
    version: '1.0.0',
    endpoints: {
      download: 'POST /v1/download',
      health: 'GET /health',
    },
  };
});

async function start() {
  try {
    await app.listen({
      port: env.PORT,
      host: env.HOST,
    });

    logger.info(
      {
        port: env.PORT,
        host: env.HOST,
        environment: env.NODE_ENV,
      },
      'Server started'
    );
  } catch (err) {
    logger.fatal({ err }, 'Failed to start server');
    process.exit(1);
  }
}

const shutdown = async (signal: string) => {
  logger.info({ signal }, 'Shutting down gracefully');

  try {
    await app.close();
    logger.info('Server closed');
    process.exit(0);
  } catch (err) {
    logger.error({ err }, 'Error during shutdown');
    process.exit(1);
  }
};

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

start();
