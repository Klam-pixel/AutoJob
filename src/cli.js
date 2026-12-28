import { config } from './config.js';
import { records, resolveReview } from './records.js';
import { application, preview } from './worker.js';
import { setTimeout as wait } from 'node:timers/promises';

process.umask(0o077);

const help = `AutoJob
  ./run-apply-to-jobs.sh [--dry-run]  Preview the queue (default)
  ./run-apply-to-jobs.sh --apply      Attempt one live application
  ./run-apply-to-jobs.sh --watch [--dry-run | --apply]  Repeat every 10 minutes in Terminal
  ./run-apply-to-jobs.sh --review     Show unresolved attempts
  ./run-apply-to-jobs.sh --mark-done ATTEMPT_ID   Confirm a manual submission
  ./run-apply-to-jobs.sh --reopen ATTEMPT_ID      Confirm no submission and allow a retry
Append --json for machine-readable results.`;

const clean = value => String(value).replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ');
const title = job => clean(`${job.company} — ${job.role}`);

function displayPreview(report) {
  const count = type => report.items.filter(item => item.status === type).length;
  console.log('AutoJob • Preview • ' + report.source);
  console.log(`${report.total} rows | ${report.history} history | ${count('ready')} with links | ${count('needs-review')} need review | ${count('skipped')} skipped`);
  console.log('Next: ' + (report.next ? title(report.next.job) : 'No pending jobs'));
  if (report.history) console.log('History excluded by status or application date.');
  for (const item of report.items) {
    console.log('  ' + item.status.padEnd(13) + title(item.job) + (item.reason ? ' — ' + clean(item.reason) : ''));
  }
  console.log('No browser opened. No applications or records changed.');
}

function displayResult(r) {
  console.log([r.outcome, r.company && title(r), r.reason, r.nextAction, r.attempt].filter(Boolean).map(clean).join(' • '));
}

async function main(args) {
  if (args[0] === '--watch') {
    const mode = args[1] ?? '--dry-run';
    if (args.length > 2 || !['--dry-run', '--apply'].includes(mode)) throw Error(help);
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
  const [mode = '--dry-run', attempt] = args;
  const update = ['--mark-done', '--reopen'].includes(mode);
  if (update ? args.length !== 2 || !/^[a-f0-9-]{36}$/.test(attempt)
    : args.length > 1 || !['--dry-run', '--apply', '--review', '--help'].includes(mode)) {
    throw Error('Invalid arguments.\n' + help);
  }
  if (mode === '--help') return console.log(help);
  const cfg = await config();
  let result;
  if (mode === '--dry-run') result = await preview(cfg);
  if (mode === '--apply') result = await application(cfg);
  if (update) result = await resolveReview(cfg.jobs, attempt, mode === '--mark-done');
  if (mode === '--review') {
    const history = await records(cfg.jobs);
    const done = new Set(history.filter(r => r.outcome === 'done').map(r => r.attempt));
    result = history.filter(r => !r.reopenedAt && !done.has(r.attempt));
  }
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
