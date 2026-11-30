import { createHmac } from 'node:crypto';

const MAX_RESPONSE_BYTES = 64 * 1024;
const TIMEOUT_MS = 5000;

function error(code) {
  const result = new Error(code);
  result.code = code;
  result.status = 503;
  return result;
}

export function createSmsProvider(config = {}, { fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  let endpoint;
  const enabled = config.enabled === true;
  if (enabled) {
    try {
      const parsed = new URL(config.endpoint);
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error();
      if (typeof config.sharedSecret !== 'string' || Buffer.byteLength(config.sharedSecret, 'utf8') < 32 || typeof fetchImpl !== 'function' || typeof now !== 'function') throw new Error();
      endpoint = parsed.toString();
    } catch { throw error('VERIFICATION_METHOD_UNAVAILABLE'); }
  }
  return {
    async sendCode({ phone, code, requestId, expiresAt } = {}) {
      if (!enabled) throw error('VERIFICATION_METHOD_UNAVAILABLE');
      if (typeof phone !== 'string' || !/^\+[1-9]\d{7,14}$/.test(phone) ||
          typeof code !== 'string' || !/^\d{4,10}$/.test(code) ||
          typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(requestId) ||
          typeof expiresAt !== 'string' || !Number.isFinite(Date.parse(expiresAt))) {
        throw error('SMS_DELIVERY_UNCONFIRMED');
      }
      const body = JSON.stringify({ v: 1, requestId, phone, code, expiresAt, purpose: 'public_booking_phone' });
      const timestamp = String(Math.floor(now() / 1000));
      if (!/^\d+$/.test(timestamp)) throw error('SMS_DELIVERY_UNCONFIRMED');
      const signature = createHmac('sha256', config.sharedSecret).update(timestamp + '.' + body).digest('hex');
      const controller = new AbortController();
      let timer;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(new Error('timeout')); }, TIMEOUT_MS);
      });
      try {
        return await Promise.race([(async () => {
          const response = await fetchImpl(endpoint, {
            method: 'POST', redirect: 'error', signal: controller.signal,
            headers: { 'content-type': 'application/json', 'x-phone-sms-timestamp': timestamp,
              'x-phone-sms-signature': signature, 'idempotency-key': requestId }, body,
          });
          if (!response.ok || !response.body) throw new Error('response');
          const reader = response.body.getReader();
          const chunks = [];
          let size = 0;
          try {
            for (;;) {
              const { value, done } = await reader.read();
              if (done) break;
              size += value.byteLength;
              if (size > MAX_RESPONSE_BYTES) { controller.abort(); throw new Error('size'); }
              chunks.push(value);
            }
          } finally { reader.releaseLock(); }
          const receipt = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (!receipt || receipt.accepted !== true || receipt.requestId !== requestId) throw new Error('receipt');
          return { accepted: true, requestId };
        })(), timeout]);
      } catch {
        throw error('SMS_DELIVERY_UNCONFIRMED');
      } finally { clearTimeout(timer); }
    },
  };
}
