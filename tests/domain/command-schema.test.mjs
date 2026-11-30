import {testAccess} from './access-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {WORKFLOW_INPUT_SCHEMAS} from '../../modules/domain/contracts.mjs';
import {commandSchemaFor} from '../../modules/domain/operations/command-schema.mjs';
import {operationPermission,requireOperationPermission} from '../../modules/domain/access/operation-permissions.mjs';

const actor=(roles,extra={})=>({roles,access:testAccess(roles),superuser:false,...extra});
const managerAccess=testAccess(['manager','administrator']);
const manager=actor(['manager','administrator'],{access:{...managerAccess,operations:[...managerAccess.operations,'payroll_create_period','payroll_attendance','payroll_approve_attendance']}});
const admin=actor(['administrator']);
const system=actor(['system']);
const financier=actor(['financier']);
const owner=actor(['owner']);
const configurator=actor(['configurator']);
const modes=schema=>schema.properties.mode.enum;
const branchModes=schema=>schema.oneOf.map(branch=>branch.properties?.mode?.const).filter(Boolean);

test('operation capabilities preserve exact finer guard roles and 403 error',()=>{
 assert.equal(operationPermission(manager,'manual_duration'),true);
 assert.equal(operationPermission(admin,'manual_duration'),false);
 assert.equal(operationPermission(financier,'payroll_adjust_prior'),true);
 assert.equal(operationPermission(manager,'payroll_adjust_prior'),false);
 assert.equal(operationPermission(configurator,'payroll_adjust_prior'),false);
 assert.equal(operationPermission(system,'payroll_create_period'),false);
 assert.equal(operationPermission(owner,'work_interval'),true);
 assert.throws(()=>requireOperationPermission(admin,'manual_price'),{code:'ROLE_FORBIDDEN',status:403});
 assert.throws(()=>requireOperationPermission(manager,'payroll_adjust_prior'),{code:'ROLE_FORBIDDEN',status:403});
});

test('projection removes role-sensitive optional fields without mutating canonical schemas',()=>{
 const client=WORKFLOW_INPUT_SCHEMAS['WF-01'];
 const before=structuredClone(client);
 const projected=commandSchemaFor(admin,'WF-01',client);
 assert.equal(projected.properties.personalDiscountBps,undefined);
 assert.deepEqual(client,before);
 assert.notStrictEqual(projected,client);

 const saleCanonical=WORKFLOW_INPUT_SCHEMAS['WF-08'];
 const saleBefore=structuredClone(saleCanonical);
 const sale=commandSchemaFor(admin,'WF-08',saleCanonical);
 assert.equal(sale.properties.items.items.properties.unitPriceMinor,undefined);
 assert.equal(sale.properties.items.items.required.includes('unitPriceMinor'),false);
 assert.deepEqual(saleCanonical,saleBefore);
});

test('booking projection keeps ordinary visit requirements and removes forbidden branches',()=>{
 const projected=commandSchemaFor(admin,'WF-04',WORKFLOW_INPUT_SCHEMAS['WF-04']);
 assert.equal(projected.properties.durationMinutes,undefined);
 assert.equal(projected.properties.mode,undefined);
 assert.ok(!branchModes(projected).includes('work_interval'));
 assert.deepEqual(projected.oneOf[0].required,['clientId','branchId','employeeId','startsAt','items']);
 assert.ok((projected.allOf??[]).every(rule=>!rule.if?.required?.includes('durationMinutes')));

 const managerSchema=commandSchemaFor(manager,'WF-04',WORKFLOW_INPUT_SCHEMAS['WF-04']);
 assert.equal(managerSchema.properties.durationMinutes.type,'integer');
 assert.ok(branchModes(managerSchema).includes('work_interval'));
 assert.ok(managerSchema.allOf.some(rule=>rule.if?.required?.includes('durationMinutes')));
});

test('series projection preserves duration dependency for allowed manager',()=>{
 const adminSchema=commandSchemaFor(admin,'WF-07',WORKFLOW_INPUT_SCHEMAS['WF-07']);
 const managerSchema=commandSchemaFor(manager,'WF-07',WORKFLOW_INPUT_SCHEMAS['WF-07']);
 assert.equal(adminSchema.properties.durationMinutes,undefined);
 assert.equal(managerSchema.properties.durationMinutes.type,'integer');
 assert.ok(managerSchema.allOf.some(rule=>rule.if?.required?.includes('durationMinutes')));
});

