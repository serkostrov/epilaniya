import { fail } from './errors.mjs';

const id = { type: 'string', minLength: 1, maxLength: 200 };
const text = { type: 'string', minLength: 1, maxLength: 10000 };
const short = { type: 'string', minLength: 1, maxLength: 500 };
const time = { type: 'string', format: 'date-time' };
const money = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const currency = { type: 'string', pattern: '^[A-Z]{3}$' };
const object = (properties, required) => ({ type: 'object', additionalProperties: false, properties, required });
const enumeration = (...values) => ({ type: 'string', enum: values });

// This is our versioned normalized boundary, not a claimed provider wire format.
export const CALL_RECORDING_FETCH = 'call.recording.fetch';
export const PAYLOAD_SCHEMAS = Object.freeze({
  'message.send': object({ message_id: id, thread_id: id, external_thread_id: id, client_id: id, channel_code: id, recipient: short, text, attachments: { type: 'array', maxItems: 20, items: object({ file_id: id }, ['file_id']) } }, ['thread_id', 'external_thread_id', 'client_id', 'channel_code', 'recipient']),
  [CALL_RECORDING_FETCH]: object({
    call_id: id, lead_id: id, branch_id: id, client_id: id, external_call_id: id, external_account_id: id,
  }, ['call_id', 'lead_id', 'client_id', 'external_call_id', 'external_account_id']),
  'call.start': object({ branch_id: id, client_id: id, lead_id: id, employee_id: id, phone: short, extension: short, external_account_id: id }, ['branch_id', 'employee_id', 'phone']),
  'payment.create': object({ payment_intent_id: id, sale_id: id, visit_id: id, client_id: id, purpose: enumeration('new_sale', 'repayment', 'existing_product'), amount_minor: money, currency, description: short, return_url: { type: 'string', format: 'https-url' } }, ['payment_intent_id', 'client_id', 'purpose', 'amount_minor', 'currency']),
  'refund.create': object({ refund_id: id, payment_id: id, provider_payment_id: id, amount_minor: money, currency, reason: short }, ['refund_id', 'payment_id', 'provider_payment_id', 'amount_minor', 'currency', 'reason']),
  'analysis.submit': object({ call_id: id, recording_file_id: id, script_version: id }, ['call_id', 'recording_file_id']),
  'message.received': object({ provider_message_id: id, external_thread_id: id, channel_code: id, sender: short, sender_kind: enumeration('phone', 'messenger'), sender_name: short, text, attachments: { type: 'array', maxItems: 20, items: object({ external_file_id: id, name: short, mime_type: short }, ['external_file_id']) } }, ['provider_message_id', 'external_thread_id', 'channel_code', 'sender']),
  'message.echo': object({ provider_message_id: id, external_thread_id: id, channel_code: id, sender: short, sender_kind: enumeration('phone', 'messenger'), sender_name: short, text, state: enumeration('sent', 'delivered', 'read', 'failed'), author_id: id, failure_code: id, attachments: { type: 'array', maxItems: 20, items: object({ external_file_id: id, name: short, mime_type: short }, ['external_file_id']) } }, ['provider_message_id', 'external_thread_id', 'channel_code', 'sender', 'sender_kind', 'text', 'state']),
  'message.status': object({ provider_message_id: id, state: enumeration('accepted', 'sent', 'delivered', 'read', 'failed'), failure_code: id, operation_key: id }, ['provider_message_id', 'state']),
  // Authenticated provider events outside our enabled business capabilities are
  // retained as bounded metadata for review, never dispatched as domain work.
  'webhook.quarantined': object({ source_kind: enumeration('message', 'status', 'section'), source_event_id: id, source_channel_id: id, source_chat_id: id, source_chat_type: { type: 'string', maxLength: 100 }, source_type: { type: 'string', maxLength: 100 }, source_name: { type: 'string', maxLength: 100 }, source_fingerprint: { type: 'string', pattern: '^[a-f0-9]{64}$' }, reason_code: enumeration('WAZZUP_OTHER_CHANNEL', 'WAZZUP_UNSUPPORTED_CONTENT', 'WAZZUP_UNSUPPORTED_CHAT', 'WAZZUP_UNSUPPORTED_DIRECTION', 'WAZZUP_MESSAGE_CHANGED', 'WAZZUP_UNSUPPORTED_STATUS', 'WAZZUP_UNSUPPORTED_SECTION') }, ['source_kind', 'source_fingerprint', 'reason_code']),
  'call.updated': object({ external_account_id: id, external_call_id: id, direction: enumeration('in', 'out'), phone_raw: short, employee_external_id: id, started_at: time, duration_seconds: { type: 'integer', minimum: 0, maximum: 86400 }, state: enumeration('ringing', 'unanswered', 'answered', 'missed', 'completed', 'failed'), recording_external_id: id, provider_result: short, operation_key: id }, ['external_call_id', 'direction', 'started_at', 'state']),
  'payment.status': object({ provider_payment_id: id, state: enumeration('pending', 'waiting_for_capture', 'succeeded', 'cancelled'), amount_minor: money, currency, operation_key: id, external_account_id: id }, ['provider_payment_id', 'state', 'amount_minor', 'currency', 'external_account_id']),
  'refund.status': object({ refund_id: id, provider_refund_id: id, provider_payment_id: id, state: enumeration('pending', 'succeeded', 'cancelled'), amount_minor: money, currency, external_account_id: id }, ['refund_id', 'provider_refund_id', 'provider_payment_id', 'state', 'amount_minor', 'currency', 'external_account_id']),
  'analysis.completed': object({ external_analysis_id: id, call_id: id, state: enumeration('succeeded', 'failed'), script_version: id, summary: text, error_code: id, operation_key: id, transcript: { type: 'array', maxItems: 5000, items: object({ speaker: short, text, start_ms: { type: 'integer', minimum: 0 }, end_ms: { type: 'integer', minimum: 0 } }, ['speaker', 'text']) }, scores: { type: 'array', maxItems: 100, items: object({ criterion: id, score: { type: 'number', minimum: 0 }, comment: short }, ['criterion', 'score']) } }, ['external_analysis_id', 'call_id', 'state']),
});

