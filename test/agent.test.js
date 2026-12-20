import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { startAgent } from '../src/agent.js';
import { checksum } from '../src/crypto.js';

function extractEntry(zip) {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(end >= 0, 'ZIP has an end-of-central-directory record');
  const central = zip.readUInt32LE(end + 16);
  assert.equal(zip.readUInt32LE(central), 0x02014b50);
  assert.equal(zip.readUInt16LE(central + 10), 8, 'entry uses deflate');
  assert.equal(zip.readUInt16LE(central + 8) & 1, 0, 'entry is not encrypted');
  const compressedSize = zip.readUInt32LE(central + 20);
  const local = zip.readUInt32LE(central + 42);
  const offset = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
  return inflateRawSync(zip.subarray(offset, offset + compressedSize)).toString();
}

for (const legacy of [false, true]) {
  test(legacy ? 'unfinished encrypted jobs upload a readable ZIP under a new remote ID' : 'new backups upload a readable ZIP without a key', { timeout: 15000 }, async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'rose-agent-test-'));
    let stop;
    try {
      const config = {
        watch: path.join(directory, 'backups'), temp: path.join(directory, 'temp'),
        state: path.join(directory, 'state'), logs: path.join(directory, 'logs'),
        stability: 1000, retry: 60000,
      };
      await mkdir(config.watch);
      await mkdir(config.state);
      const source = path.join(config.watch, 'test.sql');
      const sql = 'SELECT 1;\n';
      await writeFile(source, sql);
      const sourceHash = await checksum(source);
      const id = createHash('sha256').update(`${source}\0${sourceHash}`).digest('hex');
      if (legacy) {
        await writeFile(path.join(config.state, 'jobs.json'), JSON.stringify({
          [id]: { id, source, sourceHash, status: 'failed', encryptedHash: 'old-hash', remoteId: 'old-id' },
        }));
      }
      const uploads = [];
      let uploaded;
      const uploadFinished = new Promise(resolve => { uploaded = resolve; });
      stop = await startAgent(config, {
        async allocateId() { return 'new-id'; },
        async upload(job, file, name) {
          assert.equal(job.remoteId, 'new-id');
          assert.match(name, /^test\.sql\.[a-f0-9]{12}\.zip$/);
          assert.equal(path.basename(file), 'backup.zip');
          const bytes = await readFile(file);
          assert.equal(extractEntry(bytes), sql);
          assert.equal(job.archiveHash, await checksum(file));
          uploads.push(name);
          uploaded();
        },
      });
      let timeout;
      try {
        await Promise.race([
          uploadFinished,
          new Promise((resolve, reject) => { timeout = setTimeout(() => reject(new Error('Upload did not finish')), 10000); }),
        ]);
      } finally { clearTimeout(timeout); }
      await stop();
      stop = undefined;
      const completed = JSON.parse(await readFile(path.join(config.state, 'jobs.json'), 'utf8'))[id];
      assert.equal(completed?.status, 'completed');
      assert.equal(completed.encryptedHash, undefined);
      assert.equal(uploads.length, 1);
      assert.equal(await readFile(source, 'utf8'), sql);
      // Restarting must preserve completion and skip a second upload.
      stop = await startAgent(config, {
        async allocateId() { throw new Error('completed backup was queued again'); },
        async upload() { throw new Error('completed backup was uploaded again'); },
      });
      await stop();
      stop = undefined;
      assert.equal(JSON.parse(await readFile(path.join(config.state, 'jobs.json'), 'utf8'))[id].status, 'completed');
    } finally {
      if (stop) await stop();
      assert.ok(path.resolve(directory).startsWith(path.join(path.resolve(tmpdir()), 'rose-agent-test-')));
      await rm(directory, { recursive: true, force: true });
    }
  });
}
