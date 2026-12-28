import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, mkdir, writeFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { parseTracker, parseDescription, queue, stillCurrent, listingKey } from '../src/queue.js';
import { config, saveJson } from '../src/config.js';
import { openSource, driveSource } from '../src/source.js';
import { preview, application } from '../src/worker.js';
import { active, claim, records, resolveReview, submitting } from '../src/records.js';
import { fixture, header, folder, row, listing } from './fixture.js';

test('parse quoted commas, whitespace, line breaks, BOM and custom statuses', () => {
  const rows = parseTracker('\ufeff' + header + '"Example, LLC","Cashier\nClerk",old,, Not applied \r\n');
  assert.deepEqual(rows[0], { company:'Example, LLC', role:'Cashier\nClerk', folder:'old', applied_date:'', status:'Not applied' });
  for (const malformed of ['', 'company,status,status\n', header + 'x,y', header + '"unterminated']) {
    assert.throws(() => parseTracker(malformed));
  }
});

test('only an unambiguous listing counts, never a role page or arbitrary URL', () => {
  const result = parseDescription('- **Listing link:** [Here](https://example.com/job)\n**Role page:** https://example.org/role');
  assert.equal(result.url, 'https://example.com/job');
  for (const text of ['**Listing:** None provided', '', 'Listing: http://localhost/job', 'Listing: file:///etc/x',
    'Listing: https://bad.example https://second.example', listing + '\nListing: https://example.org/other']) {
    assert.ok(parseDescription(text).reason);
  }
  assert.equal(listingKey('https://www.indeed.com/viewjob?from=x&jk=abc'), listingKey('https://indeed.com/a?jk=abc'));
  assert.equal(listingKey('https://jobs.test/a?utm_campaign=xx'), listingKey('https://jobs.test/a'));
});

test('preview is read-only, honors date and status, sorts stably and detects duplicate postings', async t => {
  const cfg = await fixture(t);
  const tracker = join(cfg.dir, 'jobs.csv');
  const empty = header + 'Recent,Clerk,new,2026-01-01,Not applied\nA,Job,,,Offer received\nA,B,,,\n';
  await writeFile(tracker, empty);
  assert.equal((await preview(cfg)).next, null);
  await writeFile(tracker, empty + 'Other,Role,undated,,Not applied\n' + row +
    'A,B,2026-12-21_A,,Not applied\nB,C,2026-12-21_B,,Not applied\n');
  await mkdir(join(cfg.dir, 'undated'));
  await writeFile(join(cfg.dir, 'undated/job_description.md'), listing + '\n');
  const before = await readdir(cfg.dir);
  const report = await preview(cfg);
  assert.equal(report.history, 3);
  assert.deepEqual(report.items.map(x => x.job.company), ['A','B','Fiction Foods','Other']);
  assert.deepEqual(report.items.map(x => x.status), ['needs-review','needs-review','ready','skipped']);
  assert.deepEqual(await readdir(cfg.dir), before);
});

test('a snapshot provides offline previews but cannot submit', async t => {
  const cfg = await fixture(t);
  await unlink(join(cfg.dir, 'jobs.csv'));
  await saveJson(join(cfg.privateDir, 'preview.json'), {
    csv: header + row, folders: [{ id:'folder', name:folder, description:listing }],
  });
  assert.equal((await preview(cfg)).next.status, 'ready');
  await assert.rejects(application(cfg), /No live tracker/);
  assert.ok(!(await readdir(cfg.dir)).includes('jobs'));
});

test('missing or invalid project résumé leaves no job claim', async t => {
  const cfg = await fixture(t);
  await unlink(cfg.resume);
  await assert.rejects(application(cfg), /No job claimed/);
  await writeFile(cfg.resume, 'not a pdf');
  await assert.rejects(application(cfg), /No job claimed/);
  assert.equal(await active(cfg.jobs), null);
  assert.deepEqual(await records(cfg.jobs), []);
});

test('exclusive claim, one submit, replay suppression and dated archives', async t => {
  const cfg = await fixture(t);
  const browser = async ({ beforeSubmit, resume }) => {
    assert.equal((await application(cfg)).outcome, 'busy');
    assert.deepEqual(resume, await readFile(cfg.resume));
    assert.equal(await beforeSubmit(), true);
    assert.equal((await active(cfg.jobs)).phase, 'submitting');
    assert.equal(await beforeSubmit(), false);
    return { outcome: 'done', confirmation:'Application received' };
  };
  assert.equal((await application(cfg, { browser })).outcome, 'done');
  assert.equal((await application(cfg, { browser })).outcome, 'idle');
  assert.equal((await records(cfg.jobs)).length, 1);
  assert.equal(await active(cfg.jobs), null);
  await assert.rejects(resolveReview(cfg.jobs, (await records(cfg.jobs))[0].attempt, false), /confirmed/);
  assert.equal(await readFile(join(cfg.dir, 'jobs.csv'),'utf8'), header + row);
});

