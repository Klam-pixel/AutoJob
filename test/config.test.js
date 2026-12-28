import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { config, saveJson } from '../src/config.js';
import { preview } from '../src/worker.js';
import { fixture } from './fixture.js';

const url = 'postgresql://worker:fictional@db.example.org/jobs?sslmode=require&channel_binding=require';

test('project .env overrides private settings without exporting credentials or changing previews', async t => {
  const { dir, privateDir } = await fixture(t);
  await saveJson(join(privateDir, 'config.json'), { trackerPath: 'other.csv', model: 'default' });
  await writeFile(join(dir, '.env'), `DATABASE_URL="${url}" # test database
AUTOJOB_TRACKER_PATH=jobs.csv
AUTOJOB_TRACKER_ID=example
AUTOJOB_MODEL=file-model
CODEX_BIN="/example/Codex CLI"
`);
  const previous = process.env.DATABASE_URL;
  const cfg = await config(dir, {});
  assert.equal(cfg.databaseUrl, url);
  assert.equal(cfg.trackerPath, join(dir, 'jobs.csv'));
  assert.equal(cfg.trackerId, 'example');
  assert.equal(cfg.model, 'file-model');
  assert.equal(cfg.codex, '/example/Codex CLI');
  assert.ok(process.env.DATABASE_URL === previous);
  assert.ok(!JSON.stringify(cfg).includes(url));
  const report = await preview(cfg);
  assert.equal(report.next.status, 'ready');
  assert.ok(!JSON.stringify(report).includes(url));
});

test('shell values win and .env.example is never loaded as configuration', async t => {
  const { dir, privateDir } = await fixture(t);
  await saveJson(join(privateDir, 'config.json'), { model: 'default' });
  const content = `DATABASE_URL=${url}\nAUTOJOB_MODEL=file-model\n`;
  await writeFile(join(dir, '.env.example'), content);
  const defaults = await config(dir, {});
  assert.equal(defaults.databaseUrl, undefined);
  assert.equal(defaults.model, 'default');

  await writeFile(join(dir, '.env'), content);
  const shell = { DATABASE_URL: 'postgresql://db.example.org/other', AUTOJOB_MODEL: 'shell-model' };
  const cfg = await config(dir, shell);
  assert.equal(cfg.databaseUrl, shell.DATABASE_URL);
  assert.equal(cfg.model, shell.AUTOJOB_MODEL);
});
