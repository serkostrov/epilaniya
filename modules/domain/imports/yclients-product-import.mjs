import {requireThat} from '../errors.mjs';
import {requireBranch} from '../access/auth.mjs';
import {identifier} from '../store.mjs';

const confirmedYclientsRetailTenants=new Set(['641454','705004','710247','1039752']);

/** Hold the source-to-CRM branch proof through the whole WF-27 packet commit. */
export async function verifyYclientsRetailBranch(tx,actor,r){
 const retail=r.records.filter(row=>row?.module==='retail_items');
 if(r.sourceSystem!=='yclients'||!retail.length)return;
 requireThat(confirmedYclientsRetailTenants.has(r.sourceTenant),
  'PRODUCT_SOURCE_TENANT_INVALID','Филиал источника YCLIENTS не подтверждён',422);
 // SHARE conflicts with native INSERT/UPDATE/DELETE. Physical table names are
 // sorted to match other migration proofs and avoid changing lock order.
 const tables=[...new Set(['networks','branches','external_ids']
  .map(handle=>tx.module(handle).table))].sort();
 await tx.query(`LOCK TABLE ${tables.map(identifier).join(', ')} IN SHARE MODE`);
 const branchId=retail[0].data?.branch_ids?.[0];
 requireThat(/^\d+$/.test(String(branchId??''))&&retail.every(row=>
  Array.isArray(row.data?.branch_ids)&&row.data.branch_ids.length===1&&
  row.data.branch_ids[0]===branchId),
 'PRODUCT_BRANCH_INVALID','Товары должны относиться к одному подтверждённому филиалу',409);
 requireBranch(actor,branchId);
 const network=await tx.get('networks',tx.networkId,{optional:true,scope:false});
 const branch=await tx.get('branches',branchId,{optional:true,scope:false});
 requireThat(network?.code==='EPILANIYA_MIGRATION_20260925'&&network.active===true&&
  branch?.network_id===tx.networkId&&branch.code===`YC-${r.sourceTenant}`&&branch.active===true,
 'PRODUCT_BRANCH_IDENTITY_DRIFT','Филиал или сеть изменились после проверки',409);
 const branches=await tx.list('branches',{where:{code:`YC-${r.sourceTenant}`},limit:2});
 const mappings=await tx.list('external_ids',{where:{source_system:'yclients',
  entity_kind:'branches',external_id:r.sourceTenant},limit:2});
 requireThat(branches.length===1&&branches[0].recordID===branchId&&
  mappings.length===1&&mappings[0].target_module==='branches'&&
  mappings[0].target_record_id===branchId,
 'PRODUCT_BRANCH_IDENTITY_DRIFT','Сопоставление филиала изменилось после проверки',409);
}
