import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { ZodError } from 'zod';
import { registerAuthHooks } from './auth/principal.js';
import type { AppConfig } from './config.js';
import { db } from './db/pool.js';
import { AppError } from './lib/errors.js';
import { createMailer } from './lib/mailer.js';
import { sseRoutes } from './realtime/sse.js';
import { adminRoutes } from './routes/admin.js';
import { authRoutes } from './routes/auth.js';
import { availabilityRoutes } from './routes/availability.js';
import { commsRoutes } from './routes/comms.js';
import { coverRoutes } from './routes/cover.js';
import { employeeRoutes } from './routes/employees.js';
import { scheduleRoutes } from './routes/schedules.js';
import { setupRoutes } from './routes/setup.js';
import type { Services } from './services/context.js';

const PG_ERRORS: Record<string, [number, string, string]> = {
  '23P01': [409, 'OVERLAP', 'This employee already has an overlapping shift.'],
  '23505': [409, 'DUPLICATE', 'This record already exists.'],
  '23503': [409, 'REFERENCE', 'A related record does not exist, or this record is still in use.'],
  '23514': [400, 'OUT_OF_RANGE', 'A value is outside the allowed range.'],
  '40P01': [409, 'RETRY', 'Another change happened at the same moment. Please try again.'],
  '40001': [409, 'RETRY', 'Another change happened at the same moment. Please try again.'],
  '22P02': [400, 'BAD_REQUEST', 'A value has the wrong format.'],
};

export async function buildApp(config: AppConfig): Promise<FastifyInstance> {
  const app = Fastify({
    logger:
      config.NODE_ENV === 'test'
        ? false
        : {
            level: config.LOG_LEVEL,
            // Never log credentials, cookies or tokens.
            redact: { paths: ['req.headers.cookie', 'req.headers.authorization', 'req.headers["x-csrf-token"]', 'res.headers["set-cookie"]'], remove: true },
          },
    trustProxy: config.TRUST_PROXY === 'true' ? true : config.TRUST_PROXY.split(',').map((s) => s.trim()),
    bodyLimit: 512 * 1024,
  });

  const services: Services = { config, mailer: createMailer(config) };

  await app.register(helmet, {
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'blob:'],
        fontSrc: ["'self'", 'data:'],
        connectSrc: ["'self'"],
        manifestSrc: ["'self'"],
        workerSrc: ["'self'"],
        frameAncestors: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        objectSrc: ["'none'"],
        upgradeInsecureRequests: config.cookieSecure ? [] : null,
      },
    },
    crossOriginEmbedderPolicy: false,
    hsts: config.cookieSecure ? { maxAge: 31536000, includeSubDomains: true } : false,
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  });
  app.addHook('onSend', async (req, reply) => {
    reply.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    if (req.url.startsWith('/api/') && !reply.hasHeader('Cache-Control')) reply.header('Cache-Control', 'no-store');
  });
  await app.register(cookie);
  await app.register(rateLimit, {
    global: true,
    max: config.RATE_LIMIT_PER_MINUTE,
    timeWindow: '1 minute',
    allowList: (req) => !req.url.startsWith('/api/'),
    errorResponseBuilder: (_req, ctx) => ({
      statusCode: 429,
      error: { code: 'RATE_LIMITED', message: `Too many requests. Wait ${Math.ceil(ctx.ttl / 1000)} seconds and try again.` },
    }),
  });
  await app.register(multipart, { limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 5 } });

  registerAuthHooks(app, config);

  app.setErrorHandler((err: any, req, reply) => {
    if (err instanceof AppError) {
      return reply.status(err.status).send({ error: { code: err.code, message: err.message, details: err.details } });
    }
    if (err instanceof ZodError) {
      const first = err.issues[0];
      const field = first?.path.join('.');
      return reply.status(400).send({
        error: {
          code: 'VALIDATION',
          message: field ? `${field}: ${first.message}` : first?.message ?? 'Invalid input.',
          details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        },
      });
    }
    if (err?.statusCode === 429 && err?.error) return reply.status(429).send({ error: err.error });
    if (typeof err?.code === 'string' && PG_ERRORS[err.code]) {
      const [status, code, message] = PG_ERRORS[err.code];
      req.log.warn({ pg: err.code, constraint: err.constraint }, 'database constraint');
      return reply.status(status).send({ error: { code, message } });
    }
    if (err?.statusCode && err.statusCode >= 400 && err.statusCode < 500) {
      return reply.status(err.statusCode).send({ error: { code: err.code ?? 'BAD_REQUEST', message: err.message } });
    }
    req.log.error({ err }, 'unhandled error');
    return reply.status(500).send({
      error: { code: 'INTERNAL', message: 'Something went wrong. Try again; if it keeps happening, contact the administrator.', requestId: req.id },
    });
  });

  app.get('/api/health', async (_req, reply) => {
    try {
      await db().query('SELECT 1');
      return { status: 'ok' };
    } catch {
      return reply.status(503).send({ status: 'database_unavailable' });
    }
  });

  await setupRoutes(app, services);
  await authRoutes(app, services);
  await adminRoutes(app, services);
  await employeeRoutes(app, services);
  await availabilityRoutes(app, services);
  await scheduleRoutes(app, services);
  await coverRoutes(app, services);
  await commsRoutes(app, services);
  await sseRoutes(app);

  // Serve the built PWA and fall back to index.html for client-side routes.
  const staticDir = config.STATIC_DIR ? path.resolve(config.STATIC_DIR) : null;
  if (staticDir && existsSync(staticDir)) {
    await app.register(fastifyStatic, {
      root: staticDir,
      wildcard: false,
      setHeaders(res: any, filePath: string) {
        const set = (v: string) => (typeof res.header === 'function' ? res.header('Cache-Control', v) : res.setHeader('Cache-Control', v));
        const base = path.basename(filePath);
        if (filePath.includes(`${path.sep}assets${path.sep}`)) set('public, max-age=31536000, immutable');
        else if (base === 'sw.js' || base === 'index.html' || base.endsWith('.webmanifest') || base.startsWith('workbox-')) set('no-cache');
        else set('public, max-age=3600');
      },
    });
    app.get('/*', (req, reply) => {
      const p = (req.params as any)['*'] as string;
      const file = path.join(staticDir, p);
      if (p && file.startsWith(staticDir) && existsSync(file) && !file.endsWith(path.sep)) return reply.sendFile(p);
      reply.header('Cache-Control', 'no-cache');
      return reply.sendFile('index.html');
    });
  }
  app.setNotFoundHandler((req, reply) => reply.status(404).send({ error: { code: 'NOT_FOUND', message: `No route for ${req.method} ${req.url.split('?')[0]}` } }));

  return app;
}
