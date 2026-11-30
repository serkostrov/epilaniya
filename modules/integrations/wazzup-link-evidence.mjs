// Pure identity evidence only. Callers must supply authenticated, persisted provider events;
// this module neither authenticates webhook data nor writes CRM relationships.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const id = value => typeof value === 'string' && /^\d+$/.test(value) ? value
  : typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? String(value) : null;
const rows = value => Array.isArray(value) ? value : [];
const stable = value => Array.isArray(value) ? value.map(stable) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value;
const phoneOf = value => typeof value === 'string' && /^\+?[1-9]\d{7,14}$/.test(value) ? value.replace(/^\+/, '') : null;
const identityOf = value => {
  const match = typeof value === 'string' && value.match(/^([^:]+):(\d+)$/);
  return match && UUID.test(match[1]) ? { channel: match[1].toLowerCase(), chat: match[2] } : null;
};
const messengerOf = value => typeof value === 'string' && value.startsWith('wazzup:') ? identityOf(value.slice(7)) : null;
const normalizeName = value => typeof value === 'string'
  ? value.normalize('NFKC').toLowerCase().replace(/ё/g, 'е').trim().replace(/\s+/g, ' ') : '';

export function compatibleWazzupContactName(client, providerName) {
  const name = normalizeName(providerName);
  if (!name) return false;
  const firstName = normalizeName(client?.first_name), fullName = normalizeName(client?.full_name);
  const tokens = fullName.split(' ').filter(Boolean);
  // Imported full names often have no separate first_name. Accept only whole
  // matching tokens: the complete name in either order, or the two name/surname
  // tokens when the third CRM token is an explicit Russian patronymic.
  // A single token, nickname, initial or arbitrary truncated name stays on hold.
  if (!firstName) {
    if (fullName && name === fullName) return true;
    const providerTokens = name.split(' ');
    const completeToken = token => /^[\p{L}]{2,}(?:-[\p{L}]{2,})*$/u.test(token);
    if (![...tokens, ...providerTokens].every(completeToken)) return false;
    const sameTokens = expected => expected.length === providerTokens.length &&
      new Set(expected).size === expected.length && new Set(providerTokens).size === providerTokens.length &&
      providerTokens.every(token => expected.includes(token));
    if (tokens.length >= 2 && sameTokens(tokens)) return true;
    const patronymic = token => /(?:ович|евич|овна|евна|ична|ич)$/.test(token);
    return tokens.length === 3 && patronymic(tokens[2]) && !tokens.slice(0, 2).some(patronymic) &&
      sameTokens(tokens.slice(0, 2));
  }
  const providerTokens = name.split(' ');
  return name === firstName || (providerTokens.includes(firstName) && providerTokens.every(token => tokens.includes(token)));
}

