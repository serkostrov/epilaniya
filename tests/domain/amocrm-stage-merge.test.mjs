import test from 'node:test';
import assert from 'node:assert/strict';
import {planAmocrmStageMerge as merge} from '../../modules/domain/crm/amocrm-stage-merge.mjs';
test('unchanged CRM stage follows source; unrelated field revisions do not block it',()=>{
  assert.deepEqual(merge({baselineStageId:'1',currentStageId:'1',sourceStageId:'2'}),
    {stageId:'2',localOwner:false,conflict:false});
});
test('current CRM edit wins over a newer source stage',()=>{
  assert.deepEqual(merge({baselineStageId:'1',currentStageId:'3',sourceStageId:'2'}),
    {stageId:'3',localOwner:true,conflict:true});
});
test('a stage edited and then restored remains locally owned',()=>{
  assert.deepEqual(merge({baselineStageId:'1',currentStageId:'1',sourceStageId:'2',hasLocalStageHistory:true}),
    {stageId:'1',localOwner:true,conflict:true});
});
test('observing a conflict does not make the next refresh overwrite it',()=>{
  const first=merge({baselineStageId:'1',currentStageId:'3',sourceStageId:'2'});
  assert.deepEqual(merge({baselineStageId:'2',currentStageId:'3',sourceStageId:'4',locallyOwned:first.localOwner}),
    {stageId:'3',localOwner:true,conflict:true});
});
test('missing baseline never grants source ownership; an already equal stage is retained',()=>{
  assert.deepEqual(merge({currentStageId:'2',sourceStageId:'2'}),{stageId:'2',localOwner:true,conflict:false});
});
