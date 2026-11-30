import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, lstatSync } from 'node:fs';
import { actorContext, requireRecord } from '../domain/access/auth.mjs';
import { requireThat } from '../domain/errors.mjs';
import { normalizeConnection } from './providers.mjs';
import { createSipoutUserApiClient } from './sipout.mjs';
import { createPersistedIntegrationQueue, integrationTransaction } from './persistence.mjs';
import { IntegrationError } from './errors.mjs';

export const SIPOUT_CDR_SOURCE = 'sipout_cdr_v1';
const hash = text => createHash('sha256').update(text).digest('hex');
const minute = 60000;
const iso = time => new Date(time).toISOString();
const numeric = value => typeof value === 'number' || (typeof value === 'string' && value.trim()) ? Number(value) : NaN;

export function loadSipoutCdrSources(env = process.env) {
  const path = env.EPILANIYA_SIPOUT_CDR_CONFIG_FILE;
  if (!path) return [];
  const file = lstatSync(path);
  requireThat(file.isFile() && !file.isSymbolicLink() && !(file.mode & 0o077),
    'SIPOUT_CDR_CONFIG_INVALID', 'Конфигурация журнала SipOut должна быть закрытым файлом', 503);
  const config = JSON.parse(readFileSync(path, 'utf8'));
  requireThat(config.version === 1 && Array.isArray(config.sources) && config.sources.length <= 20,
    'SIPOUT_CDR_CONFIG_INVALID', 'Некорректная конфигурация журнала SipOut', 503);
  const seen = new Set();
  for (const source of config.sources) {
    requireThat(source && Object.keys(source).sort().join(',') === 'accountId,apiKeyEnv,apiKeySha256,connectionId,cutoverAt,networkId,timeZone' &&
      ['networkId', 'connectionId'].every(key => /^[1-9]\d{0,18}$/.test(source[key])) &&
      typeof source.accountId === 'string' && source.accountId.length > 0 && source.accountId.length <= 200 &&
      /^EPILANIYA_[A-Z0-9_]+$/.test(source.apiKeyEnv) && /^[a-f0-9]{64}$/.test(source.apiKeySha256) &&
      Number.isFinite(Date.parse(source.cutoverAt)) && iso(Date.parse(source.cutoverAt)) === source.cutoverAt,
      'SIPOUT_CDR_CONFIG_INVALID', 'Некорректная конфигурация журнала SipOut', 503);
    try { new Intl.DateTimeFormat('en-GB', { timeZone: source.timeZone }).format(); }
    catch { throw new IntegrationError('SIPOUT_CDR_CONFIG_INVALID', 'Некорректный часовой пояс SipOut'); }
    requireThat(typeof source.timeZone === 'string' && !seen.has(source.connectionId),
      'SIPOUT_CDR_CONFIG_INVALID', 'Повтор подключения журнала SipOut', 503);
    seen.add(source.connectionId);
  }
  return config.sources;
}

// A private operator pin binds this exact server-held key to the confirmed
// account. Neither the account nor the credential is accepted from a webhook.
function keyFor(source, env) {
  const key = env[source.apiKeyEnv];
  requireThat(typeof key === 'string' && key.trim() && hash(key) === source.apiKeySha256,
    'SIPOUT_CDR_CREDENTIAL_CHANGED', 'Проверьте аккаунт и ключ журнала SipOut', 503);
  return key;
}

