import { readdir, readFile, writeFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export function rewritePaths(text) {
  return text
    .replace(/D:([\\/]+)productions(?=[\\/])/gi, (_match, separator) => `C:${separator}productions`)
    .replace(/[DC]:([\\/]+)xampp(?=[\\/]+(?:php|mysql)(?:[\\/]|$))/gi, (_match, separator) => `C:${separator}WebServer`)
    .replace(/D:([\\/]+)WebServer(?=[\\/])/gi, (_match, separator) => `C:${separator}WebServer`);
}

const excluded = new Set(['node_modules', 'vendor', '.git', 'migration', 'credentials', 'storage', 'logs', 'tmp', 'output', 'outputs', '.tools', 'test-results', 'tests', 'test']);
const textExtensions = new Set(['.php', '.js', '.mjs', '.cjs', '.ts', '.json', '.ps1', '.cmd', '.bat', '.ini', '.conf', '.xml', '.yaml', '.yml']);

export async function rewriteApp(root) {
  const changed = [];
  async function walk(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`Unexpected symbolic link: ${file}`);
      if (entry.isDirectory()) {
        if (!excluded.has(entry.name)) await walk(file);
      } else if (entry.isFile() && !entry.name.startsWith('migrate-') && entry.name !== 'rewrite-productions-paths.mjs') {
        if (!textExtensions.has(path.extname(file).toLowerCase()) && !/^\.env(?:$|\.(?:example|local|production)$)/.test(entry.name)) continue;
        // Latin-1 preserves every original byte, including BOMs and UTF-8 secrets.
        const text = (await readFile(file)).toString('latin1');
        const updated = rewritePaths(text);
        if (updated !== text) {
          await writeFile(file, Buffer.from(updated, 'latin1'));
          changed.push(path.relative(root, file));
        }
      }
    }
  }
  await walk(root);
  return changed;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = await realpath(process.argv[2] || '');
  const allowed = new Set(['billing-management', 'quarry-billing-tracker', 'rose-cctv', 'rose-link-shortener', 'rose-storage', 'rose-db-backup-agent']);
  if (path.dirname(root).toLowerCase() !== 'c:\\productions' || !allowed.has(path.basename(root))) throw new Error('Only the six C:\\productions app folders may be rewritten');
  console.log(JSON.stringify({ app: path.basename(root), changed: await rewriteApp(root) }));
}
