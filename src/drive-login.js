import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { join } from 'node:path';
import { config, jsonFile, saveJson } from './config.js';
import { driveClient } from './source.js';

async function login() {
  process.umask(0o077);
  const cfg = await config();
  const { installed } = await jsonFile(join(cfg.privateDir, 'client.json'), {});
  if (!installed) throw Error('Save a Google Desktop OAuth client as .autojob/client.json first.');
  const state = randomUUID();
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const redirect = `http://127.0.0.1:${server.address().port}/callback`;
  let timer;
  try {
    const client = driveClient(installed, redirect);
    const { codeVerifier, codeChallenge } = await client.generateCodeVerifierAsync();
    const url = client.generateAuthUrl({
      scope: ['https://www.googleapis.com/auth/drive.readonly'],
      access_type: 'offline', prompt: 'consent', state,
      code_challenge: codeChallenge, code_challenge_method: 'S256',
    });
    const received = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(Error('Drive login expired.')), 300000);
      server.on('request', (request, response) => {
        const target = new URL(request.url, redirect);
        const params = target.searchParams;
        if (target.pathname !== '/callback' || params.get('state') !== state) {
          response.writeHead(400).end('Invalid login request.');
          return;
        }
        response.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' })
          .end('Return to AutoJob in Terminal to check the result.');
        if (params.get('code')) resolve(params.get('code'));
        else reject(Error('Drive authorization declined.'));
      });
    });
    console.log('Authorize read-only access in your browser within five minutes.\n' + url);
    const code = await received;
    const { tokens } = await client.getToken({ code, codeVerifier }).catch(() => {
      throw Error('Google did not accept the desktop authorization code.');
    });
    if (!tokens.refresh_token) throw Error('No refresh token received. Check consent and try again.');
    await saveJson(join(cfg.privateDir, 'token.json'), { refresh_token: tokens.refresh_token });
    console.log('Read-only Drive authorization saved. Run ./run-apply-to-jobs.sh --dry-run to check access.');
  } finally {
    clearTimeout(timer);
    server.close();
  }
}
login().catch(e => { console.error(e.message); process.exitCode = 1; });
