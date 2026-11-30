import { exactRows, fingerprint, providerList } from '../../scripts/integrations/sync-wazzup-crm.mjs';

export const METADATA_SYNC_FORMAT = 'epilaniya.wazzup-metadata-sync.v1';
const copy = value => JSON.parse(JSON.stringify(value));
const fail = code => { throw Object.assign(new Error(code), { safeCode: code }); };
const parts = (kind, id) => typeof id === 'string' &&
  new RegExp(`^epilaniya:(\\d+):${kind === 'contacts' ? 'client' : 'lead'}:(\\d+)$`).exec(id);
const same = (kind, expected, actual) => !!actual && exactRows(kind, [expected], [actual]);

function validRow(kind, row) {
  const id = parts(kind, row?.id);
  if (!id || row.id.length > 64 || typeof row.name !== 'string' || !row.name.trim() ||
      typeof row.responsibleUserId !== 'string' || !/^\d+$/.test(row.responsibleUserId)) fail('INVALID_METADATA_ROW');
  let uri;
  try { uri = new URL(row.uri); } catch { fail('INVALID_METADATA_URI'); }
  if (!['http:', 'https:'].includes(uri.protocol) || uri.username || uri.password || uri.hash ||
      (kind === 'contacts' ? uri.pathname !== `/clients/${id[2]}` || uri.search !== ''
        : uri.pathname !== '/leads' || uri.search !== `?leadId=${id[2]}`)) fail('INVALID_METADATA_URI');
  if (kind === 'contacts') {
    if (!Array.isArray(row.contactData) || !row.contactData.length || row.contactData.some(item =>
      typeof item.chatType !== 'string' || !item.chatType ||
      ![item.chatId, item.phone].some(value => typeof value === 'string' && value.length > 0))) fail('INVALID_METADATA_IDENTITY');
  } else if (typeof row.closed !== 'boolean' || !Array.isArray(row.contacts) || !row.contacts.length ||
      row.contacts.some(contact => parts('contacts', contact)?.[1] !== id[1])) fail('INVALID_METADATA_CONTACTS');
  return { network: id[1], origin: uri.origin };
}

// Wazzup canonicalizes phone-only identities into chatId on GET. Both values
// participate in collisions; no inference from numeric chatId to phone occurs.
function identities(row) {
  const result = new Set();
  for (const item of row.contactData ?? []) {
    for (const value of [item.chatId, item.phone]) {
      if (value !== undefined && value !== null && String(value)) result.add(`${item.chatType}:${String(value)}`);
    }
    if (typeof item.username === 'string' && item.username) result.add(`${item.chatType}:username:${item.username.toLowerCase()}`);
  }
  return result;
}

function collisions(actual, desired) {
  const owners = new Map();
  for (const row of [...actual, ...desired]) for (const identity of identities(row)) {
    if (!owners.has(identity)) owners.set(identity, new Set());
    owners.get(identity).add(String(row.id));
  }
  return new Set(desired.filter(row => [...identities(row)].some(identity => owners.get(identity).size > 1)).map(row => row.id));
}

/** Durable, metadata-only maintenance. The caller owns an exclusive journal lock
 * and a READ ONLY source snapshot; beforeBatch revalidates that snapshot.
 * Legacy rows without a baseline may be adopted only under the same ID/URI;
 * the source guard is responsible for validating current owner authorization.
 */
