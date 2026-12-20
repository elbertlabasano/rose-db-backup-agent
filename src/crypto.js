import { createCipheriv, createDecipheriv, randomBytes, createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { open, rm, stat, writeFile, appendFile } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';

export function parseKey(value) {
  if (!value || !/^[A-Za-z0-9+/]{43}=$/.test(value)) throw new Error('ENCRYPTION_KEY must be a base64 encoded 32-byte key');
  const key = Buffer.from(value, 'base64');
  if (key.length !== 32 || key.toString('base64') !== value) throw new Error('Invalid encryption key');
  return key;
}

export async function encrypt(source, destination, key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  await writeFile(destination, iv, { flag: 'wx', mode: 0o600 });
  await pipeline(createReadStream(source), cipher, createWriteStream(destination, { flags: 'a' }));
  await appendFile(destination, cipher.getAuthTag());
}

export async function decrypt(source, destination, key) {
  const size = (await stat(source)).size;
  if (size < 28) throw new Error('Encrypted file is truncated');
  const handle = await open(source, 'r');
  const iv = Buffer.alloc(12), tag = Buffer.alloc(16);
  try {
    await handle.read(iv, 0, 12, 0);
    await handle.read(tag, 0, 16, size - 16);
  } finally { await handle.close(); }
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const temporary = `${destination}.${randomBytes(8).toString('hex')}.partial`;
  try {
    await pipeline(createReadStream(source, { start: 12, end: size - 17 }), decipher, createWriteStream(temporary, { flags: 'wx', mode: 0o600 }));
    // Exclusive copy prevents an accidental overwrite of an existing recovery archive.
    const { copyFile, constants } = await import('node:fs/promises');
    await copyFile(temporary, destination, constants.COPYFILE_EXCL);
  } finally { await rm(temporary, { force: true }); }
}

export async function checksum(file, algorithm = 'sha256') {
  const hash = createHash(algorithm);
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
