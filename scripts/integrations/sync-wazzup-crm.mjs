/** Explicit maintenance projection. Reads CRM only; never sends messages or changes CRM ownership. */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { buildWazzupCrmProjection } from '../../modules/integrations/wazzup-crm-projection.mjs';

const API = 'https://api.wazzup24.com';
const assert = (condition, code) => { if (!condition) throw Object.assign(new Error(code), { safeCode: code }); };
const stable = value => Array.isArray(value) ? value.map(stable) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value;
export const fingerprint = value => createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');

export function assertChannelOwnership(settings, channels) {
  assert(!settings.external_channel_ids || Array.isArray(settings.external_channel_ids), 'CONNECTION_CHANNELS_INVALID');
  const configured = [...new Set([settings.external_channel_id, ...(settings.external_channel_ids ?? [])].filter(Boolean))];
  assert(configured.length > 0 && configured.every(id => channels.some(channel => channel.channelId === id)), 'WAZZUP_ACCOUNT_CHANNEL_MISMATCH');
}

export function parseArguments(args) {
  const values = {};
  const allowed = new Set(['root', 'network', 'connection', 'scope', 'out', 'responsible-user', 'apply-packet', 'expected-digest']);
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i]?.replace(/^--/, '');
    assert(args[i]?.startsWith('--') && allowed.has(key) && !Object.hasOwn(values, key)
      && args[i + 1] && !args[i + 1].startsWith('--'), 'INVALID_ARGUMENTS');
    values[key] = args[i + 1];
  }
  assert(path.isAbsolute(values.root ?? '') && /^\d+$/.test(values.network ?? ''), 'ROOT_AND_NETWORK_REQUIRED');
  assert(!values.connection || /^\d+$/.test(values.connection), 'INVALID_CONNECTION');
  assert(!values['responsible-user'] || /^\d+$/.test(values['responsible-user']), 'INVALID_RESPONSIBLE_USER');
  assert(!values.scope || ['connection', 'network'].includes(values.scope), 'INVALID_PROJECTION_SCOPE');
  assert(Boolean(values.out) !== Boolean(values['apply-packet']), 'CHOOSE_PREPARE_OR_APPLY');
  assert(!values.out || path.isAbsolute(values.out), 'ABSOLUTE_OUTPUT_REQUIRED');
  assert(!values['apply-packet'] || path.isAbsolute(values['apply-packet'])
    && /^[a-f0-9]{64}$/.test(values['expected-digest'] ?? '') && !values['responsible-user'] && !values.scope, 'APPLY_REQUIRES_EXACT_PACKET_DIGEST');
  return values;
}

function privateWrite(file, data, exclusive = false) {
  const directory = path.dirname(file);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  assert(!fs.lstatSync(directory).isSymbolicLink() && !(fs.statSync(directory).mode & 0o077), 'OUTPUT_DIRECTORY_NOT_PRIVATE');
  if (fs.existsSync(file)) assert(!fs.lstatSync(file).isSymbolicLink() && !(fs.statSync(file).mode & 0o077), 'OUTPUT_FILE_NOT_PRIVATE');
  const temporary = file + `.writing-${process.pid}`;
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(data, null, 2) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  // Link preserves exclusive creation; rename makes journal replacement atomic.
  try { if (exclusive) { fs.linkSync(temporary, file); fs.unlinkSync(temporary); } else fs.renameSync(temporary, file); }
  finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
  const parent = fs.openSync(directory, 'r');
  try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
}

