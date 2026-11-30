/** Reviewed Daria assignment and supplied PDF shifts; native command writes only. */
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {Database} from '../../modules/domain/store.mjs';
const [mode,pdfSep,pdfOct]=process.argv.slice(2);
if(!['--inspect','--apply'].includes(mode)||!pdfSep||!pdfOct)throw Error('Supply mode and both source PDFs');
const hash=p=>createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const pdfHashes=[hash(pdfSep),hash(pdfOct)];
if(JSON.stringify(pdfHashes)!==JSON.stringify(['2e8da9eee7cfae21c6049f38ae0c31a1dc61cdba5a344773d8412d807a78aaf7','36708bd27d15c809cb87014c532cf17239c0b88cc2f6370ce5c3048e35274c56']))throw Error('Source PDFs differ from the reviewed originals');
const networkId='515236727552475137',branchId='8000000000000001344',employeeId='8000000000000168782';
const dir='.runtime/visit-end-enrichment-20260929';
const source=[['09-30','10:00','15:00'],['10-01','16:00','20:15'],['10-04','18:00','20:00'],['10-08','16:00','20:00'],['10-11','09:00','20:00'],['10-18','09:00','20:00'],['10-19','16:00','20:00'],['10-21','16:00','20:00'],['10-25','09:00','20:00'],['10-26','16:00','20:00']];
const desired=source.map(([date,start,end])=>({date:'2026-'+date,startsAt:new Date('2026-'+date+'T'+start+':00+03:00').toISOString(),endsAt:new Date('2026-'+date+'T'+end+':00+03:00').toISOString()}));
const savedPath=dir+'/daria-plan.json';
const db=new Database();
const config=JSON.parse(fs.readFileSync('.runtime/environment.json'));const token=JSON.parse(fs.readFileSync('.runtime/admin-token.json')).access_token;
const base=`http://127.0.0.1:${config.domain_port}`;
const command=async(code,request)=>{
 const operationKey='daria-20260929:'+createHash('sha256').update(JSON.stringify({code,request})).digest('hex');
 const result=await fetch(base+'/v1/actions/'+code,{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({operationKey,request}),signal:AbortSignal.timeout(130000)});
 const response=await result.json();if(!response.ok)throw Error(code+' rejected: '+response.error?.code+' HTTP'+result.status);
 const log=dir+'/daria-receipts.jsonl';fs.appendFileSync(log,JSON.stringify({code,operationKey,request,response})+'\n',{mode:0o600});
};
try{
 const preflight=await db.transaction(async tx=>{
  await tx.query('SET TRANSACTION READ ONLY');
  const employee=await tx.get('employees',employeeId);if(employee.full_name!=='Насибулина Дарья Игоревна'||employee.status!=='active')throw Error('Employee changed');
  const assignments=await tx.list('employee_branches',{where:{employee_id:employeeId},limit:1000});
  const active=assignments.filter(a=>a.active);if(active.length!==1||active[0].branch_id!==branchId)throw Error('Assignment context changed');
  const shifts=await tx.list('work_intervals',{where:{employee_id:employeeId,branch_id:branchId},limit:1000});
  const missing=desired.filter(d=>{
   const sameDay=shifts.filter(s=>s.kind==='work'&&s.starts_at.slice(0,10)===d.startsAt.slice(0,10));
   if(sameDay.length===1&&sameDay[0].starts_at===d.startsAt&&sameDay[0].ends_at===d.endsAt)return false;
   if(sameDay.length)throw Error('Unexpected existing shift '+d.date);return true;
  });
  const a=active[0];
  const staffRequest=a.can_receive_visits===true&&a.online_available===false?null:{networkId,mode:'staff',employeeId,expectedRevision:employee.revision,branches:[{branchId,validFrom:a.valid_from,...(a.valid_to?{validTo:a.valid_to}:{}),canReceiveVisits:true,onlineAvailable:false}]};
  return{pdfHashes,staffRequest,missing,desired};
 },{networkId,isolation:'repeatable read'});
 const saved=fs.existsSync(savedPath)?JSON.parse(fs.readFileSync(savedPath)):null;
 if(saved&&JSON.stringify(saved.pdfHashes)!==JSON.stringify(pdfHashes))throw Error('Source PDFs changed');
 console.log(JSON.stringify({mode,staffChange:!!preflight.staffRequest,missingShifts:preflight.missing.map(s=>s.date)}));
 if(mode==='--apply'){
  if(!fs.existsSync('.runtime/backups/20260929T180412Z/database.dump'))throw Error('Backup required');
  if(!saved)fs.writeFileSync(savedPath,JSON.stringify(preflight),{mode:0o600});
  if(preflight.staffRequest){if(saved&&JSON.stringify(saved.staffRequest)!==JSON.stringify(preflight.staffRequest))throw Error('Staff request changed');await command('WF-29',preflight.staffRequest);}
  for(const shift of preflight.missing){await command('WF-04',{networkId,mode:'work_interval',branchId,employeeId,startsAt:shift.startsAt,endsAt:shift.endsAt,kind:'work',note:'График YCLIENTS 29.09.2026; PDF '+pdfHashes[shift.date==='2026-09-30'?0:1]});console.log(JSON.stringify({created:shift.date}));}
 }
}finally{await db.close();}
