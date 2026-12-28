import { parse } from 'csv-parse/sync';
import { createHash } from 'node:crypto';

const columns = ['company', 'role', 'folder', 'applied_date', 'status'];
const digest = values => createHash('sha256').update(JSON.stringify(values)).digest('hex');

export function parseTracker(csv) {
  let table;
  try {
    table = parse(csv, { bom: true, skip_empty_lines: true, trim: true });
  } catch (e) {
    throw Error(`Invalid tracker CSV at line ${e.lines ?? '?'}`);
  }
  const headers = table.shift()?.map(h => h.trim()) ?? [];
  for (const key of columns) {
    if (headers.filter(h => h === key).length !== 1) throw Error('Missing or duplicate CSV column: ' + key);
  }
  return table.map(row => Object.fromEntries(columns.map(key => [key, row[headers.indexOf(key)].trim()])));
}

export function webUrl(raw) {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' || u.username || u.password || !u.hostname.includes('.') ||
        /^[\d.]+$/.test(u.hostname) || /\.(localhost|local|internal)$/.test(u.hostname)) return null;
    return u.href;
  } catch {
    return null;
  }
}

export function listingKey(link) {
  const u = new URL(link);
  const host = u.hostname.replace(/^www\./, '');
  for (const key of ['jk', 'vjk', 'jl', 'jobListingId', 'gh_jid', 'jobId', 'job_id']) {
    const id = u.searchParams.get(key);
    if (id) return host + '/posting/' + id;
  }
  for (const key of [...u.searchParams.keys()]) {
    if (/^(utm_.*|source|ref|from|gclid|fbclid|searchResponseId)$/i.test(key)) u.searchParams.delete(key);
  }
  u.searchParams.sort();
  if (!u.hash.startsWith('#/')) u.hash = '';
  return host + u.pathname.replace(/\/+$/, '') + u.search + u.hash;
}

function fields(md, label) {
  return (md || '').split(/\r?\n/).flatMap(line => {
    const parts = line.replace(/^\s*(?:[-*+]\s+)?/, '').replaceAll('**', '')
      .match(/^([^:]+):\s*(.*)$/);
    return parts && label.test(parts[1].trim()) ? [parts[2].trim()] : [];
  });
}

export function parseDescription(md) {
  const entries = fields(md, /^listing( link)?$/i);
  const urls = entries.map(value => {
    const raw = value.match(/^\[[^\]]*\]\(([^)\s]+)\)$/)?.[1] ?? value.replace(/^<([^>]+)>$/, '$1');
    return /\s/.test(raw) ? null : webUrl(raw);
  });
  const location = fields(md, /^location$/i)[0] ?? '';
  if (!md) return { reason: 'Missing or ambiguous job_description.md' };
  if (!urls.length || urls.some(u => !u)) return { reason: 'Missing or invalid listing link' };
  if (new Set(urls.map(listingKey)).size !== 1) return { reason: 'Conflicting listing links' };
  return { location, url: urls[0], posting: listingKey(urls[0]) };
}

function datePrefix(folder) {
  const prefix = folder.match(/^(\d{4}-\d{2}-\d{2})_/)?.[1];
  if (!prefix || !Number.isFinite(Date.parse(prefix))) return '';
  return new Date(prefix).toISOString().startsWith(prefix) ? prefix : '';
}

const pending = row => row.status === 'Not applied' && !row.applied_date;
const same = (a, b) => a.id === b.id || a.rowKey === b.rowKey ||
  (a.posting && a.posting === b.posting);

export async function queue(source, records = []) {
  const { csv, folders } = await source.load();
  const rows = parseTracker(csv);
  const history = rows.filter(r => !pending(r));
  const todo = rows.filter(pending).sort((a, b) => datePrefix(b.folder).localeCompare(datePrefix(a.folder)));
  const seen = records.filter(r => !r.reopenedAt);
  const items = [];
  for (const row of todo) {
    const { company, role, folder } = row;
    const rowKey = digest([company, role, folder]);
    const matches = folders.filter(f => folder && f.name === folder);
    const match = matches.length === 1 ? matches[0] : null;
    const job = { id: match?.id ?? 'row:' + rowKey, rowKey, company, role, folder };
    let reason, skip;
    if (folder && history.some(r => r.folder === folder)) {
      skip = 'Folder already in tracker history';
    } else if (!company || !role) {
      reason = 'Missing company or role';
    } else if (!match) {
      reason = 'Missing or ambiguous job folder';
    } else {
      const details = parseDescription(await source.description(match));
      reason = details.reason;
      if (!reason) Object.assign(job, details);
    }
    const prior = seen.find(r => same(r, job));
    if (prior) skip = 'Already ' + (prior.outcome ?? 'queued or active');
    if (!skip && !reason && history.some(r =>
      r.company.toLowerCase() === company.toLowerCase() && r.role.toLowerCase() === role.toLowerCase())) {
      reason = 'Same company and role already in tracker history';
    }
    const status = skip ? 'skipped' : reason ? 'needs-review' : 'ready';
    items.push({ job, status, reason: skip ?? reason });
    if (!skip) seen.push(job);
  }
  return { source: source.label, total: rows.length, history: history.length, items,
    next: items.find(item => item.status !== 'skipped') ?? null };
}

// Re-read the row and its listing immediately before the only permitted submit.
export async function stillCurrent(source, job) {
  const { csv, folders } = await source.load();
  const matches = parseTracker(csv).filter(row => row.folder === job.folder);
  const row = matches[0];
  if (matches.length !== 1 || !pending(row) || row.company !== job.company || row.role !== job.role) return false;
  const found = folders.filter(f => f.name === job.folder);
  if (found.length !== 1 || found[0].id !== job.id) return false;
  const current = parseDescription(await source.description(found[0]));
  return current.posting === job.posting && current.location === job.location;
}
