import fs from 'node:fs';
import path from 'node:path';
import {ROOT, readRegistry} from '../modules/domain/config.mjs';
import {Database} from '../modules/domain/store.mjs';
import {WORKFLOW_INPUT_SCHEMAS} from '../modules/domain/contracts.mjs';

const registry = readRegistry();
const schemas = Object.fromEntries(Object.entries(registry.workflows).map(([code, workflow]) => {
  if (!WORKFLOW_INPUT_SCHEMAS[code]) throw new Error(`Missing input schema for ${code}`);
  return [code, {
    '$schema': 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    required: ['request', 'operationKey'],
    additionalProperties: false,
    properties: {
      request: WORKFLOW_INPUT_SCHEMAS[code],
      operationKey: {type: 'string', minLength: 8, maxLength: 200},
    },
    nativeWorkflowID: workflow.workflowID,
  }];
}));
fs.writeFileSync(path.join(ROOT, 'config/generated/action-contracts.json'), JSON.stringify(schemas, null, 2) + '\n');
if (process.argv.includes('--export-only')) {
  console.log(`Exported ${Object.keys(schemas).length} workflow schemas.`);
  process.exit(0);
}
const db = new Database();
try {
  const count = await db.transaction(async tx => {
    let updated = 0;
    for (const action of await tx.list('ui_actions', {scope: false, limit: 100000})) {
      if (!schemas[action.code]) continue;
      tx.networkId = action.network_id;
      await tx.update('ui_actions', action.recordID, {input_schema_json: schemas[action.code]});
      updated++;
    }
    return updated;
  });
  console.log(`Exported ${Object.keys(schemas).length} workflow schemas; synchronized ${count} native action records.`);
} finally {
  await db.close();
}
