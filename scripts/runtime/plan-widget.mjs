/** Read-only provisioning preflight. This script never creates accounts or grants. */
import {Database} from '../../modules/domain/store.mjs';
import {readRegistry} from '../../modules/domain/config.mjs';
import assert from 'node:assert/strict';
if(process.argv.slice(2).some(a=>a!=='--dry-run'))throw Error('Only --dry-run is supported. Provisioning requires separate approval.');
const registry=readRegistry(),networkId='8000000000000000039',branches=['8000000000000000041','8000000000000000042'],handle='epilaniya-widget-demo',workflow=registry.workflows['WF-04'];
assert.equal(registry.namespaceID,'513126353489821697');assert.equal(workflow.workflowID,'513126353932386305');
const db=new Database();try{const result=await db.transaction(async tx=>{
 const network=await tx.get('networks',networkId);assert.ok(network.name.startsWith('TEST'));
 const branchRecords=[];for(const id of branches){const b=await tx.get('branches',id);assert.equal(b.active,true);branchRecords.push({id,name:b.name});}
 const users=(await tx.query('SELECT id::text,handle FROM users WHERE handle=$1 AND deleted_at IS NULL',[handle])).rows;
 const roles=(await tx.query('SELECT id::text,handle FROM roles WHERE handle=$1 AND deleted_at IS NULL',[handle])).rows;
 const links=await tx.list('booking_links',{where:{slug:'epilaniya-demo'},limit:2});
 return {dryRun:true,changesApplied:false,scope:{namespaceID:registry.namespaceID,networkId,branches:branchRecords},planned:{userHandle:handle,roleHandle:handle,oauthHandle:handle,workflow:{resource:`corteza::automation:workflow/${workflow.workflowID}`,operation:'execute',mode:'public_booking'},rawReads:false,rawWrites:false,trace:false,otherWorkflows:false,slug:'epilaniya-demo',parentOrigins:['http://127.0.0.1:18087'],frameOrigin:'http://127.0.0.1:18086',testMode:true,legalReady:false},existing:{users,roles,links:links.map(l=>({id:l.recordID,revision:l.revision,active:l.active}))},blocked:'Account/role/OAuth creation and grants await explicit approval of docs/widget-provisioning-plan.md'};
 },{networkId});console.log(JSON.stringify(result,null,2));}finally{await db.close()}
