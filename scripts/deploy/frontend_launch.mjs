#!/usr/bin/env node
// Installed outside the checkout, owned by root. systemd runs this as the app user.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const configFile = process.argv[2];
if (!configFile || !path.isAbsolute(configFile)) throw new Error('Absolute release config required');
const configStat = fs.lstatSync(configFile);
if (!configStat.isFile() || configStat.uid !== 0 || (configStat.mode & 0o022)) {
  throw new Error('Unsafe release config');
}
const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
for (const file of config.environmentFiles) {
  if (!path.isAbsolute(file)) throw new Error('Absolute environment filename required');
  if (fs.existsSync(file)) process.loadEnvFile(file);
}
const current = path.join(config.releaseRoot, 'current');
if (!fs.lstatSync(current).isSymbolicLink()) throw new Error('Managed current link required');
const target = fs.realpathSync(current);
const root = fs.realpathSync(config.releaseRoot);
if (!target.startsWith(root + path.sep)) throw new Error('Release escapes configured root');
process.env.PORT = String(config.port);
process.env.HOSTNAME = '127.0.0.1';
process.env.NODE_ENV = 'production';
process.chdir(target);
await import(pathToFileURL(path.join(target, 'server.js')).href);
