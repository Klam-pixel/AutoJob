import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { PGlite } from '@electric-sql/pglite';
import { config, saveJson } from '../src/config.js';

export const folder = '2026-12-20_Fiction_Cashier';
export const listing = 'https://jobs.example.org/vacancy/99';
export const answers = { fullName: 'Robin Example', email: 'robin@example.org' };

export async function createTracker() {
  const db = new PGlite();
  await db.exec(await readFile(new URL('../db/schema.sql', import.meta.url), 'utf8'));
  return db;
}

export async function addJob(db, overrides = {}) {
  const values = {
    company: 'Fiction Foods', role: 'Cashier', location: 'Dover, DE', folder,
    job_url: listing, automation_status: 'queued', ...overrides,
  };
  const columns = Object.keys(values);
  const params = columns.map((_, i) => '$' + (i + 1));
  const { rows } = await db.query(`
    INSERT INTO applications (${columns.join(', ')}) VALUES (${params.join(', ')})
    RETURNING id::text`, Object.values(values));
  return rows[0].id;
}

export async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'AutoJob fixture '));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cfg = await config(dir, {});
  const pdf = await PDFDocument.create();
  pdf.addPage().drawText('Fictional resume');
  await writeFile(cfg.resume, await pdf.save());
  await saveJson(cfg.answers, answers);
  await mkdir(join(dir, folder));
  await writeFile(join(dir, folder, 'Someone Resume.pdf'), 'Do not use me');
  return cfg;
}
