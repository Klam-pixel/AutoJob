import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { active, records } from '../src/records.js';
import { application, enqueue, preview, resolveReview, review } from '../src/worker.js';
import { addJob, answers, createTracker, fixture, folder, listing } from './fixture.js';

let db;
before(async () => {
  db = await createTracker();
  // Observe committed state changes independently of the worker's SQL.
  await db.exec(`
    CREATE TEMP TABLE transitions (seq serial, state text);
    CREATE FUNCTION pg_temp.track_claim() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO transitions (state) VALUES (NEW.automation_status);
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER track_claim AFTER UPDATE ON applications
      FOR EACH ROW WHEN (NEW.automation_status <> OLD.automation_status)
      EXECUTE FUNCTION pg_temp.track_claim();`);
});
beforeEach(() => db.exec('TRUNCATE applications, transitions RESTART IDENTITY'));
after(() => db?.close());

async function getJob(id) {
  const { rows } = await db.query('SELECT * FROM applications WHERE id = $1', [id]);
  return rows[0];
}

test('preview works in a read-only transaction and matches claim eligibility and order', async t => {
  const cfg = await fixture(t);
  await db.exec(`
    INSERT INTO applications (company, role, automation_status, priority, created_at, job_url) VALUES
      ('Low', 'Clerk', 'queued', 0, '2026-12-20', 'https://jobs.example.org/1'),
      ('Old', 'Clerk', 'queued', 1, '2026-12-01', 'https://jobs.example.org/2'),
      ('New', 'Clerk', 'queued', 1, '2026-12-02', 'https://jobs.example.org/3'),
      ('Tie', 'Clerk', 'queued', 1, '2026-12-02', 'https://jobs.example.org/4'),
      ('Idle', 'Clerk', 'idle', 9, now(), null),
      ('Review', 'Clerk', 'needs_review', 9, now(), null),
      ('In progress', 'Clerk', 'processing', 9, now(), null),
      ('Uncertain', 'Clerk', 'submitting', 9, now(), null),
      ('Failed', 'Clerk', 'failed', 9, now(), null);
    INSERT INTO applications (company, role, status, applied_date, submitted_at, automation_status) VALUES
      ('Applied', 'Clerk', 'applied', null, null, 'queued'),
      ('Dated', 'Clerk', 'saved', current_date, null, 'queued'),
      ('Submitted', 'Clerk', 'saved', null, now(), 'queued');`);
  const files = await readdir(cfg.dir, { recursive: true });
  const report = await db.transaction(async tx => {
    await tx.exec('SET TRANSACTION READ ONLY');
    return preview(cfg, { db: tx });
  });
  assert.match(report.source, /Neon/i);
  assert.equal(report.total, 12);
  assert.deepEqual(report.items.map(i => i.job.company), ['Tie', 'New', 'Old', 'Low']);
  assert.equal(report.idle.length, 1);
  assert.equal(report.next.job.id, '4');
  assert.equal(report.next.status, 'ready');
  assert.deepEqual(await readdir(cfg.dir, { recursive: true }), files);
});

test('only explicitly queued jobs run and enqueue may supply a missing HTTPS link', async t => {
  const cfg = await fixture(t);
  const id = await addJob(db, { automation_status: 'idle', job_url: null });
  assert.equal((await preview(cfg, { db })).next, null);
  assert.equal((await application(cfg, { db, runner: assert.fail })).outcome, 'idle');
  await assert.rejects(enqueue(cfg, id, undefined, { db }));
  await assert.rejects(enqueue(cfg, id, 'http://localhost/apply', { db }));
  assert.equal((await getJob(id)).automation_status, 'idle');
  assert.equal((await enqueue(cfg, id, listing, { db })).outcome, 'queued');
  const job = await getJob(id);
  assert.equal(job.job_url, listing);
  assert.equal(job.automation_status, 'queued');
  assert.equal(job.attempt_count, 0);
  assert.equal((await preview(cfg, { db })).next.job.id, id);
});

