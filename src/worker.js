import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { jsonFile } from './config.js';
import { queue, stillCurrent } from './queue.js';
import { active, records, exclusive, claim, submitting, finish, reconcile } from './records.js';
import { applyBrowser, readResume } from './browser.js';
import { openSource } from './source.js';

export async function preview(cfg) {
  const source = await openSource(cfg);
  const history = await records(cfg.jobs);
  const current = await active(cfg.jobs);
  if (current) history.push(current);
  return queue(source, history);
}

export function checkCodex(cfg) {
  try {
    execFileSync(cfg.codex, ['login', 'status'], { timeout: 15000, stdio: 'pipe' });
  } catch {
    throw Error('Codex CLI unavailable or signed out. Check CODEX_BIN and codex login status.');
  }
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
      if (!options.browser) checkCodex(cfg);
    }
    const job = await claim(cfg.jobs, next.job);
    if (next.status === 'needs-review') {
      return finish(cfg.jobs, job, { outcome: 'needs-review', reason: next.reason,
        nextAction: 'Verify the tracker and supply a unique job folder and listing link.' });
    }
    let attempted = false;
    let result;
    try {
      const browser = options.browser ?? applyBrowser;
      result = await browser({
        cfg, job, answers, resume,
        loadLetter: () => source.letter({ id: job.id, name: job.folder }),
        beforeSubmit: async () => {
          if (attempted || !await stillCurrent(source, job)) return false;
          if (!resume.equals(await readFile(cfg.resume))) return false;
          await submitting(cfg.jobs, job);
          attempted = true;
          return true;
        },
      });
    } catch (error) {
      const reason = attempted ? 'Submission not confirmed. It may have gone through.'
        : error.message.startsWith('Codex could not') ? error.message
        : 'Could not safely complete the form (' + error.name + ').';
      result = { outcome: 'needs-review', reason,
        nextAction: attempted ? 'Check the employer portal or confirmation email before any retry.'
          : 'Inspect the listing and application manually.' };
    }
    return finish(cfg.jobs, job, result);
  });
}
