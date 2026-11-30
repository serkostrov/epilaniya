import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './payroll-crm-fixture.mjs';
import {createPayrollSettingsImporter} from '../../modules/domain/payroll/payroll-source-settings.mjs';
import {validateYclientsPayrollRule} from '../../modules/domain/payroll/payroll-yclients-calculator.mjs';

test('settings apply forwards trusted context and writes nothing when backup proof fails',async()=>{
 const f=await fixture(), before=structuredClone(f.data), hash=f.request.checksums['90'];
 let checks=0;
 const importer=createPayrollSettingsImporter({validateRule:validateYclientsPayrollRule,
  async verifyPacket(){return {files:[{id:'90',sha256:hash}]};},
  async verifyBackup(reference,context){checks++;assert.equal(context.tx,f.tx);assert.equal(context.actorId,f.actor.id);assert.equal(context.networkId,'1');assert.equal(context.operationKey,'synthetic:apply');assert.deepEqual(context.attachmentHashes,[hash]);throw Error('proof rejected');},
  requireRecord(){},requireBranch(){}});
 const preview=await importer(f.tx,f.actor,f.request,{key:'synthetic:preview'});
 await assert.rejects(importer(f.tx,f.actor,{...f.request,mode:'apply',confirm:true,previewHash:preview.previewHash},{key:'synthetic:apply'}),/proof rejected/);
 assert.equal(checks,1);assert.deepEqual(f.data,before);
});
