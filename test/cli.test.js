import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { root } from '../src/config.js';
import { applyWithCodex, checkCodex } from '../src/codex.js';
import { checkCodex as workerCheckCodex } from '../src/worker.js';
import { fixture, answers } from './fixture.js';

const script = join(root, 'run-apply-to-jobs.sh');
const job = {
  company: 'Fiction Foods',
  role: 'Cashier',
  location: 'Dover, DE',
  url: 'https://jobs.example.org/vacancy/99',
};

test('unknown or conflicting flags are rejected before a run', () => {
  for (const args of [['--watch','--aply'], ['--apply','--dry-run'], ['--reopen','not-a-job'], ['--run'],
    ['--queue'], ['--queue','-1'], ['--queue','3','--apply'], ['--queue','1','https://jobs.example.org','--apply']]) {
    const result = spawnSync(script, args, { encoding:'utf8', env: { ...process.env, DATABASE_URL: '' } });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Invalid arguments/);
  }
});

test('preview, live and review commands require a database and never fall back to files', () => {
  for (const mode of ['--dry-run', '--apply', '--review']) {
    const result = spawnSync(script, [mode], {
      encoding: 'utf8', env: { ...process.env, DATABASE_URL: '', AUTOJOB_SCHEDULED: '0' },
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /DATABASE_URL/);
  }
});

test('database check rejects empty or invalid URLs without exposing credentials', () => {
  for (const value of ['', 'https://worker:fictional-password@db.example.org/jobs']) {
    const result = spawnSync(process.execPath, [join(root, 'src/db-check.js')], {
      env: { DATABASE_URL: value }, encoding: 'utf8',
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /DATABASE_URL/);
    assert.doesNotMatch(result.stdout + result.stderr, /fictional-password/);
  }
});

test('worker re-exports the Codex availability check', () => {
  assert.equal(workerCheckCodex, checkCodex);
});

test('Codex adapter configures Playwright MCP, passes saved answers and validates the outcome', async t => {
  const cfg = await fixture(t);
  const previous = process.env.DATABASE_URL;
  process.env.DATABASE_URL = 'postgresql://worker:fake@db.example.org/jobs';
  t.after(() => {
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
  });
  cfg.codex = join(cfg.dir, 'Test Codex');
  cfg.model = 'test-model';
  await writeFile(cfg.codex, `#!/usr/bin/env node
const fs = require('node:fs');
const assert = require('node:assert/strict');
const args = process.argv.slice(2);
assert.equal(process.env.DATABASE_URL, undefined);
const expectedProfile = ${JSON.stringify(cfg.profile)};
const expectedResume = ${JSON.stringify(cfg.resume)};
assert.equal(args[0], 'exec');
assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');
assert.equal(args[args.indexOf('--model') + 1], 'test-model');
const schemaPath = args[args.indexOf('--output-schema') + 1];
const outputPath = args[args.indexOf('--output-last-message') + 1];
assert.ok(schemaPath && outputPath);
const configs = [];
for (let i = 0; i < args.length; i++) if (args[i] === '-c') configs.push(args[++i]);
const commandPrefix = 'mcp_servers.playwright.command=';
const commandEntry = configs.find(entry => entry.startsWith(commandPrefix));
assert.ok(commandEntry, 'missing Playwright MCP command config');
const command = JSON.parse(commandEntry.slice(commandPrefix.length));
assert.equal(typeof command, 'string');
assert.ok(command.length > 0);
const argsPrefix = 'mcp_servers.playwright.args=';
const argsEntry = configs.find(entry => entry.startsWith(argsPrefix));
assert.ok(argsEntry, 'missing Playwright MCP args config');
const mcpArgs = JSON.parse(argsEntry.slice(argsPrefix.length));
assert.ok(Array.isArray(mcpArgs));
assert.ok(mcpArgs.some(arg => typeof arg === 'string' && arg.includes('node_modules/@playwright/mcp/cli.js')));
assert.ok(mcpArgs.some(arg => typeof arg === 'string' && arg.includes('--ignore-roots')));
const profileIndex = mcpArgs.findIndex(arg => arg === '--user-data-dir' || arg.startsWith('--user-data-dir='));
assert.ok(profileIndex >= 0, 'missing --user-data-dir');
const profile = mcpArgs[profileIndex].includes('=')
  ? mcpArgs[profileIndex].slice(mcpArgs[profileIndex].indexOf('=') + 1)
  : mcpArgs[profileIndex + 1];
assert.equal(profile, expectedProfile);
assert.ok(mcpArgs.some(arg => typeof arg === 'string' && arg.startsWith('--output-dir')));
const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));
assert.equal(schema.type, 'object');
assert.deepEqual([...schema.properties.outcome.enum].sort(), ['done', 'failed', 'needs-review']);
for (const key of ['outcome', 'confirmation', 'reason', 'nextAction']) {
  assert.ok(schema.required.includes(key), 'schema must require ' + key);
  assert.equal(schema.properties[key].type, 'string');
}
assert.equal(schema.additionalProperties, false);
const raw = fs.readFileSync(0, 'utf8');
assert.ok(raw.includes('robin@example.org'));
assert.ok(raw.includes('Robin Example'));
assert.ok(raw.includes('Fiction Foods'));
assert.ok(raw.includes('Cashier'));
assert.ok(raw.includes(expectedResume));
const input = JSON.parse(raw.trim().split('\\n').pop());
assert.equal(input.mode, 'apply');
assert.equal(input.job.company, 'Fiction Foods');
assert.equal(input.job.role, 'Cashier');
assert.equal(input.job.location, 'Dover, DE');
assert.equal(input.job.url, 'https://jobs.example.org/vacancy/99');
assert.equal(input.answers.fullName, 'Robin Example');
assert.equal(input.answers.email, 'robin@example.org');
assert.equal(input.resumePath, expectedResume);
assert.equal(input.coverLetterPath, null);
fs.writeFileSync(outputPath, JSON.stringify({
  outcome: 'needs-review', confirmation: '', reason: 'Missing answer', nextAction: 'Review manually'
}));
`, { mode:0o700 });
  const result = await applyWithCodex(cfg, {
    job, answers, resume: cfg.resume, coverLetter: null,
  });
  assert.equal(result.outcome, 'needs-review');
  assert.equal(result.reason, 'Missing answer');
  assert.equal(result.nextAction, 'Review manually');
  assert.ok(!result.confirmation);
});

test('Codex adapter rejects a done outcome without confirmation', async t => {
  const cfg = await fixture(t);
  cfg.codex = join(cfg.dir, 'Test Codex');
  await writeFile(cfg.codex, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.writeFileSync(args[args.indexOf('--output-last-message') + 1], JSON.stringify({
  outcome: 'done', confirmation: '', reason: '', nextAction: ''
}));
`, { mode:0o700 });
  await assert.rejects(applyWithCodex(cfg, {
    job, answers, resume: cfg.resume, coverLetter: null,
  }), /Codex could not/);
});

test('agent defaults to preview with a ten-minute interval and explicit paths',
  { skip:process.platform !== 'darwin' }, () => {
    const xml = execFileSync(process.execPath, [join(root,'src/agent.js'),'print'],
      { env:{ ...process.env, DATABASE_URL:'postgresql://worker:fake@db.example.org/jobs', CODEX_BIN:'/example/Codex CLI' } });
    const plist = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert','json','-o','-','--','-'],{ input:xml }));
    assert.deepEqual(plist.ProgramArguments, ['/bin/bash',script,'--dry-run']);
    assert.equal(plist.StartInterval, 600);
    assert.equal(plist.EnvironmentVariables.CODEX_BIN, '/example/Codex CLI');
    assert.equal(plist.EnvironmentVariables.DATABASE_URL, undefined);
    assert.equal(plist.EnvironmentVariables.AUTOJOB_SCHEDULED, '1');
    assert.match(plist.EnvironmentVariables.PATH, /\/opt\/homebrew\/bin/);
  });
