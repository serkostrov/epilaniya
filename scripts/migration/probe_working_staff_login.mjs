#!/usr/bin/env node
/**
 * Read-only live proof for one ordinary employee in each working CRM role.
 *
 * Run from the project checkout with
 *   node scripts/migration/probe_working_staff_login.mjs
 * or add --source-calendar to verify a future YCLIENTS source visit under
 * an administrator and a master through GET plus calendar readback.
 * only after the access/date rollout has been audited. Exit 0 means all
 * checks passed; exit 1 means a failed check. Each browser context is
 * ephemeral and headless. A missing branch is always a failure.
 *
 * Secrets are selected on the CRM host and returned over SSH only to this
 * process; no password, email, token, browser state, screenshot, or API body is
 * written or logged. The only permitted browser POST is Corteza's login form.
 * This deliberately does not test write-route denial by submitting a command.
 */
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync,statSync} from 'node:fs';
import {createRequire} from 'node:module';

const root=new URL('../../',import.meta.url);
assert.ok(process.argv.slice(2).every(arg=>arg==='--source-calendar'),'UNKNOWN_ARGUMENT');
const sourceCalendarMode=process.argv.includes('--source-calendar');
const planPath=new URL('.runtime/working-launch-20260927/staff-plan.json',root);
const planRaw=readFileSync(planPath);
assert.equal(statSync(planPath).mode & 0o077,0,'LOCAL_PLAN_NOT_PRIVATE');
let plan;
try{plan=JSON.parse(planRaw.toString('utf8'));}
catch{throw Error('LOCAL_PLAN_INVALID');}
const networkId='515236727552475137';
assert.equal(String(plan.networkId),networkId,'PLAN_NETWORK_CHANGED');
assert.equal(plan.rows.length,24,'PLAN_ROW_COUNT_CHANGED');
const roleSpecs=[
  {role:'master',position:'Мастер',handle:'epilaniya-master',branchCount:1},
  {role:'administrator',position:'Администратор',handle:'epilaniya-administrator',branchCount:1},
  {role:'manager',position:'РОП',handle:'epilaniya-manager',branchCount:4},
  {role:'call-center',position:'Менеджер',handle:'epilaniya-call-center',branchCount:4},
];
const branchIds=[...new Set(plan.rows.map(row=>String(row.crmBranchId??'')).filter(Boolean))];
assert.equal(branchIds.length,4,'PLAN_BRANCH_COUNT_CHANGED');
const selected=roleSpecs.map(spec=>{
  const rows=plan.rows.filter(row=>row.approvedPosition===spec.position)
    .sort((a,b)=>a.sourceRow-b.sourceRow);
  const row=spec.role==='administrator'
    ? (rows.find(row=>String(row.crmBranchId)!==String(
      plan.rows.find(item=>item.approvedPosition==='Мастер')?.crmBranchId))??rows[0])
    : rows[0];
  assert.ok(row,'PLAN_ROLE_MISSING');
  assert.equal(Boolean(row.crmBranchId),spec.branchCount===1,'PLAN_ROLE_SCOPE_CHANGED');
  assert.match(String(row.email),/^[^\s@]+@[^\s@]+$/,'PLAN_EMAIL_INVALID');
  return {...spec,row};
});
const rowIds=selected.map(item=>String(item.row.sourceRow));
assert.equal(new Set(rowIds).size,4,'PLAN_ROW_COLLISION');

// The Python program is sent over SSH stdin, not a shell argument. Only four
// selected passwords and their ledger user IDs cross the encrypted pipe.
const remotePython=`import json, pathlib, stat\nroot=pathlib.Path('/srv/epilaniya')\nsecret=root/'.runtime/working-staff-access-secrets.json'\nledger=root/'.runtime/working-staff-access-ledger.json'\nstaff=root/'.runtime/working-launch-20260927/staff-run-ledger.json'\nfor path in (secret,ledger,staff):\n    assert path.is_file() and not path.is_symlink() and stat.S_IMODE(path.stat().st_mode)==0o600\ns=json.loads(secret.read_bytes())\nl=json.loads(ledger.read_bytes())\nt=json.loads(staff.read_bytes())\nwanted=${JSON.stringify(rowIds)}\nassert s.get('format')=='epilaniya.working-staff-access.v1'\nassert s.get('planSha256')==l.get('planSha256')==t.get('planSha256')\nassert all(r in s['passwords'] and r in l['rows'] for r in wanted)\nprint(json.dumps({'planSha256':s['planSha256'],'validFrom':t['validFrom'],'rows':{r:{'password':s['passwords'][r],'userId':l['rows'][r]['userId']} for r in wanted}}))\n`;
const ssh=spawnSync('ssh',[
  '-T','-i','/home/ubuntu/.ssh/epilaniya_deploy_ed25519',
  '-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ConnectTimeout=8',
  'root@92.242.61.241','python3','-',
],{input:remotePython,encoding:'utf8',timeout:25000,maxBuffer:32768});
if(ssh.status!==0)throw Error('REMOTE_CREDENTIAL_READ_FAILED');
let privateData;
try{privateData=JSON.parse(ssh.stdout);}
catch{throw Error('REMOTE_CREDENTIAL_RESPONSE_INVALID');}
assert.equal(privateData.planSha256,createHash('sha256').update(planRaw).digest('hex'),'REMOTE_PLAN_CHANGED');
assert.match(privateData.validFrom,/^\d{4}-\d{2}-\d{2}$/,'STAFF_START_DATE_INVALID');
const todayUtc=new Date().toISOString().slice(0,10);