export async function runMetadataSync({ projection, provider, journal, saveJournal, beforeBatch, dryRun = false, now = () => new Date().toISOString() }) {
  if (!projection || !Array.isArray(projection.contacts) || !Array.isArray(projection.deals) ||
      typeof provider !== 'function' || (!dryRun && (typeof saveJournal !== 'function' || typeof beforeBatch !== 'function'))) fail('INVALID_METADATA_SYNC_INPUT');
  if (!journal || journal.format !== METADATA_SYNC_FORMAT || !journal.entries ||
      typeof journal.entries !== 'object' || Array.isArray(journal.entries)) fail('INVALID_METADATA_JOURNAL');
  if (dryRun) journal = copy(journal);
  const desired = copy({ contacts: projection.contacts, deals: projection.deals });
  let scope;
  for (const kind of ['contacts', 'deals']) {
    const ids = new Set();
    for (const row of desired[kind]) {
      const rowScope = validRow(kind, row);
      if (ids.has(row.id)) fail('DUPLICATE_METADATA_ID');
      ids.add(row.id);
      if (scope && (scope.network !== rowScope.network || scope.origin !== rowScope.origin)) fail('MIXED_METADATA_SCOPE');
      scope = rowScope;
    }
  }
  const entries = journal.entries;
  for (const [key, entry] of Object.entries(entries)) {
    const kind = key.startsWith('contacts:') ? 'contacts' : key.startsWith('deals:') ? 'deals' : null;
    if (!kind || key !== `${kind}:${entry?.desired?.id}` || !['attempting', 'accepted', 'verified', 'review'].includes(entry.status)) fail('INVALID_METADATA_JOURNAL');
    const rowScope = validRow(kind, entry.desired);
    if (scope && (scope.network !== rowScope.network || scope.origin !== rowScope.origin)) fail('MIXED_METADATA_JOURNAL_SCOPE');
    scope ??= rowScope;
    if (entry.baselineDigest && entry.baselineDigest !== fingerprint(entry.desired)) fail('INVALID_METADATA_BASELINE');
  }
  const summary = { dryRun, created: 0, updated: 0, unchanged: 0, held: 0, unknown: 0, verified: 0, heldReasons: [], stopped: false };
  const heldKeys = new Set(), verifiedKeys = new Set(), unknownKeys = new Set(), safeContacts = new Set();
  const counts = new Map();
  const stamp = () => typeof now === 'function' ? now() : now;
  const persist = async () => { if (!dryRun) await saveJournal(copy(journal)); };
  const hold = (kind, row, reason, preserve = false) => {
    const key = `${kind}:${row.id}`;
    if (!heldKeys.has(key)) { heldKeys.add(key); summary.heldReasons.push({ kind, id: row.id, reason }); }
    if (entries[key]) {
      if (['attempting', 'accepted'].includes(entries[key].status) || entries[key].reason === 'unknown_result') entries[key].effectUncertain = true;
      entries[key].status = 'review'; entries[key].reason = reason; entries[key].updatedAt = stamp();
    } else entries[key] = { status: 'review', before: null, desired: copy(row), reason, updatedAt: stamp() };
    // Never replace a prior unresolved intent, even when the source changed.
    if (!preserve) safeContacts.delete(row.id);
  };
  const verify = (kind, row, entry, actual) => {
    const key = `${kind}:${row.id}`;
    entry.status = 'verified'; entry.baselineDigest = fingerprint(entry.desired); entry.updatedAt = stamp(); delete entry.reason;
    delete entry.effectUncertain;
    verifiedKeys.add(key);
    if (kind === 'contacts') safeContacts.add(row.id);
    if (counts.has(key)) summary[counts.get(key)]++;
    counts.delete(key);
    return actual;
  };
  const actual = {};
  // Each complete list validates count, pagination and unique IDs.
  for (const kind of ['contacts', 'deals']) actual[kind] = await providerList(provider, kind);
  let blocked = collisions(actual.contacts, desired.contacts);
  const noEffectReasons = new Set(['source_changed', 'identity_collision', 'contact_not_verified', 'legacy_baseline_invalid', 'write_stopped']);
  const unresolvedAtStart = new Set(Object.entries(entries).filter(([, e]) =>
    ['attempting', 'accepted'].includes(e.status) || e.effectUncertain === true || e.reason === 'unknown_result').map(([key]) => key));

  // Reconcile old effects even when the candidate has disappeared from source.
  for (const [key, entry] of Object.entries(entries)) {
    if (entry.status === 'verified') continue;
    if (entry.status === 'review' && !entry.baselineDigest && !entry.effectUncertain && noEffectReasons.has(entry.reason)) { delete entries[key]; continue; }
    const kind = key.startsWith('contacts:') ? 'contacts' : 'deals';
    const row = entry.desired, found = actual[kind].find(item => item.id === row.id);
    if (same(kind, row, found) && !(kind === 'contacts' && collisions(actual.contacts, [...desired.contacts, row]).has(row.id))) verify(kind, row, entry, found);
    else {
      if (['attempting', 'accepted'].includes(entry.status) || entry.effectUncertain || entry.reason === 'unknown_result') unknownKeys.add(key);
      hold(kind, row, entry.reason ?? 'unknown_result', true);
    }
  }
  await persist();

  for (const kind of ['contacts', 'deals']) {
    const candidates = [];
    for (const row of desired[kind]) {
      const key = `${kind}:${row.id}`, entry = entries[key], found = actual[kind].find(item => item.id === row.id);
      if (kind === 'contacts' && blocked.has(row.id)) { hold(kind, row, 'identity_collision'); continue; }
      if (kind === 'deals' && row.contacts.some(id => !safeContacts.has(id) || !desired.contacts.some(contact => contact.id === id))) { hold(kind, row, 'contact_not_verified'); continue; }
      if (entry?.status === 'review') { hold(kind, row, entry.reason ?? 'review_required', true); continue; }
      if (unresolvedAtStart.has(key) && !same(kind, row, entry.desired)) { hold(kind, row, 'prior_intent_changed', true); continue; }
      if (entry?.status === 'verified' && !same(kind, entry.desired, found)) { hold(kind, row, 'provider_drift', true); continue; }
      if (same(kind, row, found)) {
        entries[key] ??= { status: 'verified', before: copy(found), desired: copy(row) };
        verify(kind, row, entries[key], found); summary.unchanged++; continue;
      }
      if (found && (found.uri !== row.uri || typeof found.responsibleUserId !== 'string' || !/^\d+$/.test(found.responsibleUserId))) {
        hold(kind, row, 'legacy_baseline_invalid'); continue;
      }
      candidates.push({ row, before: found ? copy(found) : null });
    }
    await persist();
    if (dryRun) {
      for (const { row, before } of candidates) {
        summary[before ? 'updated' : 'created']++;
        if (kind === 'contacts') safeContacts.add(row.id);
      }
      continue;
    }
    let attempted = false;
    for (let offset = 0; offset < candidates.length; offset += 100) {
      const batch = candidates.slice(offset, offset + 100), rows = batch.map(item => item.row);
      if (await beforeBatch(kind, copy(rows)) !== true) {
        for (const item of batch) hold(kind, item.row, 'source_changed');
        await persist(); continue;
      }
      for (const { row, before } of batch) {
        const key = `${kind}:${row.id}`;
        entries[key] = { status: 'attempting', before, desired: copy(row), effectUncertain: true, updatedAt: stamp() };
        counts.set(key, before ? 'updated' : 'created');
      }
      await persist(); // Await durable intent BEFORE the single batch effect.
      attempted = true;
      try {
        await provider('POST', `/v3/${kind}`, copy(rows));
      } catch {
        summary.stopped = true; // No automatic retries after any POST failure.
        break;
      }
      for (const row of rows) entries[`${kind}:${row.id}`].status = 'accepted';
      await persist();
    }
    if (attempted) {
      try {
        actual[kind] = await providerList(provider, kind);
        if (kind === 'contacts') blocked = collisions(actual.contacts, desired.contacts);
        for (const [key, entry] of Object.entries(entries)) {
          if (!key.startsWith(kind + ':') || !['attempting', 'accepted'].includes(entry.status)) continue;
          const found = actual[kind].find(item => item.id === entry.desired.id);
          if (same(kind, entry.desired, found) && !(kind === 'contacts' && blocked.has(entry.desired.id))) verify(kind, entry.desired, entry, found);
          else { unknownKeys.add(key); hold(kind, entry.desired, 'unknown_result', true); }
        }
        // Late collisions or edits also revoke previously safe dependencies.
        if (kind === 'contacts') for (const row of desired.contacts) {
          if (safeContacts.has(row.id) && (blocked.has(row.id) || !same(kind, row, actual[kind].find(item => item.id === row.id)))) {
            safeContacts.delete(row.id); hold(kind, row, blocked.has(row.id) ? 'identity_collision' : 'provider_drift');
          }
        }
      } catch {
        summary.stopped = true;
        for (const [key, entry] of Object.entries(entries)) if (key.startsWith(kind + ':') && ['attempting', 'accepted'].includes(entry.status)) unknownKeys.add(key);
      }
      await persist();
    }
    if (summary.stopped) break;
  }
  summary.held = heldKeys.size; summary.unknown = unknownKeys.size;
  summary.verified = [...verifiedKeys].filter(key => entries[key]?.status === 'verified').length;
  return summary;
}
