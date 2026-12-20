import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDrive } from '../src/drive.js';
import { checksum } from '../src/crypto.js';

const folder = { id: 'folder', mimeType: 'application/vnd.google-apps.folder', capabilities: { canAddChildren: true } };

function fakeDependencies(folderMetadata, overrides = {}) {
  const requests = [];
  const auth = {};
  const files = {
    async get(request) { requests.push(request); return { data: folderMetadata }; },
    async generateIds() { return { data: { ids: ['remote-id'] } }; },
    ...overrides,
  };
  return {
    requests,
    dependencies: {
      createAuth: async () => auth,
      createApi(options) {
        assert.equal(options.auth, auth);
        assert.equal(options.timeout, 120000);
        return { files };
      },
    },
  };
}

test('OAuth accepts personal and shared folders; service accounts still require a shared drive', async () => {
  const personal = fakeDependencies(folder);
  const drive = await createDrive({ authMode: 'oauth', folderId: 'folder' }, personal.dependencies);
  assert.equal(await drive.allocateId(), 'remote-id');
  assert.equal(personal.requests[0].supportsAllDrives, true);
  assert.match(personal.requests[0].fields, /trashed/);

  const shared = fakeDependencies({ ...folder, driveId: 'shared-drive' });
  await createDrive({ authMode: 'oauth', folderId: 'folder' }, shared.dependencies);
  await createDrive({ authMode: 'service_account', folderId: 'folder' }, shared.dependencies);
  await assert.rejects(createDrive({ authMode: 'service_account', folderId: 'folder' }, personal.dependencies), /shared drive/);
});

test('OAuth rejects trashed, read-only, and nonfolder destinations', async () => {
  for (const metadata of [
    { ...folder, trashed: true },
    { ...folder, capabilities: { canAddChildren: false } },
    { ...folder, mimeType: 'application/octet-stream' },
  ]) {
    await assert.rejects(createDrive({ authMode: 'oauth', folderId: 'folder' }, fakeDependencies(metadata).dependencies), /writable Google Drive folder/);
  }
});

test('personal-Drive uploads resolve the root alias and retain allocated IDs and checksum verification', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'rose-drive-test-'));
  try {
    const file = path.join(directory, 'backup.zip');
    const content = Buffer.from('opaque backup bytes');
    await writeFile(file, content);
    const expectedHash = await checksum(file);
    let remote, creates = 0;
    const fake = fakeDependencies(folder, {
      async get(request) {
        if (request.fileId === 'root') return { data: folder };
        if (!remote) throw Object.assign(new Error('Missing'), { code: 404 });
        return { data: remote };
      },
      async create(request) {
        creates++;
        assert.equal(request.requestBody.id, 'remote-id');
        assert.deepEqual(request.requestBody.parents, ['folder']);
        assert.equal(request.media.mimeType, 'application/zip');
        const parts = [];
        for await (const part of request.media.body) parts.push(part);
        assert.deepEqual(Buffer.concat(parts), content);
        remote = { id: 'remote-id', size: String(content.length), parents: ['folder'], sha256Checksum: expectedHash };
        return { data: { id: remote.id } };
      },
    });
    const drive = await createDrive({ authMode: 'oauth', folderId: 'root' }, fake.dependencies);
    const job = { remoteId: await drive.allocateId() };
    assert.equal(await drive.upload(job, file, 'backup.zip'), 'remote-id');
    assert.equal(await drive.upload(job, file, 'backup.zip'), 'remote-id');
    assert.equal(creates, 1);
    remote.sha256Checksum = 'different';
    await assert.rejects(drive.upload(job, file, 'backup.zip'), /checksum verification failed/);
  } finally {
    assert.ok(path.resolve(directory).startsWith(path.join(path.resolve(tmpdir()), 'rose-drive-test-')));
    await rm(directory, { recursive: true, force: true });
  }
});
