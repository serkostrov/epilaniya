import { createHash, timingSafeEqual } from 'node:crypto';
import { IntegrationError, fail } from './errors.mjs';

// Wazzup's user API v3. No request is made merely by constructing this adapter.
const API_BASE = 'https://api.wazzup24.com';
const CHANNEL = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_LABELS = new Set([
  'telegram', 'telegroup', 'whatsapp', 'whatsgroup', 'viber', 'instagram', 'vk', 'avito', 'max', 'maxgroup',
  'text', 'image', 'audio', 'video', 'document', 'vcard', 'geo', 'wapi_template', 'unsupported', 'missing_call', 'unknown',
  'sent', 'delivered', 'read', 'error', 'edited', 'inbound',
  'createContact', 'createDeal', 'channelsUpdates', 'templateStatus',
]);
const isId = value => typeof value === 'string' && value.length > 0 && value.length <= 200;
const asTime = () => new Date().toISOString();
const isChatId = value => isId(value) && !/[\s:\u0000-\u001f\u007f]/u.test(value);
const channelIds = settings => Object.hasOwn(settings, 'external_channel_ids') ? settings.external_channel_ids : [settings.external_channel_id];

// Returns no destination unless the persisted provider thread is explicitly allowed.
export function wazzupThreadAddress(settings, externalThreadId) {
  if (!isId(externalThreadId)) return null;
  const separator = externalThreadId.indexOf(':');
  const channelId = externalThreadId.slice(0, separator).toLowerCase(), chatId = externalThreadId.slice(separator + 1);
  const allowed = channelIds(settings);
  if (separator !== 36 || !CHANNEL.test(channelId) || !isChatId(chatId) || !Array.isArray(allowed)
    || !allowed.some(id => typeof id === 'string' && id.toLowerCase() === channelId)) return null;
  return { channelId, chatId };
}

function sourcePhone(value) {
  return typeof value === 'string' && /^\+?[1-9]\d{7,14}$/.test(value) ? `+${value.replace(/^\+/, '')}` : null;
}

function equalBearer(header, secret) {
  const received = Array.isArray(header) ? '' : String(header ?? '');
  const expected = `Bearer ${secret}`;
  return Buffer.byteLength(received) === Buffer.byteLength(expected)
    && timingSafeEqual(Buffer.from(received), Buffer.from(expected));
}

function equalQueryToken(received, secret) {
  if (typeof received !== 'string' || typeof secret !== 'string' || Buffer.byteLength(secret) < 32) return false;
  const expected = Buffer.from(secret), actual = Buffer.from(received);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function incoming(kind, eventId, payload, occurredAt = asTime()) {
  return { version: 1, event_id: eventId, kind, occurred_at: occurredAt, payload };
}

function providerTime(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) || !Number.isFinite(Date.parse(value))) return null;
  const parts = value.slice(0, 10).split('-').map(Number);
  const day = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
  if (day.getUTCFullYear() !== parts[0] || day.getUTCMonth() !== parts[1] - 1 || day.getUTCDate() !== parts[2]) return null;
  return new Date(value).toISOString();
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}

function sourceFingerprint(kind, value) {
  return createHash('sha256').update(JSON.stringify(canonical({ kind, value }))).digest('hex');
}

function safeLabel(value) {
  return typeof value === 'string' && SAFE_LABELS.has(value) ? value : 'other';
}

function quarantine(sourceKind, value, reasonCode, source = {}) {
  const fingerprint = sourceFingerprint(sourceKind, value);
  const payload = { source_kind: sourceKind, source_fingerprint: fingerprint, reason_code: reasonCode };
  for (const [key, item] of Object.entries(source)) if (item !== undefined) payload[key] = item;
  // A provider message may later be edited under the same messageId. Distinct
  // versions need distinct audit receipts, while exact redelivery is deduped.
  return incoming('webhook.quarantined', `wazzup:quarantine:${sourceKind}:${fingerprint}`, payload);
}

