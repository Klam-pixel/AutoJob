import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { root } from './config.js';

const object = properties => ({
  type: 'object', properties, required: Object.keys(properties), additionalProperties: false,
});
const schema = object({
  decision: { type: 'string', enum: ['open', 'submit', 'closed', 'review'] },
  verified: { type: 'boolean' },
  button: { type: 'integer' },
  fills: { type: 'array', items: object({ field: { type: 'integer' }, answer: { type: 'string' } }) },
  reason: { type: 'string' },
});

function execute(binary, args, input, cwd) {
  return new Promise((resolve, reject) => {
    const child = execFile(binary, args, {
      cwd, timeout: 120000, maxBuffer: 2e6, killSignal: 'SIGKILL',
    }, error => {
      if (error) reject(Error('Codex could not produce a form plan. Check CODEX_BIN, sign-in and the selected model.'));
      else resolve();
    });
    child.stdin.on('error', () => {}); // An early exit is handled above.
    child.stdin.end(input);
  });
}

// Codex maps visible controls to answer names. It never sees saved values or
// controls the browser, job files, Drive client or final submit click.
export async function planForm(cfg, job, page, answers) {
  const dir = await mkdtemp(join(tmpdir(), 'autojob-plan-'));
  try {
    const rules = await readFile(join(root, 'codex/skills/Apply_to_job.md'), 'utf8');
    const output = join(dir, 'decision.json');
    const format = join(dir, 'schema.json');
    await writeFile(format, JSON.stringify(schema));
    const args = ['exec', '--skip-git-repo-check', '--ephemeral', '--sandbox', 'read-only',
      '--web-search', 'disabled', '--no-subagents', '--no-read-memories',
      '--disable', 'shell_tool', '--disable', 'unified_exec', '--disable', 'apps',
      '--disable', 'in_app_browser', '--ignore-user-config', '--effort', 'high',
      '--output-schema', format, '--output-last-message', output];
    if (cfg.model) args.push('--model', cfg.model);
    const input = {
      job: { company: job.company, role: job.role, location: job.location },
      page, answerKeys: Object.keys(answers),
    };
    await execute(cfg.codex, [...args, '-'], rules + '\n' + JSON.stringify(input), dir);
    return JSON.parse(await readFile(output, 'utf8'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