test('payroll projection removes forbidden modes and approve while preserving required branches',()=>{
 const managerSchema=commandSchemaFor(manager,'WF-22',WORKFLOW_INPUT_SCHEMAS['WF-22']);
 assert.deepEqual(modes(managerSchema),['create_period','record_attendance','calculate']);
 assert.equal(managerSchema.properties.approve.type,'boolean');
 assert.deepEqual(branchModes(managerSchema),['create_period','record_attendance','calculate']);
 assert.deepEqual(managerSchema.oneOf.find(branch=>branch.properties.mode.const==='create_period').required,['mode','periodFrom','periodTo']);
 assert.deepEqual(managerSchema.oneOf.find(branch=>branch.properties.mode.const==='record_attendance').required,['mode','employeeId','branchId','workDate','hours','shifts','source']);
 assert.deepEqual(managerSchema.oneOf.find(branch=>branch.properties.mode.const==='calculate').required,['mode']);

 const systemSchema=commandSchemaFor(system,'WF-22',WORKFLOW_INPUT_SCHEMAS['WF-22']);
 assert.deepEqual(modes(systemSchema),['calculate']);
 assert.deepEqual(branchModes(systemSchema),['calculate']);
 assert.equal(systemSchema.properties.approve,undefined);

 const adminSchema=commandSchemaFor(actor(['administrator'],{access:{...admin.access,operations:['payroll_attendance']}}),'WF-22',WORKFLOW_INPUT_SCHEMAS['WF-22']);
 assert.deepEqual(modes(adminSchema),['record_attendance','calculate']);
 assert.deepEqual(branchModes(adminSchema),['record_attendance','calculate']);
 assert.equal(adminSchema.properties.approve,undefined);

 const financierSchema=commandSchemaFor(financier,'WF-22',WORKFLOW_INPUT_SCHEMAS['WF-22']);
 assert.deepEqual(modes(financierSchema),['create_period','record_attendance','calculate','adjust_prior']);
 assert.equal(financierSchema.properties.approve.type,'boolean');
 assert.deepEqual(financierSchema.oneOf.find(branch=>branch.properties.mode.const==='adjust_prior').required,['mode','periodId','priorLineId','sourceEntity','sourceRecordId','reason','confirm']);
 assert.equal(financierSchema.oneOf.find(branch=>branch.properties.mode.const==='adjust_prior').properties.confirm.const,true);
});

test('owner and configurator keep supported booking and payroll branches while adjust remains exact',()=>{
 const ownerSchema=commandSchemaFor(owner,'WF-22',WORKFLOW_INPUT_SCHEMAS['WF-22']);
 const configSchema=commandSchemaFor(configurator,'WF-22',WORKFLOW_INPUT_SCHEMAS['WF-22']);
 assert.deepEqual(modes(ownerSchema),['create_period','record_attendance','calculate','adjust_prior']);
 assert.deepEqual(modes(configSchema),['create_period','record_attendance','calculate']);
 assert.ok(branchModes(commandSchemaFor(configurator,'WF-04',WORKFLOW_INPUT_SCHEMAS['WF-04'])).includes('work_interval'));
});

test('salary payout is shown only to finance roles with the separate payout capability',()=>{
 const canonical=WORKFLOW_INPUT_SCHEMAS['WF-30'],before=structuredClone(canonical);
 const adminSchema=commandSchemaFor(admin,'WF-30',canonical);
 assert.deepEqual(modes(adminSchema),['expense','transfer']);
 assert.equal(adminSchema.properties.employeeId,undefined);
 assert.ok(!branchModes(adminSchema).includes('payroll_payout'));
 for(const role of [financier,{...owner,access:{...owner.access,operations:[...owner.access.operations,'payroll_payout']}}]){
  const schema=commandSchemaFor(role,'WF-30',canonical);
  assert.ok(modes(schema).includes('payroll_payout'));
  assert.ok(branchModes(schema).includes('payroll_payout'));
 }
 assert.deepEqual(canonical,before);
});

test('visit editor projects status and goods by their separate permissions',()=>{
 const allowed=actor(['administrator'],{allowedActions:['WF-04','WF-05','WF-06'],
  access:{...admin.access,readableModules:['retail_items']}});
 const restricted=actor(['administrator'],{allowedActions:['WF-04','WF-05'],
  access:{...admin.access,readableModules:[]}});
 const create=role=>commandSchemaFor(role,'WF-04',WORKFLOW_INPUT_SCHEMAS['WF-04']);
 const edit=role=>commandSchemaFor(role,'WF-05',WORKFLOW_INPUT_SCHEMAS['WF-05']);
 assert.ok(create(allowed).properties.initialStateId);
 assert.ok(create(allowed).properties.retailItems);
 assert.ok(modes(edit(allowed)).includes('edit_retail'));
 assert.equal(create(restricted).properties.initialStateId,undefined);
 assert.equal(create(restricted).properties.retailItems,undefined);
 assert.equal(edit(restricted).properties.retailItems,undefined);
 assert.ok(!modes(edit(restricted)).includes('edit_retail'));
 assert.ok(!branchModes(edit(restricted)).includes('edit_retail'));
 assert.ok(modes(edit(restricted)).includes('change_client'));
});
