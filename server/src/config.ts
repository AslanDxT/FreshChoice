import { readFileSync } from 'node:fs';
import { z } from 'zod';

const bool = z
  .enum(['true', 'false', '1', '0'])
  .transform((v) => v === 'true' || v === '1');

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  DATABASE_POOL_MAX: z.coerce.number().int().min(2).max(100).default(10),
  /** Public URL of the app, e.g. https://rooster.example.com. Used for origin checks and email links. */
  PUBLIC_ORIGIN: z.string().url(),
  /** Enables the browser-based first-run setup. Must be at least 24 characters. Remove after setup. */
  SETUP_TOKEN: z.string().min(24).optional(),
  /** Secure cookies. Defaults to true when PUBLIC_ORIGIN is https. */
  COOKIE_SECURE: bool.optional(),
  /** Fastify trustProxy setting. "loopback" suits cloudflared on the same host/network. */
  TRUST_PROXY: z.string().default('loopback,uniquelocal'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  STATIC_DIR: z.string().optional(),
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().int().optional(),
  SMTP_SECURE: bool.optional(),
  SMTP_USER: z.string().optional(),
  SMTP_PASSWORD: z.string().optional(),
  SMTP_FROM: z.string().optional(),
  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(10).default(300),
});

export type AppConfig = z.infer<typeof EnvSchema> & {
  cookieSecure: boolean;
  mailEnabled: boolean;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  // Docker secrets: read DATABASE_URL from a file so it never appears in the environment listing.
  // An empty line in .env (e.g. "SETUP_TOKEN=") means "not set", not an invalid value.
  env = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== ''));
  if (!env.DATABASE_URL && env.DATABASE_URL_FILE) {
    env = { ...env, DATABASE_URL: readFileSync(env.DATABASE_URL_FILE, 'utf8').trim() };
  }
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('\n  ');
    throw new Error(`Invalid environment configuration:\n  ${issues}`);
  }
  const c = parsed.data;
  return {
    ...c,
    cookieSecure: c.COOKIE_SECURE ?? c.PUBLIC_ORIGIN.startsWith('https://'),
    mailEnabled: Boolean(c.SMTP_HOST && c.SMTP_FROM),
  };
}
