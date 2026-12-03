/**
 * Near-real-time sync with Server-Sent Events.
 *
 * Each app instance LISTENs on the PostgreSQL channel and forwards events to connected clients
 * that are allowed to know about them. Events only say *what kind of data changed* (and for
 * which branch); clients then refetch through the normal authorised API. No private data
 * travels through this channel.
 */
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { requireUser } from '../auth/principal.js';
import { EVENT_CHANNEL, type AppEvent } from '../lib/events.js';

interface Client {
  userId: string;
  isAdmin: boolean;
  managed: Set<string>;
  member: Set<string>;
  write: (chunk: string) => void;
}

const clients = new Set<Client>();

function shouldDeliver(c: Client, e: AppEvent): boolean {
  if (e.u?.includes(c.userId)) return true;
  if (e.b) {
    if (c.isAdmin || c.managed.has(e.b)) return true;
    if (e.all && c.member.has(e.b)) return true;
    return false;
  }
  return !e.u; // global events (e.g. settings) go to everyone
}

function deliver(e: AppEvent) {
  const data = `event: change\ndata: ${JSON.stringify({ t: e.t, b: e.b ?? null })}\n\n`;
  for (const c of clients) if (shouldDeliver(c, e)) c.write(data);
}

export async function startEventListener(connectionString: string, log: FastifyInstance['log']): Promise<() => Promise<void>> {
  let client: pg.Client | null = null;
  let stopped = false;
  let retry: NodeJS.Timeout | null = null;

  const connect = async () => {
    if (stopped) return;
    const c = new pg.Client({ connectionString });
    c.on('notification', (msg) => {
      if (msg.channel !== EVENT_CHANNEL || !msg.payload) return;
      try {
        deliver(JSON.parse(msg.payload));
      } catch {
        /* ignore malformed payloads */
      }
    });
    c.on('error', (err) => {
      log.warn({ err: err.message }, 'event listener connection lost; reconnecting');
      c.end().catch(() => {});
      client = null;
      // Tell clients to refetch everything, since events may have been missed.
      for (const cl of clients) cl.write('event: resync\ndata: {}\n\n');
      retry = setTimeout(connect, 3000);
    });
    try {
      await c.connect();
      await c.query(`LISTEN ${EVENT_CHANNEL}`);
      client = c;
    } catch (err) {
      log.warn({ err: (err as Error).message }, 'event listener could not connect; retrying');
      retry = setTimeout(connect, 3000);
    }
  };
  await connect();
  return async () => {
    stopped = true;
    if (retry) clearTimeout(retry);
    await client?.end().catch(() => {});
  };
}

export async function sseRoutes(app: FastifyInstance) {
  app.get('/api/events', async (req, reply) => {
    const p = requireUser(req);
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const client: Client = {
      userId: p.id,
      isAdmin: p.isAdmin,
      managed: new Set(p.managerBranchIds()),
      member: new Set(p.memberships.map((m) => m.branchId)),
      write: (chunk) => {
        if (!reply.raw.writableEnded) reply.raw.write(chunk);
      },
    };
    clients.add(client);
    client.write('retry: 5000\nevent: ready\ndata: {}\n\n');
    const heartbeat = setInterval(() => client.write(': ping\n\n'), 25000);
    req.raw.on('close', () => {
      clearInterval(heartbeat);
      clients.delete(client);
    });
    return reply.hijack();
  });
}

export function connectedClients() {
  return clients.size;
}
