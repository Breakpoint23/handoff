import pg from 'pg';

const { Pool } = pg;

export function createPool(databaseUrl = process.env.DATABASE_URL, extraOptions = {}) {
  const connectionString = databaseUrl || process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error(
      'DATABASE_URL is required (e.g. postgres://handoff:handoff@postgres:5432/handoff).'
    );
  }

  const sslEnabled =
    String(process.env.DATABASE_SSL || '').toLowerCase() === 'true' ||
    String(process.env.DATABASE_SSL || '') === '1';

  return new Pool({
    connectionString,
    ssl: sslEnabled ? { rejectUnauthorized: false } : undefined,
    max: Number(process.env.DATABASE_POOL_MAX || 12),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    ...extraOptions,
  });
}

export async function withTransaction(pool, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Ignore rollback errors
    }
    throw err;
  } finally {
    client.release();
  }
}
