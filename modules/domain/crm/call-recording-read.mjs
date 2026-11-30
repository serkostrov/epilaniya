import { requireThat } from '../errors.mjs';
import { readRecord } from '../read-query.mjs';

// The browser may request a single RFC byte range. Multipart ranges are not
// needed for playback. Large valid suffix/end values can safely be clamped.
export function recordingRange(value, size) {
  if (value === undefined) return { start: 0, end: size - 1, status: 200 };
  const match = typeof value === 'string' && value.length <= 128 && /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  return start <= end && start < size ? { start, end, status: 206 } : null;
}

export async function readCallRecording(tx, actor, { leadId, callId, range }) {
  const lead = await readRecord(tx, actor, 'leads', leadId);
  const call = await readRecord(tx, actor, 'calls', callId);
  requireThat(call.lead_id === lead.recordID && (!call.branch_id || !lead.branch_id || call.branch_id === lead.branch_id) &&
    call.client_id && call.client_id === lead.client_id, 'NOT_FOUND', 'Запись звонка не найдена', 404);
  const scope = [actor.networkId, call.recordID, lead.recordID, call.branch_id ?? null];
  const where = 'network_id=$1 AND call_id=$2 AND lead_id=$3 AND branch_id IS NOT DISTINCT FROM $4::bigint';
  const { rows: [record] } = await tx.query(`SELECT octet_length(audio) AS size FROM public.epilaniya_call_recordings WHERE ${where}`, scope);
  requireThat(record, 'NOT_FOUND', 'Запись звонка не найдена', 404);
  const selection = recordingRange(range, record.size);
  if (!selection) return { status: 416, contentRange: `bytes */${record.size}` };
  const { start, end, status } = selection;
  const { rows: [{ audio }] } = await tx.query(`SELECT substring(audio FROM $5 FOR $6) AS audio FROM public.epilaniya_call_recordings WHERE ${where}`,
    [...scope, start + 1, end - start + 1]);
  return { status, audio, contentRange: status === 206 ? `bytes ${start}-${end}/${record.size}` : undefined };
}
