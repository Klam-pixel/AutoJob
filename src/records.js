import lockfile from 'proper-lockfile';
import { join } from 'node:path';
import { mkdir, readdir, unlink } from 'node:fs/promises';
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
  const entry = { ...job, startedAt: new Date().toISOString(), phase: 'preparing' };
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

// Write the evidence first. If Neon is unavailable, leave the journal in place
// so the next run only synchronizes the result and never repeats the browser run.
async function commit(dir, job, entry, sync) {
  const matched = job.tracker !== 'neon' || await sync(job, entry);
  await unlink(activePath(dir));
  if (!matched) return {
    ...entry, outcome: 'needs-review', reason: 'Neon attempt changed. Local result saved.',
    nextAction: 'Compare the archived result with Neon and the employer portal before any retry.',
  };
  return entry;
}

export async function finish(dir, job, result, sync) {
  const current = await active(dir);
  if (current?.attempt !== job.attempt || current.id !== job.id) {
    throw Error('Active claim changed. Check jobs/in-progress.json.');
  }
  if (!archives.includes(result.outcome) || (result.outcome === 'done' &&
      (current.phase !== 'submitting' || !result.confirmation))) throw Error('Invalid application result.');
  const { phase, ...fields } = current;
  const entry = { ...fields, ...result, finishedAt: new Date().toISOString() };
  await append(dir, entry);
  return commit(dir, current, entry, sync);
}

export async function reconcile(dir, history, sync) {
  const job = await active(dir);
  if (!job) return null;
  if (!job.id || !job.attempt) throw Error('Invalid active job. Check jobs/in-progress.json.');
  const archived = history.find(r => r.attempt === job.attempt && r.id === job.id);
  if (archived) {
    const result = await commit(dir, job, archived, sync);
    if (result !== archived) return result;
    return { outcome: 'recovered', reason: 'Recovered a previously archived result.', attempt: job.attempt };
  }
  return finish(dir, job, {
    outcome: 'needs-review',
    reason: job.phase === 'submitting' ? 'Submission interrupted. Outcome unknown.' : 'Interrupted worker.',
    nextAction: 'Check the employer portal for an existing submission before reopening.',
  }, sync);
}

// Called under the worker lock after resolving the matching Neon attempt.
export async function recordResolution(dir, entry, done) {
  if (done) {
    return append(dir, { ...entry, outcome: 'done', confirmation: 'Confirmed manually by user',
      finishedAt: new Date().toISOString() });
  }
  for (const type of ['needs-review', 'failed']) {
    for (const path of await files(dir, type)) {
      const rows = await jsonFile(path);
      const row = rows.find(r => r.attempt === entry.attempt && !r.reopenedAt);
      if (!row) continue;
      row.reopenedAt = new Date().toISOString();
      return saveJson(path, rows);
    }
  }
}
