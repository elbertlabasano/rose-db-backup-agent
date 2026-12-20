import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { stat, rename, rm } from 'node:fs/promises';
import path from 'node:path';

export function loadDatabaseBackupConfig(env = process.env) {
  if (!env.WATCH_FOLDER?.trim()) throw new Error('Missing WATCH_FOLDER');
  const databases = (env.DB_BACKUP_DATABASES || 'billing_tracking,quarry_billing').split(',').map(name => name.trim());
  if (databases.some(name => !/^[a-zA-Z0-9_$]+$/.test(name))) throw new Error('Invalid DB_BACKUP_DATABASES');
  const port = Number(env.DB_BACKUP_PORT || 3306);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid DB_BACKUP_PORT');
  return {
    watch: path.resolve(env.WATCH_FOLDER),
    logs: path.resolve(env.LOG_FOLDER || 'logs'),
    executable: env.DB_BACKUP_MYSQLDUMP || 'C:/WebServer/mysql/bin/mysqldump.exe',
    host: env.DB_BACKUP_HOST || '127.0.0.1',
    port,
    user: env.DB_BACKUP_USER || 'root',
    password: env.DB_BACKUP_PASSWORD,
    databases: [...new Set(databases)],
  };
}

export function runDump(config, args) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env.MYSQL_PWD;
    if (config.password !== undefined) env.MYSQL_PWD = config.password;
    const child = spawn(config.executable, args, { env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let errors = '';
    child.stderr.on('data', chunk => { errors = (errors + chunk.toString()).slice(-4096); });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve() : reject(new Error(`mysqldump exited with code ${code}: ${errors.trim()}`)));
  });
}

export async function backupDatabases(config, { dump = runDump, log = async () => {} } = {}) {
  if (!(await stat(config.watch)).isDirectory()) throw new Error('WATCH_FOLDER must be an existing directory');
  const results = [];
  for (const database of config.databases) {
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
    const file = path.join(config.watch, `${database}_${stamp}_${randomUUID().slice(0, 8)}.sql`);
    const partial = `${file}.partial`;
    try {
      await dump(config, [
        '--no-defaults', '--protocol=TCP', `--host=${config.host}`, `--port=${config.port}`, `--user=${config.user}`,
        '--single-transaction', '--quick', '--skip-lock-tables',
        '--routines', '--events', '--triggers', '--hex-blob', '--default-character-set=utf8mb4',
        `--result-file=${partial}`, '--databases', database,
      ]);
      const { size } = await stat(partial);
      if (size === 0) throw new Error('mysqldump produced an empty backup');
      // The upload watcher sees only finished .sql files, never a partial export.
      await rename(partial, file);
      const result = { event: 'database_backup_completed', database, file, bytes: size };
      results.push(result);
      await log(result);
    } catch (error) {
      await rm(partial, { force: true });
      const result = { event: 'database_backup_failed', database, error: error.message };
      results.push(result);
      await log(result);
    }
  }
  return results;
}
