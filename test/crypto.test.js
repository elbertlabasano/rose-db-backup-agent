import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, writeFile, readFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { encrypt, decrypt, parseKey } from '../src/crypto.js';

test('encryption round trip, tampering, wrong key, and overwrite protection', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'rose-backup-'));
  try {
    const source = path.join(directory, 'source'), encrypted = path.join(directory, 'encrypted');
    const restored = path.join(directory, 'restored'), rejected = path.join(directory, 'rejected');
    const content = randomBytes(1024 * 1024), key = randomBytes(32);
    await writeFile(source, content);
    await encrypt(source, encrypted, key);
    await decrypt(encrypted, restored, key);
    assert.deepEqual(await readFile(restored), content);
    await assert.rejects(decrypt(encrypted, restored, key), { code: 'EEXIST' });
    await assert.rejects(decrypt(encrypted, rejected, randomBytes(32)));
    await assert.rejects(access(rejected));
    const damaged = await readFile(encrypted); damaged[15] ^= 1;
    await writeFile(encrypted, damaged);
    await assert.rejects(decrypt(encrypted, rejected, key));
    await assert.rejects(access(rejected));
    assert.deepEqual(await readFile(source), content);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('key validation rejects malformed and incorrectly sized keys', () => {
  assert.equal(parseKey(randomBytes(32).toString('base64')).length, 32);
  for (const value of ['', 'invalid', randomBytes(16).toString('base64')]) assert.throws(() => parseKey(value));
});