export function createProvider(key, fetchImpl = fetch) {
  assert(typeof key === 'string' && key.length > 0, 'WAZZUP_KEY_MISSING');
  return async (method, route, body) => {
    assert((method === 'GET' && /^\/v3\/(users|channels|contacts|deals)(\?offset=\d+)?$/.test(route))
      || (method === 'POST' && ['/v3/contacts', '/v3/deals'].includes(route)), 'PROVIDER_OPERATION_FORBIDDEN');
    let response;
    try {
      response = await fetchImpl(API + route, {
        method, redirect: 'error', headers: { Authorization: `Bearer ${key}`, Accept: 'application/json',
          ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(15000),
      });
    } catch { throw Object.assign(new Error('PROVIDER_RESULT_UNKNOWN'), { safeCode: 'PROVIDER_RESULT_UNKNOWN' }); }
    const raw = await response.text();
    if (!response.ok) {
      let errorBody;
      try { errorBody = JSON.parse(raw); } catch {}
      const fields = new Set(['id', 'name', 'responsibleUserId', 'uri', 'contactData', 'chatId', 'chatType', 'phone', 'username', 'contacts', 'closed']);
      throw Object.assign(new Error(`PROVIDER_HTTP_${response.status}`), { safeCode: `PROVIDER_HTTP_${response.status}`,
        ...(typeof errorBody?.error === 'string' && /^[A-Z_]+$/.test(errorBody.error) ? { providerCode: errorBody.error } : {}),
        invalidFields: [...new Set((Array.isArray(errorBody?.data) ? errorBody.data : []).flatMap(item => Array.isArray(item.fields) ? item.fields : [])
          .filter(field => fields.has(field)))].sort() });
    }
    // Metadata POST may return plain text. Its effect is verified by a separate GET.
    if (method === 'POST') return null;
    if (!raw) return null;
    try { return JSON.parse(raw); } catch { throw Object.assign(new Error('PROVIDER_RESPONSE_INVALID'), { safeCode: 'PROVIDER_RESPONSE_INVALID' }); }
  };
}

export async function providerList(provider, kind) {
  assert(['contacts', 'deals'].includes(kind), 'INVALID_PROVIDER_COLLECTION');
  const result = [];
  let total;
  for (let offset = 0; offset <= 15000; offset += 100) {
    const page = await provider('GET', `/v3/${kind}?offset=${offset}`);
    assert(Number.isSafeInteger(page?.count) && page.count >= 0 && page.count <= 15000
      && Array.isArray(page.data) && page.data.length <= 100, 'PROVIDER_LIST_INVALID');
    if (total === undefined) total = page.count;
    assert(total === page.count, 'PROVIDER_COLLECTION_CHANGED');
    result.push(...page.data);
    if (result.length >= total) break;
    assert(page.data.length === 100, 'PROVIDER_LIST_TRUNCATED');
  }
  assert(result.length === total && new Set(result.map(row => String(row.id))).size === total, 'PROVIDER_LIST_INCOMPLETE');
  return result;
}

function comparable(kind, row) {
  const keys = kind === 'contacts' ? ['id', 'name', 'uri', 'responsibleUserId', 'contactData']
    : ['id', 'name', 'uri', 'responsibleUserId', 'contacts', 'closed'];
  return Object.fromEntries(keys.map(key => [key, key === 'id' || key === 'responsibleUserId'
    ? String(row[key]) : key === 'contactData' && Array.isArray(row[key])
      ? row[key].map(contact => ({ chatType: contact.chatType, chatId: String(contact.chatId) }))
        .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
      : key === 'contacts' && Array.isArray(row[key]) ? row[key].map(String).sort() : row[key]]));
}
function exactContactData(expected, actual) {
  if (!Array.isArray(expected) || !Array.isArray(actual) || expected.length !== actual.length) return false;
  const unused = [...actual];
  for (const item of expected) {
    const index = unused.findIndex(found => found.chatType === item.chatType
      && ['chatId', 'username'].every(key => item[key] === undefined || String(found[key]) === String(item[key]))
      && (item.phone === undefined || String(found.phone) === String(item.phone)
        // Live User API v3 canonicalizes a phone-only identity as chatId=phone in GET.
        // This proves metadata persistence; it does not prove Telegram identity resolution.
        || (item.chatId === undefined && found.phone === undefined && found.chatId === item.phone)));
    if (index < 0) return false;
    unused.splice(index, 1);
  }
  return true;
}
export function exactRows(kind, expected, actual) {
  const index = new Map(actual.map(row => [String(row.id), row]));
  return expected.every(row => {
    const found = index.get(row.id);
    if (!found) return false;
    const left = comparable(kind, row), right = comparable(kind, found);
    if (kind === 'contacts') {
      if (!exactContactData(row.contactData, found.contactData)) return false;
      delete left.contactData; delete right.contactData;
    }
    return fingerprint(left) === fingerprint(right);
  });
}

export async function source(options, provider) {
  const store = await import(pathToFileURL(path.join(options.root, 'modules/domain/store.mjs')));
  const auth = await import(pathToFileURL(path.join(options.root, 'modules/domain/access/auth.mjs')));
  const access = await import(pathToFileURL(path.join(options.root, 'modules/domain/access/access-policy.mjs')));
  const wzUsers = await provider('GET', '/v3/users');
  assert(Array.isArray(wzUsers), 'WAZZUP_USERS_INVALID');
  const wzChannels = await provider('GET', '/v3/channels');
  assert(Array.isArray(wzChannels), 'WAZZUP_CHANNELS_INVALID');
  const wzIds = new Set(wzUsers.map(user => String(user.id)));
  const db = new store.Database();
  try {
    return await db.transaction(async tx => {
      await tx.query('SET TRANSACTION READ ONLY');
      await tx.query("SET LOCAL statement_timeout='15000ms'");
      const records = {};
      for (const handle of ['providers', 'integration_connections', 'branches', 'clients', 'client_contacts', 'communication_threads', 'leads', 'lifecycle_states', 'employees']) {
        const module = tx.module(handle), global = handle === 'providers';
        const rows = await tx.query(`SELECT * FROM ${store.identifier(module.table)} WHERE rel_module=$1 AND rel_namespace=$2 AND deleted_at IS NULL ${global ? '' : 'AND "values"->\'network_id\'->>0=$3'} ORDER BY id LIMIT 15001`,
          [module.moduleID, tx.registry.namespaceID, ...(global ? [] : [options.network])]);
        assert(rows.rows.length <= 15000, 'SOURCE_BOUND_EXCEEDED');
        records[handle] = rows.rows.map(row => store.decode(handle, row));
      }
      const pids = new Set(records.providers.filter(p => p.active === true && p.adapter_key === 'wazzup').map(p => p.recordID));
      const connections = records.integration_connections.filter(c => c.enabled === true && pids.has(c.provider_id)
        && (!options.connection || c.recordID === options.connection));
      assert(connections.length === 1, 'CHOOSE_ONE_ENABLED_WAZZUP_CONNECTION');
      const connection = connections[0];
      const manualModule = tx.module('external_ids');
      const manualRows = await tx.query(`SELECT * FROM ${store.identifier(manualModule.table)} WHERE rel_module=$1 AND rel_namespace=$2 AND deleted_at IS NULL AND "values"->'network_id'->>0=$3 AND "values"->'source_system'->>0='wazzup-manual' AND "values"->'source_tenant'->>0=$4 ORDER BY id LIMIT 15001`,
        [manualModule.moduleID, tx.registry.namespaceID, options.network, connection.recordID]);
      assert(manualRows.rows.length <= 15000, 'MANUAL_LINK_BOUND_EXCEEDED');
      const manualLinks = manualRows.rows.map(row => store.decode('external_ids', row));
      assert(Array.isArray(connection.branch_ids) && connection.branch_ids.length > 0, 'CONNECTION_BRANCH_SCOPE_REQUIRED');
      const networkScope = options.scope === 'network';
      const projectionBranchIds = networkScope ? records.branches.map(branch => branch.recordID).sort() : connection.branch_ids;
      assert(projectionBranchIds.length > 0, 'PROJECTION_BRANCH_SCOPE_REQUIRED');
      assertChannelOwnership(connection.settings_json, wzChannels);
      const account = String(connection.settings_json.external_account_id ?? '').replaceAll('-', '');
      assert(account && wzUsers.length > 0 && wzUsers.every(user => String(user.accountId).replaceAll('-', '') === account), 'WAZZUP_ACCOUNT_MISMATCH');
      const activeUsers = (await tx.query('SELECT id::text,kind,handle FROM users WHERE deleted_at IS NULL AND suspended_at IS NULL')).rows;
      const userIndex = new Map(activeUsers.map(user => [user.id, user]));
      const allowedUserIds = [];
      for (const userId of [...new Set(records.employees.filter(e => e.status === 'active').map(e => e.user_id))].sort()) {
        const user = userIndex.get(userId);
        if (!user || user.kind === 'system' || !wzIds.has(userId) || /worker|widget|migration|capability|integration|service/i.test(user.handle ?? '')) continue;
        try {
          const actor = await auth.actorContext(tx, userId, options.network);
          if (actor.roles.some(handle => access.PROTECTED_HANDLES.has(handle))
            || !['clients', 'leads', 'communication_threads'].every(h => access.canAccess(actor, 'readableModules', h))
            || (networkScope ? !access.allBranches(actor) : !(access.allBranches(actor) || projectionBranchIds.every(branch => actor.branches.includes(branch))))) continue;
          allowedUserIds.push(userId);
        } catch (error) { if (![403, 404].includes(error.status)) throw error; }
      }
      if (networkScope) assert(allowedUserIds.includes(options['responsible-user']), 'NETWORK_SCOPE_REQUIRES_AUTHORIZED_RESPONSIBLE_USER');
      return { networkId: options.network, origin: 'https://crm.epilaniya.ru', connection,
        clients: records.clients, contacts: records.client_contacts, threads: records.communication_threads, manualLinks,
        leads: records.leads, states: records.lifecycle_states, employees: records.employees,
        allowedUserIds, fallbackResponsibleUserId: options['responsible-user'],
        ...(networkScope ? { includeLeadClients: true, projectionBranchIds } : {}) };
    }, { networkId: options.network, isolation: 'repeatable read' });
  } finally { await db.close(); }
}

export async function publishPacket(packet, provider, journal) {
  for (const kind of ['contacts', 'deals']) {
    const expected = packet.projection[kind];
    // Publish one actual phone-only CRM contact first to verify the receiver's optional identity contract.
    const firstPhone = kind === 'contacts' ? expected.find(row => row.contactData.every(item => item.phone && !item.chatId)) : undefined;
    const remaining = firstPhone ? expected.filter(row => row.id !== firstPhone.id) : expected;
    const batches = firstPhone ? [{ rows: [firstPhone], key: 'contacts:phone' }] : [];
    for (let offset = 0; offset < remaining.length; offset += 100) batches.push({ rows: remaining.slice(offset, offset + 100), key: `${kind}:${offset}` });
    for (const { rows, key } of batches) {
      const actual = await providerList(provider, kind);
      if (exactRows(kind, rows, actual)) { journal(key, 'verified'); continue; }
      // An earlier unknown write must be reconciled, never blindly retried.
      assert(!packet.journal?.[key] || packet.journal[key] === 'verified', 'PREVIOUS_WRITE_REQUIRES_RECONCILIATION');
      const ids = new Set(rows.map(row => row.id));
      assert(!actual.some(row => ids.has(String(row.id))), 'PROVIDER_RECORD_CONFLICT');
      journal(key, 'attempting');
      await provider('POST', `/v3/${kind}`, rows);
      journal(key, 'accepted');
      assert(exactRows(kind, rows, await providerList(provider, kind)), 'PROVIDER_READBACK_MISMATCH');
      journal(key, 'verified');
    }
  }
}

export async function main(args) {
  const options = parseArguments(args);
  await import(pathToFileURL(path.join(options.root, 'modules/domain/config.mjs')));
  const provider = createProvider(process.env.EPILANIYA_WAZZUP_API_TOKEN);
  if (options.out) {
    const input = await source(options, provider);
    const projection = buildWazzupCrmProjection(input);
    const content = { format: 'epilaniya.wazzup-crm-projection.v1', networkId: options.network,
      connectionId: input.connection.recordID, fallbackResponsibleUserId: options['responsible-user'] ?? null,
      scope: options.scope ?? 'connection',
      sourceDigest: fingerprint(input), projection };
    const packet = { ...content, digest: fingerprint(content), preparedAt: new Date().toISOString() };
    privateWrite(options.out, packet, true);
    return { mode: 'prepared', packet: options.out, digest: packet.digest, summary: projection.summary,
      allowedHumanUserCount: input.allowedUserIds.length, applied: false };
  }
  const file = options['apply-packet'];
  assert(!fs.lstatSync(file).isSymbolicLink() && !(fs.statSync(file).mode & 0o077), 'PACKET_NOT_PRIVATE');
  const packet = JSON.parse(fs.readFileSync(file, 'utf8'));
  const { digest, preparedAt, ...content } = packet;
  assert(packet.format === 'epilaniya.wazzup-crm-projection.v1' && options.network === packet.networkId
    && digest === options['expected-digest'] && fingerprint(content) === digest, 'PACKET_CONTEXT_MISMATCH');
  assert(packet.projection.contacts.length > 0 && packet.fallbackResponsibleUserId, 'APPROVED_RESPONSIBLE_USER_REQUIRED');
  const current = await source({ ...options, connection: packet.connectionId,
    scope: packet.scope, 'responsible-user': packet.fallbackResponsibleUserId }, provider);
  assert(fingerprint(current) === packet.sourceDigest, 'SOURCE_CHANGED_PREPARE_AGAIN');
  assert(fingerprint(buildWazzupCrmProjection(current)) === fingerprint(packet.projection), 'PROJECTION_CHANGED');
  const backupFile = file + '.provider-before.json', journalFile = file + '.journal.json';
  if (!fs.existsSync(backupFile)) {
    privateWrite(backupFile, { capturedAt: new Date().toISOString(),
      contacts: await providerList(provider, 'contacts'), deals: await providerList(provider, 'deals') }, true);
  }
  const backup = JSON.parse(fs.readFileSync(backupFile, 'utf8'));
  const state = fs.existsSync(journalFile) ? JSON.parse(fs.readFileSync(journalFile, 'utf8'))
    : { packetDigest: digest, steps: {}, complete: false };
  assert(state.packetDigest === digest, 'JOURNAL_CONTEXT_MISMATCH');
  // Existing foreign records are never replaced by this first installation.
  for (const kind of ['contacts', 'deals']) {
    const expectedIds = new Set(packet.projection[kind].map(row => row.id));
    assert(!backup[kind].some(row => expectedIds.has(String(row.id))), 'EXISTING_PROJECTION_REQUIRES_REVIEW');
  }
  packet.journal = state.steps;
  const save = (key, status) => { state.steps[key] = status; state.updatedAt = new Date().toISOString(); privateWrite(journalFile, state); };
  await publishPacket(packet, provider, save);
  state.complete = true; privateWrite(journalFile, state);
  return { mode: 'applied', digest, summary: packet.projection.summary, verified: true, backup: backupFile,
    crmWrites: 0, messageSends: 0, serviceRestarts: 0 };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main(process.argv.slice(2)).then(result => console.log(JSON.stringify(result)), error => {
    console.error(JSON.stringify({ complete: false, code: error.safeCode ?? 'SYNC_FAILED',
      ...(error.providerCode ? { providerCode: error.providerCode, invalidFields: error.invalidFields } : {}) })); process.exitCode = 1;
  });
}
