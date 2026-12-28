import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture, folder, header, row } from './fixture.js';
import { application } from '../src/worker.js';
import { applyPage } from '../src/browser.js';
import { records } from '../src/records.js';

let browser;
before(async () => { browser = await chromium.launch({ headless: process.env.AUTOJOB_TEST_HEADED !== '1' }); });
after(async () => { await browser?.close(); });

const heading = '<h1>Fiction Foods</h1><h2>Cashier — Dover, DE</h2>';
const form = heading + `<form method="post" action="/send" enctype="multipart/form-data">
<label>Full name<input name="name" required></label>
<label>Email<input name="email" required type="email"></label>
<label>Resume<input name="document" type="file" required></label>
<label>Cover Letter<input name="letter" type="file"></label>
<button type="submit">Submit Application</button>
</form>
<script>
// Chromium's intercepted request can omit disk-backed file parts. Serialize
// the native form data in the page so the test can inspect the actual bytes.
document.querySelector("form").addEventListener("submit", async event => {
  event.preventDefault();
  const form = event.target;
  const body = new Response(new FormData(form));
  const response = await fetch(form.action, {
    method:"POST", headers:body.headers, body:await body.arrayBuffer()
  });
  document.body.innerHTML = await response.text();
});
</script>`;

async function run(t, options = {}) {
  const cfg = await fixture(t);
  const page = await browser.newPage({ serviceWorkers: 'block' });
  t.after(() => page.close());
  const posts = [];
  const pdf = await readFile(cfg.resume);
  await writeFile(join(cfg.dir, folder, 'Fiction Resume Cover Letter.pdf'), Buffer.from('%PDF-1.4 fictional letter'));
  // The entire browser is offline. No request goes to an employer.
  await page.context().route('**/*', async route => {
    const request = route.request();
    if (request.method() === 'POST') {
      posts.push(request.postDataBuffer());
      return route.fulfill({ contentType: 'text/html', body: options.response ?? '<h1>Application received</h1>' });
    }
    if (request.url().endsWith('/form')) return route.fulfill({ contentType:'text/html', body:form });
    return route.fulfill({ contentType:'text/html', body:options.html ?? form });
  });
  const planner = async (_cfg, _job, pageData) => {
    if (options.change) await writeFile(join(cfg.dir, 'jobs.csv'), header + row.replace('Not applied', 'Applied'));
    if (pageData.fields[0]?.kind === 'link') return { verified:true, decision:'open', button:0, fills:[] };
    return { verified:true, decision:'submit', button:4, fills:[
      { field:0, answer:'fullName' }, { field:1, answer:'email' },
      { field:2, answer:options.upload ?? 'resume' }, { field:3, answer:'coverLetter' },
    ] };
  };
  const result = await application(cfg, { browser: params =>
    applyPage({ ...params, page, planner, confirmationTimeout:1400 }) });
  return { result, posts, pdf, cfg };
}

test('follow an application link, upload the exact project file and submit once', async t => {
  const { result, posts, pdf, cfg } = await run(t, { html: heading + '<a href="/form">Apply now</a>' });
  assert.equal(result.outcome, 'done', JSON.stringify(result));
  assert.equal(posts.length, 1);
  assert.ok(posts[0].includes('Robin Example'));
  assert.ok(posts[0].includes('robin@example.org'));
  assert.ok(posts[0].includes(pdf));
  assert.ok(posts[0].includes('fictional letter'));
  assert.ok(!posts[0].includes('Do not use me'));
  assert.equal((await application(cfg)).outcome, 'idle');
  assert.equal((await records(cfg.jobs))[0].confirmation, 'Application received');
});

test('lost response goes to review without another click', async t => {
  const { result, posts, cfg } = await run(t, { response:'<h1>Processing</h1>' });
  assert.equal(posts.length, 1);
  assert.equal(result.outcome, 'needs-review');
  assert.match(result.reason, /not confirmed/);
  assert.equal((await application(cfg)).outcome, 'idle');
});

for (const [name, options] of [
  ['tracker changed', { change:true }],
  ['CAPTCHA', { html:heading+'<p>Verify you are human</p>'+form }],
  ['wrong company', { html:form.replace('Fiction Foods', 'Other Business') }],
  ['partially matching company', { html:form.replace('Fiction Foods', 'Random Foods') }],
  ['wrong location', { html:form.replace('Dover', 'Chicago') }],
  ['sensitive field masquerading as a contact field', { html:form.replace('Full name', 'Social security number') }],
  ['missing required answer', { html:form.replace('</form>', '<input type="text" required></form>') }],
  ['cross-origin form', { html:form.replace('/send', 'https://other.example.org/send') }],
  ['method override', { html:form.replace('<button ', '<button formmethod="get" ') }],
  ['wrong upload mapping', { upload:'coverLetter' }],
  ['already submitted', { html:'<p>You have already applied</p>'+form }],
]) {
  test(name + ' prevents submission', async t => {
    const { result, posts } = await run(t, options);
    assert.equal(result.outcome, 'needs-review');
    assert.equal(posts.length, 0);
  });
}
