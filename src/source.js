import { readdir, readFile, lstat } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { OAuth2Client } from 'google-auth-library';
import { jsonFile } from './config.js';

export function driveClient(installed, redirectUri) {
  if (!installed?.client_id || !installed.client_secret) {
    throw Error('Expected a Google Desktop OAuth client in .autojob/client.json.');
  }
  return new OAuth2Client(installed.client_id, installed.client_secret, redirectUri);
}

const isLetter = name => /(?:^|\s)cover letter\.pdf$/i.test(name);
const validId = id => typeof id === 'string' && /^[\w-]+$/.test(id);
const folderType = 'application/vnd.google-apps.folder';

// Only list children of the tracker's parent or of a matched job folder.
// File contents are read exclusively for the CSV, description and requested letter.
export function driveSource(trackerId, client) {
  if (!validId(trackerId)) throw Error('Set the Drive file ID in .autojob/config.json.');
  async function get(id, params) {
    if (id && !validId(id)) throw Error('Invalid Drive ID.');
    const url = new URL('https://www.googleapis.com/drive/v3/files' + (id ? '/' + id : ''));
    url.search = new URLSearchParams({ supportsAllDrives: 'true', ...params });
    try {
      const response = await client.request({
        url: url.href, method: 'GET', timeout: 30000,
        responseType: params.alt === 'media' ? 'arraybuffer' : 'json',
      });
      return params.alt === 'media' ? Buffer.from(response.data) : response.data;
    } catch (error) {
      const code = error.response?.status ?? 'network or authorization error';
      throw Error(`Drive read failed (${code}). Check access to the tracker and its folders.`);
    }
  }

  async function children(parent, condition) {
    if (!validId(parent)) throw Error('The tracker must have one accessible parent.');
    const result = [];
    let pageToken;
    do {
      const page = await get('', {
        q: `'${parent}' in parents and trashed = false and ${condition}`,
        fields: 'nextPageToken,incompleteSearch,files(id,name,mimeType)',
        pageSize: '1000', includeItemsFromAllDrives: 'true',
        ...(pageToken ? { pageToken } : {}),
      });
      if (page.incompleteSearch) throw Error('Google Drive returned an incomplete folder list.');
      result.push(...page.files);
      pageToken = page.nextPageToken;
    } while (pageToken);
    return result;
  }

  const media = id => get(id, { alt: 'media' });
  return {
    label: 'Google Drive (read-only)',
    async load() {
      const info = await get(trackerId, { fields: 'parents,trashed' });
      if (info.trashed || info.parents?.length !== 1) throw Error('Tracker missing or trashed.');
      const folders = await children(info.parents[0], `mimeType = '${folderType}'`);
      return { csv: (await media(trackerId)).toString(), folders };
    },
    async description(folder) {
      const entries = await children(folder.id, "name = 'job_description.md'");
      return entries.length === 1 ? (await media(entries[0].id)).toString() : null;
    },
    async letter(folder) {
      const matches = (await children(folder.id, "mimeType = 'application/pdf'"))
        .filter(f => isLetter(f.name));
      return matches.length === 1 ? media(matches[0].id) : null;
    },
  };
}

export function localSource(path) {
  const base = dirname(path);
  async function file(folder, name) {
    const dir = join(base, folder.name);
    if (!(await lstat(dir)).isDirectory()) throw Error('Invalid job directory.');
    const target = join(dir, name);
    try {
      if (!(await lstat(target)).isFile()) return null;
      return await readFile(target);
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }
  return {
    label: 'Local tracker (read-only)',
    async load() {
      const folders = (await readdir(base, { withFileTypes: true }))
        .filter(f => f.isDirectory() && !f.name.startsWith('.'))
        .map(f => ({ name: f.name, id: 'local:' + f.name }));
      return { csv: await readFile(path, 'utf8'), folders };
    },
    async description(folder) {
      return (await file(folder, 'job_description.md'))?.toString() ?? null;
    },
    async letter(folder) {
      const names = (await readdir(join(base, folder.name))).filter(isLetter);
      return names.length === 1 ? file(folder, names[0]) : null;
    },
  };
}

export async function openSource(cfg, live = false) {
  if (cfg.trackerPath) return localSource(cfg.trackerPath);
  const credentials = await jsonFile(join(cfg.privateDir, 'token.json'), null);
  if (credentials) {
    const { installed } = await jsonFile(join(cfg.privateDir, 'client.json'));
    const client = driveClient(installed);
    client.setCredentials({ refresh_token: credentials.refresh_token });
    return driveSource(cfg.trackerId, client);
  }
  const local = join(cfg.dir, 'jobs.csv');
  try {
    if ((await lstat(local)).isFile()) return localSource(local);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (!live) {
    const snap = await jsonFile(join(cfg.privateDir, 'preview.json'), null);
    if (snap && snap.trackerId === cfg.trackerId) {
      return {
        label: `Offline Drive snapshot (${snap.capturedAt}). Preview only.`,
        snapshot: true, load: async () => snap,
        description: async folder => folder.description,
      };
    }
  }
  throw Error('No live tracker. Connect jobs.csv in AutoJob, set trackerPath in .autojob/config.json to a synced CSV, or run npm run drive:login. Snapshots cannot submit.');
}
