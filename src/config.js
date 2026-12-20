import 'dotenv/config';
import path from 'node:path';

export function loadDriveConfig(env = process.env) {
  const authMode = env.GOOGLE_AUTH_MODE?.trim() || 'service_account';
  if (!['oauth', 'service_account'].includes(authMode)) throw new Error('GOOGLE_AUTH_MODE must be oauth or service_account');
  if (!env.GOOGLE_DRIVE_FOLDER_ID?.trim()) throw new Error('Missing GOOGLE_DRIVE_FOLDER_ID');
  const config = { authMode, folderId: env.GOOGLE_DRIVE_FOLDER_ID.trim() };
  if (authMode === 'oauth') {
    config.oauthClient = path.resolve(env.GOOGLE_OAUTH_CLIENT?.trim() || 'credentials/oauth-client.json');
    config.oauthToken = path.resolve(env.GOOGLE_OAUTH_TOKEN?.trim() || 'credentials/oauth-token.json');
  } else {
    if (!env.GOOGLE_SERVICE_ACCOUNT?.trim()) throw new Error('Missing GOOGLE_SERVICE_ACCOUNT');
    config.credentials = path.resolve(env.GOOGLE_SERVICE_ACCOUNT.trim());
  }
  return config;
}

export function loadConfig(env = process.env) {
  const drive = loadDriveConfig(env);
  if (!env.WATCH_FOLDER?.trim()) throw new Error('Missing WATCH_FOLDER');
  function milliseconds(name, fallback) {
    const value = Number(env[name] || fallback);
    if (!Number.isSafeInteger(value) || value < 1000) throw new Error(`${name} must be an integer >= 1000`);
    return value;
  }
  const config = {
    watch: path.resolve(env.WATCH_FOLDER), temp: path.resolve(env.TEMP_FOLDER || 'temp'),
    state: path.resolve(env.STATE_FOLDER || 'data'), logs: path.resolve(env.LOG_FOLDER || 'logs'),
    ...drive,
    stability: milliseconds('STABILITY_THRESHOLD_MS', 10000),
    retry: milliseconds('RETRY_INTERVAL_MS', 60000),
  };
  for (const directory of [config.temp, config.state, config.logs]) {
    const relative = path.relative(config.watch, directory);
    if (!relative || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))) {
      throw new Error('Processing directories must be outside WATCH_FOLDER');
    }
  }
  return config;
}
