import {test} from 'node:test';
import assert from 'node:assert/strict';
import {payrollBackupBindingHash as hash} from '../../modules/domain/payroll/payroll-backup-binding.mjs';

const a='a'.repeat(64), b='b'.repeat(64);
const request=()=>({networkId:'123',mode:'preview',profile:'yclients-payroll-settings-v1',mappingVersion:'yclients-payroll-settings-v1',sourceSystem:'yclients',packet:{z:2,a:1}});
test('binding survives only the documented preview and attachment transition',()=>{
 const preview=request(), initial=hash(preview,[a,b]);
 const apply={...preview,mode:'apply',confirm:true,previewHash:a,backupReference:'mac-receipt:opaque',sourceFileIds:['10','11'],checksums:{10:b,11:a}};
 assert.equal(hash(apply,[b,a]),initial);
 assert.notEqual(hash({...apply,packet:{z:3,a:1}},[a,b]),initial);
 assert.throws(()=>hash(apply,[a,a]));
 assert.throws(()=>hash({...apply,unknown:true},[a,b]));
 assert.throws(()=>hash({...apply,profile:'yclients-payroll-catalog-v1',mappingVersion:'yclients-payroll-catalog-v1'},[a,b]));
 assert.throws(()=>hash({...apply,checksums:{...apply.checksums,12:a}},[a,b]));
 assert.throws(()=>hash({...preview,confirm:true},[a,b]));
});
test('all supported profiles use the same canonical binding',()=>{
 for (const profile of ['yclients-payroll-employee-aliases-v1','yclients-payroll-settings-v1','yclients-payroll-facts-v1']) {
  const r={...request(),profile,mappingVersion:profile};
  assert.equal(hash(r,[a]),hash({...r,packet:{a:1,z:2}},[a]));
  assert.throws(()=>hash({...r,mappingVersion:'yclients-payroll-catalog-v1'},[a]));
 }
});
