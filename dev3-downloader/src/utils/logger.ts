import pino from 'pino';
import { env } from '../config/env.js';

const LEVELS = { development: 'debug', production: 'info', test: 'silent' } as const;

export const logger = pino({
  level: LEVELS[env.NODE_ENV],
  transport:
    env.NODE_ENV === 'development'
      ? {
          target: 'pino-pretty',
          options: {
            colorize: true,
            translateTime: 'SYS:standard',
            ignore: 'pid,hostname',
          },
        }
      : undefined,
  base: {
    service: 'dev3-downloader',
  },
});

export function createChildLogger(name: string) {
  return logger.child({ module: name });
}
