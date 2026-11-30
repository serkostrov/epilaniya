import test from 'node:test';
import assert from 'node:assert/strict';
import {reportClientBatches} from '../../modules/domain/reporting/report-candidates.mjs';
import {definitions} from '../../modules/domain/config.mjs';

test('shared payroll candidates materialize the common period scan once while retaining per-employee visit and identity filters',async()=>{
 const names=Object.keys(definitions),calls=[],tx={networkId:'1',registry:{namespaceID:'99'},module(handle){return{moduleID:String(names.indexOf(handle)+1),table:`mock_${handle}`};},async query(sql,args=[]){calls.push({sql,args});return{rows:[]};}},period={start:'2026-10-01T00:00:00Z',end:'2026-11-01T00:00:00Z'},sharedCandidates={};
 for(const employeeId of ['30','31'])for await(const unused of reportClientBatches(tx,period,{employeeId,sharedCandidates}))assert.fail('fixture has no clients');
 const base=calls.filter(call=>/^INSERT INTO "epilaniya_report_base_/i.test(call.sql)),employees=calls.filter(call=>/^INSERT INTO "epilaniya_report_clients_/i.test(call.sql));
 assert.equal(base.length,1,'the expensive common candidate UNION should run only once');assert.equal(employees.length,2);for(const handle of ['mock_sales','mock_refunds','mock_service_deliveries','mock_money_movements','mock_payment_allocations','mock_product_movements','mock_certificate_allocations'])assert.ok(base[0].sql.includes(handle),handle);assert.doesNotMatch(base[0].sql,/client_id::bigint/);
 for(const [i,call] of employees.entries()){assert.ok(call.sql.includes('epilaniya_report_base_'));assert.ok(call.sql.includes('mock_visits'));assert.ok(call.sql.includes('mock_client_products'));assert.ok(call.sql.includes('originalSellerId'));assert.ok(call.sql.includes('externalPackageBalanceV1'));assert.equal(call.args.at(-1),['30','31'][i]);}
});
