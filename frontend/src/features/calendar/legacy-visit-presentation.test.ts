import test from 'node:test';
import assert from 'node:assert/strict';
import {legacyDisplayClientId,legacyDisplayItems,sourcePriceMinor} from './legacy-visit-presentation';
import {summaryClientId} from '../visits/visit-client-summary-model';
import {visitProductClientId} from '../visits/visit-product-context';
import type {RecordData,Schema} from '@/lib/types';
const row:RecordData={recordID:'50',module:'legacy_visits',revision:1,network_id:'1',branch_id:'10',operator_correction_json:{clientId:'30'},services_json:[{service_name:'RF тест',base_price_rub:19500,final_price_rub:19500}]};
test('source prices use exact minor units without inventing quantities or time',()=>{
 const before=JSON.stringify(row),items=legacyDisplayItems(row);assert.equal(items[0].base_unit_price_minor,'1950000');assert.equal(items[0].final_amount_minor,'1950000');assert.equal(items[0].quantity,null);assert.equal(items[0].duration_minutes,null);assert.equal(JSON.stringify(row),before);
 for(const [input,expected] of [['0','0'],['2 500,50','250050'],['12.345',null],[-1,null],[NaN,null],['',null],[null,null]] as const)assert.equal(sourcePriceMinor(input),expected);
});
test('authorized client link feeds the same summary and products within its scope',()=>{
 const schema={actor:{networkId:'1',superuser:false,branches:['10']}} as unknown as Schema;
 assert.equal(legacyDisplayClientId(row),'30');assert.equal(summaryClientId(row,{userId:'7',networkId:'1',branchId:'10',allowedBranchIds:['10'],schema}),'30');
 assert.equal(visitProductClientId(row,'1','10',['10']),'30');assert.equal(visitProductClientId(row,'2','10',['10']),'');assert.equal(visitProductClientId(row,'1','20',['10','20']),'');assert.equal(visitProductClientId(row,'1','10',['20']),'');
});
test('candidate alone and invalid IDs do not expose products; correction owns the identity',()=>{
 for(const patch of [{operator_correction_json:{}},{operator_correction_json:{clientId:'bad'}},{operator_correction_json:{},client_candidate_id:'30'}])assert.equal(legacyDisplayClientId({...row,...patch}),'');
 assert.equal(legacyDisplayClientId({...row,operator_correction_json:{clientId:'40'}}),'40');
 const out=legacyDisplayItems({...row,operator_correction_json:{serviceNames:['Исправленная услуга']}});assert.equal(out[0].name_snapshot,'Исправленная услуга');
});

test('changed service counts retain corrected labels without attributing source prices',()=>{
 const items=legacyDisplayItems({...row,operator_correction_json:{serviceNames:['Первая','Вторая']}});
 assert.deepEqual(items.map(item=>item.name_snapshot),['Первая','Вторая']);
 assert.ok(items.every(item=>item.final_amount_minor===null));
});
