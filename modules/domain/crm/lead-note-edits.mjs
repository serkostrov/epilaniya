import {authorizeEdit, filterRecords, requireRecord} from '../access/auth.mjs';
import {DomainError, requireThat} from '../errors.mjs';
import {leadAuditScope, leadNoteProjection, positiveId} from './lead-note-pins.mjs';

const editAction = 'edit_note';
const editFields = new Set(['networkId', 'leadId', 'mode', 'noteId', 'expectedNoteRevision', 'text']);
const editEnabled = true;

function validateTarget({leadId, noteId}) {
  requireThat(positiveId(leadId) && positiveId(noteId),
    'INVALID_NOTE_EDIT', 'Укажите сделку и примечание');
}

async function authorizedOriginal(tx, actor, request) {
  validateTarget(request);
  const {leadId, noteId} = request;
  authorizeEdit(actor, 'leads', {});
  const lead = await tx.get('leads', leadId, {lock: 'share'});
  requireRecord(actor, lead);
  requireThat(filterRecords(actor, 'leads', [lead]).length === 1,
    'ROLE_FORBIDDEN', 'Нет доступа к сделке', 403);
  const scope = leadAuditScope(tx, actor.networkId, leadId);
  const args = ['$1', '$2', '$3', '$4'];
  const {rows: [original]} = await tx.query(`
    SELECT ${leadNoteProjection('n')} AS note FROM ${scope.table} n
    WHERE n.id=$5 AND ${scope.where('n', args)} AND n."values"->'action_code'->>0='add_note'
  `, [...scope.args, noteId]);
  requireThat(original, 'NOTE_NOT_FOUND', 'Примечание в этой сделке не найдено', 404);
  requireThat(original.note.authorId === actor.id, 'NOTE_EDIT_FORBIDDEN',
    'Редактировать примечание может только его автор', 403);
  return {scope, original: original.note};
}

export async function authorizeLeadNoteEditReplay(tx, actor, request) {
  await authorizedOriginal(tx, actor, request);
}

async function readCurrentEdits(tx, scope, noteIds) {
  if (!noteIds.length) return new Map();
  const args = ['$1', '$2', '$3', '$4'];
  const data = `(a."values"->'after_json'->>0)::jsonb`;
  const note = `(${data}->>'noteId')`;
  const {rows} = await tx.query(`
    SELECT DISTINCT ON (${note}) ${note} AS note_id, a.id::text AS revision,
      ${data}->>'body' AS body, a."values"->'occurred_at'->>0 AS edited_at
    FROM ${scope.table} a
    WHERE ${scope.where('a', args)} AND a."values"->'action_code'->>0=$5
      AND a."values"->'source_system'->>0='epilaniya-domain' AND ${note}=ANY($6::text[])
    ORDER BY ${note}, a.id DESC
  `, [...scope.args, editAction, noteIds]);
  return new Map(rows.map(row => [row.note_id, row]));
}

export async function editLeadNote(tx, actor, request) {
  requireThat(editEnabled, 'NOTE_EDIT_UNAVAILABLE', 'Редактирование примечаний временно недоступно', 409);
  const {leadId, noteId, expectedNoteRevision, text} = request;
  const body = typeof text === 'string' ? text.trim() : '';
  requireThat(Object.keys(request).every(key => editFields.has(key)) &&
    positiveId(expectedNoteRevision) && body.length > 0 && text.length <= 10000,
  'INVALID_NOTE_EDIT', 'Примечание должно содержать от 1 до 10000 символов');
  const {scope, original} = await authorizedOriginal(tx, actor, request);
  await tx.lock(`lead-note-edit:${actor.networkId}:${leadId}:${noteId}`);
  const latest = (await readCurrentEdits(tx, scope, [noteId])).get(noteId);
  const revision = latest?.revision ?? noteId;
  const currentBody = latest?.body ?? original.body;
  requireThat(revision === expectedNoteRevision, 'NOTE_EDIT_CONFLICT',
    'Примечание уже изменилось. Откройте актуальную версию перед сохранением.', 409);
  if (currentBody === body) return {noteId, noteRevision: revision};
  const edit = await tx.audit('leads', leadId, editAction,
    {noteId, revision, body: currentBody}, {noteId, body});
  return {noteId, noteRevision: edit.recordID};
}

export async function applyLeadNoteEdits(tx, actor, scope, events) {
  if (!events.length) return;
  let allowed = editEnabled;
  if (allowed) {
    try { authorizeEdit(actor, 'leads', {}); }
    catch (error) {
      if (!(error instanceof DomainError) || error.status !== 403) throw error;
      allowed = false;
    }
  }
  const edits = await readCurrentEdits(tx, scope, [...new Set(events.map(event => event.data.recordID))]);
  for (const event of events) {
    const data = event.data;
    const edit = edits.get(data.recordID);
    data.canEdit = allowed && data.authorId === actor.id;
    data.noteRevision = edit?.revision ?? data.recordID;
    if (edit) {
      data.body = edit.body;
      data.editedAt = edit.edited_at;
    }
  }
}
