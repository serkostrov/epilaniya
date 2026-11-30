// Pure projection only: this module performs no provider or database calls.
import { buildWazzupLinkEvidence } from './wazzup-link-evidence.mjs';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const scalarId = value => typeof value === 'string' && /^\d+$/.test(value)
  ? value : typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? String(value) : null;
const rowId = row => scalarId(row?.recordID);
const stable = value => Array.isArray(value) ? value.map(stable) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value;
const signature = row => JSON.stringify(stable(row));
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

// Identical repeats are harmless; conflicting rows with the same ID fail closed.
function indexRows(rows) {
  const result = new Map(), conflicts = new Set();
  for (const row of rows ?? []) {
    const id = rowId(row);
    if (!id || conflicts.has(id)) continue;
    if (result.has(id) && signature(result.get(id)) !== signature(row)) {
      result.delete(id); conflicts.add(id);
    } else result.set(id, row);
  }
  return result;
}

export function buildWazzupCrmProjection(input) {
  const networkId = scalarId(input.networkId);
  if (!networkId) throw new TypeError('networkId must be an exact numeric record ID');
  const origin = new URL(input.origin ?? 'https://crm.epilaniya.ru');
  if (!['https:', 'http:'].includes(origin.protocol) || origin.username || origin.password ||
      origin.pathname !== '/' || origin.search || origin.hash) throw new TypeError('origin must be a web origin');
  const summary = { candidateChatClients: 0, candidateLeadClients: 0, candidateDeals: 0, eligibleChatClients: 0, eligibleDeals: 0, phoneOnlyContacts: 0, projectedContacts: 0, projectedDeals: 0, skippedByReason: {} };
  const skip = reason => { summary.skippedByReason[reason] = (summary.skippedByReason[reason] ?? 0) + 1; };
  const finish = (contacts = [], deals = []) => {
    summary.projectedContacts = contacts.length; summary.projectedDeals = deals.length;
    summary.skippedByReason = Object.fromEntries(Object.entries(summary.skippedByReason).sort(([a], [b]) => compare(a, b)));
    return { contacts, deals, summary };
  };
  const connection = input.connection;
  const connectionId = rowId(connection);
  if (!connectionId || connection?.enabled !== true ||
      (connection.network_id !== undefined && String(connection.network_id) !== networkId) ||
      !Array.isArray(connection.channel_codes_json) || !connection.channel_codes_json.includes('telegram')) {
    skip('connection_unavailable'); return finish();
  }
  if (connection.branch_ids !== undefined && !Array.isArray(connection.branch_ids)) {
    skip('connection_invalid_branches'); return finish();
  }
  const branchIds = connection.branch_ids ?? [];
  if (branchIds.some(id => !scalarId(id))) { skip('connection_invalid_branches'); return finish(); }
  if (input.projectionBranchIds !== undefined && (!Array.isArray(input.projectionBranchIds) ||
      !input.projectionBranchIds.length || input.projectionBranchIds.some(id => !scalarId(id)))) {
    skip('projection_invalid_branches'); return finish();
  }
  const permittedBranches = new Set((input.projectionBranchIds ?? branchIds).map(String));
  const settings = connection.settings_json ?? {};
  const configuredChannels = [settings.external_channel_id, ...(Array.isArray(settings.external_channel_ids) ? settings.external_channel_ids : [])];
  const channels = new Set(configuredChannels.filter(id => typeof id === 'string' && UUID.test(id)).map(id => id.toLowerCase()));
  if (!channels.size) { skip('connection_missing_channels'); return finish(); }
  const inNetwork = row => String(row?.network_id ?? '') === networkId;
  const inBranch = lead => scalarId(lead.branch_id) && (!permittedBranches.size || permittedBranches.has(String(lead.branch_id)));
  const clients = indexRows(input.clients), employees = indexRows(input.employees), states = indexRows(input.states);
  const availableClient = client => client && inNetwork(client) && client.active === true && !client.merged_into_id;
  const allowedUsers = new Set([...(input.allowedUserIds ?? [])].filter(id => scalarId(id)).map(String));
  const fallback = scalarId(input.fallbackResponsibleUserId);
  const fallbackOwner = fallback && allowedUsers.has(fallback) ? fallback : null;
  const ownerForEmployee = employeeId => {
    const employee = employees.get(scalarId(employeeId));
    const userId = scalarId(employee?.user_id);
    return employee && inNetwork(employee) && employee.status === 'active' && userId && allowedUsers.has(userId) ? userId : null;
  };
  const namedId = (kind, id) => {
    const result = `epilaniya:${networkId}:${kind}:${id}`;
    return result.length <= 64 ? result : null;
  };
  const chatClients = new Map();
  const seenThreads = new Set();
  for (const thread of input.threads ?? []) {
    const key = signature(thread);
    if (seenThreads.has(key)) continue;
    seenThreads.add(key);
    if (!inNetwork(thread) || String(thread.connection_id) !== connectionId || thread.channel_code !== 'telegram') {
      skip('thread_outside_scope'); continue;
    }
    const match = typeof thread.external_thread_id === 'string' && thread.external_thread_id.match(/^([^:]+):(\d+)$/);
    if (!match || !UUID.test(match[1]) || !channels.has(match[1].toLowerCase())) {
      skip('thread_invalid_chat_identity'); continue;
    }
    const clientId = scalarId(thread.client_id);
    if (!clientId) { skip('thread_invalid_client_id'); continue; }
    if (!chatClients.has(match[2])) chatClients.set(match[2], new Set());
    chatClients.get(match[2]).add(clientId);
  }
  const clientChats = new Map();
  const chatConflictClients = new Set();
  for (const [chatId, ids] of chatClients) {
    if (ids.size !== 1) { ids.forEach(id => chatConflictClients.add(id)); skip('chat_client_conflict'); continue; }
    const clientId = [...ids][0], client = clients.get(clientId);
    if (!availableClient(client)) {
      skip('chat_client_unavailable'); continue;
    }
    if (!clientChats.has(clientId)) clientChats.set(clientId, new Set());
    clientChats.get(clientId).add(chatId);
  }
  const useLinkEvidence = input.includeAllClients === true || input.linkEvidence !== undefined || input.excludedClientIds !== undefined;
  const evidence = useLinkEvidence ? buildWazzupLinkEvidence(input) : null;
  if (evidence) {
    for (const [reason, count] of Object.entries(evidence.skippedByReason)) summary.skippedByReason[reason] = (summary.skippedByReason[reason] ?? 0) + count;
    if (evidence.invalidInput) return finish();
    clientChats.clear();
    for (const [clientId, chats] of evidence.clientChats) clientChats.set(clientId, chats);
  }
  summary.eligibleChatClients = clientChats.size;
  summary.candidateChatClients = clientChats.size;
  const sourceLeads = [...indexRows(input.leads).values()];
  const candidateClients = new Set(clientChats.keys());
  if (input.includeAllClients === true) {
    const allClients = [...clients.values()].filter(availableClient).map(rowId);
    summary.candidateAllClients = allClients.length;
    allClients.forEach(clientId => candidateClients.add(clientId));
  }
  if (input.includeLeadClients === true) {
    const leadClients = new Set(sourceLeads.filter(lead => inNetwork(lead) && inBranch(lead) &&
      availableClient(clients.get(scalarId(lead.client_id)))).map(lead => scalarId(lead.client_id)));
    summary.candidateLeadClients = leadClients.size;
    leadClients.forEach(id => candidateClients.add(id));
  }
  const eligibleLeads = [];
  for (const lead of sourceLeads) {
    if (!candidateClients.has(scalarId(lead.client_id))) continue;
    if (!inNetwork(lead) || !inBranch(lead)) {
      skip('deal_outside_scope'); continue;
    }
    const state = states.get(scalarId(lead.stage_id));
    if (!state || !inNetwork(state) || state.entity_kind !== 'lead' || typeof state.is_terminal !== 'boolean') {
      skip('deal_invalid_stage'); continue;
    }
    eligibleLeads.push({ lead, state });
  }
  summary.eligibleDeals = eligibleLeads.length;
  summary.candidateDeals = eligibleLeads.length;
  const phoneOwners = new Map(), activePhones = new Map(), activePhoneLabels = new Map(), leadOwnersByClient = new Map();
  for (const contact of input.contacts ?? []) {
    if (!inNetwork(contact) || contact.kind !== 'phone' ||
        !/^\+?[1-9]\d{7,14}$/.test(String(contact.normalized_value ?? ''))) continue;
    const clientId = scalarId(contact.client_id), phone = String(contact.normalized_value).replace(/^\+/, '');
    // Include inactive contacts and inactive/merged owners in collision evidence.
    if (!phoneOwners.has(phone)) phoneOwners.set(phone, new Set());
    phoneOwners.get(phone).add(clientId);
    if (clientId && contact.active === true &&
        (!contact.provider_connection_id || String(contact.provider_connection_id) === connectionId)) {
      if (!activePhones.has(clientId)) activePhones.set(clientId, new Set());
      activePhones.get(clientId).add(phone);
      if (!activePhoneLabels.has(clientId)) activePhoneLabels.set(clientId, new Set());
      activePhoneLabels.get(clientId).add(String(contact.normalized_value));
    }
  }
  for (const { lead } of eligibleLeads) {
    const owner = ownerForEmployee(lead.responsible_employee_id), clientId = scalarId(lead.client_id);
    if (!owner) continue;
    if (!leadOwnersByClient.has(clientId)) leadOwnersByClient.set(clientId, new Set());
    leadOwnersByClient.get(clientId).add(owner);
  }
  const contacts = [];
  for (const clientId of [...candidateClients].sort(compare)) {
    if (evidence?.heldClients.has(clientId)) {
      for (const reason of evidence.heldClients.get(clientId)) skip(reason === 'contact_explicitly_excluded' ? reason : `contact_held_${reason}`);
      continue;
    }
    const chats = clientChats.get(clientId);
    const client = clients.get(clientId);
    const id = namedId('client', clientId);
    if (!id) { skip('contact_id_too_long'); continue; }
    const knownPhones = [...(activePhones.get(clientId) ?? [])].sort(compare);
    let contactData;
    if (chats?.size) contactData = [...chats].sort(compare).map(chatId => ({ chatType: 'telegram', chatId }));
    else {
      if (chatConflictClients.has(clientId)) { skip('contact_conflicting_chat_no_phone_fallback'); continue; }
      const uniquePhones = knownPhones.filter(phone => !evidence?.blockedPhones.has(phone) && phoneOwners.get(phone)?.size === 1 && phoneOwners.get(phone).has(clientId));
      if (!uniquePhones.length) { skip(knownPhones.length ? 'contact_phone_ambiguous' : 'contact_missing_phone'); continue; }
      contactData = uniquePhones.map(phone => ({ chatType: 'telegram', phone }));
    }
    const phoneLabel = [...(activePhoneLabels.get(clientId) ?? [])].sort(compare)[0];
    const name = (typeof client.full_name === 'string' && client.full_name.trim()) || phoneLabel;
    if (!name) { skip('contact_missing_name'); continue; }
    const leadOwners = leadOwnersByClient.get(clientId) ?? new Set();
    const responsibleUserId = ownerForEmployee(client.responsible_employee_id) ||
      (leadOwners.size === 1 ? [...leadOwners][0] : null) || fallbackOwner;
    if (!responsibleUserId) { skip('contact_missing_responsible_user'); continue; }
    contacts.push({ id, name: name.slice(0, 200), responsibleUserId,
      uri: `${origin.origin}/clients/${clientId}`,
      contactData });
    if (!chats?.size) summary.phoneOnlyContacts++;
  }
  const projectedClients = new Set(contacts.map(contact => contact.id));
  const deals = [];
  for (const { lead, state } of eligibleLeads.sort((a, b) => compare(rowId(a.lead), rowId(b.lead)))) {
    const leadId = rowId(lead), id = namedId('lead', leadId), clientId = namedId('client', scalarId(lead.client_id));
    if (!id) { skip('deal_id_too_long'); continue; }
    const responsibleUserId = ownerForEmployee(lead.responsible_employee_id) || fallbackOwner;
    if (!responsibleUserId) { skip('deal_missing_responsible_user'); continue; }
    if (!projectedClients.has(clientId)) { skip('deal_contact_not_projected'); continue; }
    const sourceId = scalarId(lead.source_record_id) ?? leadId;
    const stageName = typeof state.name === 'string' && state.name.trim();
    deals.push({ id, name: `Заявка №${sourceId}${stageName ? ` — ${stageName}` : ''}`.slice(0, 200),
      responsibleUserId, closed: state.is_terminal, uri: `${origin.origin}/leads?leadId=${leadId}`, contacts: [clientId] });
  }
  return finish(contacts, deals);
}
