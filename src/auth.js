import { google } from 'googleapis';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { once } from 'node:events';

export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive';

async function readJson(file, label) {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') throw new Error(`${label} not found: ${file}`);
    throw new Error(`Cannot read ${label}; check its JSON format and file permissions`);
  }
}

async function readDesktopClient(file) {
  const data = await readJson(file, 'Desktop OAuth client JSON');
  const client = data?.installed;
  if (!client || typeof client.client_id !== 'string' || !client.client_id ||
      typeof client.client_secret !== 'string' || !client.client_secret) {
    throw new Error('Download an OAuth client of type Desktop app from Google Cloud, then save its JSON as GOOGLE_OAUTH_CLIENT');
  }
  return client;
}

export async function createDriveAuth(config) {
  if (!config.authMode || config.authMode === 'service_account') {
    return new google.auth.GoogleAuth({ keyFile: config.credentials, scopes: [DRIVE_SCOPE] });
  }
  if (config.authMode !== 'oauth') throw new Error('Unsupported Google authentication mode');
  const client = await readDesktopClient(config.oauthClient);
  let token;
  try { token = await readJson(config.oauthToken, 'Google OAuth token'); }
  catch { throw new Error('Personal Drive is not connected. Run npm run auth:google first'); }
  if (typeof token?.refresh_token !== 'string' || !token.refresh_token) {
    throw new Error('Google OAuth token has no refresh token. Run npm run auth:google again');
  }
  if (token.client_id && token.client_id !== client.client_id) {
    throw new Error('Google OAuth client has changed. Run npm run auth:google again');
  }
  const auth = new google.auth.OAuth2({ clientId: client.client_id, clientSecret: client.client_secret,
    transporterOptions: { timeout: 30000 } });
  auth.setCredentials({ refresh_token: token.refresh_token });
  return auth;
}

async function saveToken(file, token) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomBytes(8).toString('hex')}.partial`;
  try {
    await writeFile(temporary, `${JSON.stringify(token, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    await rename(temporary, file);
  } finally { await rm(temporary, { force: true }); }
}

export async function authorizePersonalDrive(config, {
  onAuthorizationUrl = () => {}, timeoutMs = 300000, signal,
  createCallbackServer = createServer,
  createClient = (client, redirect, abortSignal) => new google.auth.OAuth2({
    clientId: client.client_id, clientSecret: client.client_secret, redirectUri: redirect,
    transporterOptions: { timeout: 30000, retry: false, signal: abortSignal },
  }),
} = {}) {
  if (path.resolve(config.oauthClient) === path.resolve(config.oauthToken)) {
    throw new Error('GOOGLE_OAUTH_CLIENT and GOOGLE_OAUTH_TOKEN must be different files');
  }
  const client = await readDesktopClient(config.oauthClient);
  signal?.throwIfAborted();
  const controller = new AbortController();
  const state = randomBytes(32).toString('hex');
  let settle, fail, oauth, verifier, redirectUri, accepting = true, timer;
  const result = new Promise((resolve, reject) => { settle = resolve; fail = reject; });
  // Initialization can fail before the callback promise is awaited.
  result.catch(() => {});
  const respond = async (res, status, text) => {
    const sent = once(res, 'finish');
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' });
    res.end(text);
    await sent;
  };
  const server = createCallbackServer((req, res) => {
    async function callback() {
      const url = new URL(req.url, redirectUri);
      if (url.pathname !== '/oauth2callback' || req.method !== 'GET') {
        await respond(res, 404, 'Not found'); return;
      }
      if (url.searchParams.get('state') !== state) {
        await respond(res, 400, 'Invalid authorization response. Return to the original Google sign-in link.'); return;
      }
      if (!accepting) { await respond(res, 409, 'Authorization is already being processed.'); return; }
      const code = url.searchParams.get('code');
      if (!code && !url.searchParams.has('error')) {
        await respond(res, 400, 'Authorization code is missing.'); return;
      }
      accepting = false;
      if (url.searchParams.has('error')) {
        await respond(res, 400, 'Google authorization was declined. Return to the terminal to try again.');
        fail(new Error('Google authorization was declined. Run npm run auth:google to try again')); return;
      }
      try {
        const { tokens } = await oauth.getToken({ code, codeVerifier: verifier, redirect_uri: redirectUri });
        controller.signal.throwIfAborted();
        if (!tokens.refresh_token) throw new Error('Google did not return offline access. Run npm run auth:google again and approve access');
        if (tokens.scope && !tokens.scope.split(/\s+/).includes(DRIVE_SCOPE)) {
          throw new Error('Google did not return offline access with the required Drive permission. Run npm run auth:google again and approve Drive access');
        }
        await saveToken(config.oauthToken, { client_id: client.client_id, refresh_token: tokens.refresh_token, scope: tokens.scope || DRIVE_SCOPE });
        await respond(res, 200, 'Google Drive connected. You can close this page and return to the terminal.');
        settle();
      } catch (error) {
        await respond(res, 500, 'Could not complete authorization. Return to the terminal to try again.');
        // Google transport errors can contain an authorization code or token.
        fail(new Error(error.message?.startsWith('Google did not return offline access')
          ? error.message : 'Could not save Google authorization. Check the network, OAuth client, and credential-folder permissions, then try again'));
      }
    }
    callback().catch(() => {
      res.destroy();
      fail(new Error('Google authorization callback failed'));
    });
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  const abort = () => { controller.abort(); fail(new Error('Google sign-in was cancelled')); };
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    server.on('error', fail);
    redirectUri = `http://127.0.0.1:${server.address().port}/oauth2callback`;
    oauth = createClient(client, redirectUri, controller.signal);
    const codes = await oauth.generateCodeVerifierAsync();
    verifier = codes.codeVerifier;
    const url = oauth.generateAuthUrl({ access_type: 'offline', prompt: 'consent', scope: [DRIVE_SCOPE], state,
      code_challenge: codes.codeChallenge, code_challenge_method: 'S256' });
    timer = setTimeout(() => { controller.abort(); fail(new Error('Google sign-in timed out. Run npm run auth:google again')); }, timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    await Promise.race([Promise.resolve(onAuthorizationUrl(url)), result]);
    await result;
  } finally {
    accepting = false;
    controller.abort();
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    server.closeAllConnections();
    if (server.listening) await new Promise(resolve => server.close(resolve));
  }
}
