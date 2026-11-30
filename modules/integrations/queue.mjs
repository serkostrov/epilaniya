import { createHash, randomUUID } from 'node:crypto';
import { IntegrationError, fail, failureState } from './errors.mjs';
import { CALL_RECORDING_FETCH, validateEnvelope } from './schemas.mjs';
import { normalizeConnection } from './providers.mjs';

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}
const fingerprint = envelope => createHash('sha256').update(JSON.stringify(canonical({ kind: envelope.kind, payload: envelope.payload }))).digest('hex');
const eventId = event => String(event.id ?? event.recordID);
const timeValue = value => value == null ? null : new Date(value).getTime();
const queueMeta = event => event.result_json?.queue ?? {};
const withQueue = (event, update) => ({ ...(event.result_json ?? {}), queue: { ...queueMeta(event), ...update } });
function requiredString(value, field) {
  if (typeof value !== 'string' || !value.trim() || value.length > 200) fail('INVALID_INTEGRATION_INPUT', `Не заполнено поле ${field}`);
  return value;
}

/**
 * All tx hooks access the authoritative integration_events rows, and MUST lock
 * queue selectors/updates until transaction commit. No storage lives here.
 * - findEventByKey(connectionId, direction, dedupeKey): row or null
 * - insertEvent(row), getEvent(id), updateEvent(id, partial): authoritative row
 * - listEvents({direction, states, now, limit}): locked eligible rows, oldest first
 * The caller supplies native Corteza IDs via newId in a native deployment.
 */
