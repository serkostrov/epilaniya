import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {ROOT, settings, blueprint} from '../modules/domain/config.mjs';
import {WORKFLOW_INPUT_SCHEMAS} from '../modules/domain/contracts.mjs';

const token = JSON.parse(fs.readFileSync(path.join(ROOT,'.runtime/admin-token.json'))).access_token;
const setup = JSON.parse(fs.readFileSync(path.join(ROOT,'config/seed/setup-records.json')));
const base = `http://127.0.0.1:${settings().port}`;
async function read(route, authenticated = true) {
  const response = await fetch(base + route, {headers: authenticated ? {authorization:'Bearer '+token} : {}});
  return {status:response.status,body:await response.json()};
}
const health = await read('/health', false);
assert.equal(health.status,200);
assert.equal(health.body.handlers,34);
const unauthenticated = await read(`/v1/schema?networkId=${setup.networkID}`,false);
assert.equal(unauthenticated.status,401);
const schema = await read(`/v1/schema?networkId=${setup.networkID}`);
assert.equal(schema.status,200);
assert.equal(schema.body.modules.length,blueprint.module_definitions.length);
const expectedFields=blueprint.module_definitions.reduce((sum,m)=>sum+m.fields.length,0);
assert.equal(schema.body.modules.reduce((sum,m)=>sum+m.fields.length,0),expectedFields);
assert.equal(schema.body.workflows.length,34);
assert.ok(schema.body.workflows.some(workflow=>workflow.code==='WF-34'));
for(const workflow of schema.body.workflows) assert.deepEqual(workflow.inputSchema,WORKFLOW_INPUT_SCHEMAS[workflow.code]);
const actions = await read(`/v1/records/ui_actions?networkId=${setup.networkID}&limit=100`);
assert.equal(actions.status,200);
assert.equal(actions.body.total,34);
assert.ok(actions.body.records.some(action=>action.code==='WF-34'));
for(const action of actions.body.records) {
  assert.deepEqual(action.input_schema_json.properties.request,WORKFLOW_INPUT_SCHEMAS[action.code]);
  assert.equal(action.input_schema_json.properties.operationKey.minLength,8);
}
const proof = {
  checkedAt:new Date().toISOString(), passed:true, base,
  modules:schema.body.modules.length, fields:expectedFields, actions:actions.body.total,
  workflowSchemas:34, nativeActionSchemas:34, unauthenticatedReadStatus:unauthenticated.status,
  handlers:health.body.handlers, integrations:health.body.integrations,
  blueprintMatches:blueprint.module_definitions.length===schema.body.modules.length,
};
fs.writeFileSync(path.join(ROOT,'config/generated/api-contract-proof.json'),JSON.stringify(proof,null,2)+'\n');
console.log(JSON.stringify(proof,null,2));
