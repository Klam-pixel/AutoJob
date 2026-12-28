import { chromium } from 'playwright';
import { PDFDocument } from 'pdf-lib';
import { readFile } from 'node:fs/promises';
import { webUrl } from './queue.js';
import { planForm } from './codex.js';

const controls = 'input,textarea,select,button,a[href],[role=button]';
const submitLabel = /^(?:submit(?: (?:my |your |job )?application)?|send (?:my |your )?application|apply(?: now)?)$/i;
const success = /\b(?:thank you for applying|thanks for applying|thank you for (?:submitting )?your application|(?:your )?application (?:has been |was )?(?:successfully )?(?:submitted|received|sent)|we(?:'ve| have)? received your application)\b/i;
const challenge = /\b(?:captcha|verify (?:that )?you(?:'re| are) (?:a )?human|security check|verification code|access denied|unusual traffic|sign in to (?:apply|continue)|log in to (?:apply|continue)|automated (?:applications|submissions) (?:are )?(?:prohibited|not allowed))\b/i;
const review = (reason, nextAction = 'Check the application manually before reopening.') =>
  ({ outcome: 'needs-review', reason, nextAction });

export async function readResume(path) {
  try {
    const bytes = await readFile(path);
    if ((await PDFDocument.load(bytes, { updateMetadata: false })).getPageCount() < 1) throw Error();
    return bytes;
  } catch {
    throw Error(`Missing, unreadable or invalid résumé at ${path}. No job claimed.`);
  }
}

// Values, cookies, raw HTML and destination links are never sent to the planner.
async function inspect(page) {
  return page.evaluate(selector => {
    const tidy = s => (s || '').replace(/\s+/g, ' ').trim().slice(0, 160);
    const fields = [];
    for (const [index, e] of [...document.querySelectorAll(selector)].entries()) {
      const tag = e.tagName.toLowerCase();
      const kind = tag === 'a' ? 'link' : tag === 'button' || e.getAttribute('role') === 'button'
        ? 'button' : tag === 'input' ? e.type : tag;
      if (e.disabled || kind === 'hidden' || kind === 'reset') continue;
      if (kind !== 'file' && (!e.getClientRects().length || getComputedStyle(e).visibility === 'hidden')) continue;
      const label = tidy(e.getAttribute('aria-label') || e.labels?.[0]?.innerText ||
        (tag === 'input' && ['submit', 'button'].includes(kind) ? e.value : e.innerText) ||
        e.placeholder || e.name || e.id);
      if (kind === 'link' && !/\b(apply|application)\b/i.test(label)) continue;
      const form = e.form ?? e.closest('form');
      fields.push({ index, kind, label,
        form: form ? [...document.forms].indexOf(form) : -1,
        required: !!e.required || e.getAttribute('aria-required') === 'true' || label.endsWith('*'),
        ...(tag === 'select' && { options: [...e.options].map(o => tidy(o.text)) }),
        ...(kind === 'radio' && { group: e.name }),
      });
    }
    return { text: document.body.innerText.slice(0, 9000), fields };
  }, controls);
}

async function waitForPage(page) {
  await page.waitForLoadState('domcontentloaded');
  await page.locator('body').waitFor({ state: 'visible' });
  await page.waitForLoadState('networkidle', { timeout: 3500 }).catch(() => {});
}

const words = s => s.toLowerCase().normalize('NFKD').match(/[\p{L}\p{N}]+/gu) ?? [];
function identifiable(job, text) {
  if (!job.location) return false;
  const visible = new Set(words(text));
  return [job.company, job.role, job.location.split(',')[0]].every(value => {
    const tokens = words(value).filter(word => word.length > 1 &&
      !['inc','llc','ltd','the','and','of','at','co','for'].includes(word));
    return tokens.length && tokens.filter(word => visible.has(word)).length >= Math.ceil(tokens.length * 0.7);
  });
}

const contactLabels = {
  fullName: /^(?:(?:applicant|your|legal|full)\s+)*name\b/i,
  firstName: /\b(first|given)[ _-]*name\b/i,
  lastName: /\b(last[ _-]*name|surname|family name)\b/i,
  phone: /phone|mobile|cell|^tel$/i,
  email: /e[ -]?mail/i,
};

function checkPage(page, snapshot) {
  if (!webUrl(page.url())) return review('Unexpected destination.');
  if (challenge.test(snapshot.text) || snapshot.fields.some(f => f.kind === 'password')) {
    return review('Site requires human verification or login.', 'Complete the verification yourself.');
  }
  if (/already applied|already submitted an application/i.test(snapshot.text) || success.test(snapshot.text)) {
    return review('Possible prior submission.', 'Check your application history.');
  }
  if (/\b(no longer accepting applications|this (?:job|position|posting) (?:has expired|has been filled|is closed))\b/i.test(snapshot.text)) {
    return { outcome: 'failed', reason: 'Posting closed' };
  }
}

// Validate the entire plan before typing anything. Only configured values and
// two explicit file slots can be used, never free-form text from the model.
function bindings(plan, fields, button, answers) {
  const form = fields.filter(f => f.form === button.form);
  const mapping = new Map();
  if (!Array.isArray(plan.fills)) return null;
  for (const item of plan.fills) {
    const field = form.find(f => f.index === item.field);
    if (!field || mapping.has(field.index) || typeof item.answer !== 'string') return null;
    const key = item.answer;
    if (field.kind === 'file') {
      const expected = /cover[\s_-]*letter/i.test(field.label) ? 'coverLetter'
        : /résumé|resume|\bcv\b/i.test(field.label) ? 'resume' : null;
      if (key !== expected) return null;
      mapping.set(field.index, { field, key });
      continue;
    }
    if (!Object.hasOwn(answers, key) || !['text','email','tel','number','url','textarea','date','select','checkbox','radio'].includes(field.kind)) return null;
    if (Object.hasOwn(contactLabels, key) && !contactLabels[key].test(field.label)) return null;
    if (/(password|passcode|tax id|social security|bank account|credit card|\bssn\b)/i.test(field.label)) return null;
    const value = answers[key];
    if (field.kind === 'checkbox') {
      if (value !== true || !field.label || key !== field.label) return null;
    } else if (typeof value !== 'string' || !value.trim()) return null;
    if (field.kind === 'select' && !field.options.includes(value)) return null;
    if (field.kind === 'radio' && (!field.group || value !== field.label)) return null;
    mapping.set(field.index, { field, key, value });
  }
  for (const field of form) {
    if (['button','link','submit'].includes(field.kind) || mapping.has(field.index)) continue;
    if (field.kind === 'radio' && [...mapping.values()].some(m => m.field.group === field.group)) continue;
    if (field.required || (field.kind === 'file' && /résumé|resume|\bcv\b/i.test(field.label))) return null;
  }
  return [...mapping.values()];
}

async function fill(page, items, cfg, resume, loadLetter) {
  const uploads = [];
  for (const { field, key, value } of items) {
    const control = page.locator(controls).nth(field.index);
    if (field.kind === 'file') {
      if (key === 'resume') {
        await control.setInputFiles(cfg.resume);
        uploads.push({ control, expected: resume });
      } else {
        const buffer = await loadLetter();
        if (!buffer && !field.required) continue;
        if (!buffer || !buffer.subarray(0, 5).equals(Buffer.from('%PDF-'))) return review('Required cover letter unavailable.');
        await control.setInputFiles({ name: 'Cover Letter.pdf', mimeType: 'application/pdf', buffer });
        uploads.push({ control, expected: buffer });
      }
    } else if (field.kind === 'select') await control.selectOption({ label: value });
    else if (field.kind === 'checkbox' || field.kind === 'radio') await control.check();
    else await control.fill(value);
  }
  for (const { control, expected } of uploads) {
    const file = await control.evaluate(async el => el.files?.length === 1
      ? [...new Uint8Array(await el.files[0].arrayBuffer())] : []);
    if (!expected.equals(Buffer.from(file))) return review('Could not verify the attachment.');
  }
}

export async function applyPage({ page, cfg, job, resume, answers, loadLetter, beforeSubmit,
  planner = planForm, confirmationTimeout = 15000 }) {
  page.setDefaultTimeout(12000);
  await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
  for (let step = 0; step < 3; step++) {
    await waitForPage(page);
    const snapshot = await inspect(page);
    const stop = checkPage(page, snapshot);
    if (stop) return stop;
    if (await page.locator('iframe[title*="captcha" i]:visible').count()) return review('Human verification required.');
    if (!identifiable(job, snapshot.text)) return review('Cannot verify the employer, role and location.');
    const url = page.url();
    const plan = await planner(cfg, job, snapshot, answers);
    if (plan.verified !== true || plan.decision === 'review') return review(plan.reason || 'Job could not be verified.');
    if (plan.decision === 'closed') return { outcome: 'failed', reason: 'Posting closed' };
    const button = snapshot.fields.find(f => f.index === plan.button);
    const stable = async () => {
      const latest = await inspect(page);
      return url === page.url() && !checkPage(page, latest) && identifiable(job, latest.text) &&
        !await page.locator('iframe[title*="captcha" i]:visible').count() &&
        JSON.stringify(snapshot.fields) === JSON.stringify(latest.fields);
    };
    if (!button || !await stable()) return review('Page or controls changed.');
    const target = page.locator(controls).nth(button.index);
    if (plan.decision === 'open' && button.kind === 'link' && /\bapply\b/i.test(button.label)) {
      const href = webUrl(await target.evaluate(a => a.href));
      if (!href || href === url || step === 2) return review('Cannot identify a direct application form.');
      await page.goto(href, { waitUntil: 'domcontentloaded', timeout: 45000 });
      continue;
    }
    if (plan.decision !== 'submit' || !['button','submit'].includes(button.kind) ||
        !submitLabel.test(button.label) || button.form < 0) return review('Unsupported application flow.');
    const localForm = () => target.evaluate(el => {
      const form = el.form || el.closest('form');
      return form && new URL(el.formAction && el.hasAttribute('formaction') ? el.formAction : form.action).origin === location.origin &&
        (el.hasAttribute('formmethod') ? el.formMethod : form.method).toLowerCase() === 'post' &&
        !form.querySelector('input[type="password"]');
    });
    if (!await localForm()) return review('Unverified submission destination.');
    const items = bindings(plan, snapshot.fields, button, answers);
    if (!items?.length) return review('An answer, attachment, or consent needs review.');
    if (!items.some(item => item.key === 'resume') && /résumé|resume|\bcv\b/i.test(snapshot.text)) {
      return review('The form may be using a saved résumé.');
    }
    const failure = await fill(page, items, cfg, resume, loadLetter);
    if (failure) return failure;
    if (!await stable() || !await localForm() ||
        !await target.evaluate(el => (el.form || el.closest('form')).checkValidity())) return review('Form needs attention before submission.');
    if (!await beforeSubmit()) return review('Tracker or claim changed before submission.');
    if (!await stable() || !await localForm()) return review('Page changed before submission.');
    await target.click({ timeout: 10000 });
    const confirmation = page.getByText(success).first();
    await confirmation.waitFor({ state: 'visible', timeout: confirmationTimeout });
    const evidence = (await confirmation.innerText()).match(success)?.[0];
    if (!evidence) return review('Could not verify submission.');
    return { outcome: 'done', confirmation: evidence };
  }
  return review('Too many application steps.');
}

export async function applyBrowser(params) {
  const context = await chromium.launchPersistentContext(params.cfg.profile, {
    headless: false, acceptDownloads: false,
  });
  try {
    const page = context.pages()[0] ?? await context.newPage();
    return await applyPage({ ...params, page });
  } finally {
    await context.close().catch(() => {});
  }
}
