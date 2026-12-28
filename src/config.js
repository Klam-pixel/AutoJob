import { readFile, mkdir, rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('../', import.meta.url));
export const resumeName = 'Kyle Meister Resume.pdf';

export async function jsonFile(path, fallback) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' && arguments.length === 2) return fallback;
    if (error instanceof SyntaxError) throw Error(`Invalid JSON in ${path}`);
    throw error;
  }
}

export async function saveJson(path, data) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = path + '.' + randomUUID() + '.tmp';
  await writeFile(tmp, JSON.stringify(data, null, 2) + '\n', {
    flag: 'wx', mode: 0o600, flush: true,
  });
  await rename(tmp, path);
}

export async function config(dir = root, env = process.env) {
  const privateDir = join(dir, '.autojob');
  const settings = await jsonFile(join(privateDir, 'config.json'), {});
  const csv = env.AUTOJOB_TRACKER_PATH || settings.trackerPath;
  return {
    dir, privateDir, jobs: join(dir, 'jobs'), resume: join(dir, resumeName),
    trackerPath: csv ? resolve(dir, csv) : null,
    trackerId: env.AUTOJOB_TRACKER_ID || settings.trackerId,
    model: env.AUTOJOB_MODEL || settings.model,
    codex: env.CODEX_BIN || settings.codex || 'codex',
    answers: join(privateDir, 'answers.json'),
    profile: join(privateDir, 'browser'),
  };
}
