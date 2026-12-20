import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { google } from 'googleapis';
import { EventEmitter } from 'node:events';
import { authorizePersonalDrive, createDriveAuth, DRIVE_SCOPE } from '../src/auth.js';

async function fixture(run) {
  const directory = await mkdtemp(path.join(tmpdir(), 'rose-oauth-test-'));
  const config = { authMode: 'oauth', oauthClient: path.join(directory, 'client.json'), oauthToken: path.join(directory, 'token.json') };
  await writeFile(config.oauthClient, JSON.stringify({ installed: { client_id: 'test-client', client_secret: 'test-secret' } }));
  try { await run(config, directory); }
  finally {
    assert.ok(path.resolve(directory).startsWith(path.join(path.resolve(tmpdir()), 'rose-oauth-test-')));
    await rm(directory, { recursive: true, force: true });
  }
}

function fakeClient(exchange) {
  return (client, redirect) => {
    const oauth = new google.auth.OAuth2(client.client_id, client.client_secret, redirect);
    oauth.getToken = exchange;
    return oauth;
  };
}

function callbackUrl(authUrl, overrides = {}) {
  const auth = new URL(authUrl);
  const callback = new URL(auth.searchParams.get('redirect_uri'));
  callback.searchParams.set('state', auth.searchParams.get('state'));
  callback.searchParams.set('code', 'test-authorization-code');
  for (const [name, value] of Object.entries(overrides)) callback.searchParams.set(name, value);
  return callback;
}

// Exercise HTTP callbacks without outbound sockets, which managed environments
// can deny even when the local listener itself is permitted.
function callbackServer() {
  let handler;
  const server = new EventEmitter();
  server.listening = false;
  server.listen = (port, host, ready) => {
    assert.equal(port, 0); assert.equal(host, '127.0.0.1');
    server.listening = true; ready();
  };
  server.address = () => ({ port: 32123 });
  server.closeAllConnections = () => {};
  server.close = done => { server.listening = false; done(); };
  return {
    server,
    createCallbackServer(callback) { handler = callback; return server; },
    request(url) {
      assert.equal(server.listening, true);
      return new Promise((resolve, reject) => {
        const response = new EventEmitter();
        response.writeHead = (status, headers) => { response.status = status; response.headers = headers; response.headersSent = true; };
        response.end = content => queueMicrotask(() => {
          response.emit('finish');
          resolve({ status: response.status, text: async () => content });
        });
        response.destroy = () => reject(new Error('Connection closed'));
        const parsed = new URL(url);
        handler({ method: 'GET', url: `${parsed.pathname}${parsed.search}` }, response);
      });
    },
  };
}

test('Desktop OAuth completes a loopback sign-in and stores only durable credentials', () => fixture(async config => {
  let redirect;
  const callback = callbackServer();
  await authorizePersonalDrive(config, {
    createCallbackServer: callback.createCallbackServer,
    timeoutMs: 5000,
    createClient: fakeClient(async options => {
      assert.equal(options.code, 'test-authorization-code');
      assert.ok(options.codeVerifier.length >= 43);
      assert.equal(options.redirect_uri, redirect);
      return { tokens: { access_token: 'ephemeral-access', refresh_token: 'durable-refresh', scope: DRIVE_SCOPE } };
    }),
    async onAuthorizationUrl(url) {
      const request = new URL(url);
      redirect = request.searchParams.get('redirect_uri');
      assert.equal(new URL(redirect).hostname, '127.0.0.1');
      assert.equal(request.searchParams.get('access_type'), 'offline');
      assert.equal(request.searchParams.get('code_challenge_method'), 'S256');
      assert.equal(request.searchParams.get('scope'), DRIVE_SCOPE);
      const response = await callback.request(callbackUrl(url));
      assert.equal(response.status, 200);
      assert.match(await response.text(), /connected/);
    },
  });
  assert.deepEqual(JSON.parse(await readFile(config.oauthToken, 'utf8')), {
    client_id: 'test-client', refresh_token: 'durable-refresh', scope: DRIVE_SCOPE,
  });
  const client = await createDriveAuth(config);
  assert.equal(client.credentials.refresh_token, 'durable-refresh');
  assert.equal(client.credentials.access_token, undefined);
}));

