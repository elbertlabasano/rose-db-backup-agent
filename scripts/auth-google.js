import 'dotenv/config';
import path from 'node:path';
import { authorizePersonalDrive } from '../src/auth.js';

const controller = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => controller.abort());
try {
  await authorizePersonalDrive({
    oauthClient: path.resolve(process.env.GOOGLE_OAUTH_CLIENT || 'credentials/oauth-client.json'),
    oauthToken: path.resolve(process.env.GOOGLE_OAUTH_TOKEN || 'credentials/oauth-token.json'),
  }, {
    signal: controller.signal,
    onAuthorizationUrl(url) {
      console.log('Open this link in a browser on this computer, sign in to your Google account, and approve Drive access:');
      console.log(url);
      console.log('Waiting up to 5 minutes. Press Ctrl+C to cancel.');
    },
  });
  console.log('Google authorization saved. Set GOOGLE_AUTH_MODE=oauth, then run npm run drive:check.');
} catch (error) { console.error(error.message); process.exitCode = 1; }