test('enqueue accepts a stored URL and cannot reactivate an applied job', async t => {
  const cfg = await fixture(t);
  const id = await addJob(db, { automation_status: 'idle' });
  await enqueue(cfg, id, undefined, { db });
  assert.equal((await getJob(id)).automation_status, 'queued');
  const applied = await addJob(db, {
    status: 'applied', automation_status: 'idle', job_url: 'https://jobs.example.org/applied',
  });
  await assert.rejects(enqueue(cfg, applied, undefined, { db }));
  assert.equal((await getJob(applied)).automation_status, 'idle');
});

test('invalid résumé or missing answers leave the job unclaimed', async t => {
  const cfg = await fixture(t);
  const id = await addJob(db);
  const run = () => application(cfg, { db, runner: assert.fail });
  await unlink(cfg.answers);
  await assert.rejects(run(), /answer/i);
  await writeFile(cfg.answers, JSON.stringify(answers));
  await unlink(cfg.resume);
  await assert.rejects(run(), /résumé/i);
  await writeFile(cfg.resume, 'not a PDF');
  await assert.rejects(run(), /résumé/i);
  const job = await getJob(id);
  assert.equal(job.automation_status, 'queued');
  assert.equal(job.attempt_count, 0);
  assert.equal(await active(cfg.jobs), null);
  assert.deepEqual(await records(cfg.jobs), []);
});

test('the worker records submitting before launch and confirms one matching attempt', async t => {
  const cfg = await fixture(t);
  const id = await addJob(db);
  let launches = 0;
  const runner = async (_cfg, input) => {
    launches++;
    const row = await getJob(id);
    assert.equal(row.automation_status, 'submitting');
    assert.equal(row.attempt_id, input.job.attempt);
    assert.equal((await active(cfg.jobs)).phase, 'submitting');
    assert.equal((await application(cfg, { db, runner: assert.fail })).outcome, 'busy');
    assert.equal(input.job.id, id);
    assert.equal(input.job.company, 'Fiction Foods');
    assert.equal(input.job.role, 'Cashier');
    assert.equal(input.job.location, 'Dover, DE');
    assert.equal(input.job.url, listing);
    assert.deepEqual(input.answers, answers);
    assert.equal(input.resume, cfg.resume);
    assert.equal(input.coverLetter, null);
    return { outcome: 'done', confirmation: 'Application received' };
  };
  const result = await application(cfg, { db, runner });
  assert.equal(result.outcome, 'done');
  const job = await getJob(id);
  assert.equal(job.attempt_id, result.attempt);
  assert.equal(job.attempt_count, 1);
  assert.equal(job.status, 'applied');
  assert.equal(job.automation_status, 'completed');
  assert.ok(job.applied_date && job.submitted_at);
  assert.equal(job.confirmation, 'Application received');
  const changes = await db.query('SELECT state FROM transitions ORDER BY seq');
  assert.deepEqual(changes.rows.map(r => r.state), ['processing', 'submitting', 'completed']);
  assert.equal((await application(cfg, { db, runner })).outcome, 'idle');
  assert.equal(launches, 1);
  assert.equal(await active(cfg.jobs), null);
  const archived = await records(cfg.jobs);
  assert.equal(archived.length, 1);
  assert.equal(archived[0].attempt, result.attempt);
  assert.equal(archived[0].outcome, 'done');
  await assert.rejects(resolveReview(cfg, result.attempt, false, { db }));
});

