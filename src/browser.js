import { PDFDocument } from 'pdf-lib';
import { readFile } from 'node:fs/promises';

export async function readResume(path) {
  try {
    const bytes = await readFile(path);
    if ((await PDFDocument.load(bytes, { updateMetadata: false })).getPageCount() < 1) throw Error();
    return bytes;
  } catch {
    throw Error(`Missing, unreadable or invalid résumé at ${path}. No job claimed.`);
  }
}
