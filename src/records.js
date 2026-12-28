import lockfile from 'proper-lockfile';
import { join } from 'node:path';
import { mkdir, readdir, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { jsonFile, saveJson } from './config.js';

const archives = ['done', 'needs-review', 'failed'];
const activePath = dir => join(dir, 'in-progress.json');

export async function exclusive(dir, fn) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  let release;
  try {
    release = await lockfile.lock(dir, { lockfilePath: join(dir, '.lock'), stale: 120000, update: 10000 });
  } catch (error) {
    if (error.code === 'ELOCKED') return { outcome: 'busy' };
    throw error;
  }
  try { return await fn(); } finally { await release(); }
}

async function files(dir, type) {
  try {
    return (await readdir(join(dir, type))).filter(n => /^\d{4}-\d\d-\d\d\.json$/.test(n))
      .sort().map(name => join(dir, type, name));
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
}

export async function records(dir) {
  const list = [];
  for (const kind of archives) {
    for (const path of await files(dir, kind)) {
      const rows = await jsonFile(path);
      if (!Array.isArray(rows) || rows.some(row => !row?.id || !row.attempt || row.outcome !== kind)) {
        throw Error('Invalid job archive: ' + path);
      }
      list.push(...rows);
    }
  }
  return list;
}

export const active = dir => jsonFile(activePath(dir), null);

export async function claim(dir, job) {
  const entry = { ...job, attempt: randomUUID(), startedAt: new Date().toISOString(), phase: 'preparing' };
  await saveJson(activePath(dir), entry);
  return entry;
}

export async function submitting(dir, job) {
  const current = await active(dir);
  if (current?.attempt !== job.attempt || current.phase !== 'preparing' ||
      JSON.stringify(current) !== JSON.stringify(job)) throw Error('Active claim changed.');
  await saveJson(activePath(dir), { ...job, phase: 'submitting' });
}

function today() {
  const date = new Date();
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(n => String(n).padStart(2, '0')).join('-');
}

async function append(dir, entry) {
  const path = join(dir, entry.outcome, today() + '.json');
  const rows = await jsonFile(path, []);
  await saveJson(path, [...rows, entry]);
}

export async function finish(dir, job, result) {
  const current = await active(dir);
  if (current?.attempt !== job.attempt) throw Error('Active claim changed. Check jobs/in-progress.json.');
  if (!archives.includes(result.outcome) || (result.outcome === 'done' &&
      (current.phase !== 'submitting' || !result.confirmation))) throw Error('Invalid application result.');
  const { phase, ...fields } = current;
  const entry = { ...fields, ...result, finishedAt: new Date().toISOString() };
  await append(dir, entry);
  await unlink(activePath(dir));
  return entry;
}

export async function reconcile(dir, history) {
  const job = await active(dir);
  if (!job) return null;
  if (!job.id || !job.attempt) throw Error('Invalid active job. Check jobs/in-progress.json.');
  if (history.some(r => r.attempt === job.attempt)) {
    await unlink(activePath(dir));
    return { outcome: 'recovered', reason: 'Cleared a previously archived claim.' };
  }
  return finish(dir, job, {
    outcome: 'needs-review',
    reason: job.phase === 'submitting' ? 'Submission interrupted. Outcome unknown.' : 'Interrupted worker.',
    nextAction: 'Check the employer portal for an existing submission before reopening.',
  });
}

// Preserve the original record. A new attempt always gets a different UUID.
export async function resolveReview(dir, attempt, done) {
  return exclusive(dir, async () => {
    const history = await records(dir);
    if (history.some(r => r.outcome === 'done' && r.attempt === attempt)) throw Error('Already confirmed.');
    for (const type of ['needs-review', 'failed']) {
      for (const path of await files(dir, type)) {
        const rows = await jsonFile(path);
        const row = rows.find(r => r.attempt === attempt && !r.reopenedAt);
        if (!row) continue;
        if (done) {
          await append(dir, { ...row, outcome: 'done', confirmation: 'Confirmed manually by user',
            finishedAt: new Date().toISOString() });
        } else {
          row.reopenedAt = new Date().toISOString();
          await saveJson(path, rows);
        }
        return { outcome: done ? 'confirmed' : 'reopened', company: row.company, role: row.role };
      }
    }
    throw Error('No unresolved attempt with that ID.');
  });
}
