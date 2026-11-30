import test from 'node:test';
import assert from 'node:assert/strict';
import {payroll} from '../../modules/domain/reporting/reporting.mjs';

const actor={id:'10',networkId:'1',roles:['owner'],branches:['2'],superuser:true};
const request={mode:'record_attendance',employeeId:'7',branchId:'2',workDate:'2026-11-11',hours:'8',shifts:'1',source:{kind:'manual'},approve:false};
const row={recordID:'20',network_id:'1',revision:3,employee_id:'7',branch_id:'2',work_date:request.workDate,hours:'7',shifts:'1'};
function transaction(existing=[]) {
  const writes=[];
  return {
    networkId:'1',operationId:'30',writes,
    lock:async()=>{},
    get:async()=>({recordID:'7',network_id:'1',branch_id:'2'}),
    list:async(handle)=>handle==='attendance_records'?existing:[],
    create:async(handle,values)=>{writes.push({handle,values});return{recordID:'21',revision:1,...values};},
    update:async(handle,id,values,options)=>{writes.push({handle,id,values,options});return{...row,...values,revision:4};},
  };
}

test('creating a new tabulation cannot overwrite an existing day',async()=>{
  const tx=transaction([row]);
  await assert.rejects(payroll(tx,actor,{...request,createOnly:true}),error=>error.code==='ATTENDANCE_ALREADY_EXISTS');
  assert.equal(tx.writes.length,0);
});

test('a new day can be saved as explicitly unapproved manual tabulation',async()=>{
  const tx=transaction();
  const result=await payroll(tx,actor,{...request,createOnly:true});
  assert.equal(tx.writes.length,1);
  assert.equal(result.attendance.hours,'8.0000');
  assert.equal(result.attendance.approved_by,null);
  assert.deepEqual(result.attendance.source_json,{kind:'manual'});
});

test('editing the selected day passes its revision to the transaction',async()=>{
  const tx=transaction([row]);
  await payroll(tx,actor,{...request,expectedRevision:3});
  assert.equal(tx.writes[0].id,row.recordID);
  assert.equal(tx.writes[0].options.expectedRevision,3);
});

test('an existing day cannot be overwritten through an unversioned command',async()=>{
 const tx=transaction([row]);
 await assert.rejects(payroll(tx,actor,request),{code:'ATTENDANCE_REVISION_REQUIRED'});
 assert.equal(tx.writes.length,0);
});

test('a versioned edit cannot recreate an attendance row that disappeared',async()=>{
 const tx=transaction();
 await assert.rejects(payroll(tx,actor,{...request,expectedRevision:3}),{code:'REVISION_CONFLICT'});
 assert.equal(tx.writes.length,0);
});
