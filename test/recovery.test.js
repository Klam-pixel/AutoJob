import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { active, claim, records, submitting } from '../src/records.js';
import { claimNext, startSubmission } from '../src/source.js';
import { application, preview, resolveReview, review } from '../src/worker.js';
import { addJob, createTracker, fixture } from './fixture.js';

let db;
before(async () => { db = await createTracker(); });
beforeEach(() => db.exec('TRUNCATE applications RESTART IDENTITY'));
after(() => db?.close());
const row = async () => (await db.query('SELECT * FROM applications WHERE id = 1')).rows[0];
const confirmed = { outcome: 'done', confirmation: 'Application received' };

test('an edit between claim and launch prevents the runner and preserves the new listing', async t => {
  const cfg = await fixture(t);
  await addJob(db);
  const edited = 'https://jobs.example.org/other';
  const changing = {
    async query(sql, params) {
      const result = await db.query(sql, params);
      if (sql.includes('FOR UPDATE SKIP LOCKED')) {
        await db.query('UPDATE applications SET job_url = $1 WHERE id = 1', [edited]);
      }
      return result;
    },
  };
  let launched = false;
  const result = await application(cfg, { db: changing, runner: () => { launched = true; } });
  assert.equal(launched, false);
  assert.equal(result.outcome, 'needs-review');
  assert.equal((await row()).job_url, edited);
  assert.equal((await row()).automation_status, 'needs_review');
});

test('the worker checks the résumé again after claiming', async t => {
  const cfg = await fixture(t);
  await addJob(db);
  const changing = {
    async query(sql, params) {
      const result = await db.query(sql, params);
      if (sql.includes('FOR UPDATE SKIP LOCKED')) await writeFile(cfg.resume, 'changed');
      return result;
    },
  };
  let launched = false;
  const result = await application(cfg, { db: changing, runner: () => { launched = true; } });
  assert.equal(launched, false);
  assert.match(result.reason, /résumé/i);
  assert.equal((await row()).automation_status, 'needs_review');
});

test('a stale outcome cannot overwrite a different attempt or mark a new listing applied', async t => {
  const cfg = await fixture(t);
  await addJob(db);
  const result = await application(cfg, { db, runner: async () => {
    await db.exec("UPDATE applications SET attempt_id = gen_random_uuid(), automation_status = 'processing'");
    return confirmed;
  } });
  assert.equal(result.outcome, 'needs-review');
  const job = await row();
  assert.notEqual(job.attempt_id, result.attempt);
  assert.equal(job.automation_status, 'processing');
  assert.equal(job.status, 'saved');
  assert.equal(job.confirmation, null);
  assert.equal((await records(cfg.jobs))[0].confirmation, confirmed.confirmation);
});

test('a job edited during submission goes to review without losing the confirmation', async t => {
  const cfg = await fixture(t);
  await addJob(db);
  const result = await application(cfg, { db, runner: async () => {
    await db.exec("UPDATE applications SET role = 'Other job'");
    return confirmed;
  } });
  assert.equal(result.outcome, 'needs-review');
  assert.equal((await row()).automation_status, 'needs_review');
  assert.equal((await row()).status, 'saved');
  assert.equal((await records(cfg.jobs))[0].confirmation, confirmed.confirmation);
  await assert.rejects(resolveReview(cfg, result.attempt, false, { db }), /confirmed/i);
});

for (const phase of ['processing', 'between journals', 'submitting']) {
  test('interruption during ' + phase + ' requires review, never a new application', async t => {
    const cfg = await fixture(t);
    await addJob(db);
    const job = await claim(cfg.jobs, await claimNext(db));
    if (phase !== 'processing') assert.ok(await startSubmission(db, job));
    if (phase === 'submitting') await submitting(cfg.jobs, job);
    let launches = 0;
    const run = () => application(cfg, { db, runner: () => { launches++; } });
    assert.equal((await run()).outcome, 'needs-review');
    assert.equal((await row()).automation_status, 'needs_review');
    assert.equal((await row()).attempt_id, job.attempt);
    assert.equal((await run()).outcome, 'idle');
    assert.equal(launches, 0);
    assert.equal((await records(cfg.jobs)).length, 1);
  });
}

for (const committed of [false, true]) {
  test('a connection lost ' + (committed ? 'after' : 'before') + ' the final write only replays the record', async t => {
    const cfg = await fixture(t);
    await addJob(db);
    let launches = 0;
    const runner = () => { launches++; return confirmed; };
    const interrupted = {
      async query(sql, params) {
        if (launches && sql.includes('UPDATE public.applications')) {
          if (committed) await db.query(sql, params);
          throw Error('Disconnected');
        }
        return db.query(sql, params);
      },
    };
    await assert.rejects(application(cfg, { db: interrupted, runner }), /Disconnected/);
    assert.equal((await active(cfg.jobs)).phase, 'submitting');
    assert.equal((await row()).automation_status, committed ? 'completed' : 'submitting');
    assert.equal((await preview(cfg, { db })).next, null);
    assert.equal((await application(cfg, { db, runner })).outcome, 'recovered');
    assert.equal((await row()).automation_status, 'completed');
    assert.equal((await row()).confirmation, confirmed.confirmation);
    assert.equal((await row()).attempt_count, 1);
    assert.equal((await records(cfg.jobs)).length, 1);
    assert.equal(await active(cfg.jobs), null);
    assert.equal(launches, 1);
  });
}

test('an abandoned remote claim is visible for manual recovery, not auto-retried', async t => {
  const cfg = await fixture(t);
  await addJob(db);
  const job = await claimNext(db);
  assert.deepEqual(await review(cfg, { db }), []);
  await assert.rejects(resolveReview(cfg, job.attempt, false, { db }));
  await db.exec("UPDATE applications SET claimed_at = now() - interval '1 hour'");
  assert.equal((await review(cfg, { db }))[0].attempt, job.attempt);
  assert.equal((await application(cfg, { db, runner: assert.fail })).outcome, 'idle');
  await resolveReview(cfg, job.attempt, false, { db });
  assert.equal((await row()).automation_status, 'queued');
  assert.equal((await row()).attempt_id, null);
  assert.equal((await preview(cfg, { db })).next.status, 'ready');
});

test('a done result without visible confirmation is uncertain', async t => {
  const cfg = await fixture(t);
  await addJob(db);
  const result = await application(cfg, { db, runner: async () => ({ outcome: 'done', confirmation: ' ' }) });
  assert.equal(result.outcome, 'needs-review');
  assert.equal((await row()).status, 'saved');
  assert.equal((await row()).automation_status, 'needs_review');
});
