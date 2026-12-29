import { execFile, execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { root } from './config.js';

const object = properties => ({
  type: 'object', properties, required: Object.keys(properties), additionalProperties: false,
});

const outcomeSchema = object({
  outcome: { type: 'string', enum: ['done', 'needs-review', 'failed'] },
  confirmation: { type: 'string' },
  reason: { type: 'string' },
  nextAction: { type: 'string' },
});

const OUTCOMES = ['done', 'needs-review', 'failed'];
const unavailable = 'Codex could not produce an application result. Check CODEX_BIN, sign-in and the selected model.';

function runnerEnv() {
  const { DATABASE_URL, ...env } = process.env;
  return env;
}

export function checkCodex(cfg) {
  try {
    execFileSync(cfg.codex, ['login', 'status'], { env: runnerEnv(), timeout: 15000, stdio: 'pipe' });
  } catch {
    throw Error('Codex CLI unavailable or signed out. Check CODEX_BIN and codex login status.');
  }
}

export function parseOutcome(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error(unavailable);
  const outcome = typeof raw.outcome === 'string' ? raw.outcome.trim() : '';
  if (!OUTCOMES.includes(outcome)) throw Error('Codex could not produce a valid application outcome.');
  const confirmation = typeof raw.confirmation === 'string' ? raw.confirmation.trim() : '';
  let reason = typeof raw.reason === 'string' ? raw.reason.trim() : '';
  const nextAction = typeof raw.nextAction === 'string' ? raw.nextAction.trim() : '';
  if (outcome === 'done') {
    if (!confirmation) throw Error('Codex could not confirm the submission.');
  } else if (!reason) {
    reason = outcome === 'needs-review' ? 'Application requires manual review.' : 'Application could not be completed.';
  }
  return {
    outcome,
    ...(confirmation && { confirmation }),
    ...(reason && { reason }),
    ...(nextAction && { nextAction }),
  };
}

function execute(binary, args, input, cwd) {
  return new Promise((resolve, reject) => {
    const child = execFile(binary, args, {
      cwd, env: runnerEnv(), timeout: 600000, maxBuffer: 2e6, killSignal: 'SIGKILL',
    }, error => {
      if (error) reject(Error(unavailable));
      else resolve();
    });
    child.stdin.on('error', () => {}); // An early exit is handled above.
    child.stdin.end(input);
  });
}

function mcpConfig(cfg) {
  const mcpOutput = join(cfg.privateDir, 'mcp');
  return {
    mcpOutput,
    args: [
      join(root, 'node_modules/@playwright/mcp/cli.js'),
      '--ignore-roots',
      '--user-data-dir', cfg.profile,
      '--output-dir', mcpOutput,
    ],
  };
}

export async function applyWithCodex(cfg, { job, answers, resume, coverLetter }) {
  const { mcpOutput, args: mcpArgs } = mcpConfig(cfg);
  await mkdir(cfg.privateDir, { recursive: true, mode: 0o700 });
  await mkdir(mcpOutput, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(join(tmpdir(), 'autojob-apply-'));
  try {
    const rules = await readFile(join(root, 'codex/skills/Apply_to_job.md'), 'utf8');
    const output = join(dir, 'result.json');
    const format = join(dir, 'schema.json');
    await writeFile(format, JSON.stringify(outcomeSchema));
    const args = [
      'exec', '--skip-git-repo-check', '--ephemeral', '--sandbox', 'read-only',
      '--web-search', 'disabled', '--no-subagents', '--no-read-memories',
      '--ignore-user-config', '--disable', 'shell_tool', '--disable', 'unified_exec',
      '--disable', 'apps', '--disable', 'in_app_browser', '--effort', 'high',
      '-c', `mcp_servers.playwright.command=${JSON.stringify(process.execPath)}`,
      '-c', `mcp_servers.playwright.args=${JSON.stringify(mcpArgs)}`,
      '--output-schema', format, '--output-last-message', output,
    ];
    if (cfg.model) args.push('--model', cfg.model);
    const input = {
      mode: 'apply',
      job: { company: job.company, role: job.role, location: job.location, url: job.url },
      answers,
      resumePath: resume,
      coverLetterPath: coverLetter || null,
    };
    await execute(cfg.codex, [...args, '-'], rules + '\n' + JSON.stringify(input), cfg.dir);
    let raw;
    try {
      raw = JSON.parse(await readFile(output, 'utf8'));
    } catch {
      throw Error(unavailable);
    }
    return parseOutcome(raw);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