function decodeWebhook(rawBody, settings) {
  let body;
  try { body = JSON.parse(rawBody.toString('utf8')); }
  catch { fail('INVALID_WEBHOOK_REQUEST', 'Некорректный JSON webhook'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail('INVALID_WEBHOOK_REQUEST', 'Некорректное тело webhook');
  if (body.test === true && Object.keys(body).length === 1) return [];
  const messages = body.messages ?? [], statuses = body.statuses ?? [];
  const sections = Object.entries(body).filter(([key]) => key !== 'messages' && key !== 'statuses');
  if (!Array.isArray(messages) || !Array.isArray(statuses) || messages.length + statuses.length + sections.length > 100 || messages.length + statuses.length + sections.length === 0) fail('INVALID_WEBHOOK_REQUEST', 'Некорректная пачка webhook');
  const events = [];
  for (const message of messages) {
    if (!message || typeof message !== 'object' || Array.isArray(message) || !isId(message.messageId) || !isId(message.channelId) || !isId(message.chatId)) fail('INVALID_WEBHOOK_REQUEST', 'Некорректный идентификатор сообщения');
    const source = { source_event_id: message.messageId, source_channel_id: message.channelId, source_chat_id: message.chatId, source_chat_type: safeLabel(message.chatType), source_type: safeLabel(message.type) };
    const externalThreadId = `${message.channelId.toLowerCase()}:${message.chatId}`;
    const allowed = channelIds(settings).some(id => id.toLowerCase() === message.channelId.toLowerCase());
    const reason = !allowed ? 'WAZZUP_OTHER_CHANNEL'
      : ![true, false].includes(message.isEcho) || (message.isEcho === false && message.status && message.status !== 'inbound') || (message.isEcho === true && !['sent', 'delivered', 'read', 'error'].includes(message.status)) ? 'WAZZUP_UNSUPPORTED_DIRECTION'
      : message.isEcho === true && !providerTime(message.dateTime) ? 'WAZZUP_UNSUPPORTED_CONTENT'
      : message.isEdited === true || message.isDeleted === true ? 'WAZZUP_MESSAGE_CHANGED'
      : message.chatType !== 'telegram' || !wazzupThreadAddress(settings, externalThreadId) ? 'WAZZUP_UNSUPPORTED_CHAT'
      : message.type !== 'text' || typeof message.text !== 'string' || !message.text.trim() || message.text.length > 10000 || message.contentUri || message.interactive || message.instPost || message.quotedMessage || message.oldInfo ? 'WAZZUP_UNSUPPORTED_CONTENT'
      : null;
    if (reason) {
      events.push(quarantine('message', message, reason, source));
      continue;
    }
    const phone = sourcePhone(message.contact?.phone);
    const sender = phone ?? `wazzup:${externalThreadId}`;
    const senderName = typeof message.contact?.name === 'string' ? message.contact.name.trim().slice(0, 500) : '';
    const payload = {
      provider_message_id: message.messageId,
      external_thread_id: externalThreadId,
      channel_code: 'telegram', sender, sender_kind: phone ? 'phone' : 'messenger',
      ...(senderName ? { sender_name: senderName } : {}), text: message.text,
    };
    if (message.isEcho === true) {
      payload.state = message.status === 'error' ? 'failed' : message.status;
      if (typeof message.authorId === 'string' && /^[1-9][0-9]{0,19}$/.test(message.authorId)) payload.author_id = message.authorId;
      if (payload.state === 'failed') payload.failure_code = 'WAZZUP_DELIVERY_FAILED';
      // Different status snapshots get separate inbox receipts; the domain
      // handler still upserts the single provider message under a shared lock.
      events.push(incoming('message.echo', `wazzup:echo:${sourceFingerprint('message', message)}`, payload, providerTime(message.dateTime)));
    } else {
      events.push(incoming('message.received', `wazzup:message:${message.messageId}`, payload, providerTime(message.dateTime) ?? asTime()));
    }
  }
  const states = { sent: 'sent', delivered: 'delivered', read: 'read', error: 'failed' };
  for (const status of statuses) {
    if (!status || typeof status !== 'object' || Array.isArray(status) || !isId(status.messageId)) fail('INVALID_WEBHOOK_REQUEST', 'Некорректный статус сообщения');
    const marker = String(status.timestamp ?? '');
    if (!marker || marker.length > 80) fail('INVALID_WEBHOOK_REQUEST', 'Нет времени статуса');
    if (!Object.hasOwn(states, status.status)) {
      events.push(quarantine('status', status, 'WAZZUP_UNSUPPORTED_STATUS', { source_event_id: status.messageId, source_type: safeLabel(status.status) }));
      continue;
    }
    const eventId = `wazzup:status:${status.messageId}:${status.status}:${marker}`;
    if (eventId.length > 200) fail('INVALID_WEBHOOK_REQUEST', 'Слишком длинный ключ события');
    events.push(incoming('message.status', eventId, {
      provider_message_id: status.messageId, state: states[status.status],
      ...(status.status === 'error' ? { failure_code: 'WAZZUP_DELIVERY_FAILED' } : {}),
    }, providerTime(marker) ?? asTime()));
  }
  for (const [name, value] of sections) {
    events.push(quarantine('section', { name, value }, 'WAZZUP_UNSUPPORTED_SECTION', { source_name: safeLabel(name) }));
  }
  return events;
}

export function createWazzupImplementation({ fetchImpl = fetch } = {}) {
  return Object.freeze({
    validate(connection) {
      const { settings_json: settings, channel_codes_json: codes } = connection;
      const missing = [];
      if (settings.external_api_base_url !== API_BASE) missing.push('external_api_base_url');
      if (settings.endpoints?.['message.send'] !== '/v3/message') missing.push('endpoints.message.send');
      if (!['bearer', 'query_token'].includes(settings.webhook_verification_mode)) missing.push('webhook_verification_mode');
      if (!CHANNEL.test(settings.external_channel_id ?? '')) missing.push('external_channel_id');
      const allowed = channelIds(settings);
      if (!Array.isArray(allowed) || !allowed.length || allowed.length > 100 || !allowed.every(id => typeof id === 'string' && CHANNEL.test(id))
        || new Set(allowed.map(id => id.toLowerCase())).size !== allowed.length
        || !allowed.some(id => id.toLowerCase() === String(settings.external_channel_id ?? '').toLowerCase())) missing.push('external_channel_ids');
      if (!Array.isArray(codes) || codes.length !== 1 || codes[0] !== 'telegram') missing.push('channel_codes_json');
      return missing;
    },
    async execute({ settings, secrets, envelope, operationKey, signal }) {
      const payload = envelope.payload;
      if (envelope.kind !== 'message.send' || payload.channel_code !== 'telegram') fail('INTEGRATION_CAPABILITY_UNAVAILABLE', 'Доступны только сообщения Telegram');
      if (payload.attachments?.length) fail('UNSUPPORTED_WAZZUP_CONTENT', 'Вложения пока не отправляются');
      if (typeof payload.text !== 'string' || !payload.text.trim() || payload.text.length > 4096) fail('INVALID_INTEGRATION_PAYLOAD', 'Для Wazzup нужен текст до 4096 символов');
      let destination = wazzupThreadAddress(settings, payload.external_thread_id);
      if (!destination && /^contact:[0-9]+:telegram$/.test(payload.external_thread_id ?? '')) {
        const phone = sourcePhone(payload.recipient);
        if (phone) destination = { channelId: settings.external_channel_id.toLowerCase(), phone: phone.slice(1) };
      }
      if (!destination) fail('WAZZUP_THREAD_UNAVAILABLE', 'Диалог не относится к разрешённому каналу');
      if (!isId(operationKey)) fail('INVALID_INTEGRATION_INPUT', 'Нет ключа исходящего сообщения');
      let response;
      try {
        response = await fetchImpl(`${API_BASE}/v3/message`, {
          method: 'POST', redirect: 'error', signal,
          headers: { authorization: `Bearer ${secrets.api_token}`, 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ ...destination, chatType: 'telegram', text: payload.text, crmMessageId: operationKey, clearUnanswered: false }),
        });
      } catch {
        throw new IntegrationError('WAZZUP_SEND_UNKNOWN', 'Результат отправки требует сверки', { effect: 'unknown' });
      }
      if (response.status !== 201) {
        // Only a definitively rejected client request is safe to classify as no effect.
        // HTTP 400 also includes REPEATED_CRM_MESSAGE_ID: the earlier send may
        // have succeeded. Do not treat any ambiguous 400 as safe to retry.
        if ([401, 403, 404, 422].includes(response.status)) throw new IntegrationError('WAZZUP_SEND_REJECTED', 'Wazzup отклонил сообщение');
        throw new IntegrationError('WAZZUP_SEND_UNKNOWN', 'Результат отправки требует сверки', { effect: 'unknown' });
      }
      let receipt;
      try { receipt = await response.json(); } catch {
        throw new IntegrationError('WAZZUP_RECEIPT_INVALID', 'Нет квитанции Wazzup', { effect: 'unknown' });
      }
      if (!CHANNEL.test(receipt?.messageId ?? '')) throw new IntegrationError('WAZZUP_RECEIPT_INVALID', 'Нет ID сообщения Wazzup', { effect: 'unknown' });
      return { status: 'accepted', provider_reference: receipt.messageId };
    },
    async verifyWebhook({ settings, secrets, rawBody, headers, queryToken }) {
      // Modes are exclusive: an amoCRM Bearer header cannot replace our sidecar token.
      const verified = settings.webhook_verification_mode === 'query_token'
        ? equalQueryToken(queryToken, secrets.webhook_secret)
        : settings.webhook_verification_mode === 'bearer' && equalBearer(headers.authorization, secrets.webhook_secret);
      if (!verified) return { verified: false };
      return { verified: true, envelopes: decodeWebhook(rawBody, settings) };
    },
    // The user API has no durable lookup by crmMessageId. Never infer a missing
    // message from a timeout or resend it after Wazzup's 60-second dedupe window.
    async reconcile() { return { outcome: 'unknown' }; },
  });
}