export const OUTGOING_KINDS = Object.freeze([CALL_RECORDING_FETCH, 'message.send', 'call.start', 'payment.create', 'refund.create', 'analysis.submit']);
export const INCOMING_KINDS = Object.freeze(Object.keys(PAYLOAD_SCHEMAS).filter(kind => !OUTGOING_KINDS.includes(kind)));
export const ENVELOPE_SCHEMA = Object.freeze(object({ version: { type: 'integer', enum: [1] }, event_id: id, kind: enumeration(...Object.keys(PAYLOAD_SCHEMAS)), occurred_at: time, payload: { type: 'object' } }, ['version', 'event_id', 'kind', 'occurred_at', 'payload']));

export function validateSchema(value, schema, path = '$') {
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) fail('INVALID_INTEGRATION_PAYLOAD', `Ожидается объект: ${path}`, { path });
    for (const key of schema.required ?? []) if (!(Object.hasOwn(value, key))) fail('INVALID_INTEGRATION_PAYLOAD', `Не заполнено поле: ${path}.${key}`, { path: `${path}.${key}` });
    for (const [key, item] of Object.entries(value)) {
      if (['__proto__', 'prototype', 'constructor'].includes(key)) fail('INVALID_INTEGRATION_PAYLOAD', `Недопустимое поле: ${path}`, { path });
      if (schema.additionalProperties === false && !Object.hasOwn(schema.properties ?? {}, key)) fail('INVALID_INTEGRATION_PAYLOAD', `Неизвестное поле: ${path}.${key}`, { path: `${path}.${key}` });
      if (schema.properties?.[key]) validateSchema(item, schema.properties[key], `${path}.${key}`);
    }
  } else if (schema.type === 'array') {
    if (!Array.isArray(value) || value.length > (schema.maxItems ?? 10000)) fail('INVALID_INTEGRATION_PAYLOAD', `Недопустимый список: ${path}`, { path });
    value.forEach((item, index) => validateSchema(item, schema.items, `${path}[${index}]`));
  } else if (schema.type === 'string') {
    if (typeof value !== 'string' || value.length < (schema.minLength ?? 0) || value.length > (schema.maxLength ?? 10000) || (schema.pattern && !(new RegExp(schema.pattern)).test(value))) fail('INVALID_INTEGRATION_PAYLOAD', `Недопустимая строка: ${path}`, { path });
    if (schema.format === 'date-time' && (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 19) !== value.slice(0, 19))) fail('INVALID_INTEGRATION_PAYLOAD', `Ожидается время UTC: ${path}`, { path });
    if (schema.format === 'https-url') {
      let url; try { url = new URL(value); } catch { /* handled below */ }
      if (!url || url.protocol !== 'https:' || url.username || url.password) fail('INVALID_INTEGRATION_PAYLOAD', `Ожидается HTTPS URL: ${path}`, { path });
    }
  } else if (schema.type === 'integer' || schema.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value) || (schema.type === 'integer' && !Number.isSafeInteger(value)) || value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity)) fail('INVALID_INTEGRATION_PAYLOAD', `Недопустимое число: ${path}`, { path });
  } else if (schema.type === 'boolean' && typeof value !== 'boolean') fail('INVALID_INTEGRATION_PAYLOAD', `Ожидается переключатель: ${path}`, { path });
  if (schema.enum && !schema.enum.includes(value)) fail('INVALID_INTEGRATION_PAYLOAD', `Недопустимое значение: ${path}`, { path });
  return value;
}

export function validateEnvelope(input, direction) {
  let serialized; try { serialized = JSON.stringify(input); } catch { fail('INVALID_INTEGRATION_PAYLOAD', 'Данные интеграции должны быть JSON'); }
  if (!serialized || Buffer.byteLength(serialized) > 512 * 1024) fail('INVALID_INTEGRATION_PAYLOAD', 'Событие слишком велико');
  validateSchema(input, ENVELOPE_SCHEMA);
  if (direction && !(direction === 'in' ? INCOMING_KINDS : direction === 'out' ? OUTGOING_KINDS : []).includes(input.kind)) fail('INVALID_INTEGRATION_DIRECTION', 'Тип события не соответствует направлению');
  validateSchema(input.payload, PAYLOAD_SCHEMAS[input.kind], '$.payload');
  if (['message.send', 'message.received', 'message.echo'].includes(input.kind) && !input.payload.text?.trim() && !input.payload.attachments?.length) fail('INVALID_INTEGRATION_PAYLOAD', 'Нужен текст или вложение');
  return JSON.parse(serialized);
}
