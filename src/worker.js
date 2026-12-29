import { lstat, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { jsonFile } from './config.js';
import { withDatabase } from './database.js';
import { queue } from './queue.js';
import { active, records, exclusive, claim, submitting, finish, reconcile, recordResolution } from './records.js';
import { readResume } from './browser.js';
import { claimNext, queueJob, startSubmission, saveOutcome, reviewRows, resolveAttempt } from './source.js';
import { applyWithCodex, checkCodex, parseOutcome } from './codex.js';

export { checkCodex };

export function preview(cfg, { db } = {}) {
  return withDatabase(cfg, async tracker => {
    const history = await records(cfg.jobs);
    const current = await active(cfg.jobs);
    if (current) history.push(current);
    return queue(tracker, history);
  }, db);
}

export function enqueue(cfg, id, link, { db } = {}) {
  return withDatabase(cfg, async tracker => {
    try {
      return await queueJob(tracker, id, link);
    } catch (error) {
      if (error.code === '23505') throw Error('A job with this posting key already exists in Neon.');
      throw error;
    }
  }, db);
}

export async function review(cfg, { db } = {}) {
  const rows = await withDatabase(cfg, reviewRows, db);
  const history = await records(cfg.jobs);
  const done = new Set(history.filter(r => r.outcome === 'done').map(r => r.attempt));
  const local = history.filter(r => !r.reopenedAt && !done.has(r.attempt));
  const remote = new Set(rows.map(r => r.attempt));
  return [...rows, ...local.filter(r => r.tracker !== 'neon' && !remote.has(r.attempt))];
}

export function resolveReview(cfg, attempt, done, { db } = {}) {
  return withDatabase(cfg, tracker => exclusive(cfg.jobs, async () => {
    if ((await active(cfg.jobs))?.attempt === attempt) {
      throw Error('A local attempt needs recovery. Run --apply once to reconcile it first.');
    }
    const history = await records(cfg.jobs);
    const confirmed = history.some(r => r.attempt === attempt && r.outcome === 'done');
    if (confirmed && !done) throw Error('Already confirmed.');
    const local = history.find(r => r.attempt === attempt && !r.reopenedAt);
    const remote = (await reviewRows(tracker)).find(row => row.attempt === attempt);
    if (remote) await resolveAttempt(tracker, remote, done);
    else if (!local || local.tracker === 'neon') throw Error('No matching unresolved Neon attempt.');
    const row = local ?? remote;
    if (!confirmed) await recordResolution(cfg.jobs, row, done);
    return { outcome: done ? 'confirmed' : 'reopened', company: row.company, role: row.role };
  }), db);
}

// A database folder is only a name, never an arbitrary path or download URL.
async function stageLetter(cfg, job) {
  const { folder } = job;
  if (!folder || folder.startsWith('.') || folder !== basename(folder)) return null;
  const dir = join(cfg.dir, folder);
  let files;
  try {
    if (!(await lstat(dir)).isDirectory()) return null;
    files = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const matches = files.filter(f => f.isFile() && /(?:^|\s)cover letter\.pdf$/i.test(f.name));
  if (matches.length !== 1) return null;
  const letter = await readFile(join(dir, matches[0].name));
  if (letter.subarray(0, 5).toString() !== '%PDF-') return null;
  const staging = join(cfg.privateDir, 'cover-letters');
  await mkdir(staging, { recursive: true, mode: 0o700 });
  const path = join(staging, job.attempt + '.pdf');
  await writeFile(path, letter, { flag: 'wx', mode: 0o600 });
  return path;
}

const needsReview = reason => ({
  outcome: 'needs-review', reason,
  nextAction: 'Verify the job in Neon and check for an existing submission before reopening.',
});

async function run(cfg, db, runner) {
  const history = await records(cfg.jobs);
  const sync = (job, entry) => saveOutcome(db, job, entry);
  const recovered = await reconcile(cfg.jobs, history, sync);
  if (recovered) return recovered;

  const { next, items } = await queue(db, history);
  if (!next) return { outcome: 'idle', reason: 'No eligible Neon jobs. Preview saved jobs and use --queue ID [URL].' };
  let resume, answers;
  if (next.status === 'ready') {
    resume = await readResume(cfg.resume);
    answers = await jsonFile(cfg.answers, {});
    if (!answers || typeof answers !== 'object' || Array.isArray(answers) ||
        !Object.values(answers).some(v => typeof v === 'string' && v.trim())) {
      throw Error('Add your saved answers to .autojob/answers.json before applying. No job claimed.');
    }
    if (!runner) checkCodex(cfg);
  }

  const claimed = await claimNext(db);
  if (!claimed) return { outcome: 'idle', reason: 'No queued job available to claim.' };
  const job = await claim(cfg.jobs, claimed);
  const item = items.find(i => i.job.id === job.id);
  if (!item || !Object.keys(item.job).every(key => item.job[key] === job[key])) {
    return finish(cfg.jobs, job, needsReview('Job changed during the claim.'), sync);
  }
  if (item.reason) return finish(cfg.jobs, job, needsReview(item.reason), sync);

  let coverLetter, result;
  try {
    coverLetter = await stageLetter(cfg, job);
    if (!resume || !resume.equals(await readFile(cfg.resume))) {
      result = needsReview('Résumé or job changed before submission.');
    } else if (!await startSubmission(db, job)) {
      result = needsReview('Neon job or claim changed before submission.');
    } else {
      await submitting(cfg.jobs, job);
      const execute = runner ?? applyWithCodex;
      result = parseOutcome(await execute(cfg, { job, answers, resume: cfg.resume, coverLetter }));
    }
  } catch (error) {
    result = needsReview(error?.code === '23505' ? 'Another job already has this posting key.'
      : error?.message?.startsWith('Codex could not') ? error.message
      : 'Could not safely complete the application. Check the employer portal before retrying.');
  } finally {
    if (coverLetter) await rm(coverLetter, { force: true });
  }
  return finish(cfg.jobs, job, result, sync);
}

export function application(cfg, { db, runner } = {}) {
  return withDatabase(cfg, tracker => exclusive(cfg.jobs, () => run(cfg, tracker, runner)), db);
}
