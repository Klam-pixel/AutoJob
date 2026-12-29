import { config } from './config.js';
import { withDatabase } from './database.js';

async function check() {
  await withDatabase(await config(), db => db.query(`
    SELECT id, company, role, location, job_url, job_key, job_description, folder,
      status, applied_date, automation_status, priority, created_at, updated_at,
      attempt_count, attempt_id, claimed_at, submitted_at, last_error, confirmation
    FROM public.applications LIMIT 0`));
  console.log('Connected to PostgreSQL. The public.applications tracker is readable.');
}

check().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
