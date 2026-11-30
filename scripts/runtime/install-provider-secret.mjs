import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const names = Object.freeze({
  wazzup: 'EPILANIYA_WAZZUP_API_TOKEN',
  'wazzup-webhook': 'EPILANIYA_WAZZUP_WEBHOOK_SECRET',
  sipout: 'EPILANIYA_SIPOUT_API_TOKEN',
});
const provider = process.argv[2];
if (!Object.hasOwn(names, provider)) throw new Error('Unknown provider');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const folder = path.join(root, '.runtime');
const target = path.join(folder, 'providers.env');
fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
if (fs.existsSync(target)) {
  const stat = fs.lstatSync(target);
  if (!stat.isFile() || (stat.mode & 0o077)) throw new Error('Provider secrets file is not a private regular file');
}
let input = '';
process.stdin.setEncoding('utf8');
const tty = process.stdin.isTTY;
if (tty) {
  process.stderr.write(`Paste existing ${provider} API key and press Return: `);
  execFileSync('stty', ['-echo'], { stdio: ['inherit', 'ignore', 'ignore'] });
}
try {
  for await (const chunk of process.stdin) {
    input += chunk;
    if (input.includes('\n') || input.length > 4096) break;
  }
} finally {
  if (tty) {
    execFileSync('stty', ['echo'], { stdio: ['inherit', 'ignore', 'ignore'] });
    process.stderr.write('\n');
  }
}
const secret = input.split(/\r?\n/, 1)[0].trim();
if (!/^[A-Za-z0-9_-]{20,256}$/.test(secret)) throw new Error('Invalid secret format');
const current = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : '';
const lines = current.split('\n').filter(line => line && !line.startsWith(`${names[provider]}=`));
lines.push(`${names[provider]}=${secret}`);
const temporary = path.join(folder, `.providers.env.${process.pid}.tmp`);
try {
  fs.writeFileSync(temporary, `${lines.join('\n')}\n`, { mode: 0o600, flag: 'wx' });
  fs.renameSync(temporary, target);
  fs.chmodSync(target, 0o600);
} finally {
  if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
}
process.stdout.write(`Installed ${provider} API credential in private local configuration.\n`);
