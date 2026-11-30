import assert from 'node:assert/strict';
import {test} from 'node:test';
import {HISTORICAL_CASH_PROFILE} from '../../modules/domain/imports/source-money-historical-profile.mjs';
import {authorizeStoredReceiptReplay,requiresStoredReceiptReplayAuthorization} from '../../modules/domain/operations/stored-receipt-replay.mjs';

const request={networkId:'515236727552475137',sourceProfile:HISTORICAL_CASH_PROFILE,branchId:'2',accounts:[],categories:[]};
const actor={id:'1',networkId:request.networkId,superuser:true,allowedActions:['WF-38'],branches:['2'],access:{allBranches:true}};

test('native WF-38 fallback checks current permission and administrator role before reading a historical receipt', async()=>{
  assert.equal(requiresStoredReceiptReplayAuthorization('WF-38',request),true);
  assert.equal(requiresStoredReceiptReplayAuthorization('WF-09',request),false);
  const touched=[];
  const tx={networkId:request.networkId,get:async()=>{touched.push(true);throw Error('Unexpected read');}};
  const result={ok:true,result:{count:1,records:[]}};
  await assert.rejects(()=>authorizeStoredReceiptReplay(tx,{...actor,allowedActions:[]},'WF-38',request,result),{code:'ROLE_FORBIDDEN'});
  await assert.rejects(()=>authorizeStoredReceiptReplay(tx,{...actor,superuser:false,roles:['owner']},'WF-38',request,result),{code:'HISTORICAL_CASH_ROLE_FORBIDDEN'});
  assert.deepEqual(touched,[]);
});
