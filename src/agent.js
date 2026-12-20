import path from 'node:path';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, writeFile, rename, rm, stat, appendFile } from 'node:fs/promises';
import { finished } from 'node:stream/promises';
import archiver from 'archiver';
import chokidar from 'chokidar';
import { checksum } from './crypto.js';

export async function startAgent(config, drive) {
  for (const directory of [config.temp, config.state, config.logs]) await mkdir(directory, { recursive: true, mode: 0o700 });
  const stateFile = path.join(config.state, 'jobs.json');
  let jobs = {};
  try { jobs = JSON.parse(await readFile(stateFile, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  async function save() {
    const temporary = `${stateFile}.partial`;
    await writeFile(temporary, JSON.stringify(jobs, null, 2), { mode: 0o600 });
    await rename(temporary, stateFile);
  }
  async function log(event, details = {}) {
    const line = JSON.stringify({ time: new Date().toISOString(), event, ...details });
    console.log(line);
    await appendFile(path.join(config.logs, 'agent.jsonl'), `${line}\n`, { mode: 0o600 });
  }
  async function zip(source, destination) {
    const archive = archiver('zip', { zlib: { level: 9 } });
    const output = createWriteStream(destination, { flags: 'wx', mode: 0o600 });
    archive.on('error', error => output.destroy(error));
    archive.on('warning', error => output.destroy(error));
    archive.pipe(output);
    archive.file(source, { name: path.basename(source) });
    await Promise.all([finished(output), archive.finalize()]);
  }
  let chain = Promise.resolve(), stopping = false;
  function schedule(action) {
    chain = chain.then(action).catch(error => log('error', { message: error.message })).catch(error => console.error(error.message));
    return chain;
  }
  async function processJob(job) {
    const directory = path.join(config.temp, job.id);
    const zipped = path.join(directory, 'backup.zip');
    try {
      if (job.status === 'completed') { await rm(directory, { recursive: true, force: true }); return; }
      // A previous encrypted upload may exist under this ID. Give its ZIP replacement a new ID.
      if (job.encryptedHash) {
        delete job.encryptedHash;
        delete job.remoteId;
      }
      job.status = 'processing';
      await save();
      await mkdir(directory, { recursive: true, mode: 0o700 });
      if (!job.archiveHash) {
        await rm(zipped, { force: true });
        if (await checksum(job.source) !== job.sourceHash) throw new Error('Source changed before processing; waiting for a new stable revision');
        await zip(job.source, zipped);
        if (await checksum(job.source) !== job.sourceHash) throw new Error('Source changed during compression');
        job.archiveHash = await checksum(zipped);
        await save();
      }
      if (await checksum(zipped) !== job.archiveHash) throw new Error('Retained ZIP archive has changed');
      if (!job.remoteId) { job.remoteId = await drive.allocateId(); await save(); }
      await drive.upload(job, zipped, `${path.basename(job.source)}.${job.id.slice(0, 12)}.zip`);
      job.status = 'completed';
      job.completedAt = new Date().toISOString();
      delete job.error;
      await save();
      await rm(directory, { recursive: true, force: true });
      await log('completed', { source: job.source, remoteId: job.remoteId });
    } catch (error) {
      if (job.status !== 'completed') {
        job.status = 'failed'; job.error = error.message;
        job.attempts = (job.attempts || 0) + 1;
        job.nextAttempt = Date.now() + Math.min(config.retry * 2 ** Math.min(job.attempts - 1, 8), 86400000);
        await save();
      }
      await log('job_error', { source: job.source, message: error.message });
    }
  }
  async function discover(source) {
    if (!/\.sql(?:\.gz)?$/i.test(source) || !(await stat(source)).isFile()) return;
    const before = await stat(source);
    const sourceHash = await checksum(source);
    const after = await stat(source);
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) return;
    const id = createHash('sha256').update(`${source}\0${sourceHash}`).digest('hex');
    if (jobs[id]) return;
    jobs[id] = { id, source, sourceHash, status: 'pending', createdAt: new Date().toISOString() };
    await save();
    await processJob(jobs[id]);
  }
  const watcher = chokidar.watch(config.watch, { ignoreInitial: false, followSymlinks: false, depth: 0, awaitWriteFinish: { stabilityThreshold: config.stability, pollInterval: 1000 } });
  for (const event of ['add', 'change']) watcher.on(event, source => { if (!stopping) schedule(() => discover(source)); });
  watcher.on('error', error => schedule(() => log('watcher_error', { message: error.message })));
  schedule(async () => { for (const job of Object.values(jobs)) await processJob(job); });
  const timer = setInterval(() => {
    if (!stopping) schedule(async () => {
      for (const job of Object.values(jobs)) {
        if (job.status !== 'completed' && (!job.nextAttempt || job.nextAttempt <= Date.now())) await processJob(job);
      }
    });
  }, config.retry);
  await log('started', { watch: config.watch });
  return async () => { stopping = true; clearInterval(timer); await watcher.close(); await chain; };
}
