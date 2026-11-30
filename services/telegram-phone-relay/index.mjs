import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { bodyLimit, configFromEnv, createRelay } from './relay.mjs';

export async function handler(event) {
  const relay = createRelay({ config: configFromEnv() });
  let body;
  try {
    const encoded = typeof event.body === 'string' ? event.body : '';
    if (encoded.length > bodyLimit * 4 / 3 + 8 && event.isBase64Encoded) return { statusCode: 413, body: '{"ok":false}' };
    body = event.isBase64Encoded ? Buffer.from(encoded, 'base64') : Buffer.from(encoded);
  } catch { return { statusCode: 400, body: '{"ok":false}' }; }
  return relay({ method: event.httpMethod, path: event.path, headers: event.headers || {}, body });
}

export function createHttpServer(options = {}) {
  const relay = createRelay({ config: options.config || configFromEnv(), fetchImpl: options.fetchImpl, now: options.now });
  return createServer(async (req, res) => {
    let size = 0; const chunks = [];
    try {
      for await (const chunk of req) {
        size += chunk.length;
        if (size > bodyLimit) { res.writeHead(413); res.end(); return; }
        chunks.push(chunk);
      }
      const response = await relay({ method: req.method, path: new URL(req.url, 'http://localhost').pathname, headers: req.headers, body: Buffer.concat(chunks) });
      res.writeHead(response.statusCode, response.headers); res.end(response.body);
    } catch { if (!res.headersSent) res.writeHead(503); res.end(); }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createHttpServer().listen(Number(process.env.PORT || 8080), '0.0.0.0');
}
