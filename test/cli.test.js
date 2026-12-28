import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { root } from '../src/config.js';
import { planForm } from '../src/codex.js';
import { fixture, answers } from './fixture.js';

const script = join(root, 'run-apply-to-jobs.sh');

test('unknown or conflicting flags are rejected before a run', () => {
  for (const args of [['--watch','--aply'], ['--apply','--dry-run'], ['--reopen','not-a-job'], ['--run']]) {
    const result = spawnSync(script, args, { encoding:'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /AutoJob/);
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

test('Codex adapter provides field keys only and reads the structured decision', async t => {
  const cfg = await fixture(t);
  cfg.codex = join(cfg.dir, 'Test Planner');
  cfg.model = 'test-model';
  await writeFile(cfg.codex, `#!/usr/bin/env node
const fs = require('node:fs');
const assert = require('node:assert/strict');
const args = process.argv.slice(2);
assert.equal(args[0], 'exec');
assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');
assert.equal(args[args.indexOf('--model') + 1], 'test-model');
const schema = JSON.parse(fs.readFileSync(args[args.indexOf('--output-schema') + 1], 'utf8'));
const input = fs.readFileSync(0, 'utf8');
assert.ok(!input.includes('robin@example.org') && !input.includes('Robin Example'));
assert.ok(!input.includes('PRIVATE_URL'));
assert.deepEqual(JSON.parse(input.trim().split('\\n').pop()).answerKeys, ['fullName','email']);
assert.equal(schema.additionalProperties, false);
fs.writeFileSync(args[args.indexOf('--output-last-message') + 1], JSON.stringify({
  decision:'review', verified:false, button:-1, fills:[], reason:'Missing answer'
}));
`, { mode:0o700 });
  const result = await planForm(cfg, { company:'Fiction', role:'Example', url:'PRIVATE_URL' }, { fields:[] }, answers);
  assert.equal(result.decision, 'review');
});

test('agent defaults to preview with a ten-minute interval and explicit paths',
  { skip:process.platform !== 'darwin' }, () => {
    const xml = execFileSync(process.execPath, [join(root,'src/agent.js'),'print'],
      { env:{ ...process.env, CODEX_BIN:'/example/Codex CLI' } });
    const plist = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert','json','-o','-','--','-'],{ input:xml }));
    assert.deepEqual(plist.ProgramArguments, ['/bin/bash',script,'--dry-run']);
    assert.equal(plist.StartInterval, 600);
    assert.equal(plist.EnvironmentVariables.CODEX_BIN, '/example/Codex CLI');
    assert.match(plist.EnvironmentVariables.PATH, /\/opt\/homebrew\/bin/);
  });
