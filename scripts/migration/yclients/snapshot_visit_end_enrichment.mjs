/** Private, read-only snapshot for the reviewed source duration reconciliation. */
import fs from 'node:fs';
import path from 'node:path';
import {Database,identifier} from '../../../modules/domain/store.mjs';

const networkId='515236727552475137';
const output=process.argv[2];
if(!output||!path.isAbsolute(output))throw new Error('Supply an absolute private output directory');
fs.mkdirSync(output,{recursive:true,mode:0o700});
const db=new Database();
try{
 const snapshot=await db.transaction(async tx=>{
  await tx.query('SET TRANSACTION READ ONLY');
  const result={format:'epilaniya.visit-end.snapshot.v1',networkId,capturedAt:new Date().toISOString(),records:{}};
  for(const handle of ['networks','branches','employees','employee_branches','employee_services','lifecycle_states','booking_policies','external_ids','work_intervals']){
   result.records[handle]=handle==='networks'?[await tx.get(handle,networkId)]:await tx.list(handle,{limit:100000});
  }
  for(const handle of ['legacy_visits','visits','visit_items']){
   const m=tx.module(handle);
   const condition=handle==='legacy_visits'?`AND "values"->'starts_at_local'->>0 >= '2026-09-29'`:handle==='visits'?`AND ("values"->'starts_at'->>0)::timestamptz >= '2026-09-28T21:00:00Z'::timestamptz`:'';
   const rows=await tx.query(`SELECT * FROM ${identifier(m.table)} WHERE rel_module=$1 AND rel_namespace=$2 AND deleted_at IS NULL AND "values"->'network_id'->>0=$3 ${condition}`,[m.moduleID,tx.registry.namespaceID,networkId]);
   const {decode}=await import('../../../modules/domain/store.mjs');
   result.records[handle]=rows.rows.map(row=>decode(handle,row));
  }
  const contacts=tx.module('client_contacts'),clients=tx.module('clients');
  const phoneRows=await tx.query(`SELECT c."values"->'client_id'->>0 AS client_id,c."values"->'normalized_value'->>0 AS phone
   FROM ${identifier(contacts.table)} c JOIN ${identifier(clients.table)} p ON p.id::text=c."values"->'client_id'->>0
   AND p.rel_module=$4 AND p.rel_namespace=$2 AND p.deleted_at IS NULL AND p."values"->'network_id'->>0=$3
   AND p."values"->'active'->>0 IN ('true','1') AND NULLIF(p."values"->'merged_into_id'->>0,'') IS NULL
   WHERE c.rel_module=$1 AND c.rel_namespace=$2 AND c.deleted_at IS NULL AND c."values"->'network_id'->>0=$3
   AND c."values"->'kind'->>0='phone' AND c."values"->'active'->>0 IN ('true','1')`,[contacts.moduleID,tx.registry.namespaceID,networkId,clients.moduleID]);
  result.clientPhones=phoneRows.rows;
  const money=tx.module('money_movements');
  result.moneySummary=(await tx.query(`SELECT count(*)::int AS total,count(*) FILTER (WHERE NULLIF("values"->'client_id'->>0,'') IS NOT NULL)::int AS with_client FROM ${identifier(money.table)} WHERE rel_module=$1 AND rel_namespace=$2 AND deleted_at IS NULL AND "values"->'network_id'->>0=$3`,[money.moduleID,tx.registry.namespaceID,networkId])).rows[0];
  return result;
 },{networkId,isolation:'repeatable read'});
 fs.writeFileSync(path.join(output,'snapshot.json'),JSON.stringify(snapshot),{mode:0o600});
 fs.writeFileSync(path.join(output,'client-phones.jsonl'),snapshot.clientPhones.map(row=>JSON.stringify(row)).join('\n')+'\n',{mode:0o600});
 console.log(JSON.stringify({networkId,capturedAt:snapshot.capturedAt,counts:Object.fromEntries(Object.entries(snapshot.records).map(([k,v])=>[k,v.length])),clientPhoneRows:snapshot.clientPhones.length,moneySummary:snapshot.moneySummary}));
}finally{await db.close();}
