/** Read-only native package/client/catalog snapshot; output contains private data. */
import fs from 'node:fs';
import path from 'node:path';
import {Database,identifier,decode} from '../../../modules/domain/store.mjs';
const networkId='515236727552475137';
const output=process.argv[2];
if(!output||!path.isAbsolute(output))throw new Error('Supply absolute private output directory');
fs.mkdirSync(output,{recursive:true,mode:0o700});
const db=new Database();
try{
 const snapshot=await db.transaction(async tx=>{
  await tx.query('SET TRANSACTION READ ONLY');
  const result={format:'epilaniya.package-native-snapshot.v1',networkId,capturedAt:new Date().toISOString(),records:{}};
  for(const handle of ['branches','clients','client_contacts','services','service_offers','employees','employee_branches','employee_services','product_templates','product_template_items','client_products','client_product_units','product_movements','external_ids','import_runs']){
   const m=tx.module(handle);
   const condition=handle==='external_ids'?`AND "values"->'entity_kind'->>0 IN ('clients','services','product_templates','client_products','packages','abonements')`:'';
   const rows=await tx.query(`SELECT * FROM ${identifier(m.table)} WHERE rel_module=$1 AND rel_namespace=$2 AND deleted_at IS NULL AND "values"->'network_id'->>0=$3 ${condition} ORDER BY id`,[m.moduleID,tx.registry.namespaceID,networkId]);
   result.records[handle]=rows.rows.map(row=>decode(handle,row));
  }
  return result;
 },{networkId,isolation:'repeatable read'});
 fs.writeFileSync(path.join(output,'snapshot.json'),JSON.stringify(snapshot),{mode:0o600});
 console.log(JSON.stringify({capturedAt:snapshot.capturedAt,counts:Object.fromEntries(Object.entries(snapshot.records).map(([k,v])=>[k,v.length]))}));
}finally{await db.close();}
