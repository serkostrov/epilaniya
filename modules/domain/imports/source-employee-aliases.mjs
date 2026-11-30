import {ROOT} from '../config.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {normalizedEmployeeName,employeeIdentitySnapshot} from './source-employee-identity.mjs';

const ID=/^[1-9]\d{0,18}$/;
const evidence=new Set(['phone','email','phone_missing_branch_assignment']);
const object=value=>value&&typeof value==='object'&&!Array.isArray(value);
const MAX_BYTES=4*1024*1024;

async function readCrosswalkFile({ROOT:root}){
 const file=await fs.open(path.join(root,'.runtime/widget-booking-20260928/staff-crosswalk.json'),fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
 try{
  const before=await file.stat({bigint:true});
  if(!before.isFile()||before.size<=0n||before.size>BigInt(MAX_BYTES))throw new Error('STAFF_FILE_INVALID');
  // Read at most the observed size plus one byte, even if another process grows it.
  const bytes=Buffer.alloc(Number(before.size)+1);let length=0;
  while(length<bytes.length){const read=await file.read(bytes,length,bytes.length-length,null);if(!read.bytesRead)break;length+=read.bytesRead;}
  const after=await file.stat({bigint:true});
  if(BigInt(length)!==before.size||after.size!==before.size||after.mtimeNs!==before.mtimeNs||after.ctimeNs!==before.ctimeNs)throw new Error('STAFF_FILE_CHANGED');
  const raw=bytes.subarray(0,length);
  return{document:JSON.parse(raw.toString('utf8')),sha256:createHash('sha256').update(raw).digest('hex')};
 }finally{await file.close();}
}

/** Only this Node helper touches the bounded O_NOFOLLOW private source file. */
export async function loadSourceStaffCrosswalk({root=ROOT,load=readCrosswalkFile}={}){
 let result;
 try{result=await load({ROOT:root});}catch(error){return{document:null,sha256:null,reason:error.code==='ENOENT'?'missing':'unreadable'};}
 const d=result?.document;
 if(!object(d)||d.format!=='epilaniya.widget.staff-crosswalk.v1'||d.readOnly!==true||
  !Array.isArray(d.rows)||d.rows.length>10000||!/^[a-f0-9]{64}$/.test(result.sha256??''))
  return{document:null,sha256:null,reason:'invalid_format'};
 if(!d.rows.every(row=>object(row)&&typeof row.sourceName==='string'&&row.sourceName.length<=240&&
  ID.test(row.crmBranchId??'')&&ID.test(row.sourceBranchId??'')&&ID.test(row.sourceStaffId??'')&&
  (row.crmEmployeeId===null||ID.test(row.crmEmployeeId??''))&&typeof row.identityEvidence==='string'))
  return{document:null,sha256:null,reason:'invalid_rows'};
 return{document:d,sha256:result.sha256,reason:'loaded'};
}

/** Invalid aliases remain blockers for their names; they never authorize a link. */
export function verifiedEmployeeAliases({crosswalk,branches,employees,assignments,externalIds}){
 const byBranch=new Map(branches.map(branch=>[branch.recordID,[]]));
 const rows=crosswalk.document?.rows??[];
 for(const row of rows){
  const branch=branches.find(branch=>branch.recordID===row.crmBranchId);
  if(!branch||!normalizedEmployeeName(row.sourceName))continue;
  const aliases=byBranch.get(branch.recordID);
  const duplicates=rows.filter(other=>other.crmBranchId===row.crmBranchId&&normalizedEmployeeName(other.sourceName)===normalizedEmployeeName(row.sourceName));
  const sourceDuplicates=rows.filter(other=>other.sourceBranchId===row.sourceBranchId&&other.sourceStaffId===row.sourceStaffId);
  const mappings=externalIds.filter(mapping=>mapping.source_system==='yclients'&&mapping.source_tenant===row.sourceBranchId&&
   mapping.entity_kind==='employees'&&mapping.external_id===row.sourceStaffId);
  const employee=employees.find(employee=>employee.recordID===row.crmEmployeeId);
  const valid=duplicates.length===1&&sourceDuplicates.length===1&&evidence.has(row.identityEvidence)&&
   branch.code===`YC-${row.sourceBranchId}`&&!!employee&&
   assignments.some(assignment=>assignment.branch_id===branch.recordID&&assignment.employee_id===employee.recordID)&&
   mappings.length===1&&mappings[0].target_module==='employees'&&mappings[0].target_record_id===employee.recordID;
  // An explicitly unmapped historical row is not a claim about a current identity.
  if(row.crmEmployeeId===null)continue;
  aliases.push({sourceName:row.sourceName,employeeId:row.crmEmployeeId,sourceTenant:row.sourceBranchId,
   sourceStaffId:row.sourceStaffId,valid,identityEvidence:row.identityEvidence});
 }
 return byBranch;
}

export async function loadSourceEmployeeIdentityContext(tx,{branches,employees,assignments,loadCrosswalk=loadSourceStaffCrosswalk}={}){
 employees??=await tx.list('employees',{limit:100000});
 assignments??=await tx.list('employee_branches',{limit:100000});
 branches??=await tx.list('branches',{limit:100000});
 const externalIds=await tx.list('external_ids',{where:{source_system:'yclients',entity_kind:'employees'},limit:100000});
 const crosswalk=await loadCrosswalk();
 const truncated=[employees,assignments,branches,externalIds].some(rows=>rows.length>=100000);
 const aliases=truncated?new Map():verifiedEmployeeAliases({crosswalk,branches,employees,assignments,externalIds});
 return{employees,assignments,branches,aliases,crosswalk,truncated,
  evidence:{crosswalk:{sha256:crosswalk.sha256,reason:crosswalk.reason},aliases:[...aliases],
   externalIds:externalIds.map(employeeIdentitySnapshot),branches:branches.map(employeeIdentitySnapshot)}};
}
