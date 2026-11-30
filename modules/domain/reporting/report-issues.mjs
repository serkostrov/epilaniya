import {readRecord} from '../read-query.mjs';
import {requireThat} from '../errors.mjs';

export async function readReportIssues(tx,actor,runId,params){
 const seen=new Set();for(const key of params.keys()){requireThat(!seen.has(key)&&['networkId','cursor','limit'].includes(key),'INVALID_REPORT_QUERY','Неизвестный или повторный параметр');seen.add(key);}
 const limit=Number(params.get('limit')??50);requireThat(Number.isInteger(limit)&&limit>=1&&limit<=500,'INVALID_PAGINATION','Размер страницы: 1–500');
 let cursor=null;
 if(params.has('cursor')){const encoded=params.get('cursor');requireThat(encoded.length<=1024&&/^[A-Za-z0-9_-]+$/.test(encoded),'INVALID_CURSOR','Некорректная страница отчёта');try{cursor=JSON.parse(Buffer.from(encoded,'base64url').toString('utf8'));}catch{requireThat(false,'INVALID_CURSOR','Некорректная страница отчёта');}requireThat(cursor&&(Number.isSafeInteger(cursor.legacyOffset)&&cursor.legacyOffset>=0||typeof cursor.kind==='string'&&/^reconciliation\/[A-Z_]+\/[a-z_]+$/.test(cursor.kind)&&typeof cursor.id==='string'&&/^\d{1,20}$/.test(cursor.id)&&BigInt(cursor.id)<=9223372036854775807n),'INVALID_CURSOR','Некорректная страница отчёта');}
 const run=await readRecord(tx,actor,'calculation_runs',runId);
 const financialCoverage=(run.kind==='accounting'||run.kind==='policy_preview'&&run.scope_json?.family==='accounting')&&Number.isSafeInteger(run.result_summary_json?.coverageCount)&&run.result_summary_json.coverageCount>=0;
 requireThat(run.scope_json?.purpose==='reconciliation'||financialCoverage,'INVALID_REPORT_RUN','Этот расчёт не содержит диагностику сверки или финансового покрытия',404);
 // Older runs keep their full issue list in the native record. The same API
 // remains readable after upgrading; new runs use the indexed details table.
 if(run.result_summary_json?.issue_storage!=='epilaniya_report_trace'){
  const all=(financialCoverage?run.result_summary_json?.coverageIssues:run.result_summary_json?.issues)??[];requireThat(!cursor||Number.isSafeInteger(cursor.legacyOffset),'INVALID_CURSOR','Обновите старый отчёт');const offset=cursor?.legacyOffset??0;return{records:all.slice(offset,offset+limit),nextCursor:offset+limit<all.length?Buffer.from(JSON.stringify({legacyOffset:offset+limit})).toString('base64url'):null,total:all.length};
 }
 requireThat(!cursor||cursor.kind,'INVALID_CURSOR','Обновите страницу отчёта');
 const args=[actor.networkId,runId],where=["network_id=$1::bigint","run_id=$2::bigint","policy_id=0"];
 if(cursor){args.push(cursor.kind,cursor.id);where.push('(source_entity,source_record_id)>($3::text,$4::bigint)');}
 args.push(limit+1);
 const result=(await tx.query(`SELECT r.source_entity,r.source_record_id::text,r.payload FROM epilaniya_report_trace r WHERE ${where.join(' AND ')} ORDER BY r.source_entity,r.source_record_id LIMIT $${args.length}::integer`,args)).rows;
 const page=result.slice(0,limit),last=page.at(-1);
 return{records:page.map(row=>row.payload),nextCursor:result.length>limit&&last?Buffer.from(JSON.stringify({kind:last.source_entity,id:last.source_record_id})).toString('base64url'):null,total:Number(financialCoverage?run.result_summary_json.coverageCount:run.result_summary_json.issueCount)};
}