export function buildWazzupLinkEvidence(input) {
  const networkId = id(input?.networkId), connectionId = id(input?.connection?.recordID);
  const settings = input?.connection?.settings_json ?? {};
  const channels = new Set([settings.external_channel_id, ...rows(settings.external_channel_ids)]
    .filter(channel => typeof channel === 'string' && UUID.test(channel)).map(channel => channel.toLowerCase()));
  const manualClients = new Set(), manualChats = new Map();
  const clientChats = new Map(), heldClients = new Map(), blockedPhones = new Set(), skippedByReason = {};
  const skip = reason => { skippedByReason[reason] = (skippedByReason[reason] ?? 0) + 1; };
  const hold = (clientId, reason) => {
    if (!clientId) return;
    if (!heldClients.has(clientId)) heldClients.set(clientId, new Set());
    heldClients.get(clientId).add(reason);
  };
  const finish = invalidInput => ({ clientChats, heldClients, blockedPhones, skippedByReason, invalidInput });
  if (!networkId || !connectionId || !channels.size) { skip('link_evidence_invalid_scope'); return finish(true); }
  if (input.manualLinks !== undefined && !Array.isArray(input.manualLinks)) { skip('manual_link_invalid_input'); return finish(true); }
  if (input.linkEvidence !== undefined && !Array.isArray(input.linkEvidence)) {
    skip('link_evidence_invalid_input'); return finish(true);
  }
  if (input.excludedClientIds !== undefined && (!Array.isArray(input.excludedClientIds) || input.excludedClientIds.some(value => !id(value)))) {
    skip('excluded_client_ids_invalid'); return finish(true);
  }
  for (const clientId of rows(input.excludedClientIds)) hold(id(clientId), 'contact_explicitly_excluded');
  const clients = new Map();
  for (const client of rows(input.clients)) {
    const clientId = id(client?.recordID);
    if (clientId && String(client.network_id) === networkId) {
      if (clients.has(clientId) && JSON.stringify(stable(clients.get(clientId))) !== JSON.stringify(stable(client))) hold(clientId, 'link_client_row_conflict');
      clients.set(clientId, client);
    }
  }
  const available = clientId => {
    const client = clients.get(clientId);
    return client?.active === true && !client.merged_into_id;
  };
  const inScope = row => String(row?.network_id) === networkId;
  const connectionMatches = value => value === undefined || value === null || value === '' || id(value) === connectionId;
  const reference = row => `${id(row?.network_id) ?? '?'}:${id(row?.client_id) ?? '?'}`;
  const scopedId = row => inScope(row) ? id(row?.client_id) : null;
  const phoneOwners = new Map(), activePhones = new Map(), chatClaims = new Map();
  const add = (map, key, value) => { if (!map.has(key)) map.set(key, []); map.get(key).push(value); };
  const claim = (identity, row, scoped, active) => add(chatClaims, identity.chat,
    { ref: reference(row), clientId: scopedId(row), scoped: scoped && channels.has(identity.channel), active });
  for (const contact of rows(input.contacts)) {
    if (!contact || typeof contact !== 'object') continue;
    const clientId = scopedId(contact);
    if (contact.kind === 'phone') {
      const phone = phoneOf(contact.normalized_value);
      if (!phone) continue;
      add(phoneOwners, phone, { ref: reference(contact), clientId, scoped: inScope(contact) && connectionMatches(contact.provider_connection_id) });
      if (clientId && contact.active === true && connectionMatches(contact.provider_connection_id)) add(activePhones, clientId, phone);
    } else if (contact.kind === 'messenger') {
      const identity = messengerOf(contact.normalized_value);
      if (identity) claim(identity, contact, inScope(contact) && connectionMatches(contact.provider_connection_id), contact.active === true);
    }
  }
  for (const thread of rows(input.threads)) {
    if (!thread || typeof thread !== 'object') continue;
    const identity = identityOf(thread.external_thread_id);
    if (identity) claim(identity, thread, inScope(thread) && id(thread.connection_id) === connectionId && thread.channel_code === 'telegram', true);
  }
  // Native manual choices have priority over phone/name heuristics. Actual
  // conflicting CRM owners still block publication; manual links cannot merge.
  for (const marker of rows(input.manualLinks)) {
    const identity = identityOf(marker?.external_id), clientId = id(marker?.target_record_id);
    if (!inScope(marker) || marker.source_system !== 'wazzup-manual'
      || id(marker.source_tenant) !== connectionId || marker.entity_kind !== 'telegram_chat'
      || marker.target_module !== 'clients' || !identity || !channels.has(identity.channel)
      || !clientId || !available(clientId)) { skip('manual_link_invalid_scope'); continue; }
    claim(identity, { network_id: networkId, client_id: clientId }, true, true);
    manualClients.add(clientId);
    add(manualChats, identity.chat, { clientId, channel: identity.channel });
  }
  // Foreign/inactive owners remain collision evidence, even though they cannot be projected.
  for (const [phone, owners] of phoneOwners) {
    if (new Set(owners.map(owner => owner.ref)).size !== 1 || owners.some(owner => !owner.scoped || owner.ref.endsWith(':?'))) {
      blockedPhones.add(phone);
      owners.forEach(owner => hold(owner.clientId, 'link_evidence_phone_conflict'));
    }
  }
  const seen = new Set(), providerNames = new Map();
  const orderedEvidence = rows(input.linkEvidence).map(evidence => ({ evidence, key: JSON.stringify(stable(evidence)) ?? '' }))
    .sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  for (const { evidence } of orderedEvidence) {
    if (!evidence || typeof evidence !== 'object') { skip('link_evidence_invalid_event'); continue; }
    const key = JSON.stringify([evidence.connectionId, evidence.externalThreadId, evidence.senderKind, evidence.sender, evidence.senderName]);
    if (seen.has(key)) continue;
    seen.add(key);
    const identity = identityOf(evidence.externalThreadId);
    const phone = evidence.senderKind === 'phone' ? phoneOf(evidence.sender) : null;
    const messenger = evidence.senderKind === 'messenger' ? messengerOf(evidence.sender) : null;
    const owners = phone ? phoneOwners.get(phone) ?? [] : [];
    const existing = identity ? chatClaims.get(identity.chat) ?? [] : [];
    const senderClaims = messenger ? chatClaims.get(messenger.chat) ?? [] : [];
    const affected = [...owners, ...existing, ...senderClaims];
    const reject = reason => {
      skip(reason); affected.forEach(owner => hold(owner.clientId, reason));
      if (phone) blockedPhones.add(phone);
    };
    if (!identity || typeof evidence.connectionId !== 'string' || evidence.connectionId !== connectionId || !channels.has(identity.channel)) {
      reject('link_evidence_outside_scope'); continue;
    }
    const manual = manualChats.get(identity.chat) ?? [];
    if (manual.length) {
      // Keep explicit mapping even if the messenger nickname or telephone changes.
      // Conflicting automatic phone owners are held separately and never become a claim.
      if (phone) {
        blockedPhones.add(phone);
        for (const owner of owners) if (!manual.some(m => m.clientId === owner.clientId))
          hold(owner.clientId, 'link_evidence_phone_conflict');
      }
      continue;
    }
    if ((!phone && !messenger) || (messenger && (messenger.channel !== identity.channel || messenger.chat !== identity.chat))) {
      reject('link_evidence_invalid_sender'); continue;
    }
    if (normalizeName(evidence.senderName)) add(providerNames, identity.chat, evidence.senderName);
    if (phone) {
      const unique = new Set(owners.map(owner => owner.ref));
      const clientId = owners[0]?.clientId;
      if (unique.size !== 1 || blockedPhones.has(phone)) { reject('link_evidence_phone_conflict'); continue; }
      if (!clientId || !available(clientId) || !activePhones.get(clientId)?.includes(phone)) {
        reject('link_evidence_client_unavailable'); continue;
      }
      if (!normalizeName(evidence.senderName)) { reject('link_evidence_missing_name'); continue; }
      if (!compatibleWazzupContactName(clients.get(clientId), evidence.senderName)) { reject('link_evidence_name_conflict'); continue; }
      claim(identity, { network_id: networkId, client_id: clientId }, true, true);
    } else if (normalizeName(evidence.senderName)) {
      for (const owner of existing) {
        if (owner.clientId && !compatibleWazzupContactName(clients.get(owner.clientId), evidence.senderName)) {
          reject('link_evidence_name_conflict'); break;
        }
      }
    }
  }
  for (const [chat, claims] of chatClaims) {
    if (new Set(claims.map(owner => owner.ref)).size !== 1 || claims.some(owner => !owner.scoped || owner.ref.endsWith(':?'))) {
      skip('link_evidence_chat_conflict'); claims.forEach(owner => hold(owner.clientId, 'link_evidence_chat_conflict')); continue;
    }
    const clientId = claims[0]?.clientId;
    if (!clientId || !available(clientId) || !claims.some(owner => owner.active)) continue;
    if (!manualChats.has(chat) && (providerNames.get(chat) ?? []).some(name => !compatibleWazzupContactName(clients.get(clientId), name))) {
      hold(clientId, 'link_evidence_name_conflict'); skip('link_evidence_name_conflict'); continue;
    }
    if (!clientChats.has(clientId)) clientChats.set(clientId, new Set());
    clientChats.get(clientId).add(chat);
  }
  // Ambiguous phones never become provider matching hints. A held client cannot
  // escape through another phone, an existing thread or a second exact contact.
  for (const [clientId, phones] of activePhones) {
    if (!manualClients.has(clientId) && phones.some(phone => blockedPhones.has(phone))) hold(clientId, 'link_evidence_phone_conflict');
  }
  for (const [clientId, reasons] of heldClients) {
    if (manualClients.has(clientId)) {
      for (const reason of ['link_evidence_phone_conflict','link_evidence_name_conflict','link_evidence_missing_name']) reasons.delete(reason);
      // Only verified manual chats survive an automatic identity conflict.
      const chats = clientChats.get(clientId);
      if (chats) for (const chat of chats) if (!manualChats.get(chat)?.some(m => m.clientId === clientId)) chats.delete(chat);
      if (!reasons.size) heldClients.delete(clientId);
    }
  }
  for (const clientId of heldClients.keys()) clientChats.delete(clientId);
  return finish(false);
}
