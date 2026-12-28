import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { config, saveJson } from '../src/config.js';

export const header = 'company,role,folder,applied_date,status\n';
export const folder = '2026-12-20_Fiction_Cashier';
export const row = 'Fiction Foods,Cashier,' + folder + ',,Not applied\n';
export const listing = '**Listing:** https://jobs.example.org/vacancy/99\n**Location:** Dover, DE';
export const answers = { fullName: 'Robin Example', email: 'robin@example.org' };

export async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'AutoJob fixture '));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cfg = await config(dir, {});
  const pdf = await PDFDocument.create();
  pdf.addPage().drawText('Fictional resume');
  await writeFile(cfg.resume, await pdf.save());
  await saveJson(cfg.answers, answers);
  await writeFile(join(dir, 'jobs.csv'), header + row);
  await mkdir(join(dir, folder));
  await writeFile(join(dir, folder, 'job_description.md'), listing);
  await writeFile(join(dir, folder, 'Someone Resume.pdf'), 'Do not use me');
  return cfg;
}
