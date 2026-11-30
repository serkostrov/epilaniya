import http from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, rename, statfs, unlink } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Capture only. Unverified provider events never execute CRM commands.
export async function createCaptureServer({ callbackPath, inboxDir, maxBytes = 10 * 1024 * 1024, reserveBytes = 256 * 1024 * 1024 }) {
  if (!/^\/api\/yclients\/webhook\/[a-f0-9]{48}$/.test(callbackPath)) throw new Error('Invalid callback path');
  if (!path.isAbsolute(inboxDir)) throw new Error('Inbox must be absolute');
  await mkdir(inboxDir, { recursive: true, mode: 0o700 });
  let active = 0;
  async function ready() {
    const stats = await statfs(inboxDir);
    if (stats.bavail * stats.bsize < reserveBytes + maxBytes * 2) throw new Error('Storage reserve reached');
  }
  function reply(res, status, body) {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    res.end(JSON.stringify(body));
  }
  const server = http.createServer(async (req, res) => {
    // Reject query strings and other routes; never expose stored payloads.
    if (req.url !== callbackPath) return reply(res, 404, { success: false });
    if (req.method === 'GET' || req.method === 'HEAD') {
      try { await ready(); reply(res, 200, { success: true, receiver: 'yclients', mode: 'capture' }); }
      catch { reply(res, 503, { success: false }); }
      return;
    }
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST, GET, HEAD');
      return reply(res, 405, { success: false });
    }
    if (active >= 16) { req.resume(); return reply(res, 503, { success: false }); }
    active++;
    let temp;
    try {
      await ready();
      if (Number(req.headers['content-length'] || 0) > maxBytes) {
        req.resume(); return reply(res, 413, { success: false });
      }
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > maxBytes) { reply(res, 413, { success: false }); req.destroy(); return; }
        chunks.push(chunk);
      }
      const raw = Buffer.concat(chunks);
      const receivedAt = new Date().toISOString();
      const receiptId = randomUUID();
      const envelope = {
        version: 1, provider: 'yclients', verification: 'unverified', receivedAt, receiptId,
        contentType: String(req.headers['content-type'] || '').slice(0, 256),
        bytes: raw.length, sha256: createHash('sha256').update(raw).digest('hex'),
        bodyBase64: raw.toString('base64'),
      };
      const basename = `${receivedAt.replace(/[:.]/g, '-')}-${receiptId}`;
      temp = path.join(inboxDir, `${basename}.tmp`);
      const file = await open(temp, 'wx', 0o600);
      try { await file.writeFile(JSON.stringify(envelope) + '\n'); await file.sync(); }
      finally { await file.close(); }
      await rename(temp, path.join(inboxDir, `${basename}.json`));
      temp = undefined;
      const dir = await open(inboxDir, 'r');
      try { await dir.sync(); } finally { await dir.close(); }
      reply(res, 200, { success: true, receiptId });
    } catch (error) {
      if (temp) await unlink(temp).catch(() => {});
      // Do not log the private callback URL, headers, or customer payload.
      console.error('yclients_capture_failed', error.code || 'CAPTURE_FAILED');
      if (!res.headersSent && !res.destroyed) reply(res, 503, { success: false });
    } finally { active--; }
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  server.keepAliveTimeout = 5_000;
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = await createCaptureServer({ callbackPath: process.env.YCLIENTS_CALLBACK_PATH, inboxDir: process.env.YCLIENTS_INBOX_DIR });
  server.listen(Number(process.env.YCLIENTS_CAPTURE_PORT || 18087), '127.0.0.1', () => console.log('yclients_capture_ready'));
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => server.close(() => process.exit(0)));
}
