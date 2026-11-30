import { createHmac, timingSafeEqual } from 'node:crypto';

const MAX_BODY = 16 * 1024;
const MAX_RESPONSE = 16 * 1024;
const TIMEOUT_MS = 5000;
const result = (statusCode) => ({ statusCode, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ok: statusCode === 200 }) });
const equalSecret = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = Buffer.from(a); const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export function configFromEnv(env = process.env) {
  return {
    enabled: env.TELEGRAM_RELAY_ENABLED === 'true',
    botToken: env.TELEGRAM_BOT_TOKEN,
    webhookSecret: env.TELEGRAM_WEBHOOK_SECRET,
    sharedSecret: env.PHONE_RELAY_SHARED_SECRET,
    callbackUrl: env.PHONE_CORE_CALLBACK_URL,
  };
}

function validConfig(c) {
  try {
    const url = new URL(c.callbackUrl);
    return c.enabled === true && typeof c.botToken === 'string' && /^[0-9]+:[A-Za-z0-9_-]+$/.test(c.botToken)
      && typeof c.webhookSecret === 'string' && /^[A-Za-z0-9_-]{32,256}$/.test(c.webhookSecret)
      && typeof c.sharedSecret === 'string' && Buffer.byteLength(c.sharedSecret) >= 32
      && url.protocol === 'https:' && url.pathname === '/api/public-phone/telegram'
      && !url.username && !url.password && !url.search && !url.hash;
  } catch { return false; }
}

async function post(fetchImpl, url, options) {
  const controller = new AbortController();
  let timer;
  try {
    return await Promise.race([
      (async () => {
        const response = await fetchImpl(url, { ...options, redirect: 'manual', signal: controller.signal });
        if (!response.ok) throw new Error('upstream');
        const chunks = []; let length = 0;
        if (response.body) {
          for await (const chunk of response.body) {
            length += chunk.length;
            if (length > MAX_RESPONSE) { controller.abort(); throw new Error('response too large'); }
            chunks.push(Buffer.from(chunk));
          }
        }
        return Buffer.concat(chunks).toString('utf8');
      })(),
      new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('timeout')); }, TIMEOUT_MS); }),
    ]);
  } finally { clearTimeout(timer); }
}

function eventFor(update, now) {
  const m = update?.message;
  if (!Number.isSafeInteger(update?.update_id) || update.update_id < 0 || !Number.isSafeInteger(m?.date)
      || Math.abs(Math.floor(now / 1000) - m.date) > 600 || m?.chat?.type !== 'private'
      || !Number.isSafeInteger(m.chat.id) || m.chat.id <= 0 || !Number.isSafeInteger(m.from?.id)
      || m.from.id <= 0 || m.chat.id !== m.from.id) return null;
  const base = { v: 1, subject: String(m.from.id), chatId: String(m.chat.id), updateId: String(update.update_id), sentAt: m.date };
  const match = typeof m.text === 'string' && /^\/start ([A-Za-z0-9_-]{32,64})$/.exec(m.text);
  if (match) return { v: 1, kind: 'start', state: match[1], subject: base.subject, chatId: base.chatId, updateId: base.updateId, sentAt: base.sentAt };
  const phone = m.contact?.phone_number;
  if (m.contact?.user_id !== m.from.id || typeof phone !== 'string' || phone.length > 30
      || !/^\+?[0-9][0-9 ()-]*$/.test(phone) || phone.replace(/\D/g, '').length < 7
      || phone.replace(/\D/g, '').length > 15) return null;
  return { v: 1, kind: 'contact', phone, subject: base.subject, chatId: base.chatId, updateId: base.updateId, sentAt: base.sentAt };
}

export function createRelay({ config, fetchImpl = globalThis.fetch, now = () => Date.now() }) {
  return async function relay({ method, path, headers = {}, body }) {
    if (!validConfig(config)) return result(503);
    if (method !== 'POST' || path !== '/telegram') return result(404);
    const header = Object.entries(headers).find(([key]) => key.toLowerCase() === 'x-telegram-bot-api-secret-token')?.[1];
    if (!equalSecret(header, config.webhookSecret)) return result(403);
    const raw = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : '');
    if (raw.length > MAX_BODY) return result(413);
    let update;
    try { update = JSON.parse(raw.toString('utf8')); } catch { return result(400); }
    const event = eventFor(update, now());
    if (!event) return result(200);
    try {
      const payload = JSON.stringify(event);
      const timestamp = String(Math.floor(now() / 1000));
      const signature = createHmac('sha256', config.sharedSecret).update(`${timestamp}.${payload}`).digest('hex');
      const response = JSON.parse(await post(fetchImpl, config.callbackUrl, { method: 'POST', headers: {
        'content-type': 'application/json', 'x-phone-relay-timestamp': timestamp, 'x-phone-relay-signature': signature,
      }, body: payload }));
      if (response?.ok !== true || !['request_contact', 'verified', 'rejected', 'ignored'].includes(response.action)) throw new Error('invalid response');
      if (response.action === 'ignored') return result(200);
      const messages = {
        request_contact: ['Подтверждайте только свою онлайн-запись, которую вы начали. Нажмите кнопку, чтобы отправить свой номер телефона.', { keyboard: [[{ text: 'Отправить свой номер', request_contact: true }]], resize_keyboard: true, one_time_keyboard: true }],
        verified: ['Номер подтверждён. Вернитесь к форме записи.', { remove_keyboard: true }],
        rejected: ['Номер не совпал. Откройте форму записи заново.', { remove_keyboard: true }],
      };
      const [text, reply_markup] = messages[response.action];
      const sent = JSON.parse(await post(fetchImpl, `https://api.telegram.org/bot${config.botToken}/sendMessage`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: event.chatId, text, reply_markup }),
      }));
      if (sent?.ok !== true) throw new Error('telegram');
      return result(200);
    } catch { return result(503); }
  };
}

export const bodyLimit = MAX_BODY;
