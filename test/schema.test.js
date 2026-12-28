import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

const schema = await readFile(new URL('../db/schema.sql', import.meta.url), 'utf8');
const claimNext = await readFile(new URL('../db/claim-next.sql', import.meta.url), 'utf8');

function database(t) {
  const db = new PGlite();
  t.after(() => db.close());
  return db;
}

test('fresh tracker is idle by default and enforces posting identity and valid states', async t => {
  const db = database(t);
  await db.exec(schema);
  const { rows: [job] } = await db.query(`
    INSERT INTO applications (company, role, job_key, updated_at)
    VALUES ('Example Market', 'Cashier', 'jobs.example.org/1', '2000-01-01')
    RETURNING *`);
  assert.equal(job.status, 'saved');
  assert.equal(job.automation_status, 'idle');
  assert.equal(job.priority, 0);
  assert.equal(job.attempt_count, 0);
  assert.equal(job.attempt_id, null);
  assert.deepEqual((await db.query(claimNext)).rows, []);

  await assert.rejects(db.exec(`INSERT INTO applications (company, role, job_key)
    VALUES ('Example Market', 'Clerk', 'jobs.example.org/1')`), { code: '23505' });
  for (const change of ["status = 'queued'", "automation_status = 'applied'", 'attempt_count = -1']) {
    await assert.rejects(db.exec('UPDATE applications SET ' + change), { code: '23514' });
  }
  const { rows: [edited] } = await db.query(`
    UPDATE applications SET notes = 'Check shift' RETURNING created_at, updated_at`);
  assert.deepEqual(edited.created_at, job.created_at);
  assert.ok(edited.updated_at > job.updated_at);
});

test('upgrade preserves Muse history and rerunning the schema leaves active attempts alone', async t => {
  const db = database(t);
  await db.exec(`
    CREATE TABLE applications (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      company text NOT NULL, role text NOT NULL, location text, pay text, source text,
      job_url text, folder text, status text NOT NULL DEFAULT 'saved'
        CHECK (status IN ('saved','applied','interview','offer','not_selected','withdrawn')),
      applied_date date, next_step text, next_step_at timestamptz, notes text,
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX applications_status_idx ON applications (status);
    CREATE INDEX applications_applied_date_idx ON applications (applied_date DESC);
    INSERT INTO applications (company, role, status, applied_date, notes)
    VALUES ('Example Market', 'Cashier', 'interview', '2026-12-01', 'Call Friday'),
           ('Fiction Foods', 'Clerk', 'saved', NULL, NULL);
  `);
  const all = async () => (await db.query('SELECT * FROM applications ORDER BY id')).rows;
  const history = await all();
  await db.exec(schema);
  const upgraded = await all();
  assert.equal(upgraded.length, history.length);
  for (const [i, row] of upgraded.entries()) {
    assert.deepEqual(row, { ...row, ...history[i] });
    assert.equal(row.job_key, null);
    assert.equal(row.automation_status, 'idle');
  }
  assert.deepEqual((await db.query(claimNext)).rows, []);
  await db.exec("UPDATE applications SET automation_status = 'queued' WHERE status = 'saved'");
  await db.query(claimNext);
  const claimed = await all();
  await db.exec(schema);
  assert.deepEqual(await all(), claimed);
  assert.deepEqual((await db.query(claimNext)).rows, []);
  const { rows } = await db.query(`SELECT indexname FROM pg_indexes
    WHERE schemaname = 'public' AND tablename = 'applications' ORDER BY indexname`);
  assert.deepEqual(rows.map(row => row.indexname), [
    'applications_applied_date_idx', 'applications_job_key_key', 'applications_pkey',
    'applications_queue_idx', 'applications_status_idx',
  ]);
});

test('claims one eligible job by priority, newest time and ID, with a new ID per attempt', async t => {
  const db = database(t);
  await db.exec(schema);
  await db.exec(`
    INSERT INTO applications (company, role, automation_status, priority, created_at) VALUES
      ('Low', 'Clerk', 'queued', 0, '2026-12-20'),
      ('Old', 'Clerk', 'queued', 1, '2026-12-01'),
      ('New', 'Clerk', 'queued', 1, '2026-12-02'),
      ('Tie', 'Clerk', 'queued', 1, '2026-12-02'),
      ('Review', 'Clerk', 'needs_review', 9, now()),
      ('Uncertain', 'Clerk', 'submitting', 9, now()),
      ('Failed', 'Clerk', 'failed', 9, now());
    INSERT INTO applications (company, role, status, applied_date, submitted_at, automation_status, priority)
    VALUES ('Applied', 'Clerk', 'applied', NULL, NULL, 'queued', 9),
           ('Dated', 'Clerk', 'saved', current_date, NULL, 'queued', 9),
           ('Submitted', 'Clerk', 'saved', NULL, now(), 'queued', 9);
  `);
  const claim = async () => (await db.query(claimNext)).rows;
  const attempts = new Set();
  for (const company of ['Tie', 'New', 'Old', 'Low']) {
    const jobs = await claim();
    assert.equal(jobs.length, 1);
    const [job] = jobs;
    assert.equal(job.company, company);
    assert.equal(job.status, 'saved');
    assert.equal(job.automation_status, 'processing');
    assert.equal(job.attempt_count, 1);
    assert.ok(job.claimed_at && job.attempt_id);
    attempts.add(job.attempt_id);
  }
  assert.equal(attempts.size, 4);
  assert.deepEqual(await claim(), []);
  await db.exec(`UPDATE applications SET automation_status = 'queued', last_error = 'Disconnected'
    WHERE company = 'Low'`);
  const [retry] = await claim();
  assert.equal(retry.attempt_count, 2);
  assert.ok(!attempts.has(retry.attempt_id));
  assert.equal(retry.last_error, null);
});