export function createIntegrationQueue({ store, adapters, now = () => new Date(), newId = randomUUID, leaseMs = 30000, retry = {} }) {
  if (!store?.transaction || !adapters?.get) fail('INVALID_QUEUE_CONFIGURATION', 'Нужны хранилище транзакций и реестр адаптеров');
  const policy = { maxAttempts: retry.maxAttempts ?? 5, baseDelayMs: retry.baseDelayMs ?? 1000, maxDelayMs: retry.maxDelayMs ?? 300000, maxReconciliations: retry.maxReconciliations ?? 5 };
  for (const [key, value] of Object.entries({ leaseMs, ...policy })) if (!Number.isSafeInteger(value) || value <= 0) fail('INVALID_QUEUE_CONFIGURATION', `Некорректный параметр ${key}`);
  if (leaseMs < 100 || policy.maxAttempts > 100 || policy.maxReconciliations > 100 || policy.maxDelayMs < policy.baseDelayMs) fail('INVALID_QUEUE_CONFIGURATION', 'Некорректные пределы очереди');
  const clock = () => { const ms = new Date(now()).getTime(); if (!Number.isFinite(ms)) fail('INVALID_QUEUE_CLOCK', 'Некорректное время очереди'); return ms; };
  const iso = ms => new Date(ms).toISOString();
  const backoff = attempts => Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** Math.min(attempts - 1, 30));

  async function enqueue(tx, { connection: rawConnection, envelope: input, operationKey, operationId, verifiedAccountId, verifiedSource, verifiedBranchId, automationJobId }, direction) {
    const connection = normalizeConnection(rawConnection);
    requiredString(connection.id, 'connection_id');
    requiredString(connection.network_id, 'network_id');
    const envelope = validateEnvelope(input, direction);
    const dedupeKey = direction === 'in' ? envelope.event_id : requiredString(operationKey, 'operationKey');
    const hash = fingerprint(envelope);
    const existing = await tx.findEventByKey(connection.id, direction, dedupeKey);
    if (existing) {
      if (String(existing.network_id) !== connection.network_id || queueMeta(existing).fingerprint !== hash) fail('INTEGRATION_DEDUPE_CONFLICT', 'Ключ операции уже использован с другими данными');
      return { event: existing, duplicate: true };
    }
    const timestamp = iso(clock());
    const recording = envelope.kind === CALL_RECORDING_FETCH;
    const id = String(await newId(tx));
    const quarantined = direction === 'in' && envelope.kind === 'webhook.quarantined';
    const event = {
      id, recordID: id, network_id: connection.network_id, connection_id: connection.id,
      direction, event_kind: envelope.kind, external_event_id: direction === 'in' ? envelope.event_id : '',
      dedupe_key: dedupeKey, payload_json: envelope, received_at: timestamp, state: quarantined ? 'failed' : 'pending', attempts: 0,
      next_attempt_at: quarantined ? null : recording ? iso(clock() + 10 * 60000) : timestamp, lease_until: null, operation_id: operationId ?? '', error_code: quarantined ? envelope.payload.reason_code : '',
      result_json: { queue: { fingerprint: hash, operation_key: dedupeKey, max_attempts: recording ? 8 : policy.maxAttempts, reconciliations: 0, authenticated: direction === 'in', ...(automationJobId ? { automation_job_id: String(automationJobId) } : {}), ...(verifiedAccountId ? { verified_account_id: verifiedAccountId } : {}), ...(verifiedSource ? { verified_source: verifiedSource, ...(verifiedBranchId ? { verified_branch_id: verifiedBranchId } : {}) } : {}) }, ...(quarantined ? { quarantine: { requires_attention: true } } : {}) },
    };
    const saved = await tx.insertEvent(event);
    return { event: saved ?? event, duplicate: false };
  }

  async function claim(direction, workerId) {
    requiredString(workerId, 'workerId');
    return store.transaction(async tx => {
      const timestamp = clock();
      const events = await tx.listEvents({ direction, states: ['pending', 'retry', 'claimed'], now: iso(timestamp), limit: 100 });
      for (const event of events) {
        if (event.direction !== direction) continue;
        const id = eventId(event);
        if (event.state === 'claimed') {
          if (timeValue(event.lease_until) > timestamp) continue;
          if (direction === 'out' && event.event_kind !== CALL_RECORDING_FETCH) {
            await tx.updateEvent(id, { state: 'unknown_effect', lease_until: null, next_attempt_at: null, error_code: 'WORKER_LEASE_EXPIRED', result_json: withQueue(event, { lease_token: null, worker_id: null, phase: 'reconciliation_required' }) });
            continue;
          }
          // Inbox writes roll back with completion. A recording GET is
          // read-only, and its bytes are committed only by the current lease.
        } else if (!['pending', 'retry'].includes(event.state) || timeValue(event.next_attempt_at) > timestamp) continue;
        if (event.attempts >= (queueMeta(event).max_attempts ?? policy.maxAttempts)) {
          await tx.updateEvent(id, { state: 'failed', lease_until: null, next_attempt_at: null, error_code: 'ATTEMPTS_EXHAUSTED' });
          continue;
        }
        const leaseToken = randomUUID();
        const patch = { state: 'claimed', attempts: event.attempts + 1, lease_until: iso(timestamp + leaseMs), next_attempt_at: null, result_json: withQueue(event, { lease_token: leaseToken, worker_id: workerId, phase: 'execute', claimed_at: iso(timestamp) }) };
        const saved = await tx.updateEvent(id, patch);
        return saved ?? { ...event, ...patch };
      }
      return null;
    });
  }

  function ownsLease(current, claimed, phase = 'execute') {
    return current && queueMeta(current).lease_token === queueMeta(claimed).lease_token && queueMeta(current).phase === phase && timeValue(current.lease_until) > clock();
  }

  async function finish(claimed, update, apply) {
    return store.transaction(async tx => {
      const current = await tx.getEvent(eventId(claimed));
      if (!ownsLease(current, claimed)) return { claimed: true, stale: true, event: current };
      if (apply) await apply(tx, current);
      const result = { ...(current.result_json ?? {}), ...(update.result_json ?? {}), queue: { ...queueMeta(current), ...update.result_json?.queue, lease_token: null, worker_id: null, finished_at: iso(clock()) } };
      const patch = { ...update, lease_until: null, result_json: result };
      const saved = await tx.updateEvent(eventId(current), patch);
      return { claimed: true, stale: false, event: saved ?? { ...current, ...patch } };
    });
  }

  function failurePatch(event, error, external) {
    const failure = failureState(error, { external });
    const unknown = failure.effect === 'unknown';
    const retryable = !unknown && failure.retryable && event.attempts < (queueMeta(event).max_attempts ?? policy.maxAttempts);
    return { state: unknown ? 'unknown_effect' : retryable ? 'retry' : 'failed', next_attempt_at: retryable ? iso(clock() + (event.event_kind === CALL_RECORDING_FETCH ? Math.min(30, 2 ** event.attempts) * 60000 : backoff(event.attempts))) : null, error_code: failure.code, result_json: { queue: { phase: unknown ? 'reconciliation_required' : 'execute' } } };
  }

  return Object.freeze({
    // Call inside the transaction that writes the originating domain fact.
    enqueueOutbox: (tx, input) => enqueue(tx, input, 'out'),

    // Internal authenticated cabinet-read path. Public webhook input cannot
    // supply this source marker or bypass its credential/account pin.
    async enqueuePolledCall(tx, { connection, envelope, verifiedAccountId }) {
      const branchId = connection.settings_json?.business_defaults?.call_branch_id;
      if (connection.adapter_key !== 'sipout' || !connection.enabled ||
          !verifiedAccountId || verifiedAccountId !== connection.external_account_id ||
          envelope.kind !== 'call.updated' ||
          !(envelope.payload.state === 'completed' || (envelope.payload.direction === 'out' && envelope.payload.state === 'unanswered')) ||
          (!branchId && connection.branch_ids?.length))
        fail('SIPOUT_CDR_SCOPE_CHANGED', 'Не подтверждён источник звонка');
      return enqueue(tx, { connection, envelope, verifiedAccountId, verifiedSource: 'sipout_cdr_v1', verifiedBranchId: branchId || undefined }, 'in');
    },

    async receiveInbox({ connection: input, request }) {
      const connection = normalizeConnection(input);
      const { envelopes, verifiedAccountId } = await adapters.get(connection.adapter_key).verifyWebhookWithEvidence(connection, request);
      const results = await store.transaction(async tx => {
        const saved = [];
        for (const envelope of envelopes) saved.push(await enqueue(tx, { connection, envelope, verifiedAccountId }, 'in'));
        return saved;
      });
      return { event: results[0]?.event ?? null, events: results.map(result => result.event), duplicate: results.length > 0 && results.every(result => result.duplicate) };
    },

    async runOutboxOnce({ workerId, getConnection, onReceipt, recording, guardAutomation }) {
      const event = await claim('out', workerId);
      if (!event) return { claimed: false };
      let dispatchStarted = false;
      try {
        if (event.event_kind === CALL_RECORDING_FETCH) {
          const signal = AbortSignal.timeout(Math.max(1, leaseMs - 100));
          const result = await recording.download(event, { signal });
          return await finish(event, { state: 'done', next_attempt_at: null, error_code: '' },
            tx => recording.save(tx, event, result));
        }
        const connection = normalizeConnection(await getConnection(event.connection_id));
        if (connection.id !== String(event.connection_id) || connection.network_id !== String(event.network_id)) fail('INTEGRATION_SCOPE_MISMATCH', 'Подключение не относится к событию');
        if (event.event_kind === 'call.start') {
          const account = event.payload_json?.payload?.external_account_id;
          if (!account) fail('CALL_ACCOUNT_SNAPSHOT_REQUIRED', 'Исходящий звонок требует подтверждения аккаунта');
          if (account !== connection.external_account_id) fail('CALL_ACCOUNT_MISMATCH', 'Аккаунт подключения изменился до отправки');
        }
        const adapter = adapters.get(connection.adapter_key);
        const configuration = adapter.status(connection);
        if (!configuration.configured) fail('INTEGRATION_NOT_CONFIGURED', 'Интеграция не настроена');
        const controller = new AbortController();
        let timer;
        try {
          const execute = async () => {
            dispatchStarted = true;
            const timeoutMs = Math.min(connection.settings_json.timeout_ms, Math.max(1, timeValue(event.lease_until) - clock() - 50));
            const timedOut = new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new IntegrationError('EXTERNAL_TIMEOUT', 'Время ожидания провайдера истекло', { effect: 'unknown' })); }, timeoutMs); });
            return Promise.race([adapter.execute(connection, event.payload_json, { operationKey: event.dedupe_key, signal: controller.signal }), timedOut]);
          };
          const automationJobId = queueMeta(event).automation_job_id;
          let receipt;
          if (automationJobId || event.event_kind === 'message.send' && typeof guardAutomation === 'function') {
            if (typeof guardAutomation !== 'function') fail('AUTOMATION_DISPATCH_GUARD_REQUIRED', 'Автоматическая отправка требует проверки');
            const guarded = await store.transaction(async tx => guardAutomation(tx, event, async () => {
              const current = await tx.getEvent(eventId(event));
              if (!ownsLease(current, event) || timeValue(current.lease_until) - clock() <= 50) return { stale: true };
              return { receipt: await execute() };
            }));
            if (guarded?.stale) return { claimed: true, stale: true };
            if (guarded?.skip) return finish(event, { state: 'failed', next_attempt_at: null, error_code: guarded.reason, result_json: { automation: { outcome: 'skipped', reason: guarded.reason } } });
            receipt = guarded?.manual ? await execute() : guarded.receipt;
          } else receipt = await execute();
          try {
            return await finish(event, { state: 'done', next_attempt_at: null, error_code: '', result_json: { receipt } }, onReceipt ? (tx, current) => onReceipt(tx, receipt, current) : null);
          } catch {
            throw new IntegrationError('EXTERNAL_RECEIPT_COMMIT_FAILED', 'Квитанция провайдера требует сверки', { effect: 'unknown' });
          }
        } finally { clearTimeout(timer); }
      } catch (error) {
        return finish(event, failurePatch(event, error, dispatchStarted));
      }
    },

    async runInboxOnce({ workerId, handle }) {
      if (typeof handle !== 'function') fail('INVALID_QUEUE_CONFIGURATION', 'Нужен обработчик входящего события');
      const event = await claim('in', workerId);
      if (!event) return { claimed: false };
      try {
        return await store.transaction(async tx => {
          const current = await tx.getEvent(eventId(event));
          if (!ownsLease(current, event)) return { claimed: true, stale: true, event: current };
          // Must perform only transactional DB effects or enqueue a new outbox.
          // NEVER send messages or call a provider from this callback.
          await handle(tx, validateEnvelope(current.payload_json, 'in'), current);
          const patch = { state: 'done', lease_until: null, next_attempt_at: null, error_code: '', result_json: withQueue(current, { lease_token: null, worker_id: null, finished_at: iso(clock()) }) };
          const saved = await tx.updateEvent(eventId(current), patch);
          return { claimed: true, stale: false, event: saved ?? { ...current, ...patch } };
        });
      } catch (error) {
        // The callback transaction rolled back before a retry is scheduled.
        return finish(event, failurePatch(event, error, false));
      }
    },

    async reconcile(id, { workerId, resolve }) {
      requiredString(workerId, 'workerId');
      if (typeof resolve !== 'function') fail('INVALID_QUEUE_CONFIGURATION', 'Нужен обработчик сверки');
      const event = await store.transaction(async tx => {
        const current = await tx.getEvent(String(id));
        if (!current || current.direction !== 'out' || current.state !== 'unknown_effect') fail('RECONCILIATION_NOT_REQUIRED', 'Событие не ожидает сверки');
        if (timeValue(current.lease_until) > clock()) fail('INTEGRATION_EVENT_BUSY', 'Событие уже проверяется');
        if ((queueMeta(current).reconciliations ?? 0) >= policy.maxReconciliations) fail('RECONCILIATION_LIMIT_REACHED', 'Достигнут предел автоматических сверок; требуется ручная проверка');
        const patch = { lease_until: iso(clock() + leaseMs), result_json: withQueue(current, { lease_token: randomUUID(), worker_id: workerId, phase: 'reconcile', reconciliations: (queueMeta(current).reconciliations ?? 0) + 1 }) };
        const saved = await tx.updateEvent(eventId(current), patch);
        return saved ?? { ...current, ...patch };
      });
      let resolution;
      try {
        const controller = new AbortController();
        let timer;
        try {
          const timeout = new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new IntegrationError('RECONCILIATION_TIMEOUT', 'Время сверки истекло', { effect: 'unknown' })); }, Math.max(1, leaseMs - 50)); });
          resolution = await Promise.race([resolve(event, { signal: controller.signal }), timeout]);
        } finally { clearTimeout(timer); }
        if (!resolution || !['applied', 'not_applied', 'unknown'].includes(resolution.outcome)) fail('INVALID_RECONCILIATION', 'Нужен проверяемый результат сверки');
        if (resolution.outcome !== 'unknown' && (!resolution.evidence || typeof resolution.evidence.source !== 'string' || !resolution.evidence.source.trim() || resolution.evidence.source.length > 500 || !Number.isFinite(Date.parse(resolution.evidence.checked_at)))) fail('INVALID_RECONCILIATION', 'Для результата сверки нужно основание и время проверки');
        if (resolution.outcome === 'applied' && (typeof resolution.provider_reference !== 'string' || !resolution.provider_reference || resolution.provider_reference.length > 500)) fail('INVALID_RECONCILIATION', 'Для найденной операции нужен идентификатор провайдера');
      } catch (error) {
        resolution = { outcome: 'unknown', error_code: failureState(error, { external: true }).code };
      }
      return store.transaction(async tx => {
        const current = await tx.getEvent(eventId(event));
        if (!ownsLease(current, event, 'reconcile')) return { claimed: true, stale: true, event: current };
        const canRetry = current.attempts < (queueMeta(current).max_attempts ?? policy.maxAttempts);
        const state = resolution.outcome === 'applied' ? 'done' : resolution.outcome === 'not_applied' ? canRetry ? 'retry' : 'failed' : 'unknown_effect';
        const evidence = resolution.outcome !== 'unknown' ? { source: resolution.evidence.source, checked_at: resolution.evidence.checked_at } : null;
        const patch = { state, lease_until: null, next_attempt_at: state === 'retry' ? iso(clock() + backoff(current.attempts)) : null, error_code: state === 'done' || state === 'retry' ? '' : resolution.error_code ?? (state === 'failed' ? 'ATTEMPTS_EXHAUSTED' : 'EXTERNAL_EFFECT_UNKNOWN'), result_json: { ...withQueue(current, { lease_token: null, worker_id: null, phase: state === 'unknown_effect' ? 'reconciliation_required' : 'execute' }), reconciliation: { outcome: resolution.outcome, evidence, provider_reference: resolution.outcome === 'applied' ? resolution.provider_reference : null } } };
        const saved = await tx.updateEvent(eventId(current), patch);
        return { claimed: true, stale: false, event: saved ?? { ...current, ...patch } };
      });
    },
  });
}