test('an uncertain submission requires review and manual confirmation prevents retries', async t => {
  const cfg = await fixture(t);
  const id = await addJob(db);
  let launches = 0;
  const runner = async () => { launches++; throw Error('Simulated timeout'); };
  const result = await application(cfg, { db, runner });
  assert.equal(result.outcome, 'needs-review');
  const job = await getJob(id);
  assert.equal(job.automation_status, 'needs_review');
  assert.equal(job.status, 'saved');
  assert.equal(job.submitted_at, null);
  assert.ok(job.last_error);
  assert.equal((await application(cfg, { db, runner })).outcome, 'idle');
  assert.equal(launches, 1);
  assert.deepEqual((await review(cfg, { db })).map(r => r.attempt), [result.attempt]);
  assert.equal((await resolveReview(cfg, result.attempt, true, { db })).outcome, 'confirmed');
  const confirmed = await getJob(id);
  assert.equal(confirmed.status, 'applied');
  assert.equal(confirmed.automation_status, 'completed');
  assert.ok(confirmed.applied_date && confirmed.submitted_at && confirmed.confirmation);
  assert.deepEqual(await review(cfg, { db }), []);
  await assert.rejects(resolveReview(cfg, result.attempt, false, { db }));
});

test('an explicit reopening allows a new attempt after a known failure', async t => {
  const cfg = await fixture(t);
  const id = await addJob(db);
  const runner = async () => ({ outcome: 'failed', reason: 'Posting closed' });
  const first = await application(cfg, { db, runner });
  assert.equal(first.outcome, 'failed');
  const failed = await getJob(id);
  assert.equal(failed.automation_status, 'failed');
  assert.equal(failed.status, 'saved');
  assert.match(failed.last_error, /Posting closed/);
  assert.equal((await application(cfg, { db, runner })).outcome, 'idle');
  assert.equal((await resolveReview(cfg, first.attempt, false, { db })).outcome, 'reopened');
  assert.equal((await getJob(id)).automation_status, 'queued');
  assert.deepEqual(await review(cfg, { db }), []);
  const second = await application(cfg, { db, runner });
  assert.equal(second.outcome, 'failed');
  assert.notEqual(second.attempt, first.attempt);
  assert.equal((await getJob(id)).attempt_count, 2);
  await assert.rejects(resolveReview(cfg, first.attempt, true, { db }));
});

test('missing and unsafe listings go to review without opening the browser', async t => {
  const cfg = await fixture(t);
  for (const [i, url] of [null, 'http://localhost', 'https://user:pass@example.org/1'].entries()) {
    await addJob(db, { company: 'Company ' + i, folder: null, job_url: url });
  }
  let launches = 0;
  const runner = () => { launches++; assert.fail('must never launch'); };
  for (let i = 0; i < 3; i++) {
    assert.equal((await preview(cfg, { db })).next.status, 'needs-review');
    assert.equal((await application(cfg, { db, runner })).outcome, 'needs-review');
  }
  assert.equal(launches, 0);
  assert.equal((await preview(cfg, { db })).next, null);
  assert.equal((await review(cfg, { db })).length, 3);
});

test('a canonical posting already in history is withheld from the runner', async t => {
  const cfg = await fixture(t);
  await addJob(db, {
    company: 'Another name', status: 'applied', automation_status: 'completed',
    folder: null, job_url: listing + '?utm_source=feed',
  });
  const id = await addJob(db);
  let launched = false;
  const runner = () => { launched = true; assert.fail('duplicate'); };
  const result = await application(cfg, { db, runner });
  assert.equal(result.outcome, 'needs-review');
  assert.equal(launched, false);
  assert.equal((await getJob(id)).automation_status, 'needs_review');
});

test('an optional local cover letter is staged privately and removed after use', async t => {
  const cfg = await fixture(t);
  await addJob(db);
  const pdf = await PDFDocument.create();
  pdf.addPage().drawText('Fictional cover letter');
  const letter = Buffer.from(await pdf.save());
  await writeFile(join(cfg.dir, folder, 'Fiction Cover Letter.pdf'), letter);
  let staged;
  const runner = async (_cfg, input) => {
    staged = input.coverLetter;
    assert.equal(staged, join(cfg.privateDir, 'cover-letters', input.job.attempt + '.pdf'));
    assert.deepEqual(await readFile(staged), letter);
    return { outcome: 'done', confirmation: 'Application received' };
  };
  assert.equal((await application(cfg, { db, runner })).outcome, 'done');
  await assert.rejects(readFile(staged), { code: 'ENOENT' });
});
