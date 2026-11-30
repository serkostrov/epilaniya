import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {workerPaths,readWorkerCredentials} from '../../scripts/worker-paths.mjs';

test('default TEST files and paired production override stay separate',()=>{
  const root='/srv/epilaniya';
  assert.deepEqual(workerPaths(root,{}),{identityFile:root+'/.runtime/worker-identity.json',tokenFile:root+'/.runtime/worker-token.json'});
  assert.deepEqual(workerPaths(root,{EPILANIYA_WORKER_IDENTITY_FILE:'.runtime/production-worker-identity.json',EPILANIYA_WORKER_TOKEN_FILE:root+'/.runtime/production-worker-token.json'}),{identityFile:root+'/.runtime/production-worker-identity.json',tokenFile:root+'/.runtime/production-worker-token.json'});
  for(const env of [{EPILANIYA_WORKER_TOKEN_FILE:'.runtime/test.json'},{EPILANIYA_WORKER_IDENTITY_FILE:'.runtime/test.json'}])assert.throws(()=>workerPaths(root,env),/PAIR_REQUIRED/);
  for(const file of ['/tmp/token.json','.runtime/../token.json','.runtime/token.txt'])assert.throws(()=>workerPaths(root,{EPILANIYA_WORKER_IDENTITY_FILE:'.runtime/i.json',EPILANIYA_WORKER_TOKEN_FILE:file}),/OUTSIDE_RUNTIME/);
  assert.throws(()=>workerPaths(root,{EPILANIYA_WORKER_IDENTITY_FILE:'.runtime/i.json',EPILANIYA_WORKER_TOKEN_FILE:'.runtime/i.json'}),/MUST_DIFFER/);
});

test('worker refuses mixed identity/token before processing a queue',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'epilaniya-worker-'));
  try{
    fs.mkdirSync(path.join(root,'.runtime'));const paths=workerPaths(root,{});
    const identity={userId:'9',networkId:'10',testOnly:true};
    const saved=uid=>({user:'machine@example.invalid',issued_at:10,access_token:'header.'+Buffer.from(JSON.stringify({sub:uid})).toString('base64url')+'.private'});
    fs.writeFileSync(paths.identityFile,JSON.stringify(identity),{mode:0o600});fs.writeFileSync(paths.tokenFile,JSON.stringify(saved('9')),{mode:0o600});
    assert.deepEqual(readWorkerCredentials(paths).identity,identity);
    fs.writeFileSync(paths.tokenFile,JSON.stringify(saved('8')));assert.throws(()=>readWorkerCredentials(paths),/IDENTITY_MISMATCH/);
    fs.writeFileSync(paths.tokenFile,JSON.stringify({access_token:'bad-private-secret'}));assert.throws(()=>readWorkerCredentials(paths),error=>!error.message.includes('bad-private-secret')&&error.message==='WORKER_TOKEN_INVALID');
    fs.writeFileSync(paths.tokenFile,JSON.stringify(saved('9')));fs.chmodSync(paths.tokenFile,0o644);assert.throws(()=>readWorkerCredentials(paths),/PRIVATE_FILE_REQUIRED/);
    fs.chmodSync(paths.tokenFile,0o600);fs.unlinkSync(paths.identityFile);fs.symlinkSync(paths.tokenFile,paths.identityFile);assert.throws(()=>readWorkerCredentials(paths),/PRIVATE_FILE_REQUIRED/);
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});
