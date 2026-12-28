import { mkdir, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { jsonFile } from './config.js';
import { queue, stillCurrent } from './queue.js';
import { active, records, exclusive, claim, submitting, finish, reconcile } from './records.js';
import { readResume } from './browser.js';
import { openSource } from './source.js';
import { applyWithCodex, checkCodex } from './codex.js';

export { checkCodex };

export async function preview(cfg) {
  const source = await openSource(cfg);
  const history = await records(cfg.jobs);
  const current = await active(cfg.jobs);
  if (current) history.push(current);
  return queue(source, history);
}

export async function application(cfg, options = {}) {
  const source = options.source ?? await openSource(cfg, true);
  if (source.snapshot) throw Error('A snapshot cannot be used for applications.');
  return exclusive(cfg.jobs, async () => {
    const history = await records(cfg.jobs);
    const recovered = await reconcile(cfg.jobs, history);
    if (recovered) return recovered;
    const { next } = await queue(source, history);
    if (!next) return { outcome: 'idle' };
    const resume = await readResume(cfg.resume);
    let answers;
    if (next.status === 'ready') {
      answers = await jsonFile(cfg.answers, {});
      if (!answers || typeof answers !== 'object' || Array.isArray(answers) ||
          !Object.values(answers).some(v => typeof v === 'string' && v.trim())) {
        throw Error('Add your saved answers to .autojob/answers.json before applying. No job claimed.');
      }
      if (!options.runner) checkCodex(cfg);
    }
    const job = await claim(cfg.jobs, next.job);
    if (next.status === 'needs-review') {
      return finish(cfg.jobs, job, { outcome: 'needs-review', reason: next.reason,
        nextAction: 'Verify the tracker and supply a unique job folder and listing link.' });
    }
    let coverLetter = null;
    let started = false;
    let result;
    try {
      if (!await stillCurrent(source, job)) {
        result = {
          outcome: 'needs-review',
          reason: 'Tracker or listing changed before submission.',
          nextAction: 'Check the tracker row and listing, then reopen the job if it is still correct.',
        };
      } else {
        let letter;
        try {
          letter = await source.letter({ id: job.id, name: job.folder });
        } catch {
          result = {
            outcome: 'needs-review',
            reason: 'Could not read the job cover letter.',
            nextAction: 'Check the job folder and Drive access, then reopen the job.',
          };
        }
        if (!result && Buffer.isBuffer(letter) && letter.subarray(0, 5).equals(Buffer.from('%PDF-'))) {
          const dir = resolve(cfg.privateDir, 'cover-letters');
          await mkdir(dir, { recursive: true, mode: 0o700 });
          const path = resolve(dir, `${job.attempt}.pdf`);
          await writeFile(path, letter, { flag: 'wx', mode: 0o600 });
          coverLetter = path;
        }
        if (!result) {
          await submitting(cfg.jobs, job);
          started = true;
          const runner = options.runner ?? applyWithCodex;
          result = await runner(cfg, { job, answers, resume: cfg.resume, coverLetter });
        }
      }
    } catch (error) {
      const reason = error?.message?.startsWith('Codex could not') ? error.message
        : `Could not safely complete the application (${error?.name}).`;
      result = {
        outcome: 'needs-review',
        reason,
        nextAction: started
          ? 'Check the employer portal or confirmation email before any retry.'
          : 'Inspect the listing and application manually.',
      };
    } finally {
      if (coverLetter) await rm(coverLetter, { force: true });
    }
    return finish(cfg.jobs, job, result);
  });
}
