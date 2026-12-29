import { Pool } from 'pg';

function databaseError(error) {
  // Driver messages and details may contain credentials or application data.
  const code = /^[A-Z0-9_]{1,40}$/.test(error.code) ? error.code : undefined;
  const detail = code ? ` (${code})` : '';
  return Object.assign(Error(`Database operation failed${detail}. Check DATABASE_URL and access to public.applications.`), { code });
}

export async function withDatabase(cfg, fn, db) {
  if (db) return fn(db);
  const url = URL.canParse(cfg.databaseUrl) ? new URL(cfg.databaseUrl) : null;
  if (!url?.hostname || !['postgres:', 'postgresql:'].includes(url.protocol)) {
    throw Error('Set DATABASE_URL to a PostgreSQL URL in .env or the shell.');
  }

  // Make pg's certificate and hostname verification explicit for Neon URLs.
  if (url.searchParams.get('sslmode') === 'require') url.searchParams.set('sslmode', 'verify-full');
  const pool = new Pool({
    connectionString: url.href,
    enableChannelBinding: url.searchParams.get('channel_binding') !== 'disable',
    max: 1,
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: 10000,
    query_timeout: 10000,
  });
  // An idle connection can close while Playwright is running. pg discards it
  // and the next statement gets a new connection. Never replay a failed write.
  pool.on('error', () => {});
  try {
    return await fn({
      async query(text, values) {
        try {
          return await pool.query(text, values);
        } catch (error) {
          throw databaseError(error);
        }
      },
    });
  } finally {
    await pool.end();
  }
}
