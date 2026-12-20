import { google } from 'googleapis';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { checksum } from './crypto.js';
import { createDriveAuth } from './auth.js';

export async function createDrive(config, { createAuth = createDriveAuth, createApi = options => google.drive(options) } = {}) {
  const auth = await createAuth(config);
  const api = createApi({ version: 'v3', auth, timeout: 120000 });
  const { data: folder } = await api.files.get({ fileId: config.folderId, supportsAllDrives: true, fields: 'id,mimeType,driveId,trashed,capabilities(canAddChildren)' });
  const writableFolder = folder.mimeType === 'application/vnd.google-apps.folder' && !folder.trashed && folder.capabilities?.canAddChildren;
  if (!writableFolder || (config.authMode !== 'oauth' && !folder.driveId)) {
    throw new Error(config.authMode === 'oauth'
      ? 'Destination must be a writable Google Drive folder that is not in the trash'
      : 'Destination must be a writable Google Workspace shared drive folder');
  }
  const folderId = folder.id;
  return {
    async allocateId() {
      const { data } = await api.files.generateIds({ count: 1, space: 'drive', type: 'files' });
      return data.ids[0];
    },
    async upload(job, file, name) {
      let remote;
      try {
        remote = (await api.files.get({ fileId: job.remoteId, supportsAllDrives: true, fields: 'id,size,sha256Checksum,md5Checksum,trashed,parents' })).data;
      } catch (error) { if (Number(error.code) !== 404) throw error; }
      if (!remote) {
        try {
          await api.files.create({ supportsAllDrives: true, requestBody: { id: job.remoteId, name, parents: [folderId] }, media: { mimeType: 'application/zip', body: createReadStream(file) }, fields: 'id' });
        } catch (error) { if (Number(error.code) !== 409) throw error; }
        remote = (await api.files.get({ fileId: job.remoteId, supportsAllDrives: true, fields: 'id,size,sha256Checksum,md5Checksum,trashed,parents' })).data;
      }
      if (remote.trashed || !remote.parents?.includes(folderId) || String(remote.size) !== String((await stat(file)).size)) throw new Error('Remote upload size or destination verification failed');
      const algorithm = remote.sha256Checksum ? 'sha256' : 'md5';
      const expected = remote.sha256Checksum || remote.md5Checksum;
      if (!expected || expected !== await checksum(file, algorithm)) throw new Error('Remote upload checksum verification failed');
      return remote.id;
    },
  };
}
