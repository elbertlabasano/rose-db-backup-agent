import 'dotenv/config';
import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { backupDatabases, loadDatabaseBackupConfig } from '../src/database-backup.js';

try {
  const config = loadDatabaseBackupConfig();
  await mkdir(config.logs, { recursive: true });
  const logFile = path.join(config.logs, 'database-backup.jsonl');
  const log = async event => {
    const line = JSON.stringify({ time: new Date().toISOString(), ...event });
    await appendFile(logFile, `${line}\n`);
    console.log(line);
  };
  const results = await backupDatabases(config, { log });
  if (results.some(result => result.event === 'database_backup_failed')) process.exitCode = 1;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
