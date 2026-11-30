import { IntegrationError, fail } from './errors.mjs';
import { PAYLOAD_SCHEMAS, validateEnvelope, validateSchema } from './schemas.mjs';

const define = (key, name, kind, operations, events, secretNames, options = {}) => ({ key, name, kind, operations, events, secretNames, ...options });
export const PROVIDER_DEFINITIONS = Object.freeze({
  sipout: define('sipout', 'SipOut', 'telephony', ['call.start'], ['call.updated'], { api_token: 'EPILANIYA_SIPOUT_API_TOKEN', webhook_secret: 'EPILANIYA_SIPOUT_WEBHOOK_SECRET' }, { lookups: ['call.lookup'] }),
  wazzup: define('wazzup', 'Wazzup', 'messaging', ['message.send'], ['message.received', 'message.echo', 'message.status', 'webhook.quarantined'], { api_token: 'EPILANIYA_WAZZUP_API_TOKEN', webhook_secret: 'EPILANIYA_WAZZUP_WEBHOOK_SECRET' }, { lookups: [], channelRequired: true }),
  yookassa: define('yookassa', 'ЮKassa', 'payments', ['payment.create', 'refund.create'], ['payment.status', 'refund.status'], { api_secret: 'EPILANIYA_YOOKASSA_API_SECRET' }, { lookups: ['payment.lookup', 'refund.lookup'] }),
  '2b_calls': define('2b_calls', '2Б Звонки', 'call_analysis', ['analysis.submit'], ['analysis.completed'], { api_token: 'EPILANIYA_2B_CALLS_API_TOKEN', webhook_secret: 'EPILANIYA_2B_CALLS_WEBHOOK_SECRET' }, { lookups: ['analysis.lookup'] }),
});

export const CONNECTION_TEMPLATES = Object.freeze(Object.fromEntries(Object.values(PROVIDER_DEFINITIONS).map(spec => [spec.key, {
  name: spec.name,
  adapter_key: spec.key,
  enabled: false,
  external_account_id: '',
  channel_codes_json: [],
  secret_ref: `env:EPILANIYA_${spec.key.toUpperCase()}_*`,
  settings_json: {
    schema_version: 1,
    external_api_base_url: '',
    public_webhook_base_url: '',
    public_webhook_path_template: '/api/integrations/webhooks/{connection_id}',
    external_webhook_registration_url: '',
    external_account_id: '',
    external_channel_id: '',
    webhook_verification_mode: 'unconfigured',
    endpoints: Object.fromEntries([...spec.operations, ...spec.lookups].map(name => [name, ''])),
    credentials_env: { ...spec.secretNames },
    business_defaults: { cash_account_id: '', income_category_id: '', call_branch_id: '', call_source_id: '', call_assignee_employee_id: '', message_branch_id: '', message_source_id: '', message_assignee_employee_id: '', analysis_connection_id: '' },
    timeout_ms: 10000,
  },
}])));

export const CONNECTION_SETTINGS_SCHEMA = Object.freeze({
  type: 'object', additionalProperties: false,
  required: ['schema_version', 'external_api_base_url', 'public_webhook_base_url', 'public_webhook_path_template', 'external_webhook_registration_url', 'external_account_id', 'external_channel_id', 'webhook_verification_mode', 'endpoints', 'credentials_env', 'timeout_ms'],
  properties: {
    schema_version: { type: 'integer', enum: [1] },
    external_api_base_url: { type: 'string', maxLength: 2000 },
    public_webhook_base_url: { type: 'string', maxLength: 2000 },
    public_webhook_path_template: { type: 'string', maxLength: 500 },
    external_webhook_registration_url: { type: 'string', maxLength: 2000 },
    external_account_id: { type: 'string', maxLength: 200 },
    external_channel_id: { type: 'string', maxLength: 200 },
    external_channel_ids: { type: 'array', maxItems: 100, items: { type: 'string', pattern: '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' } },
    webhook_verification_mode: { type: 'string', maxLength: 100 },
    endpoints: { type: 'object' }, credentials_env: { type: 'object' },
    business_defaults: { type: 'object', additionalProperties: false, properties: Object.fromEntries(['cash_account_id', 'income_category_id', 'call_branch_id', 'call_source_id', 'call_assignee_employee_id', 'message_branch_id', 'message_source_id', 'message_assignee_employee_id', 'analysis_connection_id'].map(key => [key, { type: 'string', maxLength: 200 }])) },
    timeout_ms: { type: 'integer', minimum: 100, maximum: 60000 },
  },
});

