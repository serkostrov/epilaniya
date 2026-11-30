import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {ROOT} from '../../modules/domain/config.mjs';
import {readPackageEvidenceFiles} from '../../modules/domain/payroll/payroll-source-paid-files.mjs';
import {fixture} from './payroll-source-package-fixture.mjs';
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
test('private package attachments bind original bytes and all observation artifacts',async()=>{
 const base=path.join(ROOT,'.runtime/storage/compose');fs.mkdirSync(base,{recursive:true});const dir=fs.mkdtempSync(path.join(base,'synthetic-payroll-'));
 try{
  const p=fixture(),card=Buffer.from('synthetic card'),ledger=Buffer.from('synthetic ledger'),recalcLedger=Buffer.from('synthetic recalculation ledger'),journal=Buffer.from('synthetic cash journal');
  p.observation.package.card.sha256=p.observation.reversalObservation.productCardScope.sha256=sha(card);p.observation.use.ledger.sha256=sha(ledger);p.observation.costRecalculation.ledger.sha256=sha(recalcLedger);p.observation.reversalObservation.cashJournalScope.sha256=sha(journal);
  const contents=[p.serviceRecord,p.purchaseRecord,p.purchaseOperation,p.observation].map(x=>Buffer.from(JSON.stringify(x))).concat([card,ledger,recalcLedger,journal]);
  const ids=contents.map((_,i)=>String(i+1)),checksums={},files={};for(const [i,bytes] of contents.entries()){const file=path.join(dir,ids[i]);fs.writeFileSync(file,bytes);checksums[ids[i]]=sha(bytes);files[ids[i]]={kind:'record',rel_owner:'10',meta:{privateImport:true},url:file};}
  const refs={recordFileId:'1',purchaseRecordFileId:'2',purchaseOperationFileId:'3',observationFileId:'4',cardFileId:'5',ledgerFileId:'6',recalculationLedgerFileId:'7',cashJournalFileId:'8'};
  const tx={registry:{namespaceID:'10'},async query(sql,args){return {rows:files[args[0]]?[files[args[0]]]:[]};}},actor={id:'10'},request={sourceFileIds:ids,checksums};
  const result=await readPackageEvidenceFiles(tx,actor,request,refs);assert.equal(result.serviceRecord.data.id,10);assert.equal(result.observation.use.id,95);
  const swapped={...refs,ledgerFileId:'7',recalculationLedgerFileId:'6'};await assert.rejects(readPackageEvidenceFiles(tx,actor,request,swapped),{code:'PAYROLL_PACKAGE_ATTACHMENT_MISMATCH'});
  const wrong={...refs,recalculationLedgerFileId:'8',cashJournalFileId:'7'};await assert.rejects(readPackageEvidenceFiles(tx,actor,request,wrong),{code:'PAYROLL_PACKAGE_ATTACHMENT_MISMATCH'});
  fs.writeFileSync(files['5'].url,'tampered');await assert.rejects(readPackageEvidenceFiles(tx,actor,request,refs),{code:'IMPORT_CHECKSUM_MISMATCH'});fs.writeFileSync(files['5'].url,card);
  files['6'].meta.privateImport=false;await assert.rejects(readPackageEvidenceFiles(tx,actor,request,refs),{code:'PAYROLL_EVIDENCE_PRIVACY_REQUIRED'});
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
