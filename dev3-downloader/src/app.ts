import { setDefaultResultOrder } from 'node:dns';
import { env } from './config/env.js';
import { Orchestrator } from './core/orchestrator.js';
import { buildServer } from './server.js';
import { logger } from './utils/logger.js';

// YouTube only gives a file to the address that asked for it. With both IPv4 and IPv6, asking
// and downloading could go out through different ones.
setDefaultResultOrder('ipv4first');

const orchestrator = new Orchestrator();
const app = buildServer(orchestrator);

if (!env.API_KEY && env.NODE_ENV === 'production') {
  logger.warn('API_KEY is not set: anyone who can reach this port can use the API');
}

let stopping = false;

async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  logger.info({ signal }, 'Shutting down gracefully');
  // Files being sent get this long to finish. Docker kills the process after 10 seconds.
  setTimeout(() => process.exit(0), 8000).unref();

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
