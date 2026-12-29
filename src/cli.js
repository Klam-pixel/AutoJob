import { config } from './config.js';
import { webUrl } from './queue.js';
import { application, enqueue, preview, resolveReview, review } from './worker.js';
import { setTimeout as wait } from 'node:timers/promises';

process.umask(0o077);

const help = `AutoJob
  ./run-apply-to-jobs.sh [--dry-run]  Preview queued and saved Neon jobs (default)
  ./run-apply-to-jobs.sh --queue ID [URL]  Queue an idle saved job, supplying a missing listing if needed
  ./run-apply-to-jobs.sh --apply      Attempt one live application
  ./run-apply-to-jobs.sh --watch [--dry-run | --apply]  Repeat every 10 minutes in Terminal
  ./run-apply-to-jobs.sh --review     Show unresolved attempts
  ./run-apply-to-jobs.sh --mark-done ATTEMPT_ID   Confirm a manual submission
  ./run-apply-to-jobs.sh --reopen ATTEMPT_ID      Confirm no submission and allow a retry
Append --json for machine-readable results.`;

const clean = value => String(value).replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ');
const title = job => clean(`${job.company} — ${job.role}`);

function displayPreview(report) {
  console.log('AutoJob • Preview • ' + report.source);
  console.log(`${report.total} rows | ${report.items.length} queued | ${report.idle.length} saved and idle | ${report.history} excluded`);
  const describe = job => `#${job.id} ${title(job)}${job.location ? ' • ' + clean(job.location) : ''}`;
  console.log('Next: ' + (report.next ? describe(report.next.job) : 'No queued jobs'));
  for (const item of report.items) {
    console.log('  ' + item.status.padEnd(13) + describe(item.job) + (item.reason ? ' — ' + clean(item.reason) : ''));
  }
  if (report.idle.length) {
    console.log('Saved jobs • use --queue ID or --queue ID "https://..." for a missing link');
    for (const job of report.idle) console.log('  ' + describe(job) + (job.url ? '' : ' • needs listing URL'));
  }
  console.log('No browser opened. No applications or records changed.');
}

function displayResult(r) {
  console.log([r.outcome, r.company && title(r), r.reason, r.nextAction, r.attempt].filter(Boolean).map(clean).join(' • '));
}

async function main(args) {
  if (args[0] === '--watch') {
    const mode = args[1] ?? '--dry-run';
    if (args.length > 2 || !['--dry-run', '--apply'].includes(mode)) throw Error('Invalid arguments.\n' + help);
    console.log('AutoJob foreground timer • ' + mode + ' every 10 minutes. Press Ctrl-C to stop.');
    const interval = 600_000;
    for (;;) {
      const start = Date.now();
      try { await main([mode]); }
      catch (error) { console.error('AutoJob: ' + error.message); }
      const elapsed = Date.now() - start;
      await wait(interval - (elapsed % interval));
    }
  }
  const json = args.at(-1) === '--json';
  if (json) args.pop();
  const [mode = '--dry-run', id, link] = args;
  const update = ['--mark-done', '--reopen'].includes(mode);
  let valid = args.length <= 1 && ['--dry-run', '--apply', '--review', '--help'].includes(mode);
  if (update) valid = args.length === 2 && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id);
  if (mode === '--queue') {
    valid = /^[1-9]\d{0,18}$/.test(id) && (args.length === 2 || (args.length === 3 && webUrl(link)));
  }
  if (!valid) throw Error('Invalid arguments.\n' + help);
  if (mode === '--help') return console.log(help);
  const cfg = await config();
  let result;
  if (mode === '--dry-run') result = await preview(cfg);
  if (mode === '--apply') result = await application(cfg);
  if (mode === '--queue') result = await enqueue(cfg, id, link);
  if (update) result = await resolveReview(cfg, id, mode === '--mark-done');
  if (mode === '--review') result = await review(cfg);
  if (json) return console.log(JSON.stringify(result));
  if (mode === '--dry-run') return displayPreview(result);
  if (mode === '--review') {
    if (!result.length) console.log('No unresolved attempts.');
    for (const row of result) {
      displayResult(row);
      if (row.url) console.log('  ' + clean(row.url));
    }
    return;
  }
  displayResult(result);
}

main(process.argv.slice(2)).catch(e => {
  console.error('AutoJob: ' + e.message);
  process.exitCode = 1;
});
