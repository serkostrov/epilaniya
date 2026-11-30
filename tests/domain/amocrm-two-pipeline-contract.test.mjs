import test from 'node:test';
import assert from 'node:assert/strict';
import {WORKFLOW_INPUT_SCHEMAS} from '../../modules/domain/contracts.mjs';
import {authorizeReplay} from '../../modules/domain/access/auth.mjs';
import {requiresStoredReceiptReplayAuthorization} from '../../modules/domain/operations/stored-receipt-replay.mjs';
import {parseReadQuery,buildReadQuery} from '../../modules/domain/read-query.mjs';
import {Transaction} from '../../modules/domain/store.mjs';

test('manual lead creation exposes the pipeline field only on WF-02',()=>{
 assert.equal(WORKFLOW_INPUT_SCHEMAS['WF-02'].properties.pipelineCode.pattern,'^[a-z][a-z0-9_-]{0,63}$');
 assert.equal(WORKFLOW_INPUT_SCHEMAS['WF-05'].properties.patch.properties.pipelineCode,undefined);
});
test('saved import receipt checks current migration privileges and network again',async()=>{
 const tx={networkId:'1'},actor={id:'7',networkId:'1',superuser:true,allowedActions:['WF-27']};
 const request={networkId:'1',mappingVersion:'amocrm-leads-v2'};
 assert.equal(requiresStoredReceiptReplayAuthorization('WF-27',request),true);
 await assert.rejects(authorizeReplay(tx,{...actor,superuser:false},request,'WF-27'),{code:'ROLE_FORBIDDEN'});
 await assert.rejects(authorizeReplay(tx,{...actor,allowedActions:[]},request,'WF-27'),{code:'ROLE_FORBIDDEN'});
 await assert.rejects(authorizeReplay(tx,{...actor,networkId:'2'},request,'WF-27'),{code:'NETWORK_FORBIDDEN'});
 await authorizeReplay(tx,actor,request,'WF-27');
});
test('pipeline filtering is bound to the current stage, namespace and network before count and pagination',()=>{
 const registry={namespaceID:'30',modules:{leads:{moduleID:'10'},lifecycle_states:{moduleID:'20'}}};
 const tx=new Transaction(null,registry),actor={superuser:true,networkId:'1',roleIds:[],roles:[]};
 const query=parseReadQuery('leads',new URLSearchParams({'filter.pipeline_code':'primary',limit:'1'}));
 const built=buildReadQuery(tx,actor,'leads',query);
 assert.match(built.sql,/EXISTS \(SELECT 1 FROM "compose_record" pipeline_stage/);
 assert.match(built.sql,/pipeline_stage\.rel_namespace=\$\d+/);
 assert.match(built.sql,/pipeline_stage\.id::text=r\."values"->'stage_id'->>0/);
 assert.ok(built.args.includes('primary'));
 assert.ok(built.sql.indexOf('pipeline_stage')<built.sql.indexOf('LIMIT'));
 assert.throws(()=>parseReadQuery('clients',new URLSearchParams({'filter.pipeline_code':'primary'})),{code:'INVALID_QUERY_FIELD'});
});
