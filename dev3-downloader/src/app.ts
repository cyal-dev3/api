import { env } from './config/env.js';
import { Orchestrator } from './core/orchestrator.js';
import { buildServer } from './server.js';
import { logger } from './utils/logger.js';

const orchestrator = new Orchestrator();
const app = buildServer(orchestrator);

let stopping = false;

async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  logger.info({ signal }, 'Shutting down gracefully');

  try {
    await app.close();
    logger.info('Server closed');
    process.exit(0);
  } catch (err) {
    logger.error({ err }, 'Error during shutdown');
    process.exit(1);
  }
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

try {
  await app.listen({ port: env.PORT, host: env.HOST });
  logger.info(
    {
      port: env.PORT,
      host: env.HOST,
      environment: env.NODE_ENV,
      engines: await orchestrator.getEngineStatus(),
    },
    'Server started'
  );
} catch (err) {
  logger.fatal({ err }, 'Failed to start server');
  process.exit(1);
}
