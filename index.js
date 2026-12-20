import { open, mkdir, stat, rm } from 'node:fs/promises';
import path from 'node:path';
import { loadConfig } from './src/config.js';
import { createDrive } from './src/drive.js';
import { startAgent } from './src/agent.js';

let lock, lockFile;
try {
  const config = loadConfig();
  if (!(await stat(config.watch)).isDirectory()) throw new Error('WATCH_FOLDER must be an existing directory');
  await mkdir(config.state, { recursive: true, mode: 0o700 });
  lockFile = path.join(config.state, 'agent.lock');
  lock = await open(lockFile, 'wx', 0o600);
  await lock.writeFile(String(process.pid));
  const drive = await createDrive(config);
  const stop = await startAgent(config, drive);
  let closing = false;
  async function shutdown() {
    if (closing) return;
    closing = true;
    await stop();
    await lock.close();
    await rm(lockFile, { force: true });
  }
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => shutdown().catch(error => { console.error(error.message); process.exitCode = 1; }));
} catch (error) {
  console.error(error.code === 'EEXIST' ? 'Agent lock exists. Stop other instances; after a crash, verify the recorded PID is no longer running before removing data/agent.lock.' : error.message);
  if (lock) { await lock.close(); await rm(lockFile, { force: true }); }
  process.exitCode = 1;
}
