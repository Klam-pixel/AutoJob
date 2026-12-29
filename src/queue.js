export function webUrl(raw) {
  try {
    const url = new URL(raw);
    const host = url.hostname.replace(/\.$/, '');
    if (typeof raw !== 'string' || !/^https:\/\/[^\s\\]+$/i.test(raw) ||
        url.username || url.password || !host.includes('.') || /^[\d.]+$/.test(host) ||
        /\.(localhost|local|internal)$/.test(host)) return null;
    return url.href;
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

export function jobFromRow(row) {
  // Keep the exact stored value for the worker's guarded updates.
  const url = webUrl(row.job_url) ? row.job_url : null;
  return {
    id: String(row.id), company: row.company, role: row.role, location: row.location || '',
    folder: row.folder, url, posting: url && listingKey(url), jobKey: row.job_key,
  };
}

function duplicate(job, prior) {
  return job.id === prior.id || (job.posting && job.posting === prior.posting) ||
    (job.jobKey && job.jobKey === prior.jobKey) || (job.folder && job.folder === prior.folder);
}

function problem(job, history) {
  if (!job.company.trim() || !job.role.trim()) return 'Missing company or role.';
  if (!job.url) return 'Missing or invalid HTTPS listing in job_url.';
  if (history.some(other => duplicate(job, other))) return 'Duplicate posting or previous application attempt.';
  if (history.some(other => !other.posting &&
      other.company?.toLowerCase() === job.company.toLowerCase() &&
      other.role?.toLowerCase() === job.role.toLowerCase())) {
    return 'Same company and role in application history without a verifiable link.';
  }
}

// Project only the fields used to check identity, eligibility and ordering.
// Keep this SELECT independent from the locking claim in db/claim-next.sql.
export async function queue(db, records) {
  const { rows } = await db.query(`
    SELECT id::text AS id, company, role, location, folder, job_url, job_key, automation_status,
           status = 'saved' AND applied_date IS NULL AND submitted_at IS NULL AS pending
    FROM public.applications
    ORDER BY priority DESC, created_at DESC, applications.id DESC`);
  const seen = records.filter(r => !r.reopenedAt);
  const idle = [], queued = [];
  for (const row of rows) {
    const job = jobFromRow(row);
    if (row.pending && row.automation_status === 'queued') queued.push(job);
    else if (row.pending && row.automation_status === 'idle') idle.push(job);
    else seen.push(job);
  }
  const items = queued.map(job => {
    const reason = problem(job, seen);
    seen.push(job);
    return { job, status: reason ? 'needs-review' : 'ready', reason };
  });
  return {
    source: 'Neon • public.applications', total: rows.length,
    history: rows.length - idle.length - items.length, idle, items, next: items[0] ?? null,
  };
}
