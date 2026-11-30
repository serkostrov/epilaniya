import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {ROOT} from '../config.mjs';
import {requireThat} from '../errors.mjs';
import {validateWebhookReceipt} from '../imports/yclients-webhook-visits.mjs';

async function readFiles(tx,actor,request,ids,{webhooks,jsonCount}) {
  requireThat(ids.every(id=>typeof id==='string' && /^\d+$/.test(id) && request.sourceFileIds.includes(id) && /^[a-f0-9]{64}$/.test(request.checksums?.[id]??'')) && new Set(ids).size===ids.length,
    'PAYROLL_PAID_EVIDENCE_FILES_REQUIRED','Нужны отдельные приложенные источники доказательства оплаты',422);
  const root=fs.realpathSync(path.join(ROOT,'.runtime/storage/compose'))+path.sep;
  const output=[];
  for(const id of ids) {
    const result=await tx.query('SELECT * FROM compose_attachment WHERE id=$1 AND rel_namespace=$2 AND deleted_at IS NULL FOR SHARE',[id,String(tx.registry.namespaceID)]);
    const attachment=result.rows[0];
    requireThat(attachment?.kind==='record' && (actor.superuser || String(attachment.rel_owner)===actor.id),'IMPORT_FILE_FORBIDDEN','Исходный файл недоступен',403);
    let meta=attachment.meta;if(typeof meta==='string'){try{meta=JSON.parse(meta);}catch{meta=null;}}
    requireThat(meta && typeof meta==='object' && !Array.isArray(meta) && meta.privateImport===true,'PAYROLL_EVIDENCE_PRIVACY_REQUIRED','Исходные файлы зарплаты должны быть закрыты',422);
    let file,bytes;
    try {file=fs.realpathSync(attachment.url);const stat=fs.statSync(file);requireThat(file.startsWith(root)&&stat.isFile()&&stat.size>0&&stat.size<=(output.length<jsonCount?1024*1024:32*1024*1024),'IMPORT_FILE_FORBIDDEN','Недопустимый файл импорта',403);bytes=fs.readFileSync(file);}
    catch(error){if(error?.code==='IMPORT_FILE_FORBIDDEN')throw error;requireThat(false,'IMPORT_FILE_NOT_FOUND','Исходный файл недоступен',422);}
    requireThat(createHash('sha256').update(bytes).digest('hex')===request.checksums[id],'IMPORT_CHECKSUM_MISMATCH','Контрольная сумма исходного файла не совпала',409);
    if(output.length>=jsonCount){output.push(null);continue;}
    let parsed;try{parsed=JSON.parse(bytes.toString('utf8'));}catch{requireThat(false,'PAYROLL_PAID_EVIDENCE_JSON_INVALID','Исходный файл должен содержать JSON',422);}
    output.push(output.length<webhooks && parsed?.version===1 ? validateWebhookReceipt(parsed).payload : parsed);
  }
  return output;
}
export async function readPaidEvidenceFiles(tx,actor,request,refs) {
 const output=await readFiles(tx,actor,request,[refs?.recordFileId,refs?.operationFileId,refs?.historyFileId],{webhooks:2,jsonCount:3});
 return {record:output[0],operation:output[1],history:output[2]};
}
export async function readMultiPaidEvidenceFiles(tx,actor,request,refs) {
 requireThat(Array.isArray(refs?.operationFileIds)&&refs.operationFileIds.length>=2&&refs.operationFileIds.length<=100,'PAYROLL_PAID_EVIDENCE_FILES_REQUIRED','Нужны файлы всех операций',422);
 const ids=[refs.recordFileId,...refs.operationFileIds,refs.historyFileId];
 const output=await readFiles(tx,actor,request,ids,{webhooks:1+refs.operationFileIds.length,jsonCount:ids.length});
 return {record:output[0],operations:output.slice(1,-1),history:output.at(-1)};
}
export async function readPackageEvidenceFiles(tx,actor,request,refs) {
 const ids=[refs?.recordFileId,refs?.purchaseRecordFileId,refs?.purchaseOperationFileId,refs?.observationFileId,refs?.cardFileId,refs?.ledgerFileId,refs?.recalculationLedgerFileId,refs?.cashJournalFileId];
 const output=await readFiles(tx,actor,request,ids,{webhooks:3,jsonCount:4});
 const observation=output[3];
 requireThat(observation?.package?.card?.sha256===request.checksums[refs.cardFileId] && observation?.use?.ledger?.sha256===request.checksums[refs.ledgerFileId] && observation?.costRecalculation?.ledger?.sha256===request.checksums[refs.recalculationLedgerFileId] && observation?.reversalObservation?.productCardScope?.sha256===request.checksums[refs.cardFileId] && observation?.reversalObservation?.cashJournalScope?.sha256===request.checksums[refs.cashJournalFileId], 'PAYROLL_PACKAGE_ATTACHMENT_MISMATCH','Карточка или журнал не совпадают с подтверждением',409);
 return {serviceRecord:output[0],purchaseRecord:output[1],purchaseOperation:output[2],observation};
}

export async function readApiPaidEvidenceFiles(tx,actor,request,refs) {
 const [source]=await readFiles(tx,actor,request,[refs?.apiFileId],{webhooks:0,jsonCount:1});
 return {source};
}
