import 'dotenv/config';
import { decrypt, parseKey } from '../src/crypto.js';

try {
  const [source, destination] = process.argv.slice(2);
  if (!source || !destination) throw new Error('Usage: npm run decrypt -- backup.zip.enc restored.zip');
  await decrypt(source, destination, parseKey(process.env.ENCRYPTION_KEY));
  console.log(`Recovered ZIP: ${destination}`);
} catch (error) { console.error(error.message); process.exitCode = 1; }