const requireFrontend=createRequire(new URL('frontend/package.json',root));
const {chromium}=requireFrontend('playwright');
const browser=await chromium.launch({headless:true,args:['--disable-background-networking']});
let failures=0;
try{
  for(const item of selected){
    const credential=privateData.rows[String(item.row.sourceRow)];
    const result={role:item.role,oauth:false,frontend:false,me:false,ownNetwork:false,
      rolePolicy:false,branchScope:'unchecked',foreignBranch:'n/a',
      otherNetwork:false,masterConfig:'n/a',sourceRead:'n/a',
      sourceCalendar:'n/a',sourceDetail:'n/a',issue:null};
    const context=await browser.newContext({locale:'ru-RU',timezoneId:'Europe/Moscow',
      serviceWorkers:'block',acceptDownloads:false});
    let disallowedRequest=false;
    await context.route('**/*',route=>{
      const request=route.request(),url=new URL(request.url());
      const safeGet=url.protocol==='https:'&&url.hostname==='crm.epilaniya.ru'
        &&['GET','HEAD'].includes(request.method());
      const loginPost=url.protocol==='https:'&&url.hostname==='crm.epilaniya.ru'
        &&request.method()==='POST'&&/^\/account\/login\/?$/.test(url.pathname);
      if(safeGet||loginPost)return route.continue();
      disallowedRequest=true;
      return route.abort();
    });
    try{
      const page=await context.newPage();
      await page.goto('https://crm.epilaniya.ru/login',{waitUntil:'domcontentloaded',timeout:25000});
      await page.getByLabel('Логин',{exact:true}).waitFor({state:'visible',timeout:15000});
      await page.getByLabel('Логин',{exact:true}).fill(item.row.email);
      await page.getByLabel('Пароль',{exact:true}).fill(credential.password);
      await page.getByRole('button',{name:'Войти',exact:true}).click();
      await page.waitForURL(url=>url.origin==='https://crm.epilaniya.ru'
        &&url.pathname==='/calendar',{timeout:30000});
      await page.getByRole('heading',{name:'Журнал записи',exact:true})
        .waitFor({state:'visible',timeout:20000});
      result.frontend=true;
      const cookie=(await context.cookies('https://crm.epilaniya.ru'))
        .find(value=>value.name==='epilaniya-session');
      result.oauth=Boolean(cookie?.httpOnly);
      if(!result.oauth)throw Error('OAUTH_SESSION_MISSING');

      const get=async path=>{
        const response=await context.request.get('https://crm.epilaniya.ru/api/domain'+path,
          {timeout:20000,maxRedirects:0});
        return {status:response.status(),body:response.status()===200
          ? await response.json():null};
      };
      const me=await get('/v1/me');
      result.me=me.status===200&&String(me.body?.userId)===String(credential.userId);
      if(!result.me)throw Error('IDENTITY_MISMATCH');
      result.ownNetwork=me.body.networks?.length===1
        &&String(me.body.networks[0])===networkId;
      const schema=await get('/v1/schema?networkId='+networkId);
      if(schema.status!==200)throw Error('SCHEMA_UNAVAILABLE');
      const actor=schema.body.actor,permissions=schema.body.permissions;
      result.rolePolicy=actor.roles?.includes(item.handle)
        &&actor.superuser===false
        &&(item.role!=='master'||actor.access?.ownEmployeeOnly===true);
      // Scope is proved by the actual branch list, not a role label: a
      // four-branch assignment may be used even when allBranches is false.
      const expected=item.branchCount===1?[String(item.row.crmBranchId)]:branchIds;
      const actual=[...new Set((actor.branches??[]).map(String))].sort();
      const branches=await get('/v1/records/branches?networkId='+networkId+'&limit=500');
      if(branches.status!==200)throw Error('BRANCH_LIST_UNAVAILABLE');
      const listed=(branches.body.records??[]).map(row=>String(row.recordID)).sort();
      if(JSON.stringify(actual)===JSON.stringify([...expected].sort())
        &&JSON.stringify(listed)===JSON.stringify([...expected].sort())){
        result.branchScope='pass';
      }else result.branchScope='fail';
      if(item.branchCount===1){
        const own=await get('/v1/records/branches/'+expected[0]+'?networkId='+networkId);
        const foreign=branchIds.find(id=>id!==expected[0]);
        const denied=await get('/v1/records/branches/'+foreign+'?networkId='+networkId);
        result.foreignBranch=denied.status===404&&own.status===200?'pass':'fail';
      }
      if(sourceCalendarMode&&['master','administrator'].includes(item.role)){
        const parts=Object.fromEntries(new Intl.DateTimeFormat('en-US',{
          timeZone:'Europe/Volgograd',year:'numeric',month:'2-digit',day:'2-digit',
          hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23',
        }).formatToParts(new Date()).map(part=>[part.type,part.value]));
        const localNow=`${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`;
        const localDay=localNow.slice(0,10);
        let chosen;
        for(let offset=0;offset<10000;offset+=500){
          const query=new URLSearchParams({networkId,
            'filter.branch_id':expected[0],
            'from.visit_date_local':localDay,
            sort:'starts_at_local',direction:'asc',limit:'500',offset:String(offset)});
          const found=await get('/v1/records/legacy_visits?'+query);
          if(found.status!==200||!Array.isArray(found.body?.records))
            throw Error('SOURCE_LIST_UNAVAILABLE');
          chosen=found.body.records.find(record=>{
            const start=String(record.effective_starts_at_local??record.starts_at_local??'');
            return String(record.network_id)===networkId
              &&String(record.branch_id)===expected[0]
              &&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(start)
              &&start>localNow;
          });
          if(chosen||offset+found.body.records.length>=found.body.total)break;
        }
        if(!chosen)throw Error('FUTURE_SOURCE_NOT_FOUND');
        const record=await get('/v1/records/legacy_visits/'+chosen.recordID+'?networkId='+networkId);
        if(record.status!==200||record.body?.recordID!==chosen.recordID
          ||String(record.body?.branch_id)!==expected[0])
          throw Error('SOURCE_RECORD_UNAVAILABLE');
        result.sourceRead='pass';
        const start=String(chosen.effective_starts_at_local??chosen.starts_at_local);
        const client=String(chosen.effective_client_name??chosen.client_name??'')||'Клиент';
        const employee=String(chosen.effective_employee_name??chosen.employee_name??'')||'Без специалиста';
        const markerLabel=`Запись YCLIENTS, ${start.slice(11,16)}, ${client}, ${employee}. Время окончания неизвестно`;
        await page.goto('https://crm.epilaniya.ru/calendar?date='+start.slice(0,10)+'&view=day',
          {waitUntil:'domcontentloaded',timeout:25000});
        const marker=page.getByRole('button',{name:markerLabel,exact:true});
        await marker.waitFor({state:'visible',timeout:45000});
        result.sourceCalendar='pass';
        await marker.click();
        await page.getByText(/окончание, оплата и занятость слота не подтверждены/)
          .waitFor({state:'visible',timeout:15000});
        result.sourceDetail='pass';
      }
      const other=await get('/v1/schema?networkId=515135298846588929');
      result.otherNetwork=other.status===403;
      if(item.role==='master'){
        const access=await get('/v1/access?networkId='+networkId);
        const grants=permissions?.editableModules??[];
        const dangerousActions=['WF-24','WF-25','WF-29'];
        result.masterConfig=grants.length===0
          &&dangerousActions.every(code=>!permissions?.actions?.includes(code))
          &&access.status===403?'pass':'fail';
        await page.goto('https://crm.epilaniya.ru/settings/access',
          {waitUntil:'domcontentloaded',timeout:25000});
        await page.getByText('Раздел недоступен',{exact:true})
          .waitFor({state:'visible',timeout:15000});
      }
      if(disallowedRequest)throw Error('UNEXPECTED_BROWSER_REQUEST_BLOCKED');
    }catch(error){
      // Never print Playwright errors: they may contain URLs, state, or form data.
      result.issue=error instanceof Error&&/^[A-Z_]+$/.test(error.message)
        ?error.message:'BROWSER_OR_API_CHECK_FAILED';
    }finally{await context.close();}
    if(result.issue||!result.oauth||!result.frontend||!result.me||!result.ownNetwork||
       !result.rolePolicy||result.branchScope==='fail'||
       result.foreignBranch==='fail'||!result.otherNetwork||result.masterConfig==='fail'
       ||(sourceCalendarMode&&['master','administrator'].includes(item.role)
         &&(result.sourceRead!=='pass'||result.sourceCalendar!=='pass'
           ||result.sourceDetail!=='pass')))failures++;
    console.log(JSON.stringify(result));
  }
}finally{await browser.close();}
console.log(JSON.stringify({checked:selected.length,failed:failures,
  sourceCalendarMode,
  utcDate:todayUtc,assignmentValidFrom:privateData.validFrom,
  writesAttempted:0}));
process.exitCode=failures?1:0;
