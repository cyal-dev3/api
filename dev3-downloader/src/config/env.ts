import { z } from 'zod';
import { config } from 'dotenv';

config();

const envSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOST: z.string().default('0.0.0.0'),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  API_KEY: z.union([z.literal(''), z.string().min(16)]).optional(),
  PUBLIC_URL: z
    .union([z.literal(''), z.string().url().regex(/^https?:\/\//i)])
    .optional()
    .transform((url) => url?.replace(/\/+$/, '')),
  LINK_LIFESPAN: z.coerce.number().int().min(10).default(600),
  MAX_TRANSFERS: z.coerce.number().int().min(1).default(20),
  COBALT_URL: z
    .string()
    .url()
    .regex(/^https?:\/\//i, 'must start with http:// or https://')
    .default('http://cobalt:9000')
    .transform((url) => url.replace(/\/+$/, '')),
  COBALT_API_KEY: z.string().optional(),
  YTDLP_PATH: z.string().min(1).default('yt-dlp'),
  YTDLP_CONCURRENCY: z.coerce.number().int().min(1).default(4),
  YTDLP_QUEUE: z.coerce.number().int().min(0).default(50),
  COOKIES_PATH: z.string().default('cookies/cookies.txt'),
  REDIS_URL: z.string().default('redis://redis:6379'),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error('❌ Invalid environment variables:');
  console.error(parsed.error.format());
  process.exit(1);
}

export const env = parsed.data;

export type Env = z.infer<typeof envSchema>;
