import path from 'node:path';
import fs from 'node:fs';

/** A paired private identity/token override keeps production and TEST workers separate. */
export function workerPaths(root, env = process.env) {
  const identity = env.EPILANIYA_WORKER_IDENTITY_FILE, token = env.EPILANIYA_WORKER_TOKEN_FILE;
  if (Boolean(identity) !== Boolean(token)) throw new Error('WORKER_PATH_PAIR_REQUIRED');
  const runtime = path.resolve(root, '.runtime') + path.sep;
  const resolve = (value, fallback) => {
    const file = path.resolve(root, value || `.runtime/${fallback}`);
    if (!file.startsWith(runtime) || !file.endsWith('.json')) throw new Error('WORKER_PATH_OUTSIDE_RUNTIME');
    return file;
  };
  const paths = { identityFile: resolve(identity, 'worker-identity.json'), tokenFile: resolve(token, 'worker-token.json') };
  if (paths.identityFile === paths.tokenFile) throw new Error('WORKER_PATHS_MUST_DIFFER');
  return paths;
}

/** Validate identity pairing locally before the worker can process any queue. */
export function readWorkerCredentials(paths) {
  const read = file => {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077)) throw new Error('WORKER_PRIVATE_FILE_REQUIRED');
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch { throw new Error('WORKER_PRIVATE_FILE_INVALID'); }
  };
  const identity = read(paths.identityFile), saved = read(paths.tokenFile);
  let claims;
  try { claims = JSON.parse(Buffer.from(saved.access_token.split('.')[1], 'base64url').toString('utf8')); }
  catch { throw new Error('WORKER_TOKEN_INVALID'); }
  if (!/^\d+$/.test(identity.userId ?? '') || !/^\d+$/.test(identity.networkId ?? '') || typeof identity.testOnly !== 'boolean'
      || typeof saved.user !== 'string' || !saved.user || !Number.isFinite(Number(saved.issued_at))
      || String(claims.sub) !== identity.userId) throw new Error('WORKER_TOKEN_IDENTITY_MISMATCH');
  return { identity, saved };
}
