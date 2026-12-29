import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Pool } from 'pg';
import { config, saveJson } from '../src/config.js';
import { withDatabase } from '../src/database.js';
import { fixture } from './fixture.js';

const url = 'postgresql://worker:fictional@db.example.org/jobs?sslmode=require&channel_binding=require';

test('project .env overrides private settings without exporting credentials', async t => {
  const { dir, privateDir } = await fixture(t);
  await saveJson(join(privateDir, 'config.json'), { model: 'default' });
  await writeFile(join(dir, '.env'), `DATABASE_URL="${url}" # test database
AUTOJOB_MODEL=file-model
CODEX_BIN="/example/Codex CLI"
`);
  const previous = process.env.DATABASE_URL;
  const cfg = await config(dir, {});
  assert.equal(cfg.databaseUrl, url);
  assert.equal(cfg.model, 'file-model');
  assert.equal(cfg.codex, '/example/Codex CLI');
  assert.ok(process.env.DATABASE_URL === previous);
  assert.ok(!JSON.stringify(cfg).includes(url));
  assert.ok(!Object.hasOwn({ ...cfg }, 'databaseUrl'));
});

test('shell values win and .env.example is never loaded as configuration', async t => {
  const { dir, privateDir } = await fixture(t);
  await saveJson(join(privateDir, 'config.json'), { model: 'default' });
  const content = `DATABASE_URL=${url}\nAUTOJOB_MODEL=file-model\n`;
  await writeFile(join(dir, '.env.example'), content);
  const defaults = await config(dir, {});
  assert.equal(defaults.databaseUrl, undefined);
  assert.equal(defaults.model, 'default');
  await assert.rejects(withDatabase(defaults, () => assert.fail()), /DATABASE_URL/);

  await writeFile(join(dir, '.env'), content);
  const shell = { DATABASE_URL: 'postgresql://db.example.org/other', AUTOJOB_MODEL: 'shell-model' };
  const cfg = await config(dir, shell);
  assert.equal(cfg.databaseUrl, shell.DATABASE_URL);
  assert.equal(cfg.model, shell.AUTOJOB_MODEL);
  const scheduled = await config(dir, { ...shell, AUTOJOB_SCHEDULED: '1', CODEX_BIN: '/example/cli' });
  assert.equal(scheduled.databaseUrl, url);
  assert.equal(scheduled.model, 'file-model');
  assert.equal(scheduled.codex, '/example/cli');
});

test('database errors are redacted, failed writes are never retried and pools close on failure', async t => {
  const query = t.mock.method(Pool.prototype, 'query', async () => {
    throw Object.assign(Error('Connection failed at ' + url), { code: 'ECONNRESET' });
  });
  const end = t.mock.method(Pool.prototype, 'end');
  const cfg = { databaseUrl: url };
  await assert.rejects(withDatabase(cfg, db => db.query('UPDATE example SET value = $1', [1])), error => {
    assert.equal(error.code, 'ECONNRESET');
    assert.doesNotMatch(error.message, /fictional|example\.org/);
    return true;
  });
  assert.equal(query.mock.callCount(), 1);
  assert.equal(end.mock.callCount(), 1);

  const failure = Error('Attempt changed');
  await assert.rejects(withDatabase(cfg, () => { throw failure; }), error => error === failure);
  assert.equal(end.mock.callCount(), 2);
});