function jsonValue(value, fallback) {
  if (typeof value !== 'string') return value ?? fallback;
  try { return JSON.parse(value); } catch { fail('INVALID_INTEGRATION_CONFIG', 'Настройки подключения должны быть JSON'); }
}

export function normalizeConnection(connection) {
  if (!connection || typeof connection !== 'object' || Array.isArray(connection)) fail('INVALID_INTEGRATION_CONFIG', 'Подключение должно быть объектом');
  const settings = jsonValue(connection.settings_json, {});
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) fail('INVALID_INTEGRATION_CONFIG', 'Настройки подключения должны быть объектом');
  return { ...connection, id: String(connection.id ?? connection.recordID ?? ''), network_id: String(connection.network_id ?? ''), adapter_key: connection.adapter_key ?? settings.adapter_key, settings_json: settings, channel_codes_json: jsonValue(connection.channel_codes_json, []) };
}

function validHttps(value) {
  try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password && !url.hash; } catch { return false; }
}

function validWebhookBase(value) {
  return validHttps(value) && !new URL(value).search;
}

export function validateConnection(input, { env = {}, implemented = false } = {}) {
  const connection = normalizeConnection(input);
  const spec = PROVIDER_DEFINITIONS[connection.adapter_key];
  if (!spec) fail('UNKNOWN_INTEGRATION_PROVIDER', 'Адаптер провайдера не зарегистрирован');
  const settings = connection.settings_json;
  const missing = [];
  try { validateSchema(settings, CONNECTION_SETTINGS_SCHEMA); } catch (error) { if (error instanceof IntegrationError) missing.push('settings_json'); else throw error; }
  if (!connection.id) missing.push('connection_id');
  if (!connection.network_id) missing.push('network_id');
  if (!connection.external_account_id) missing.push('external_account_id');
  if (!validHttps(settings.external_api_base_url)) missing.push('external_api_base_url');
  if (!validWebhookBase(settings.public_webhook_base_url)) missing.push('public_webhook_base_url');
  if (settings.external_webhook_registration_url && !validHttps(settings.external_webhook_registration_url)) missing.push('external_webhook_registration_url');
  if (settings.public_webhook_path_template !== '/api/integrations/webhooks/{connection_id}') missing.push('public_webhook_path_template');
  if (settings.external_account_id !== connection.external_account_id) missing.push('settings_json.external_account_id');
  if (spec.channelRequired && !settings.external_channel_id) missing.push('external_channel_id');
  if (!Array.isArray(connection.channel_codes_json) || !connection.channel_codes_json.every(item => typeof item === 'string' && item.length > 0 && item.length <= 80) || (spec.channelRequired && !connection.channel_codes_json.length)) missing.push('channel_codes_json');
  if (!settings.webhook_verification_mode || settings.webhook_verification_mode === 'unconfigured') missing.push('webhook_verification_mode');
  for (const operation of [...spec.operations, ...spec.lookups]) {
    const endpoint = settings.endpoints?.[operation];
    if (typeof endpoint !== 'string' || !endpoint.startsWith('/') || endpoint.startsWith('//') || endpoint.includes('..') || endpoint.includes('?') || endpoint.includes('#')) missing.push(`endpoints.${operation}`);
  }
  for (const key of Object.keys(settings.endpoints ?? {})) if (![...spec.operations, ...spec.lookups].includes(key)) missing.push(`endpoints.${key}`);
  const credentials = {};
  for (const key of Object.keys(spec.secretNames)) {
    const ref = settings.credentials_env?.[key];
    const queryToken = spec.key === 'wazzup' && key === 'webhook_secret' && settings.webhook_verification_mode === 'query_token';
    const configured = typeof ref === 'string' && /^EPILANIYA_[A-Z0-9_]+$/.test(ref) && typeof env[ref] === 'string' && env[ref].trim().length > 0
      && (!queryToken || (Buffer.byteLength(env[ref]) >= 32 && ref !== settings.credentials_env.api_token && env[ref] !== env[settings.credentials_env.api_token]));
    credentials[key] = { env_ref: typeof ref === 'string' && /^EPILANIYA_[A-Z0-9_]+$/.test(ref) ? ref : '', configured };
    if (!configured) missing.push(`credentials_env.${key}`);
  }
  for (const key of Object.keys(settings.credentials_env ?? {})) if (!Object.hasOwn(spec.secretNames, key)) missing.push(`credentials_env.${key}`);
  if (!implemented) missing.push('provider_adapter_implementation');
  const configured = connection.enabled === true && !missing.length;
  return { adapter_key: spec.key, enabled: connection.enabled === true, configured, status: configured ? 'configured' : 'not_configured', code: configured ? null : 'INTEGRATION_NOT_CONFIGURED', missing: [...new Set(missing)], credentials, webhook_url: validWebhookBase(settings.public_webhook_base_url) && connection.id ? `${settings.public_webhook_base_url.replace(/\/$/, '')}/api/integrations/webhooks/${encodeURIComponent(connection.id)}` : null, capabilities: { operations: spec.operations, lookups: spec.lookups, events: spec.events, implemented } };
}

