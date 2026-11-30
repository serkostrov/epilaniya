import test from 'node:test';
import assert from 'node:assert/strict';
import {requiresStoredReceiptReplayAuthorization,authorizeStoredReceiptReplay} from '../../modules/domain/operations/stored-receipt-replay.mjs';
test('gift receipt fallbacks resolve current native permissions for every command mode',()=>{
 for(const [code,mode] of [['WF-02','public_gift_wheel'],['WF-03','gift_wheel_status'],['WF-24','gift_wheel_settings']])assert.equal(requiresStoredReceiptReplayAuthorization(code,{mode}),true);
});
test('revoked settings or gift-status rights cannot recover a saved result',async()=>{
 const actor={id:'1',networkId:'1',roles:[],superuser:true,allowedActions:[]};
 for(const [code,mode] of [['WF-03','gift_wheel_status'],['WF-24','gift_wheel_settings']])await assert.rejects(authorizeStoredReceiptReplay({},actor,code,{mode,networkId:'1'},{ok:true}),{code:'ROLE_FORBIDDEN'});
});
