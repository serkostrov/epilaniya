import { isIP } from 'node:net';

// Canonicalize both IPv6 spellings and IPv4-mapped IPv6 addresses.
export function normalizeAddress(value) {
  if (typeof value !== 'string' || value.includes('%') || !isIP(value)) return null;
  if (isIP(value) === 4) return value;
  const canonical = new URL(`http://[${value}]/`).hostname.slice(1, -1);
  const mapped = canonical.match(/^::ffff:([\da-f]{1,4}):([\da-f]{1,4})$/);
  if (!mapped) return canonical;
  const high = parseInt(mapped[1], 16), low = parseInt(mapped[2], 16);
  return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
}

export function clientAddress(req) {
  const peer = normalizeAddress(req.socket?.remoteAddress) ?? 'unknown';
  // server.mjs binds loopback; the deployed nginx overwrites X-Real-IP.
  // Revisit this trust boundary if the backend or proxy topology changes.
  const loopback = peer === '::1' || /^127\./.test(peer);
  const occurrences = (req.rawHeaders ?? []).filter((v, i) => i % 2 === 0 && v.toLowerCase() === 'x-real-ip').length;
  if (!loopback || occurrences > 1) return peer;
  return normalizeAddress(req.headers['x-real-ip']) ?? peer;
}

export function createRateLimiter({ now = Date.now, capacity = 10000 } = {}) {
  const entries = new Map();
  function take(key, max, time) {
    let entry = entries.get(key);
    if (!entry) {
      if (entries.size >= capacity) return 60;
      entry = { count: 0, until: time + 60000 };
      entries.set(key, entry);
    }
    if (entry.count >= max) return Math.max(1, Math.ceil((entry.until - time) / 1000));
    entry.count++;
    return 0;
  }
  return {
    check(req, match) {
      const time = now();
      for (const [key, entry] of entries) if (entry.until <= time) entries.delete(key);
      const client = clientAddress(req);
      const ingress = take(JSON.stringify(['ingress', client]), 300, time);
      if (ingress) return ingress;
      if (!match || !['POST', 'OPTIONS'].includes(req.method)) return 0;
      const [, widget, action] = match;
      return take(JSON.stringify([req.method, client, widget, action]),
        req.method === 'OPTIONS' ? 60 : action === 'book' ? 10 : 60, time);
    },
    get size() { return entries.size; },
  };
}
