import { loadDriveConfig } from '../src/config.js';
import { createDrive } from '../src/drive.js';

try {
  const config = loadDriveConfig();
  await createDrive(config);
  console.log(`Google Drive connection verified (${config.authMode}). Destination folder permits uploads. No files were uploaded.`);
} catch (error) {
  const code = error.code || error.response?.status;
  const reason = error.response?.data?.error;
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') console.error('Google connection failed: DNS lookup failed. Check this computer\'s DNS and internet connection.');
  else if (reason === 'invalid_grant' || reason?.error === 'invalid_grant') console.error('Google authorization expired or was revoked. Run npm run auth:google again.');
  else if (Number(code) === 401) console.error('Google authentication failed. Reconnect your account with npm run auth:google.');
  else if (Number(code) === 404 || Number(code) === 403) console.error('Cannot access the destination folder. Check the folder ID and the connected account\'s permissions.');
  else if (Number(code) > 0) console.error(`Google Drive check failed (HTTP ${code}). Check the Drive API and account configuration.`);
  else console.error(error.response || error.config ? 'Google Drive connection failed. Check network access and authentication.' : error.message);
  process.exitCode = 1;
}