export function createProviderAdapter(key, { implementation, env = {} } = {}) {
  const spec = PROVIDER_DEFINITIONS[key];
  if (!spec) fail('UNKNOWN_INTEGRATION_PROVIDER', 'Адаптер провайдера не зарегистрирован');
  const implemented = Boolean(implementation?.execute && implementation?.verifyWebhook && implementation?.reconcile);
  function status(connection) {
    const base = validateConnection(connection, { env, implemented });
    const extra = implemented && typeof implementation.validate === 'function' ? implementation.validate(normalizeConnection(connection)) : [];
    const missing = [...new Set([...base.missing, ...extra])];
    const configured = base.enabled && missing.length === 0;
    return { ...base, configured, status: configured ? 'configured' : 'not_configured', code: configured ? null : 'INTEGRATION_NOT_CONFIGURED', missing };
  }
  function configure(input) {
    const connection = normalizeConnection(input);
    if (connection.adapter_key !== key) fail('INTEGRATION_PROVIDER_MISMATCH', 'Подключение принадлежит другому адаптеру');
    const configuration = status(connection);
    if (!configuration.configured) fail('INTEGRATION_NOT_CONFIGURED', 'Интеграция не настроена', { missing: configuration.missing, enabled: configuration.enabled });
    const secrets = Object.fromEntries(Object.entries(connection.settings_json.credentials_env).map(([name, ref]) => [name, env[ref]]));
    return { connection, settings: connection.settings_json, secrets };
  }
  function matchesChannel(connection, payload) {
    if (payload.channel_code && !connection.channel_codes_json.includes(payload.channel_code)) fail('INTEGRATION_CHANNEL_UNAVAILABLE', 'Канал не разрешён в подключении');
  }
  async function verifyWebhookWithEvidence(connection, request) {
    const config = configure(connection);
    if (!request || !Buffer.isBuffer(request.rawBody) || request.rawBody.length > 512 * 1024) fail('INVALID_WEBHOOK_REQUEST', 'Нужно исходное тело webhook допустимого размера');
    const result = await implementation.verifyWebhook({ ...config, rawBody: request.rawBody, headers: request.headers ?? {}, queryToken: request.queryToken, remoteAddress: request.remoteAddress });
    if (result?.verified !== true) fail('INVALID_WEBHOOK_AUTHENTICATION', 'Подлинность webhook не подтверждена');
    const events = result.envelopes ?? [result.envelope];
    if (!Array.isArray(events) || events.length > 100) fail('INVALID_WEBHOOK_REQUEST', 'Слишком много событий webhook');
    // Only the trusted implementation can attest the authenticated account.
    // A normalized payload account claim cannot supply that proof.
    const account = result.verified_account_id;
    if (account !== undefined && (typeof account !== 'string' || !account || account !== config.connection.external_account_id)) {
      fail('WEBHOOK_ACCOUNT_MISMATCH', 'Проверенный аккаунт webhook не совпадает');
    }
    const envelopes = events.map(input => {
      const event = validateEnvelope(input, 'in');
      if (!spec.events.includes(event.kind)) fail('INTEGRATION_CAPABILITY_UNAVAILABLE', 'Провайдер не поддерживает событие');
      matchesChannel(config.connection, event.payload);
      if (event.payload.external_account_id && event.payload.external_account_id !== config.connection.external_account_id) fail('WEBHOOK_ACCOUNT_MISMATCH', 'Webhook относится к другому аккаунту');
      return event;
    });
    return { envelopes, verifiedAccountId: account };
  }
  return Object.freeze({
    key,
    capabilities: () => ({ ...spec, implemented, schemas: Object.fromEntries([...spec.operations, ...spec.events].map(kind => [kind, PAYLOAD_SCHEMAS[kind]])) }),
    status,
    async execute(connection, envelope, context = {}) {
      const config = configure(connection);
      const event = validateEnvelope(envelope, 'out');
      if (!spec.operations.includes(event.kind)) fail('INTEGRATION_CAPABILITY_UNAVAILABLE', 'Провайдер не поддерживает операцию');
      if (event.kind === 'call.start') {
        if (!event.payload.external_account_id) fail('CALL_ACCOUNT_SNAPSHOT_REQUIRED', 'Исходящий звонок требует подтверждения аккаунта');
        if (event.payload.external_account_id !== config.connection.external_account_id) fail('CALL_ACCOUNT_MISMATCH', 'Аккаунт подключения изменился до отправки');
      }
      matchesChannel(config.connection, event.payload);
      const result = await implementation.execute({ ...config, envelope: event, operationKey: context.operationKey, signal: context.signal });
      if (!result || !['accepted', 'pending'].includes(result.status) || typeof result.provider_reference !== 'string' || !result.provider_reference || result.provider_reference.length > 500 || /[\r\n]/.test(result.provider_reference)) throw new IntegrationError('INVALID_PROVIDER_RECEIPT', 'Провайдер не вернул проверяемую квитанцию', { effect: 'unknown' });
      // Do not persist arbitrary transport responses, headers or credentials.
      const receipt = { status: result.status, provider_reference: result.provider_reference };
      if (event.kind === 'call.start') {
        // The adapter must derive this from authenticated provider evidence,
        // never merely echo the requested account. The side effect may exist.
        if (!result.verified_account_id || result.verified_account_id !== config.connection.external_account_id || result.verified_account_id !== event.payload.external_account_id) throw new IntegrationError('CALL_RECEIPT_ACCOUNT_UNVERIFIED', 'Не подтверждён аккаунт исходящего звонка', { effect: 'unknown' });
        receipt.verified_account_id = result.verified_account_id;
      }
      if (event.kind === 'payment.create') {
        if (!validHttps(result.confirmation_url) || !Number.isFinite(Date.parse(result.expires_at))) throw new IntegrationError('INVALID_PROVIDER_RECEIPT', 'Не получены ссылка оплаты и срок действия', { effect: 'unknown' });
        receipt.confirmation_url = result.confirmation_url;
        receipt.expires_at = new Date(result.expires_at).toISOString();
      }
      return receipt;
    },
    verifyWebhookWithEvidence,
    async verifyWebhook(connection, request) {
      return (await verifyWebhookWithEvidence(connection, request)).envelopes;
    },
    async reconcile(connection, envelope, context = {}) {
      const config = configure(connection);
      const event = validateEnvelope(envelope, 'out');
      if (!spec.operations.includes(event.kind)) fail('INTEGRATION_CAPABILITY_UNAVAILABLE', 'Провайдер не поддерживает операцию');
      return implementation.reconcile({ ...config, envelope: event, operationKey: context.operationKey, signal: context.signal });
    },
  });
}

export function createAdapterRegistry({ implementations = {}, env = {} } = {}) {
  const adapters = new Map(Object.keys(PROVIDER_DEFINITIONS).map(key => [key, createProviderAdapter(key, { implementation: implementations[key], env })]));
  return Object.freeze({
    get(key) { const adapter = adapters.get(key); if (!adapter) fail('UNKNOWN_INTEGRATION_PROVIDER', 'Адаптер провайдера не зарегистрирован'); return adapter; },
    list() { return [...adapters.values()].map(adapter => adapter.capabilities()); },
  });
}
