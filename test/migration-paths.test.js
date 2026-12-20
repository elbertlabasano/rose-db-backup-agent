import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { rewritePaths, rewriteApp } from '../scripts/rewrite-productions-paths.mjs';

test('migration preserves escaped Windows paths and unrelated backup and database settings', () => {
  const input = JSON.stringify({ app: 'D:\\productions\\rose-cctv', php: 'D:\\xampp\\php\\php.exe', watch: 'E:/DatabaseBackups', key: 'private-secret', db: '192.168.1.20' });
  assert.deepEqual(JSON.parse(rewritePaths(input)), { app: 'C:\\productions\\rose-cctv', php: 'C:\\WebServer\\php\\php.exe', watch: 'E:/DatabaseBackups', key: 'private-secret', db: '192.168.1.20' });
  assert.equal(rewritePaths('D:/productions/quarry/public C:/xampp/mysql/bin/mysqldump.exe'), 'C:/productions/quarry/public C:/WebServer/mysql/bin/mysqldump.exe');
  assert.equal(rewritePaths('D:/apps/other D:/productions-archive/file'), 'D:/apps/other D:/productions-archive/file');
});

test('migration patches config bytes while preserving uploads, credentials, git, and dependencies', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'rose-path-migration-'));
  try {
    const original = Buffer.from('APP_KEY=private-\u00e9-secret\r\nROOT=D:/productions/app\r\n');
    await writeFile(path.join(root, '.env'), original);
    for (const folder of ['storage', 'credentials', '.git', 'vendor']) {
      await mkdir(path.join(root, folder));
      await writeFile(path.join(root, folder, 'file.json'), 'D:/productions/app');
    }
    await writeFile(path.join(root, 'migrate-example.ps1'), 'D:/productions/app');
    assert.deepEqual(await rewriteApp(root), ['.env']);
    assert.equal(await readFile(path.join(root, '.env'), 'utf8'), 'APP_KEY=private-\u00e9-secret\r\nROOT=C:/productions/app\r\n');
    for (const folder of ['storage', 'credentials', '.git', 'vendor']) assert.equal(await readFile(path.join(root, folder, 'file.json'), 'utf8'), 'D:/productions/app');
    assert.equal(await readFile(path.join(root, 'migrate-example.ps1'), 'utf8'), 'D:/productions/app');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
