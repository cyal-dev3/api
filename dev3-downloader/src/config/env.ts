import { z } from 'zod';
import { config } from 'dotenv';

config();

const envSchema = z.object({
  PORT: z.coerce.number().default(3000),
  HOST: z.string().default('0.0.0.0'),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  COBALT_URL: z.string().url().default('http://cobalt:9000'),
  YTDLP_PATH: z.string().default('/usr/local/bin/yt-dlp'),
  COOKIES_PATH: z.string().default('/app/cookies/cookies.txt'),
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
