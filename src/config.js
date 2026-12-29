import { readFile, mkdir, rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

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

async function envFile(dir) {
  try {
    return parseEnv(await readFile(join(dir, '.env'), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

export async function config(dir = root, overrides = process.env) {
  // Keep file credentials local to AutoJob, out of child process environments.
  const file = await envFile(dir);
  // Scheduled runs use the project settings checked at installation, even if
  // launchd has inherited a shell override for a different database.
  const env = overrides.AUTOJOB_SCHEDULED === '1' ? file : { ...file, ...overrides };
  const privateDir = join(dir, '.autojob');
  const settings = await jsonFile(join(privateDir, 'config.json'), {});
  const cfg = {
    dir, privateDir, jobs: join(dir, 'jobs'), resume: join(dir, resumeName),
    model: env.AUTOJOB_MODEL || settings.model,
    codex: overrides.CODEX_BIN || env.CODEX_BIN || settings.codex || 'codex',
    answers: join(privateDir, 'answers.json'),
    profile: join(privateDir, 'browser'),
  };
  // Omit the connection string from logs, object spreads and JSON.
  Object.defineProperty(cfg, 'databaseUrl', { value: env.DATABASE_URL });
  return cfg;
}
