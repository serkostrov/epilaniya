import { actorContext, requireRecord } from '../domain/access/auth.mjs';
import { requireThat } from '../domain/errors.mjs';
import { IntegrationError, fail } from './errors.mjs';
import { integrationTransaction } from './persistence.mjs';
import { CALL_RECORDING_FETCH, validateEnvelope } from './schemas.mjs';

export const MAX_RECORDING_BYTES = 32 * 1024 * 1024;
const validCallId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._@-]{0,199}(?![\s\S])/.test(value);
const matchesLead = (call, lead) => !!call.client_id && !!lead &&
  call.lead_id === lead.recordID && call.network_id === lead.network_id &&
  (!call.branch_id || !lead.branch_id || call.branch_id === lead.branch_id) && call.client_id === lead.client_id;

export async function scheduleSipOutRecording(tx, actor, { call, connection, event, payload, queue }) {
  const account = event.result_json?.queue?.verified_account_id;
  if (connection.adapter_key !== 'sipout' || connection.enabled !== true ||
      !account || account !== connection.external_account_id ||
      (payload.external_account_id && payload.external_account_id !== account) ||
      payload.state !== 'completed' || !validCallId(payload.external_call_id) ||
      !call.lead_id || call.recording_file) return;
  const lead = await tx.get('leads', call.lead_id, { optional: true });
  if (!matchesLead(call, lead)) return;
  requireRecord(actor, lead);
  const key = `sipout-recording:${call.recordID}`;
  await queue().enqueueOutbox(integrationTransaction(tx), {
    connection, operationKey: key, operationId: tx.operationId,
    envelope: {
      version: 1, event_id: key, kind: CALL_RECORDING_FETCH, occurred_at: new Date(call.started_at).toISOString(),
      payload: { call_id: call.recordID, lead_id: call.lead_id, ...(call.branch_id ? { branch_id: call.branch_id } : {}), client_id: call.client_id,
        external_call_id: payload.external_call_id, external_account_id: account },
    },
  });
}

const temporary = code => new IntegrationError(code, 'Запись звонка пока недоступна', { retryable: true });

function validWave(bytes) {
  if (bytes.length < 44 || bytes.toString('ascii', 0, 4) !== 'RIFF' ||
      bytes.toString('ascii', 8, 12) !== 'WAVE' || bytes.readUInt32LE(4) !== bytes.length - 8) return false;
  let blockAlign = 0;
  let hasData = false;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const kind = bytes.toString('ascii', offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    offset = start + size + (size % 2);
    if (offset > bytes.length) return false;
    if (kind === 'fmt ') {
      if (blockAlign || size < 16) return false;
      const format = bytes.readUInt16LE(start);
      const channels = bytes.readUInt16LE(start + 2);
      const sampleRate = bytes.readUInt32LE(start + 4);
      const byteRate = bytes.readUInt32LE(start + 8);
      blockAlign = bytes.readUInt16LE(start + 12);
      const bits = bytes.readUInt16LE(start + 14);
      if (!channels || channels > 8 || sampleRate < 1000 || sampleRate > 384000 ||
          !blockAlign || byteRate !== sampleRate * blockAlign ||
          blockAlign !== channels * Math.ceil(bits / 8) ||
          !({ 1: [8, 16, 24, 32], 3: [32, 64], 6: [8], 7: [8] })[format]?.includes(bits)) return false;
    } else if (kind === 'data') {
      if (!blockAlign || hasData || !size || size % blockAlign !== 0) return false;
      hasData = true;
    }
  }
  return hasData && offset === bytes.length;
}

