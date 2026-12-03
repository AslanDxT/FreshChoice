import pg from 'pg';

// Keep calendar dates and wall-clock times as strings. Converting a DATE to a JS Date would
// shift it by the server's timezone offset.
pg.types.setTypeParser(1082, (v) => v); // date
pg.types.setTypeParser(1083, (v) => v.slice(0, 5)); // time -> HH:MM
pg.types.setTypeParser(20, (v) => Number(v)); // int8 (counts; values stay well below 2^53)
pg.types.setTypeParser(1700, (v) => Number(v)); // numeric (policy weights)

export type Db = pg.Pool | pg.PoolClient;
export type Tx = pg.PoolClient;

let pool: pg.Pool | null = null;

export function initPool(connectionString: string, max = 10): pg.Pool {
  pool = new pg.Pool({
    connectionString,
    max,
    // All instants are stored as timestamptz; the session runs in UTC and every local
    // conversion names Europe/Amsterdam explicitly.
    options: '-c TimeZone=UTC -c statement_timeout=20000',
    idleTimeoutMillis: 30000,
  });
  pool.on('error', (err) => {
    // An idle client errored (e.g. database restart). The pool replaces it.
    console.error('PostgreSQL pool error:', err.message);
  });
  return pool;
}

export function db(): pg.Pool {
  if (!pool) throw new Error('Database pool not initialised');
  return pool;
}

export async function closePool(): Promise<void> {
  if (pool) {
    const p = pool;
    pool = null;
    await p.end();
  }
}

/** Runs fn inside a transaction. Rolls back on any error. */
export async function tx<T>(fn: (client: Tx) => Promise<T>, isolation?: 'SERIALIZABLE' | 'REPEATABLE READ'): Promise<T> {
  const client = await db().connect();
  try {
    await client.query(isolation ? `BEGIN ISOLATION LEVEL ${isolation}` : 'BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      /* connection already broken */
    }
    throw err;
  } finally {
    client.release();
  }
}

/** Serialises concurrent work on the same key for the rest of the transaction. */
export async function advisoryLock(client: Tx, namespace: string, key: string): Promise<void> {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${namespace}:${key}`]);
}

export async function one<T = any>(client: Db, sql: string, params: unknown[] = []): Promise<T | null> {
  const r = await client.query(sql, params);
  return (r.rows[0] as T) ?? null;
}

export async function many<T = any>(client: Db, sql: string, params: unknown[] = []): Promise<T[]> {
  const r = await client.query(sql, params);
  return r.rows as T[];
}