test('an invalid state cannot exchange a code, and a valid callback can still succeed', () => fixture(async config => {
  let exchanges = 0;
  const callback = callbackServer();
  await authorizePersonalDrive(config, {
    createCallbackServer: callback.createCallbackServer,
    timeoutMs: 5000,
    createClient: fakeClient(async () => { exchanges++; return { tokens: { refresh_token: 'refresh' } }; }),
    async onAuthorizationUrl(url) {
      assert.equal((await callback.request(callbackUrl(url, { state: 'wrong-state' }))).status, 400);
      assert.equal(exchanges, 0);
      assert.equal((await callback.request(callbackUrl(url))).status, 200);
    },
  });
  assert.equal(exchanges, 1);
}));

test('denied consent and missing offline access leave existing credentials unchanged', () => fixture(async (config, directory) => {
  const previous = JSON.stringify({ client_id: 'test-client', refresh_token: 'previous' });
  await writeFile(config.oauthToken, previous);
  for (const denied of [true, false]) {
    const callback = callbackServer();
    await assert.rejects(authorizePersonalDrive(config, {
      createCallbackServer: callback.createCallbackServer,
      timeoutMs: 5000,
      createClient: fakeClient(async () => ({ tokens: { access_token: 'no-refresh' } })),
      async onAuthorizationUrl(url) {
        const response = await callback.request(callbackUrl(url, denied ? { error: 'access_denied' } : {}));
        assert.equal(response.status, denied ? 400 : 500);
        await response.text();
      },
    }), denied ? /declined/ : /offline access/);
    assert.equal(await readFile(config.oauthToken, 'utf8'), previous);
  }
  assert.deepEqual((await readdir(directory)).sort(), ['client.json', 'token.json']);
}));

test('timeout closes the callback listener without writing a token', () => fixture(async config => {
  const callback = callbackServer();
  await assert.rejects(authorizePersonalDrive(config, {
    createCallbackServer: callback.createCallbackServer,
    timeoutMs: 50,
    createClient: fakeClient(async () => { throw new Error('must not exchange'); }),
  }), /timed out/);
  await assert.rejects(readFile(config.oauthToken), { code: 'ENOENT' });
  assert.equal(callback.server.listening, false);
}));

test('cancellation aborts an active token exchange and does not save credentials', () => fixture(async config => {
  const controller = new AbortController();
  const callback = callbackServer();
  let request;
  await assert.rejects(authorizePersonalDrive(config, {
    createCallbackServer: callback.createCallbackServer,
    timeoutMs: 5000, signal: controller.signal,
    createClient: (client, redirect, signal) => fakeClient(async () => {
      controller.abort();
      assert.equal(signal.aborted, true);
      return { tokens: { refresh_token: 'must-not-save' } };
    })(client, redirect),
    onAuthorizationUrl(url) { request = callback.request(callbackUrl(url)).catch(() => null); },
  }), /cancelled/);
  await request;
  await assert.rejects(readFile(config.oauthToken), { code: 'ENOENT' });
}));

test('missing tokens, mismatched clients, and service-account JSON produce actionable errors', () => fixture(async config => {
  await assert.rejects(createDriveAuth(config), /npm run auth:google/);
  await writeFile(config.oauthToken, JSON.stringify({ refresh_token: 'old', client_id: 'other-client' }));
  await assert.rejects(createDriveAuth(config), /client has changed/);
  await writeFile(config.oauthClient, JSON.stringify({ type: 'service_account', private_key: 'not-an-oauth-client' }));
  await assert.rejects(createDriveAuth(config), /Desktop app/);
}));
