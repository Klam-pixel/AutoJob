import { Client } from 'pg';
import { config } from './config.js';

async function check() {
  const { databaseUrl } = await config();
  const url = URL.parse(databaseUrl);
  if (!url?.hostname || !['postgres:', 'postgresql:'].includes(url.protocol)) {
    console.error('Set DATABASE_URL to a PostgreSQL URL in .env or the shell.');
    process.exitCode = 1;
    return;
  }

  // Make pg's certificate and hostname verification explicit for Neon URLs.
  if (url.searchParams.get('sslmode') === 'require') url.searchParams.set('sslmode', 'verify-full');
  const client = new Client({
    connectionString: url.href,
    enableChannelBinding: url.searchParams.get('channel_binding') !== 'disable',
    connectionTimeoutMillis: 10000,
    query_timeout: 10000,
  });
  try {
    await client.connect();
    await client.query('SELECT id, status, automation_status FROM public.applications LIMIT 0');
  } finally {
    await client.end();
  }
  console.log('Connected to PostgreSQL. The public.applications tracker is readable.');
}

check().catch(error => {
  // Driver messages can contain connection details.
  const code = /^[A-Z0-9_]+$/.test(error.code) ? ` (${error.code})` : '';
  console.error(`Database check failed${code}. Check DATABASE_URL and access to public.applications.`);
  process.exitCode = 1;
});