export async function downloadSipOutRecording(callId, { signal, fetchImpl = fetch } = {}) {
  if (!validCallId(callId)) fail('SIPOUT_RECORDING_ID_INVALID', 'Некорректный внешний ID звонка');
  const url = `https://lk.sipout.net/rec_file/${encodeURIComponent(callId)}/`;
  let response;
  try {
    response = await fetchImpl(url, { method: 'GET', redirect: 'error', credentials: 'omit', signal });
  } catch {
    throw temporary('SIPOUT_RECORDING_FETCH_FAILED');
  }
  const abandon = () => response.body?.cancel().catch(() => {});
  if (response.status !== 200) {
    await abandon();
    if ([202, 204, 404, 408, 425, 429].includes(response.status) || response.status >= 500)
      throw temporary('SIPOUT_RECORDING_NOT_READY');
    fail('SIPOUT_RECORDING_RESPONSE_INVALID', 'Не удалось получить запись звонка');
  }
  const mime = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  if (!['audio/wav', 'audio/x-wav', 'audio/wave', 'audio/vnd.wave', 'application/octet-stream'].includes(mime)) {
    await abandon();
    // An HTTP 200 holding page can precede the actual audio. Never save it.
    throw temporary('SIPOUT_RECORDING_FORMAT_INVALID');
  }
  if (Number(response.headers.get('content-length')) > MAX_RECORDING_BYTES) {
    await abandon();
    fail('SIPOUT_RECORDING_TOO_LARGE', 'Запись звонка превышает допустимый размер');
  }
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of response.body ?? []) {
      size += chunk.byteLength;
      if (size > MAX_RECORDING_BYTES) fail('SIPOUT_RECORDING_TOO_LARGE', 'Запись звонка превышает допустимый размер');
      chunks.push(chunk);
    }
  } catch (error) {
    if (error instanceof IntegrationError) throw error;
    throw temporary('SIPOUT_RECORDING_FETCH_FAILED');
  }
  const wav = Buffer.concat(chunks, size);
  if (!validWave(wav)) throw temporary('SIPOUT_RECORDING_FORMAT_INVALID');
  return wav;
}

export function createSipOutRecordingWorker({ database, actorId, networkId, fetchImpl = fetch }) {
  async function check(tx, event, { lock = false } = {}) {
    const { payload, kind } = validateEnvelope(event.payload_json, 'out');
    requireThat(kind === CALL_RECORDING_FETCH && event.network_id === tx.networkId, 'CALL_RECORDING_SCOPE_CHANGED', 'Область записи звонка изменилась', 409);
    const actor = await actorContext(tx, actorId, networkId);
    if (lock) await tx.lock(`call:${event.connection_id}:${payload.external_call_id}`);
    const call = await tx.get('calls', payload.call_id, { lock });
    const connection = await tx.get('integration_connections', event.connection_id, { lock });
    const provider = await tx.get('providers', connection.provider_id, { lock });
    const lead = await tx.get('leads', payload.lead_id, { lock });
    for (const row of [call, connection, provider, lead]) requireRecord(actor, row);
    requireThat(provider.adapter_key === 'sipout' && provider.active && connection.enabled &&
      connection.external_account_id === payload.external_account_id &&
      connection.settings_json?.external_account_id === payload.external_account_id &&
      (!connection.branch_ids?.length || connection.branch_ids.includes(payload.branch_id)) &&
      call.connection_id === event.connection_id && call.external_call_id === payload.external_call_id &&
      call.provider_result === 'completed' && (call.branch_id ?? null) === (payload.branch_id ?? null) &&
      call.client_id === payload.client_id && matchesLead(call, lead),
      'CALL_RECORDING_SCOPE_CHANGED', 'Область записи звонка изменилась', 409);
    return { call, payload };
  }
  return {
    async download(event, { signal }) {
      const { call, payload } = await database.transaction(tx => check(tx, event), { actorId, networkId });
      if (call.recording_file) return null;
      return downloadSipOutRecording(payload.external_call_id, { signal, fetchImpl });
    },
    async save(tx, event, wav) {
      const { call, payload } = await check(tx, event, { lock: true });
      if (call.recording_file || !wav) return;
      await tx.query(`INSERT INTO public.epilaniya_call_recordings (network_id, call_id, lead_id, branch_id, audio)
        VALUES ($1,$2,$3,$4,$5) ON CONFLICT (network_id, call_id) DO NOTHING`,
        [event.network_id, payload.call_id, payload.lead_id, payload.branch_id ?? null, wav]);
    },
  };
}
