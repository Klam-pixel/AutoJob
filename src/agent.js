import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile, rename, mkdtemp, rm } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import { config, jsonFile } from './config.js';
import { checkCodex, preview } from './worker.js';
import { readResume } from './browser.js';

const label = 'local.autojob.worker';
const base = join(homedir(), 'Library', 'LaunchAgents');
const plist = join(base, label + '.plist');
const domain = 'gui/' + process.getuid();
const target = domain + '/' + label;
const tool = (bin, args, input) => execFileSync(bin, args, { encoding: 'utf8', input });
const launch = (...args) => tool('/bin/launchctl', args);
const serialize = data => tool('/usr/bin/plutil', ['-convert', 'xml1', '-o', '-', '--', '-'], JSON.stringify(data));

// A one-shot preview in the login session, never installed in LaunchAgents.
async function check(data) {
  const dir = await mkdtemp(join(tmpdir(), 'autojob-check-'));
  const name = label + '.check' + process.pid;
  const file = join(dir, 'check.plist');
  const output = join(dir, 'out');
  const errors = join(dir, 'err');
  const service = { ...data, Label: name, StandardOutPath: output, StandardErrorPath: errors };
  delete service.StartInterval;
  let started = false;
  try {
    await writeFile(file, serialize(service));
    launch('bootstrap', domain, file);
    started = true;
    for (let n = 0; n < 90; n++) {
      await wait(1000);
      const status = launch('print', domain + '/' + name);
      const code = status.match(/last exit code = (\d+)/);
      if (!code) continue;
      if (code[1] !== '0') {
        const detail = (await readFile(errors, 'utf8')).trim();
        if (/Operation not permitted|Permission denied/.test(detail)) {
          throw Error('macOS denied launchd access to the project. Run ./run-apply-to-jobs.sh --watch from Terminal instead.');
        }
        throw Error(detail || 'Scheduled preview failed.');
      }
      console.log((await readFile(output, 'utf8')).split('\n').slice(0, 2).join('\n'));
      return;
    }
    throw Error('Timed out checking the preview in launchd.');
  } finally {
    if (started) launch('bootout', domain + '/' + name);
    await rm(dir, { recursive: true, force: true });
  }
}

async function main([action, flag, ...more]) {
  const actions = ['print', 'check', 'install', 'pause', 'resume', 'status'];
  if (!actions.includes(action) || more.length || (flag && (flag !== '--apply' || !['install', 'print'].includes(action)))) {
    throw Error('Use npm run agent -- print|install [--apply] or check|pause|resume|status');
  }
  if (process.platform !== 'darwin') throw Error('LaunchAgents require macOS.');
  process.umask(0o077);
  const cfg = await config();
  const script = join(cfg.dir, 'run-apply-to-jobs.sh');
  if (action === 'status') return console.log(launch('print', target));
  let owned = false;
  if (!['print','check'].includes(action)) {
    try {
      await readFile(plist);
      const current = JSON.parse(tool('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plist]));
      if (current.Label !== label || current.ProgramArguments?.[1] !== script) {
        throw Error('A different LaunchAgent owns this label. Leave it unchanged.');
      }
      owned = true;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (!owned && action !== 'install') throw Error('AutoJob is not installed.');
  }
  if (action === 'pause') {
    launch('disable', target);
    launch('bootout', target);
    return console.log('AutoJob paused.');
  }
  if (action === 'resume') {
    launch('enable', target);
    launch('bootstrap', domain, plist);
    return console.log('AutoJob resumed.');
  }
  const binary = !flag || isAbsolute(cfg.codex) ? cfg.codex : tool('/usr/bin/which', [cfg.codex]).trim();
  const data = {
    Label: label,
    ProgramArguments: ['/bin/bash', script, flag ?? '--dry-run'],
    WorkingDirectory: cfg.dir,
    EnvironmentVariables: {
      PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
      CODEX_BIN: binary, HOME: homedir(), AUTOJOB_SCHEDULED: '1',
    },
    RunAtLoad: true, StartInterval: 600, LimitLoadToSessionType: 'Aqua',
    StandardOutPath: join(cfg.privateDir, 'worker.log'),
    StandardErrorPath: join(cfg.privateDir, 'error.log'),
  };
  const xml = serialize(data);
  if (action === 'print') return process.stdout.write(xml);
  if (action === 'check') return check(data);
  // launchd reads project settings on each run. Never copy database credentials
  // into the property list or validate a different tracker during installation.
  const scheduled = await config(cfg.dir, {});
  if (!scheduled.databaseUrl || scheduled.databaseUrl !== cfg.databaseUrl) {
    throw Error('Set DATABASE_URL in the project .env and remove conflicting shell overrides before installing.');
  }
  if (scheduled.model !== cfg.model) {
    throw Error('Save AUTOJOB_MODEL in .env or model in .autojob/config.json before installing.');
  }
  const report = await preview(scheduled);
  if (flag) {
    await readResume(cfg.resume);
    checkCodex({ ...cfg, codex: binary });
    if (!Object.keys(await jsonFile(cfg.answers, {})).length) throw Error('Missing saved answers.');
  }
  await check({ ...data, ProgramArguments: ['/bin/bash', script, '--dry-run'] });
  await mkdir(base, { recursive: true });
  await mkdir(cfg.privateDir, { recursive: true, mode: 0o700 });
  const staging = plist + '.tmp-' + process.pid;
  await writeFile(staging, xml, { mode: 0o600, flag: 'wx' });
  if (owned) {
    let running = true;
    try { launch('print', target); } catch { running = false; }
    if (running) launch('bootout', target);
  }
  await rename(staging, plist);
  launch('enable', target);
  launch('bootstrap', domain, plist);
  console.log(`AutoJob installed (${flag ?? '--dry-run'} every 10 minutes). Source: ${report.source}`);
}

main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
