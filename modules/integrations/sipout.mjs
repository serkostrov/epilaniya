import { IntegrationError } from './errors.mjs';

// Cabinet User API, distinct from the legacy XVB API. No provider wiring or
// network request occurs during construction. Only the five reads below exist.
const API_URL = 'https://lk.sipout.net/userapi/';
const DID_FIELDS = ['did', 'user_comment', 'order_id', 'doc_status', 'order_doc_required', 'doc_required', 'status', 'city_id', 'has_sms', 'sign'];
const PEER_FIELDS = ['number', 'descr', 'sip_login', 'aon', 'email', 'pickup_groups', 'type', 'enabled'];
const CALL_FIELDS = ['date', 'cnam', 'caller', 'called', 'duration', 'direction', 'type', 'answer', 'note_cnt', 'callid', 'ts'];
const CALL_FILTERS = ['ds', 'de', 'caller', 'called', 'duration', 'max_duration', 'peer_descr', 'call_type'];
const LOOKUP_FIELDS = ['start_time', 'phone', 'direction', 'end_time'];
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isScalar = value => value === null || typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value));

function invalidInput() {
  throw new IntegrationError('SIPOUT_INVALID_INPUT', 'Некорректные параметры чтения SipOut');
}

function invalidResponse() {
  throw new IntegrationError('SIPOUT_RESPONSE_INVALID', 'Некорректный ответ SipOut');
}

function pickFields(value, fields) {
  if (!isRecord(value)) invalidResponse();
  const result = {};
  for (const field of fields) {
    if (!Object.hasOwn(value, field)) continue;
    if (!isScalar(value[field])) invalidResponse();
    result[field] = value[field];
  }
  return result;
}

function listData(data, fields, { counted = false } = {}) {
  if (!Array.isArray(data.list)) invalidResponse();
  const result = { list: data.list.map(row => pickFields(row, fields)) };
  if (counted) {
    if (!['number', 'string'].includes(typeof data.cnt) || !isScalar(data.cnt)) invalidResponse();
    result.cnt = data.cnt;
  }
  return result;
}

function parameters(input, allowed, required) {
  if (!isRecord(input) || Object.keys(input).some(key => !allowed.includes(key))) invalidInput();
  const result = {};
  for (const field of allowed) {
    const value = input[field];
    if (value === undefined) {
      if (required.includes(field)) invalidInput();
      continue;
    }
    if (!['string', 'number'].includes(typeof value) || !isScalar(value) || !String(value).trim() || String(value).length > 1000) invalidInput();
    result[field] = String(value);
  }
  return result;
}

/** Reads https://lk.sipout.net/userapi_doc/; see docs/integrations/sipout-user-api.md. */
export function createSipoutUserApiClient({ apiKey, fetchImpl = fetch, timeoutMs = 10000 } = {}) {
  if (typeof apiKey !== 'string' || !apiKey.trim() || apiKey.length > 4096 || typeof fetchImpl !== 'function'
    || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) invalidInput();

  async function request(method, action, params, { signal } = {}, post = false) {
    if (signal !== undefined && !(signal instanceof AbortSignal)) invalidInput();
    if (signal?.aborted) throw new IntegrationError('SIPOUT_REQUEST_ABORTED', 'Чтение SipOut отменено');
    const controller = new AbortController();
    let timer;
    let onAbort;
    const cancelled = new Promise((_, reject) => {
      onAbort = () => {
        reject(new IntegrationError('SIPOUT_REQUEST_ABORTED', 'Чтение SipOut отменено'));
        controller.abort();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => {
        reject(new IntegrationError('SIPOUT_REQUEST_TIMEOUT', 'Истекло время чтения SipOut', { retryable: true }));
        controller.abort();
      }, timeoutMs);
    });

    async function read() {
      const url = new URL(API_URL);
      url.searchParams.set('key', apiKey);
      url.searchParams.set('method', method);
      url.searchParams.set('action', action);
      const options = {
        method: post ? 'POST' : 'GET', redirect: 'error', credentials: 'omit',
        cache: 'no-store', headers: { accept: 'application/json' }, signal: controller.signal,
      };
      if (post) {
        options.body = new FormData();
        for (const [key, value] of Object.entries(params)) options.body.set(key, value);
      } else {
        for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
      }
      let response;
      try { response = await fetchImpl(url.href, options); }
      catch {
        // Never retain a fetch error/cause: it can include the URL and API key.
        throw new IntegrationError('SIPOUT_REQUEST_FAILED', 'Не удалось прочитать SipOut', { retryable: true });
      }
      if (!Number.isInteger(response?.status) || response.status < 100 || response.status > 599) invalidResponse();
      if (response.status < 200 || response.status >= 300) {
        // Do not parse an error body, provider message, redirect or login page.
        throw new IntegrationError('SIPOUT_HTTP_ERROR', 'SipOut отклонил запрос чтения', {
          retryable: response.status === 429 || response.status >= 500,
          details: { status: response.status },
        });
      }
      let envelope;
      try { envelope = await response.json(); } catch { invalidResponse(); }
      if (!isRecord(envelope)) invalidResponse();
      if (envelope.result === 'bad') throw new IntegrationError('SIPOUT_API_ERROR', 'SipOut отклонил операцию чтения');
      if (envelope.result !== 'ok' || !isRecord(envelope.data)) invalidResponse();
      return envelope.data;
    }

    try { return await Promise.race([cancelled, read()]); }
    finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  return Object.freeze({
    async getBalance(options) {
      const data = await request('balance', 'get', {}, options);
      const result = listData(data, ['inn', 'balance', 'limit', 'name']);
      result.summary = pickFields(data.summary, ['balance', 'limit']);
      if (!Object.hasOwn(result.summary, 'balance') || !Object.hasOwn(result.summary, 'limit')) invalidResponse();
      return result;
    },
    async listConnectedNumbers(options) {
      return listData(await request('did', 'connected_list', {}, options), DID_FIELDS, { counted: true });
    },
    async listPeers(options) {
      // Raw peers contain sip_password/ext_auth_str. Return safe scalar fields
      // only; never spread a peer or expose the provider envelope to callers.
      return listData(await request('peer', 'list', {}, options), PEER_FIELDS, { counted: true });
    },
    async listCalls(input, options) {
      const params = parameters(input, CALL_FILTERS, ['ds', 'de']);
      if (!/^\d{2}\.\d{2}\.\d{4}$/.test(params.ds) || !/^\d{2}\.\d{2}\.\d{4}$/.test(params.de)) invalidInput();
      // Preserve the documented source fields verbatim. This is not call.updated:
      // timezone, direction/status mapping and employee matching are unresolved.
      return listData(await request('call_stat', 'get_list', params, options), CALL_FIELDS);
    },
    async findCallId(input, options) {
      const params = parameters(input, LOOKUP_FIELDS, ['start_time', 'phone', 'direction']);
      const data = await request('crm', 'find_callid', params, options, true);
      if (typeof data.callid !== 'string' || !data.callid.trim()) invalidResponse();
      return { callid: data.callid };
    },
  });
}
