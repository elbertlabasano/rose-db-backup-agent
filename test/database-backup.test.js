import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { backupDatabases, loadDatabaseBackupConfig, runDump } from '../src/database-backup.js';

test('completed dumps publish SQL files; failed and empty exports never reach the upload watcher', async () => {
  const watch = await mkdtemp(path.join(tmpdir(), 'rose-db-export-'));
  try {
    const config = loadDatabaseBackupConfig({ WATCH_FOLDER: watch, DB_BACKUP_DATABASES: 'good,broken,empty' });
    const events = [];
    const results = await backupDatabases(config, {
      log: async event => events.push(event),
      dump: async (_config, args) => {
        const database = args.at(-1);
        const partial = args.find(arg => arg.startsWith('--result-file=')).slice('--result-file='.length);
        assert.ok(args.includes('--single-transaction'));
        assert.ok(args.includes('--routines') && args.includes('--events') && args.includes('--triggers'));
        assert.ok(!args.some(arg => arg.startsWith('--password')));
        assert.deepEqual(await readdir(watch), database === 'good' ? [] : [path.basename(events[0].file)]);
        await writeFile(partial, database === 'empty' ? '' : 'CREATE TABLE example (id INT);');
        if (database === 'broken') throw new Error('connection lost');
      },
    });
    assert.deepEqual(results.map(result => result.event), ['database_backup_completed', 'database_backup_failed', 'database_backup_failed']);
    assert.deepEqual(await readdir(watch), [path.basename(results[0].file)]);
    const again = await backupDatabases({ ...config, databases: ['good'] }, {
      dump: async (_config, args) => writeFile(args.find(arg => arg.startsWith('--result-file=')).slice('--result-file='.length), 'SELECT 1;'),
    });
    assert.notEqual(again[0].file, results[0].file);
    assert.equal((await readdir(watch)).length, 2);
  } finally {
    await rm(watch, { recursive: true, force: true });
  }
});

test('backup configuration rejects missing paths, invalid database identifiers and ports', () => {
  assert.throws(() => loadDatabaseBackupConfig({}), /WATCH_FOLDER/);
  assert.throws(() => loadDatabaseBackupConfig({ WATCH_FOLDER: '.', DB_BACKUP_DATABASES: '../other' }), /DATABASES/);
  assert.throws(() => loadDatabaseBackupConfig({ WATCH_FOLDER: '.', DB_BACKUP_PORT: '0' }), /PORT/);
  assert.deepEqual(loadDatabaseBackupConfig({ WATCH_FOLDER: '.' }).databases, ['billing_tracking', 'quarry_billing']);
});

test('dump process failures reject instead of reporting a successful backup', async () => {
  await assert.rejects(runDump({ executable: process.execPath }, ['-e', 'process.exit(7)']), /code 7/);
  await assert.rejects(runDump({ executable: 'rose-nonexistent-dump-executable' }, []), /ENOENT/);
});
