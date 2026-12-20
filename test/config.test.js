import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { loadConfig, loadDriveConfig } from '../src/config.js';

test('OAuth Drive setup does not require backup settings or a service-account key', () => {
  const config = loadDriveConfig({ GOOGLE_AUTH_MODE: 'oauth', GOOGLE_DRIVE_FOLDER_ID: ' personal-folder ' });
  assert.equal(config.authMode, 'oauth');
  assert.equal(config.folderId, 'personal-folder');
  assert.equal(config.oauthClient, path.resolve('credentials/oauth-client.json'));
  assert.equal(config.oauthToken, path.resolve('credentials/oauth-token.json'));
  assert.equal(config.credentials, undefined);
});

test('OAuth accepts configured client and token paths', () => {
  const config = loadDriveConfig({ GOOGLE_AUTH_MODE: 'oauth', GOOGLE_DRIVE_FOLDER_ID: 'folder', GOOGLE_OAUTH_CLIENT: 'client.json', GOOGLE_OAUTH_TOKEN: 'token.json' });
  assert.equal(config.oauthClient, path.resolve('client.json'));
  assert.equal(config.oauthToken, path.resolve('token.json'));
});

test('existing service-account configurations keep their authentication mode', () => {
  const config = loadDriveConfig({ GOOGLE_DRIVE_FOLDER_ID: 'folder', GOOGLE_SERVICE_ACCOUNT: 'credentials/service-account.json' });
  assert.equal(config.authMode, 'service_account');
  assert.equal(config.credentials, path.resolve('credentials/service-account.json'));
  assert.equal(config.oauthToken, undefined);
});

test('Drive configuration rejects invalid modes and missing required settings', () => {
  assert.throws(() => loadDriveConfig({ GOOGLE_AUTH_MODE: 'unknown', GOOGLE_DRIVE_FOLDER_ID: 'folder' }), /GOOGLE_AUTH_MODE/);
  assert.throws(() => loadDriveConfig({ GOOGLE_AUTH_MODE: 'oauth' }), /GOOGLE_DRIVE_FOLDER_ID/);
  assert.throws(() => loadDriveConfig({ GOOGLE_DRIVE_FOLDER_ID: 'folder' }), /GOOGLE_SERVICE_ACCOUNT/);
});

test('backup configuration supports OAuth without an encryption key and protects processing directories', () => {
  const env = {
    GOOGLE_AUTH_MODE: 'oauth', GOOGLE_DRIVE_FOLDER_ID: 'folder', WATCH_FOLDER: 'backups',
  };
  const config = loadConfig(env);
  assert.equal(config.authMode, 'oauth');
  assert.equal(config.watch, path.resolve('backups'));
  assert.throws(() => loadConfig({ ...env, TEMP_FOLDER: 'backups/temp' }), /outside WATCH_FOLDER/);
});
