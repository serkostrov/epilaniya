const PAGE_SIZE = 500;

/** Read only candidate pages before issuing any workflow command. This keeps
 * offset pagination stable within this pass and lets later pages make progress
 * even when older rows are leased or waiting for a retry. */
export async function selectReadyRecords(read, { handle, networkId, states, filters = {}, before, ready, perState = 20 }) {
  const selected = [];
  for (const state of states) {
    let offset = 0;
    let found = 0;
    while (found < perState) {
      const params = new URLSearchParams({ networkId: String(networkId), 'filter.state': state, sort: 'recordID', direction: 'asc', offset: String(offset), limit: String(PAGE_SIZE) });
      for (const [field, value] of Object.entries(filters)) params.set(`filter.${field}`, value);
      if (before) params.set(`to.${before.field}`, before.value);
      const page = await read(`/v1/records/${handle}?${params}`);
      if (!Array.isArray(page.records) || !Number.isSafeInteger(page.total) || page.total < 0) throw new Error('Invalid worker record page');
      for (const row of page.records) {
        if (!ready(row)) continue;
        selected.push(row);
        if (++found === perState) break;
      }
      offset += page.records.length;
      if (offset >= page.total || page.records.length === 0) break;
    }
  }
  return selected;
}