function cabinetDate(time, timeZone) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone, day: '2-digit', month: '2-digit', year: 'numeric' }).formatToParts(time);
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${values.day}.${values.month}.${values.year}`;
}

export function sipoutCdrEnvelope(row, { accountId, from, through }) {
  // A rejected row is distinct from an unfinished call or a known no-answer.
  // Phone absence does not invalidate the call identity. It prevents routing.
  const timestamp = numeric(row.ts) * 1000;
  if (Number.isFinite(timestamp) && (timestamp < from || timestamp > through)) return null;
  const direction = typeof row.direction === 'string' ? row.direction.trim().toLowerCase() : '';
  const unanswered = [false, 0, '0', 'false'].includes(row.answer);
  // The boolean alone does not distinguish a missed inbound call from other
  // outcomes. Preserve outbound attempts without triggering missed-call routing.
  if (unanswered && direction === 'in') return null;
  const duration = numeric(row.duration);
  const callId = typeof row.callid === 'string' || Number.isSafeInteger(row.callid) ? String(row.callid) : '';
  if (!(unanswered || [true, 1, '1', 'true'].includes(row.answer)) || !['in', 'out'].includes(direction) ||
      !/^[A-Za-z0-9][A-Za-z0-9._@-]{0,199}(?![\s\S])/.test(callId) ||
      !Number.isFinite(timestamp) || !Number.isFinite(duration) || duration < 0 || duration > 86400) {
    throw new IntegrationError('SIPOUT_CDR_ROW_UNMAPPED', 'Строка журнала SipOut не распознана');
  }
  if ((!unanswered && duration === 0) || timestamp + duration * 1000 > through) return null;
  const rawPhone = direction === 'in' ? row.caller : row.called;
  const phone = (typeof rawPhone === 'string' || Number.isSafeInteger(rawPhone)) &&
    /^[+0-9 ().-]{7,40}$/.test(String(rawPhone)) ? String(rawPhone).replace(/[ ().-]/g, '') : '';
  // The cabinet reports the originating internal number in caller on outbound
  // calls. For inbound calls, caller is the customer and called is the DID.
  const outboundPeer = direction === 'out' &&
    (typeof row.caller === 'string' || Number.isSafeInteger(row.caller)) &&
    /^[0-9]{1,20}$/.test(String(row.caller)) ? String(row.caller) : undefined;
  const payload = {
    external_call_id: callId, external_account_id: accountId, direction,
    ...(outboundPeer ? { employee_external_id: outboundPeer } : {}),
    ...(/^\+?[1-9]\d{6,14}$/.test(phone) ? { phone_raw: phone } : {}),
    started_at: iso(timestamp),
    ...(unanswered ? { state: 'unanswered' } : { duration_seconds: Math.floor(duration), state: 'completed' }),
  };
  const eventId = 'sipout-cdr:' + hash(JSON.stringify(payload));
  return { version: 1, event_id: eventId, kind: 'call.updated', occurred_at: iso(timestamp + duration * 1000), payload };
}

export function createSipoutCdrWorker({
  database, actorId, networkId, adapters, env = process.env,
  sources = () => loadSipoutCdrSources(env), fetchImpl = fetch, now = Date.now,
}) {
  async function connectionInScope(tx, source) {
    const actor = await actorContext(tx, actorId, networkId);
    const connection = await tx.get('integration_connections', source.connectionId, { lock: true });
    const provider = await tx.get('providers', connection.provider_id);
    for (const row of [connection, provider]) requireRecord(actor, row);
    requireThat(provider.active && provider.adapter_key === 'sipout' && connection.enabled &&
      connection.external_account_id === source.accountId &&
      connection.settings_json?.external_account_id === source.accountId &&
      connection.settings_json?.credentials_env?.api_token === source.apiKeyEnv,
      'SIPOUT_CDR_SCOPE_CHANGED', 'Подключение журнала SipOut изменилось', 409);
    keyFor(source, env);
    return normalizeConnection({ ...connection, adapter_key: 'sipout' });
  }

  async function poll(source) {
    const configHash = hash(JSON.stringify(source));
    const token = randomUUID();
    const clock = now();
    const claimed = await database.transaction(async tx => {
      await connectionInScope(tx, source);
      await tx.query(`INSERT INTO epilaniya_sipout_cdr_cursors(network_id,connection_id,config_hash,cursor_at)
        VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [networkId, source.connectionId, configHash, source.cutoverAt]);
      const { rows: [row] } = await tx.query(`SELECT * FROM epilaniya_sipout_cdr_cursors
        WHERE network_id=$1 AND connection_id=$2 FOR UPDATE`, [networkId, source.connectionId]);
      requireThat(row.config_hash === configHash, 'SIPOUT_CDR_CONFIG_CHANGED', 'Для смены источника SipOut нужна отдельная сверка курсора', 409);
      if (Date.parse(row.next_poll_at) > clock || (row.lease_until && Date.parse(row.lease_until) > clock)) return null;
      await tx.query(`UPDATE epilaniya_sipout_cdr_cursors SET lease_token=$3,lease_until=$4
        WHERE network_id=$1 AND connection_id=$2`, [networkId, source.connectionId, token, iso(clock + minute)]);
      return {
        from: Math.max(Date.parse(source.cutoverAt), Date.parse(row.cursor_at) - 24 * 60 * minute),
        through: Math.min(clock - minute, Math.max(Date.parse(source.cutoverAt), Date.parse(row.cursor_at)) + 6 * 60 * minute),
      };
    }, { actorId, networkId });
    if (!claimed) return { polled: false };
    try {
      const connection = await database.transaction(tx => connectionInScope(tx, source), { actorId, networkId });
      const client = createSipoutUserApiClient({ apiKey: keyFor(source, env), fetchImpl, timeoutMs: 20000 });
      const result = claimed.from <= claimed.through
        ? await client.listCalls({ ds: cabinetDate(claimed.from, source.timeZone), de: cabinetDate(claimed.through, source.timeZone) })
        : { list: [] };
      requireThat(result.list.length < 10000, 'SIPOUT_CDR_WINDOW_TOO_LARGE', 'Слишком большой журнал SipOut для одной проверки', 503);
      const envelopes = [];
      let unmapped = 0;
      for (const row of result.list) {
        try {
          const envelope = sipoutCdrEnvelope(row, { accountId: source.accountId, ...claimed });
          if (envelope) envelopes.push(envelope);
        } catch (error) {
          if (error.code !== 'SIPOUT_CDR_ROW_UNMAPPED') throw error;
          unmapped++;
        }
      }
      const queue = createPersistedIntegrationQueue({ database, adapters, actorId, networkId });
      return await database.transaction(async tx => {
        const currentSource = sources().find(item => item.connectionId === source.connectionId && item.networkId === networkId);
        requireThat(currentSource && hash(JSON.stringify(currentSource)) === configHash,
          'SIPOUT_CDR_CONFIG_CHANGED', 'Настройки источника SipOut изменились во время чтения', 409);
        const current = await connectionInScope(tx, source);
        requireThat(JSON.stringify(current) === JSON.stringify(connection), 'SIPOUT_CDR_SCOPE_CHANGED', 'Подключение SipOut изменилось во время чтения', 409);
        const owned = await tx.query(`SELECT lease_token FROM epilaniya_sipout_cdr_cursors
          WHERE network_id=$1 AND connection_id=$2 AND lease_token=$3 AND lease_until>$4 FOR UPDATE`,
          [networkId, source.connectionId, token, iso(now())]);
        if (!owned.rowCount) return { polled: true, stale: true };
        let accepted = 0;
        for (const envelope of envelopes) {
          const saved = await queue.enqueuePolledCall(integrationTransaction(tx), { connection: current, envelope, verifiedAccountId: source.accountId });
          if (!saved.duplicate) accepted++;
        }
        await tx.query(`UPDATE epilaniya_sipout_cdr_cursors SET cursor_at=GREATEST(cursor_at,$3),next_poll_at=$4,
          lease_token=NULL,lease_until=NULL,last_error='',unmapped_count=$5,
          last_unmapped_at=CASE WHEN $5>0 THEN now() ELSE last_unmapped_at END,
          updated_at=now() WHERE network_id=$1 AND connection_id=$2`,
          [networkId, source.connectionId, iso(Math.max(Date.parse(source.cutoverAt), claimed.through)), iso(now() + minute), unmapped]);
        return { polled: true, examined: result.list.length, accepted, unmapped };
      }, { actorId, networkId });
    } catch (error) {
      const code = /^[A-Z][A-Z0-9_]{0,79}$/.test(error.code ?? '') ? error.code : 'SIPOUT_CDR_READ_FAILED';
      await database.transaction(tx => tx.query(`UPDATE epilaniya_sipout_cdr_cursors SET next_poll_at=$4,
        lease_token=NULL,lease_until=NULL,last_error=$5,updated_at=now()
        WHERE network_id=$1 AND connection_id=$2 AND lease_token=$3`,
        [networkId, source.connectionId, token, iso(now() + minute), code]), { actorId, networkId });
      return { polled: true, errorCode: code };
    }
  }
  return {
    async runOnce() {
      let configured;
      try { configured = sources().filter(source => source.networkId === networkId); }
      catch { return [{ polled: false, errorCode: 'SIPOUT_CDR_CONFIG_INVALID' }]; }
      const result = [];
      for (const source of configured) {
        try { result.push(await poll(source)); }
        catch (error) {
          const code = /^[A-Z][A-Z0-9_]{0,79}$/.test(error.code ?? '') ? error.code : 'SIPOUT_CDR_READ_FAILED';
          result.push({ polled: false, errorCode: code });
        }
      }
      return result;
    },
  };
}
