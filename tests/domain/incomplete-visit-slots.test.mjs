import test from 'node:test';
import assert from 'node:assert/strict';
import {incompleteVisitBlocks} from '../../modules/domain/visits/incomplete-visit-slots.mjs';
const visit={recordID:'1',branch_id:'10',employee_id:'20',starts_at:'2026-10-01T20:45:00.000Z',ends_at:null};
const state={occupies_slot:true};
const request={branchId:'10',employeeId:'20',from:'2026-10-01T08:00:00.000Z',to:'2026-10-01T09:00:00.000Z',timeZone:'Europe/Moscow'};
test('unknown end blocks its employee on the same local day without inventing a reservation',()=>{
 assert.equal(incompleteVisitBlocks(visit,state,request),true);
 assert.equal(incompleteVisitBlocks(visit,state,{...request,branchId:'11'}),true);
 assert.equal(incompleteVisitBlocks(visit,state,{...request,employeeId:'21'}),false);
 assert.equal(incompleteVisitBlocks(visit,state,{...request,from:'2026-10-01T21:00:00.000Z',to:'2026-10-01T22:00:00.000Z'}),false);
});
test('unknown employee leaves other masters available; complete interval uses normal slot locks',()=>{
 assert.equal(incompleteVisitBlocks({...visit,employee_id:null},state,{...request,employeeId:'21'}),false);
 assert.equal(incompleteVisitBlocks({...visit,employee_id:null},state,{...request,branchId:'11'}),false);
 assert.equal(incompleteVisitBlocks({...visit,ends_at:'2026-10-01T21:00:00.000Z'},state,request),false);
 assert.equal(incompleteVisitBlocks(visit,{occupies_slot:false},request),false);
 assert.equal(incompleteVisitBlocks(visit,state,{...request,excludeVisitId:'1'}),false);
});
test('shared resource and midnight-spanning request retain protection',()=>{
 assert.equal(incompleteVisitBlocks({...visit,employee_id:'22',resource_id:'30'},state,{...request,resourceIds:['30']}),true);
 assert.equal(incompleteVisitBlocks({...visit,starts_at:'2026-10-02T01:00:00.000Z'},state,{...request,to:'2026-10-02T06:00:00.000Z'}),true);
});
test('known interval without employee leaves masters available across midnight',()=>{
 const input={...visit,employee_id:null,starts_at:'2026-10-01T20:30:00.000Z',ends_at:'2026-10-01T22:00:00.000Z'};
 assert.equal(incompleteVisitBlocks(input,state,{...request,from:'2026-10-01T21:15:00.000Z',to:'2026-10-01T21:45:00.000Z'}),false);
 assert.equal(incompleteVisitBlocks(input,state,{...request,from:'2026-10-01T22:00:00.000Z',to:'2026-10-01T22:30:00.000Z'}),false);
});
