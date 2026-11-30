import {filterRecords,requireRecord} from '../access/auth.mjs';
import {requireThat} from '../errors.mjs';
import {identifier} from '../store.mjs';

const pinAction = 'set_note_pin';
export const positiveId = value => typeof value === 'string' && /^[1-9]\d{0,18}$/.test(value)
  && BigInt(value) <= 9223372036854775807n;
const pinFields = new Set(['networkId', 'leadId', 'mode', 'noteId', 'pinned', 'expectedPinRevision']);

export function leadAuditScope(tx, networkId, leadId) {
 const audit = tx.module('audit_events');
 return {
  table: identifier(audit.table),
  args: [audit.moduleID, tx.registry.namespaceID, networkId, leadId],
  where: (alias, [module, namespace, network, lead]) => `
   ${alias}.rel_module=${module} AND ${alias}.rel_namespace=${namespace} AND ${alias}.deleted_at IS NULL
   AND ${alias}."values"->'network_id'->>0=${network}
   AND ${alias}."values"->'entity_kind'->>0='leads' AND ${alias}."values"->'record_id'->>0=${lead}`,
 };
}

export function leadNoteProjection(alias) {
 return `jsonb_build_object('recordID',${alias}.id::text,'body',${alias}."values"->'reason'->>0,
  'authorId',${alias}."values"->'actor_id'->>0)`;
}

export function leadNoteTime(alias) {
 return `COALESCE((${alias}."values"->'occurred_at'->>0)::timestamptz,${alias}.created_at)`;
}

export function leadNoteEvent(row, actor, pinRevision) {
 return {
  id: row.event_id,
  kind: 'lead_note',
  occurredAt: new Date(row.event_time).toISOString(),
  data: {...row.payload, pinRevision, authorName: row.payload.authorId === actor.id ? actor.name : undefined},
 };
}

async function readPinState(tx, scope, noteId = null) {
 const data = `(a."values"->'after_json'->>0)::jsonb`;
 const note = `${data}->>'noteId'`;
 return (await tx.query(`
  SELECT DISTINCT ON (${note}) ${note} AS note_id, a.id::text AS revision, ${data}->'pinned' AS pinned
  FROM ${scope.table} a
  WHERE ${scope.where('a', ['$1','$2','$3','$4'])}
    AND a."values"->'action_code'->>0=$5
    AND (${note}) IS NOT NULL AND ($6::text IS NULL OR ${note}=$6)
  ORDER BY ${note}, a.id DESC
 `, [...scope.args, pinAction, noteId])).rows;
}

export async function readLeadNotePins(tx, actor, scope, includePinnedNotes) {
 const states = await readPinState(tx, scope);
 const revisions = new Map(states.map(row => [row.note_id, row.revision]));
 const pinnedNotes = [];
 const pinned = includePinnedNotes ? states.filter(row => row.pinned === true && positiveId(row.note_id)) : [];
 if (pinned.length) {
  const {rows} = await tx.query(`
   SELECT 'lead_note:'||n.id::text AS event_id, ${leadNoteTime('n')} AS event_time,
    ${leadNoteProjection('n')} AS payload
   FROM ${scope.table} n
   WHERE n.id=ANY($5::bigint[]) AND ${scope.where('n', ['$1','$2','$3','$4'])}
     AND n."values"->'action_code'->>0='add_note'
  `, [...scope.args, pinned.map(row => row.note_id)]);
  const order = new Map(pinned
   .sort((a, b) => a.revision.length - b.revision.length || a.revision.localeCompare(b.revision))
   .map((row, index) => [row.note_id, index]));
  rows.sort((a, b) => order.get(a.payload.recordID) - order.get(b.payload.recordID));
  for (const row of rows) pinnedNotes.push(leadNoteEvent(row, actor, revisions.get(row.payload.recordID)));
 }
 return {revisions, pinnedNotes};
}

export async function setLeadNotePin(tx, actor, request) {
 const {leadId, noteId, pinned, expectedPinRevision} = request;
 requireThat(Object.keys(request).every(key => pinFields.has(key)) &&
  positiveId(leadId) && positiveId(noteId) && typeof pinned === 'boolean' &&
  (expectedPinRevision === null || positiveId(expectedPinRevision)),
 'INVALID_NOTE_PIN', 'Укажите примечание и актуальное состояние закрепления');
 const lead = await tx.get('leads', leadId, {lock: 'share'});
 requireRecord(actor, lead);
 requireThat(filterRecords(actor, 'leads', [lead]).length === 1, 'ROLE_FORBIDDEN', 'Нет доступа к сделке', 403);
 await tx.lock(`lead-note-pin:${actor.networkId}:${leadId}:${noteId}`);
 const scope = leadAuditScope(tx, actor.networkId, leadId);
 const {rowCount} = await tx.query(`
  SELECT 1 FROM ${scope.table} n WHERE n.id=$5 AND ${scope.where('n', ['$1','$2','$3','$4'])}
    AND n."values"->'action_code'->>0='add_note'
 `, [...scope.args, noteId]);
 requireThat(rowCount === 1, 'NOTE_NOT_FOUND', 'Примечание в этой сделке не найдено', 404);
 const [current] = await readPinState(tx, scope, noteId);
 const revision = current?.revision ?? null;
 const wasPinned = current?.pinned === true;
 requireThat(revision === expectedPinRevision, 'NOTE_PIN_CONFLICT', 'Закрепление уже изменилось. Проверьте историю сделки.', 409);
 if (wasPinned === pinned) return {noteId, pinned, pinRevision: revision};
 const entry = await tx.audit('leads', leadId, pinAction, {noteId, pinned: wasPinned}, {noteId, pinned});
 return {noteId, pinned, pinRevision: entry.recordID};
}