test('a changed listing, row, or résumé prevents submission', async t => {
  const cfg = await fixture(t);
  const source = await openSource(cfg);
  const job = (await queue(source)).next.job;
  await writeFile(join(cfg.dir, 'jobs.csv'), header + row.replace('Not applied', 'Applied'));
  assert.equal(await stillCurrent(source, job), false);
  await writeFile(join(cfg.dir, 'jobs.csv'), header + row + row);
  assert.equal(await stillCurrent(source, job), false);
  await writeFile(join(cfg.dir, 'jobs.csv'), header + row);
  await writeFile(join(cfg.dir, folder, 'job_description.md'), listing.replace('/99', '/98'));
  assert.equal(await stillCurrent(source, job), false);
  const result = await application(cfg, { browser: async ({ beforeSubmit }) => {
    await writeFile(cfg.resume, 'changed');
    assert.equal(await beforeSubmit(), false);
    return { outcome: 'needs-review' };
  }});
  assert.equal(result.outcome, 'needs-review');
});

test('interruption after submitting is archived once, no silent retry', async t => {
  const cfg = await fixture(t);
  const job = (await preview(cfg)).next.job;
  const started = await claim(cfg.jobs, job);
  await submitting(cfg.jobs, started);
  assert.equal((await application(cfg)).outcome, 'needs-review');
  assert.equal((await application(cfg)).outcome, 'idle');
  await saveJson(join(cfg.jobs, 'in-progress.json'), started);
  assert.equal((await application(cfg)).outcome, 'recovered');
  assert.equal((await records(cfg.jobs)).length, 1);
  await resolveReview(cfg.jobs, started.attempt, true);
  assert.equal((await preview(cfg)).next, null);
  await assert.rejects(resolveReview(cfg.jobs, started.attempt, false), /confirmed/);
});

test('missing link is recorded, other jobs proceed, manual reopen works', async t => {
  const cfg = await fixture(t);
  await writeFile(join(cfg.dir, 'jobs.csv'), header + 'X,Y,2026-12-25_missing,,Not applied\n' + row);
  const result = await application(cfg, { browser: () => assert.fail('should not launch') });
  assert.equal(result.outcome, 'needs-review');
  assert.equal((await preview(cfg)).next.job.folder, folder);
  await resolveReview(cfg.jobs, result.attempt, false);
  assert.equal((await preview(cfg)).next.job.company, 'X');
  assert.equal((await application(cfg)).outcome, 'needs-review');
  assert.equal((await records(cfg.jobs)).length, 2);
});

test('Drive uses read-only paginated requests and never downloads a Drive résumé', async () => {
  const downloaded = [];
  const client = { request: async ({ url, method }) => {
    assert.equal(method, 'GET');
    const u = new URL(url);
    const q = u.searchParams.get('q') || '';
    const id = u.pathname.split('/').pop();
    if (u.searchParams.has('alt')) {
      downloaded.push(id);
      return { data: { tracker:header + row, md:listing, letter:'letter' }[id] };
    }
    if (id === 'tracker') return { data: { parents:['parent'] } };
    if (q.startsWith("'parent' in parents")) return u.searchParams.has('pageToken')
      ? { data: { files:[{ id:'folder', name:folder }] } }
      : { data: { files:[], nextPageToken:'page2' } };
    if (q.includes('job_description')) return { data:{ files:[{ id:'md' }] } };
    return { data:{ files:[{id:'resume',name:'Resume.pdf'}, {id:'letter',name:'Resume Cover Letter.pdf'}] } };
  }};
  const source = driveSource('tracker', client);
  const job = (await queue(source)).next.job;
  assert.equal(job.id, 'folder');
  assert.deepEqual(downloaded, ['tracker','md']);
  assert.equal((await source.letter(job)).toString(), 'letter');
  assert.deepEqual(downloaded, ['tracker','md','letter']);
});

test('explicit synced path overrides the project default', async t => {
  const cfg = await fixture(t);
  const second = await config(cfg.dir, { AUTOJOB_TRACKER_PATH: 'other.csv' });
  await writeFile(second.trackerPath, header);
  assert.equal((await preview(second)).total, 0);
});
