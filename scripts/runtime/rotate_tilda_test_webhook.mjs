/** Rotate a TEST-only Tilda webhook token without displaying it. */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {randomBytes,createHash} from 'node:crypto';
import {ROOT} from '../../modules/domain/config.mjs';

assert.equal(process.argv[2],'--apply-approved');
const target=path.join(ROOT,'.runtime/tilda-forms.json');
const current=JSON.parse(fs.readFileSync(target,'utf8'));
const state=JSON.parse(fs.readFileSync(path.join(ROOT,'.runtime/tilda-test-config-state.json'),'utf8'));
assert.equal(state.testMode,true);
assert.equal(current.networkId,state.networkId);
assert.deepEqual(Object.keys(current.forms),['form4203031601']);
assert.equal(fs.statSync(target).mode&0o777,0o600);
const backup=path.join(ROOT,'.runtime/backups/tilda-test-20260925/tilda-forms-before-rotation.json');
if(fs.existsSync(backup))throw Error('Rotation backup already exists');
fs.writeFileSync(backup,JSON.stringify(current,null,2)+'\n',{flag:'wx',mode:0o600});
const next={...current,token:randomBytes(32).toString('base64url')};
const temp=target+'.rotating';
fs.writeFileSync(temp,JSON.stringify(next,null,2)+'\n',{flag:'wx',mode:0o600});
fs.renameSync(temp,target);
fs.chmodSync(target,0o600);
console.log(JSON.stringify({rotated:true,tokenSha256:createHash('sha256').update(next.token).digest('hex')}));
