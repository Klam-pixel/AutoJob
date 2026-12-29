import { readFile } from 'node:fs/promises';
import { jobFromRow, listingKey, webUrl } from './queue.js';

const claimSql = await readFile(new URL('../db/claim-next.sql', import.meta.url), 'utf8');

export async function queueJob(db, id, link) {
  const { rows: [row] } = await db.query(`
    SELECT job_url, updated_at::text AS revision FROM public.applications
    WHERE id = $1 AND status = 'saved' AND automation_status = 'idle'
      AND applied_date IS NULL AND submitted_at IS NULL`, [id]);
  if (!row) throw Error('Only an idle saved job with no prior submission can be queued.');
  const url = webUrl(link ?? row.job_url);
  if (!url) throw Error('Supply an HTTPS listing with --queue ID URL or set job_url in Neon.');
  if (row.job_url && webUrl(row.job_url) !== url) {
    throw Error('This job already has a different listing. Verify job_url in Neon first.');
  }
  const { rows } = await db.query(`
    UPDATE public.applications SET job_url = $2, job_key = COALESCE(job_key, $3),
      automation_status = 'queued'
    WHERE id = $1 AND status = 'saved' AND automation_status = 'idle'
      AND applied_date IS NULL AND submitted_at IS NULL AND updated_at = $4::timestamptz
    RETURNING id::text, company, role`, [id, url, listingKey(url), row.revision]);
  if (!rows.length) throw Error('Job changed before it could be queued. Preview it again.');
  return { outcome: 'queued', ...rows[0] };
}

export async function claimNext(db) {
  const { rows: [row] } = await db.query(claimSql);
  if (!row) return null;
  return { ...jobFromRow(row), attempt: row.attempt_id, revision: row.revision, tracker: 'neon' };
}

// The timestamp trigger changes revision on every edit, including a changed
// listing. Keep full database precision by using the timestamp as text.
export async function startSubmission(db, job) {
  const { rows } = await db.query(`
    UPDATE public.applications SET automation_status = 'submitting', job_key = COALESCE(job_key, $4)
    WHERE id = $1 AND attempt_id = $2 AND automation_status = 'processing'
      AND updated_at = $3::timestamptz AND status = 'saved'
      AND applied_date IS NULL AND submitted_at IS NULL
      AND company = $5 AND role = $6 AND job_url = $7 AND COALESCE(location, '') = $8
    RETURNING id`, [job.id, job.attempt, job.revision, job.posting,
      job.company, job.role, job.url, job.location]);
  return rows.length === 1;
}

const states = { done: 'completed', failed: 'failed', 'needs-review': 'needs_review' };

// A single guarded statement publishes the result. A lost connection may leave
// this write ambiguous, so a later reconciliation can recognize a committed one.
export async function saveOutcome(db, job, entry) {
  const state = states[entry.outcome];
  const done = entry.outcome === 'done';
  const expected = job.phase === 'submitting' ? 'submitting' : 'processing';
  const { rows } = await db.query(`
    UPDATE public.applications SET automation_status = $3, last_error = $4
      ${done ? `, status = 'applied', confirmation = $6,
        submitted_at = $7::timestamptz, applied_date = $7::timestamptz::date` : ''}
    WHERE id = $1 AND attempt_id = $2 AND automation_status = $5
      ${done ? `AND status = 'saved' AND applied_date IS NULL AND submitted_at IS NULL
        AND company = $8 AND role = $9 AND job_url = $10 AND COALESCE(location, '') = $11` : ''}
    RETURNING id`, [job.id, job.attempt, state, done ? null : entry.reason, expected,
      ...(done ? [entry.confirmation, entry.finishedAt, job.company, job.role, job.url, job.location] : [])]);
  if (rows.length) return true;
  const { rows: [current] } = await db.query(`
    SELECT automation_status FROM public.applications WHERE id = $1 AND attempt_id = $2`,
  [job.id, job.attempt]);
  if (current?.automation_status === state) return true;
  if (current?.automation_status === 'submitting' && (done || expected === 'processing')) {
    // The job was edited during the run, or the worker stopped between the
    // Neon transition and the local journal update. Preserve any new owner.
    const held = await db.query(`
      UPDATE public.applications SET automation_status = 'needs_review', last_error = $3
      WHERE id = $1 AND attempt_id = $2 AND automation_status = 'submitting'
      RETURNING id`, [job.id, job.attempt, entry.reason || 'Job changed during submission. Check the local confirmation.']);
    return state === 'needs_review' && held.rows.length === 1;
  }
  return false;
}

// Include abandoned claims even if the machine crashed before saving its
// journal. A normal runner times out in ten minutes. Never auto-requeue them.
const reviewable = `(automation_status IN ('needs_review', 'failed') OR
  (automation_status IN ('processing', 'submitting') AND
   (claimed_at IS NULL OR claimed_at < now() - interval '30 minutes')))`;

export async function reviewRows(db) {
  const { rows } = await db.query(`
    SELECT id::text, company, role, job_url, attempt_id, automation_status, last_error
    FROM public.applications WHERE attempt_id IS NOT NULL AND ${reviewable}
    ORDER BY claimed_at DESC, id DESC`);
  return rows.map(row => ({
    id: row.id, company: row.company, role: row.role, url: webUrl(row.job_url),
    attempt: row.attempt_id, state: row.automation_status,
    outcome: row.automation_status === 'failed' ? 'failed' : 'needs-review',
    reason: row.last_error || 'Interrupted attempt. Check the employer portal before reopening.',
  }));
}

export async function resolveAttempt(db, row, done) {
  const { rows } = await db.query(`
    UPDATE public.applications SET last_error = NULL,
      ${done ? `automation_status = 'completed', status = 'applied', applied_date = current_date,
         submitted_at = now(), confirmation = 'Confirmed manually by user'`
      : `automation_status = 'queued', attempt_id = NULL, claimed_at = NULL`}
    WHERE id = $1 AND attempt_id = $2 AND automation_status = $3 AND ${reviewable}
      AND status = 'saved' AND applied_date IS NULL AND submitted_at IS NULL
    RETURNING id`, [row.id, row.attempt, row.state]);
  if (!rows.length) throw Error('Attempt changed or already confirmed. Check the tracker before continuing.');
}
