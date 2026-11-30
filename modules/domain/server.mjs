import {readClientPhoneMatch,readClientRelinkPreview} from './crm/client-phone-match.mjs';
import {parseCommandStatusEnvelope,readCommandStatus} from './operations/command-status.mjs';
import {readStaffContext} from './access/staff-position-role.mjs';
import {readWazzupLeadChats} from './crm/wazzup-lead-chat.mjs';
import {readWazzupLinkContext} from './crm/wazzup-manual-link.mjs';
import {authorizeStoredReceiptReplay,requiresStoredReceiptReplayAuthorization} from './operations/stored-receipt-replay.mjs';
import {loadCertificateSourceStagingConfig} from './finance/certificate-source-staging.mjs';
import {readCertificateRefundFunding,parseRefundFundingQuery} from './finance/certificate-refund-funding.mjs';
import {loadCertificateKeyring,resolveCertificate,recoverCertificatePreparation,prepareCertificateCommand,fulfillCertificate,rejectRawCertificateWire} from './finance/certificate-private-receiver.mjs';
import {readIncomingLeadRules} from './crm/lead-message-rules.mjs';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import {timingSafeEqual} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {Database,digest,guardMotivationComponentMutation} from './store.mjs';
import {settings,readRegistry,definitions,blueprint,ROOT} from './config.mjs';
import {requireThat,failure,databaseError} from './errors.mjs';
import {authenticate,actorContext,userContext,permissionsFor,fieldsFor,authorizeCommand,authorizeEdit,authorizeRetailItemCreate,authorizeRetailItemPatch,authorizeLifecycleEdit,requireRecord} from './access/auth.mjs';
import {readRecords,readRecord} from './read-query.mjs';
import {Engine} from './engine.mjs';
import {loadHandlers} from './handlers.mjs';
import {migrate} from './migrate.mjs';
import {prepareDomainSchema} from './schema-startup.mjs';
import {receiveProviderWebhook} from '../integrations/http.mjs';
import {WORKFLOW_INPUT_SCHEMAS} from './contracts.mjs';
import {createPolicyDraft} from './operations/policies.mjs';
import {readPayrollOverview} from './payroll/payroll-overview.mjs';
import {parsePayrollBonusBasisQuery,readPayrollBonusBasis} from './payroll/payroll-bonus-basis.mjs';
import {readPayrollReconciliation} from './payroll/payroll-reconciliation.mjs';
import {readMyPayroll} from './payroll/my-payroll.mjs';
import {saveVisitCategory} from './visits/visit-categories.mjs';
import {guardLeadIdentityPatch} from './visits/visit-lead.mjs';
import {readCurrentPayrollPreview} from './payroll/payroll-crm-preview.mjs';
import {readPayrollProjection,readProjectedPayrollPreview} from './payroll/payroll-service-projection.mjs';
import {readCommunicationOptions} from './crm/crm-read.mjs';
import {commandSchemaFor} from './operations/command-schema.mjs';
import {resolveNativeActions} from './access/native-access.mjs';
import {requireWorkflowExecution, requireWorkflowReceiptHash} from './workflow-response.mjs';
import {readAccess,readAccessChange,processAccessChanges} from './access/access-management.mjs';
import {readLeadTimeline} from './crm/lead-timeline.mjs';
import {readCallRecording} from './crm/call-recording-read.mjs';
import {readVisitHistory} from './visits/visit-history.mjs';
import {readLegacyVisitHistory} from './visits/legacy-visit-history.mjs';
import {readClientVisitHistory,parseClientVisitHistoryQuery} from './visits/client-visit-history.mjs';
import {parseClientBonusesQuery,readClientBonuses} from './finance/client-bonuses.mjs';
import {readSaleBonusCards} from './visits/visit-bonuses.mjs';
import {exportClientBonusLedger,parseClientBonusExportQuery} from './finance/client-bonus-export.mjs';
import {readVisitPaymentContext,parseVisitPaymentContextQuery} from './visits/visit-payment-context.mjs';
import {readClientFinanceContext,parseClientFinanceQuery} from './finance/client-finance-context.mjs';
import {readReportIssues} from './reporting/report-issues.mjs';
import {readLeadPipeline} from './crm/lead-pipeline.mjs';
import {readFinanceSummary} from './finance/finance-summary.mjs';
import {readCashSummary} from './finance/cash-summary.mjs';
import {readFinanceAccounting} from './finance/finance-accounting.mjs';
import {guardCashAccountPatch} from './finance/cash-account-edit.mjs';
import {requireExpectedActor} from './access/action-context.mjs';
import {readDebtors} from './finance/debtors-read.mjs';
import {readMasterSchedule,readMasterScheduleContext} from './visits/master-schedule.mjs';
import {employeeServicesContext,parseEmployeeServicesQuery,employeeServicesLock} from './visits/employee-services.mjs';
import {handlePublicBooking} from '../public-booking/http.mjs';
import {handleGiftWheel} from '../gift-wheel/http.mjs';
import {readGiftSettings} from '../gift-wheel/settings.mjs';
import {readGifts} from '../gift-wheel/gifts.mjs';
import {authorizeGiftInvocation} from '../gift-wheel/config.mjs';
import {handleTildaForm} from '../tilda/webhook.mjs';
const output=(res,status,body)=>{res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'});res.end(JSON.stringify(body,(_,v)=>typeof v==='bigint'?v.toString():v));};
async function body(req,max=1048576){let count=0;const chunks=[];for await(const chunk of req){count+=chunk.length;requireThat(count<=max,'REQUEST_TOO_LARGE','Слишком большой запрос',413);chunks.push(chunk);}const raw=Buffer.concat(chunks);if(!raw.length)return{};try{return JSON.parse(raw.toString('utf8'));}catch{requireThat(false,'INVALID_JSON','Неверный JSON',400);}}
function trustedSecret(header){const expected=`Bearer ${settings().workflowSecret??''}`;return !!settings().workflowSecret&&typeof header==='string'&&Buffer.byteLength(header)===Buffer.byteLength(expected)&&timingSafeEqual(Buffer.from(header),Buffer.from(expected));}
export async function createServer({db=new Database(),handlers,prepareSchema=prepareDomainSchema,integrationAdapters}={}){
 handlers??=await loadHandlers();
 const certificateSourceStaging=loadCertificateSourceStagingConfig();
 await prepareSchema(db,{migrate});const certificateRuntime=()=>loadCertificateKeyring(process.env.CERTIFICATE_KEYRING_FILE);const engine=new Engine(db,handlers,{certificateRuntime,certificateSourceStaging});
 const server=http.createServer(async(req,res)=>{
  try{
   const url=new URL(req.url,'http://127.0.0.1');const pieces=url.pathname.split('/').filter(Boolean);
   if(await handlePublicBooking(req,res,{db}))return;
   if(await handleGiftWheel(req,res,{db}))return;
   if(await handleTildaForm(req,res,{db}))return;
   const origins=(process.env.FRONTEND_ORIGINS??'').split(',').map(x=>x.trim()).filter(Boolean);const origin=req.headers.origin;if(origin&&origins.includes(origin)){res.setHeader('access-control-allow-origin',origin);res.setHeader('vary','Origin');res.setHeader('access-control-allow-headers','Authorization, Content-Type, Idempotency-Key');res.setHeader('access-control-allow-methods','GET, POST, PATCH, OPTIONS');}
   if(req.method==='OPTIONS'){requireThat(origin&&origins.includes(origin),'ORIGIN_NOT_CONFIGURED','Адрес фронтенда не настроен',403);res.writeHead(204);return res.end();}
   if(req.method==='GET'&&url.pathname==='/health'){await db.pool.query('SELECT 1');return output(res,200,{ok:true,service:'epilaniya-domain',nativeVersion:readRegistry().nativeVersion,handlers:Object.keys(handlers).length,integrations:'disabled_until_configured'});}
   if(req.method==='POST'&&pieces.length===4&&pieces[0]==='api'&&pieces[1]==='integrations'&&pieces[2]==='webhooks'&&/^\d+$/.test(pieces[3]??'')){
    try{
     const tokens=url.searchParams.getAll('token');requireThat(tokens.length<=1,'INVALID_WEBHOOK_AUTHENTICATION','Подлинность webhook не подтверждена',401);
     const queryToken=tokens.length===1?tokens[0]:undefined;
     let size=0;const chunks=[];for await(const chunk of req){size+=chunk.length;requireThat(size<=512*1024,'REQUEST_TOO_LARGE','Событие превышает допустимый размер',413);chunks.push(chunk);}
     const accepted=await receiveProviderWebhook({database:db,adapters:integrationAdapters,connectionId:pieces[3],request:{rawBody:Buffer.concat(chunks),headers:req.headers,queryToken,remoteAddress:req.socket.remoteAddress}});return output(res,200,accepted);
    }catch(original){const error=failure(databaseError(original));if(error.status===500)console.error(JSON.stringify({event:'provider_webhook_failed',code:'INTERNAL_ERROR'}));return output(res,error.status,{ok:false,error:error.error});}
   }
   if(req.method==='POST'&&pieces[0]==='internal'&&pieces[1]==='workflows'){
    requireThat(trustedSecret(req.headers.authorization),'FORBIDDEN','Внутренний доступ запрещён',403);const envelope=await body(req);requireThat(/^\d+$/.test(String(envelope.actorId??'')),'ACTOR_REQUIRED','Corteza не передала пользователя',403);
    let request=envelope.request;if(typeof request==='string'){try{request=JSON.parse(request);}catch{requireThat(false,'INVALID_REQUEST','Поле request должно содержать JSON-объект');}}
    const result=await engine.execute(pieces[2],String(envelope.actorId),request,envelope.operationKey);return output(res,result.status,result.body);
   }
   const actorId=await authenticate(req.headers.authorization);const networkId=url.searchParams.get('networkId');
   if(req.method==='GET'&&['/v1/gift-wheel/settings','/v1/gift-wheel/gifts'].includes(url.pathname)){
    requireThat(networkId&&/^[1-9]\d*$/.test(networkId)&&url.searchParams.getAll('networkId').length===1,'NETWORK_REQUIRED','Укажите сеть');
    const settingsRoute=url.pathname.endsWith('/settings');
    const allowed=settingsRoute?['networkId']:['networkId','leadId','code'];
    requireThat([...url.searchParams.keys()].every(key=>allowed.includes(key)&&url.searchParams.getAll(key).length===1),'INVALID_QUERY','Неверные параметры запроса',422);
    const result=await db.transaction(async tx=>{const actor=await actorContext(tx,actorId,networkId);actor.allowedActions=await resolveNativeActions(tx,actor,{bearer:req.headers.authorization});return settingsRoute?readGiftSettings(tx,actor):readGifts(tx,actor,{...(url.searchParams.has('leadId')?{leadId:url.searchParams.get('leadId')}:{}),...(url.searchParams.has('code')?{code:url.searchParams.get('code')}:{})});},{actorId,networkId});
    return output(res,200,result);
   }
   if(req.method==='POST'&&url.pathname==='/v1/command-status/WF-29'){
    requireThat(url.searchParams.size===0,'INVALID_QUERY','Передайте исходный контекст в теле запроса',422);
    const envelope=parseCommandStatusEnvelope(await body(req),actorId);
    const result=await db.transaction(async tx=>{await tx.query('SET TRANSACTION READ ONLY');const actor=await actorContext(tx,actorId,envelope.request.networkId);actor.allowedActions=await resolveNativeActions(tx,actor,{bearer:req.headers.authorization});return readCommandStatus(tx,actor,envelope);},{actorId,networkId:envelope.request.networkId,isolation:'repeatable read'});
    return output(res,200,result);
   }
   if(req.method==='POST'&&['/v1/certificates/resolve','/v1/certificates/prepare','/v1/certificates/recover-preparation','/v1/certificates/fulfill'].includes(url.pathname)){
    const envelope=await body(req,16384);requireExpectedActor(actorId,envelope.expectedActorId);const {expectedActorId,...input}=envelope;requireThat(input&&typeof input.networkId==='string'&&/^[1-9]\d*$/.test(input.networkId),'NETWORK_REQUIRED','Укажите сеть');
    const result=await db.transaction(async tx=>{const actor=await actorContext(tx,actorId,input.networkId);actor.allowedActions=await resolveNativeActions(tx,actor,{bearer:req.headers.authorization});
     const runtime=certificateRuntime();if(url.pathname.endsWith('/resolve'))return resolveCertificate(tx,actor,input,runtime);
     if(url.pathname.endsWith('/recover-preparation')){const {networkId,...recovery}=input;return recoverCertificatePreparation(tx,actor,recovery,runtime);}
     if(url.pathname.endsWith('/prepare')){const {networkId,...prepared}=input;return prepareCertificateCommand(tx,actor,prepared,runtime);}
     const {networkId,...fulfillment}=input;requireThat(Object.keys(fulfillment).sort().join(',')==='branchId,operationId,productId','INVALID_REQUEST','Неверный запрос выдачи');return fulfillCertificate(tx,actor,fulfillment,runtime);
    },{actorId,networkId:input.networkId});return output(res,200,result);
   }
   if(req.method==='GET'&&url.pathname==='/v1/certificates/refund-funding'){
    const input=parseRefundFundingQuery(url.searchParams);
    const result=await db.transaction(async tx=>{await tx.query('SET TRANSACTION READ ONLY');const actor=await actorContext(tx,actorId,input.networkId);actor.allowedActions=await resolveNativeActions(tx,actor,{bearer:req.headers.authorization});return readCertificateRefundFunding(tx,actor,input);},{actorId,networkId:input.networkId,isolation:'repeatable read'});return output(res,200,result);
   }
   if(req.method==='GET'&&url.pathname==='/v1/wazzup-link-context'){
    const input={};for(const [key,value]of url.searchParams){requireThat(['networkId','channelId','chatType','chatId','clientId'].includes(key)&&!Object.hasOwn(input,key),'INVALID_QUERY','Передайте точный контекст диалога',422);input[key]=value;}
    requireThat(typeof input.networkId==='string'&&/^\d+$/.test(input.networkId),'NETWORK_REQUIRED','Укажите сеть');
    const result=await db.transaction(async tx=>{await tx.query('SET TRANSACTION READ ONLY');const actor=await actorContext(tx,actorId,input.networkId);actor.allowedActions=await resolveNativeActions(tx,actor,{bearer:req.headers.authorization});return readWazzupLinkContext(tx,actor,input);},{actorId,networkId:input.networkId,isolation:'repeatable read'});
    return output(res,200,result);
   }
   if(req.method==='GET'&&pieces.length===4&&pieces[0]==='v1'&&pieces[1]==='leads'&&/^\d+$/.test(pieces[2])&&pieces[3]==='wazzup-chats'){
    requireThat(networkId&&/^\d+$/.test(networkId),'NETWORK_REQUIRED','Укажите сеть');
    requireThat([...url.searchParams.keys()].length===1,'INVALID_QUERY','Передайте только networkId',422);
    const result=await db.transaction(async tx=>readWazzupLeadChats(tx,await actorContext(tx,actorId,networkId),{leadId:pieces[2]}),{actorId,networkId});
    return output(res,200,result);
   }
   if(req.method==='GET'&&['/v1/client-phone-match','/v1/client-relink-preview'].includes(url.pathname)){
    const lookup=url.pathname==='/v1/client-phone-match',allowed=lookup?['networkId','clientId','phone','leadId']:['networkId','sourceClientId','targetClientId','leadId','phone'];
    requireThat([...url.searchParams.keys()].every(key=>allowed.includes(key)&&url.searchParams.getAll(key).length===1),'INVALID_QUERY','Некорректные параметры запроса',422);
    requireThat(networkId&&/^[1-9]\d{0,19}$/.test(networkId),'NETWORK_REQUIRED','Укажите сеть',422);
    const query=Object.fromEntries(url.searchParams);
    const result=await db.transaction(async tx=>{await tx.query('SET TRANSACTION READ ONLY');const actor=await actorContext(tx,actorId,networkId);actor.allowedActions=await resolveNativeActions(tx,actor,{bearer:req.headers.authorization});return lookup?readClientPhoneMatch(tx,actor,query):readClientRelinkPreview(tx,actor,query);},{actorId,networkId,isolation:'repeatable read'});
    return output(res,200,result);
   }
   if(req.method==='GET'&&url.pathname==='/v1/staff-context'){requireThat([...url.searchParams.keys()].length===1&&url.searchParams.getAll('networkId').length===1&&networkId&&/^\d+$/.test(networkId),'NETWORK_REQUIRED','Укажите сеть');const result=await db.transaction(async tx=>{const actor=await actorContext(tx,actorId,networkId);actor.allowedActions=await resolveNativeActions(tx,actor,{bearer:req.headers.authorization});authorizeCommand(actor,'WF-29');return readStaffContext(tx,actor);},{actorId,networkId});return output(res,200,result);}
   if(req.method==='GET'&&url.pathname==='/v1/me'){const result=await db.transaction(tx=>userContext(tx,actorId),{actorId});return output(res,200,result);}
   if(req.method==='GET'&&['/v1/lead-pipeline','/v1/lead-message-rules'].includes(url.pathname)){
    requireThat(networkId&&/^\d+$/.test(networkId),'NETWORK_REQUIRED','Укажите сеть');
    requireThat([...url.searchParams.keys()].length===1,'INVALID_QUERY','Передайте только networkId',422);
    const result=await db.transaction(async tx=>{const actor=await actorContext(tx,actorId,networkId);actor.allowedActions=await resolveNativeActions(tx,actor,{bearer:req.headers.authorization});return url.pathname==='/v1/lead-message-rules'?readIncomingLeadRules(tx,actor):readLeadPipeline(tx,actor);},{actorId,networkId});return output(res,200,result);
   }
   if(req.method==='GET'&&/^\/v1\/report-runs\/\d+\/issues$/.test(url.pathname)){
    requireThat(networkId&&/^\d+$/.test(networkId),'NETWORK_REQUIRED','Укажите сеть');
    const result=await db.transaction(async tx=>{const actor=await actorContext(tx,actorId,networkId);return readReportIssues(tx,actor,pieces[2],url.searchParams);},{actorId,networkId});
    return output(res,200,result);
   }
   if(req.method==='GET'&&/^\/v1\/visits\/\d+\/history$/.test(url.pathname)){
    requireThat(networkId&&/^[1-9]\d*$/.test(networkId),'NETWORK_REQUIRED','Укажите сеть');
    const result=await db.transaction(async tx=>readVisitHistory(tx,await actorContext(tx,actorId,networkId),pieces[2],url.searchParams),{actorId,networkId,isolation:'repeatable read'});return output(res,200,result);
   }
   if(req.method==='GET'&&/^\/v1\/legacy-visits\/[1-9]\d{0,18}\/history$/.test(url.pathname)){
    requireThat(networkId&&/^[1-9]\d*$/.test(networkId),'NETWORK_REQUIRED','Укажите сеть');
    const result=await db.transaction(async tx=>{await tx.query('SET TRANSACTION READ ONLY');return readLegacyVisitHistory(tx,await actorContext(tx,actorId,networkId),pieces[2],url.searchParams);},{actorId,networkId,isolation:'repeatable read'});return output(res,200,result);
   }
   if(req.method==='GET'&&/^\/v1\/clients\/[1-9]\d{0,18}\/visit-history$/.test(url.pathname)){
    const query=parseClientVisitHistoryQuery(url.searchParams);
    const result=await db.transaction(async tx=>{await tx.query('SET TRANSACTION READ ONLY');const actor=await actorContext(tx,actorId,query.networkId);return readClientVisitHistory(tx,actor,pieces[2],query);},{actorId,networkId:query.networkId,isolation:'repeatable read'});return output(res,200,result);
   }
   if(req.method==='GET'&&url.pathname==='/v1/client-bonuses/export'){
    const query=parseClientBonusExportQuery(url.searchParams);
    const result=await db.transaction(async tx=>{
     await tx.query('SET TRANSACTION READ ONLY');
     return exportClientBonusLedger(tx,await actorContext(tx,actorId,query.networkId),query);
    },{actorId,networkId:query.networkId,isolation:'repeatable read'});
    res.writeHead(200,{'content-type':'text/csv; charset=utf-8',
     'content-disposition':`attachment; filename="${result.filename}"`,
     'cache-control':'private, no-store','x-content-type-options':'nosniff'});
    return res.end(result.body);
   }
   if(req.method==='GET'&&/^\/v1\/clients\/[1-9]\d{0,18}\/bonuses$/.test(url.pathname)){
    const query=parseClientBonusesQuery(url.searchParams);
    const result=await db.transaction(async tx=>{
     await tx.query('SET TRANSACTION READ ONLY');
     const actor=await actorContext(tx,actorId,query.networkId);
     actor.allowedActions=await resolveNativeActions(tx,actor,{bearer:req.headers.authorization});
     const result = await readClientBonuses(tx,actor,pieces[2],query);
     return query.branchId ? { ...result, saleCards: await readSaleBonusCards(tx,actor,pieces[2],query.branchId) } : result;
    },{actorId,networkId:query.networkId,isolation:'repeatable read'});
    return output(res,200,result);
   }
   if(req.method==='GET'&&/^\/v1\/clients\/[1-9]\d{0,18}\/finance-context$/.test(url.pathname)){
    requireThat(networkId&&/^[1-9]\d*$/.test(networkId),'NETWORK_REQUIRED','Укажите сеть');parseClientFinanceQuery(url.searchParams);
    const result=await db.transaction(async tx=>{await tx.query('SET TRANSACTION READ ONLY');const actor=await actorContext(tx,actorId,networkId);actor.allowedActions=await resolveNativeActions(tx,actor,{bearer:req.headers.authorization});return readClientFinanceContext(tx,actor,pieces[2],url.searchParams.get('branchId'));},{actorId,networkId,isolation:'repeatable read'});return output(res,200,result);
   }
   if(req.method==='GET'&&/^\/v1\/visits\/[1-9]\d{0,18}\/payment-context$/.test(url.pathname)){
    requireThat(networkId&&/^[1-9]\d*$/.test(networkId),'NETWORK_REQUIRED','Укажите сеть');
    parseVisitPaymentContextQuery(url.searchParams);
    const result=await db.transaction(async tx=>{await tx.query('SET TRANSACTION READ ONLY');const actor=await actorContext(tx,actorId,networkId);actor.allowedActions=await resolveNativeActions(tx,actor,{bearer:req.headers.authorization});return readVisitPaymentContext(tx,actor,pieces[2]);},{actorId,networkId,isolation:'repeatable read'});return output(res,200,result);
   }
   if(req.method==='GET'&&/^\/v1\/leads\/[1-9]\d{0,18}\/calls\/[1-9]\d{0,18}\/recording$/.test(url.pathname)){
    requireThat(networkId&&/^[1-9]\d{0,18}$/.test(networkId)&&url.searchParams.size===1,'NETWORK_REQUIRED','Укажите сеть');
    const result=await db.transaction(async tx=>readCallRecording(tx,await actorContext(tx,actorId,networkId),
     {leadId:pieces[2],callId:pieces[4],range:req.headers.range}),{actorId,networkId,isolation:'repeatable read'});
    res.writeHead(result.status,{'content-type':'audio/wav','content-length':result.audio?.length??0,
     'accept-ranges':'bytes','cache-control':'private, no-store','x-content-type-options':'nosniff',
     ...(result.contentRange?{'content-range':result.contentRange}:{})});
    return res.end(result.audio);
   }
   if(req.method==='GET'&&/^\/v1\/leads\/\d+\/timeline$/.test(url.pathname)){
    requireThat(networkId&&/^\d+$/.test(networkId),'NETWORK_REQUIRED','Укажите сеть');
    const result=await db.transaction(async tx=>readLeadTimeline(tx,await actorContext(tx,actorId,networkId),pieces[2],url.searchParams),{actorId,networkId});return output(res,200,result);
   }
   if(req.method==='GET'&&/^\/v1\/access(?:\/changes\/\d+)?$/.test(url.pathname)){
    requireThat(networkId&&/^\d+$/.test(networkId),'NETWORK_REQUIRED','Укажите сеть');
    const result=await db.transaction(async tx=>{const actor=await actorContext(tx,actorId,networkId);actor.allowedActions=await resolveNativeActions(tx,actor,{bearer:req.headers.authorization});return pieces[2]==='changes'?readAccessChange(tx,actor,pieces[3]):readAccess(tx,actor);},{actorId,networkId});
    return output(res,200,result);
   }
   if(req.method==='GET'&&url.pathname==='/v1/schema'){
    requireThat(networkId&&/^\d+$/.test(networkId),'NETWORK_REQUIRED','Укажите сеть');
    const actor=await db.transaction(async tx=>{const actor=await actorContext(tx,actorId,networkId);actor.allowedActions=await resolveNativeActions(tx,actor,{bearer:req.headers.authorization});return actor;},{actorId,networkId});
    const permissions=permissionsFor(actor);
    const masterOnly=!actor.superuser&&actor.roles.includes('epilaniya-master')&&permissions.readableModules.length===0;
    return output(res,200,{modules:masterOnly?[]:blueprint.module_definitions.map(m=>({handle:m.handle,label:m.label,writeMode:m.write_mode,fields:fieldsFor(actor,m)})),workflows:masterOnly?[]:blueprint.workflows.map(w=>({code:w.code,title:w.title,inputSchema:commandSchemaFor(actor,w.code,WORKFLOW_INPUT_SCHEMAS[w.code])})),actor,permissions});
   }
   if(req.method==='GET'&&url.pathname==='/v1/my-schedule-context'){
    requireThat(networkId&&/^\d+$/.test(networkId),'NETWORK_REQUIRED','Укажите сеть');
    requireThat([...url.searchParams.keys()].length===1,'INVALID_QUERY','Укажите сеть',422);
    const result=await db.transaction(async tx=>readMasterScheduleContext(tx,await actorContext(tx,actorId,networkId)),{actorId,networkId});
    return output(res,200,result);
   }
   if(req.method==='GET'&&/^\/v1\/employees\/[1-9]\d{0,18}\/services$/.test(url.pathname)){
    const input=parseEmployeeServicesQuery(url.searchParams);
    const result=await db.transaction(async tx=>{await tx.query('SET TRANSACTION READ ONLY');return(await employeeServicesContext(tx,await actorContext(tx,actorId,input.networkId),{employeeId:pieces[2],branchId:input.branchId})).public;},{actorId,networkId:input.networkId,isolation:'repeatable read'});
    return output(res,200,result);
   }
   if(req.method==='GET'&&url.pathname==='/v1/my-schedule'){
    requireThat(networkId&&/^\d+$/.test(networkId),'NETWORK_REQUIRED','Укажите сеть');
    const keys=[...url.searchParams.keys()];
    requireThat(keys.length===4&&new Set(keys).size===4&&keys.every(key=>['networkId','branchId','from','to'].includes(key)),'INVALID_QUERY','Укажите сеть, филиал и период',422);
    const result=await db.transaction(async tx=>readMasterSchedule(tx,await actorContext(tx,actorId,networkId),{
     branchId:url.searchParams.get('branchId'),from:url.searchParams.get('from'),to:url.searchParams.get('to'),
    }),{actorId,networkId});
    return output(res,200,result);
   }
   if(req.method==='GET'&&url.pathname==='/v1/communication-options'){
    requireThat(networkId&&/^\d+$/.test(networkId),'NETWORK_REQUIRED','Укажите сеть');
    const seenQuery=new Set();for(const key of url.searchParams.keys()){requireThat(!seenQuery.has(key),'DUPLICATE_QUERY_PARAMETER','Параметр указан повторно',422,{field:key});seenQuery.add(key);requireThat(['networkId','clientId','branchId'].includes(key),'UNKNOWN_QUERY_PARAMETER','Неизвестный параметр запроса',422,{field:key});}
    const clientId=url.searchParams.get('clientId'),branchId=url.searchParams.get('branchId');
    const result=await db.transaction(async tx=>{const actor=await actorContext(tx,actorId,networkId);actor.allowedActions=await resolveNativeActions(tx,actor,{bearer:req.headers.authorization});authorizeCommand(actor,'WF-18');return readCommunicationOptions(tx,actor,{clientId,branchId});},{actorId,networkId});
    return output(res,200,result);
   }
   if(req.method==='GET'&&url.pathname==='/v1/my-payroll'){
    requireThat(networkId&&/^\d+$/.test(networkId),'NETWORK_REQUIRED','Укажите сеть');
    const query={};for(const [key,value] of url.searchParams){requireThat(!Object.hasOwn(query,key),'DUPLICATE_QUERY_PARAMETER','Параметр указан повторно',422,{field:key});requireThat(['networkId','branchId','dateFrom','dateTo','view'].includes(key),'UNKNOWN_QUERY_PARAMETER','Неизвестный параметр запроса',422,{field:key});query[key]=value;}
    const result=await db.transaction(async tx=>readMyPayroll(tx,await actorContext(tx,actorId,networkId),query),{actorId,networkId,isolation:'repeatable read'});
    return output(res,200,result);
   }
   if(req.method==='GET'&&url.pathname==='/v1/payroll/reconciliation'){
    requireThat(networkId&&/^\d+$/.test(networkId),'NETWORK_REQUIRED','Укажите сеть');
    const query={};for(const [key,value] of url.searchParams){requireThat(!Object.hasOwn(query,key),'DUPLICATE_QUERY_PARAMETER','Параметр указан повторно',422,{field:key});requireThat(['networkId','branchId','dateFrom','dateTo','employeeId','view'].includes(key),'UNKNOWN_QUERY_PARAMETER','Неизвестный параметр запроса',422,{field:key});query[key]=value;}
    const result=await db.transaction(async tx=>{
     await tx.query('SET TRANSACTION READ ONLY');
     const readProjection=process.env.EPILANIYA_PAYROLL_PROJECTION==='1'?readPayrollProjection:undefined;
     return readPayrollReconciliation(tx,await actorContext(tx,actorId,networkId),query,{readProjection});
    },{actorId,networkId,isolation:'repeatable read'});
    return output(res,200,result);
   }
   if(req.method==='GET'&&url.pathname==='/v1/payroll/bonus-basis'){
    const query=parsePayrollBonusBasisQuery(url.searchParams);
    const result=await db.transaction(async tx=>{
     await tx.query('SET TRANSACTION READ ONLY');
     const actor=await actorContext(tx,actorId,networkId);
     actor.allowedActions=await resolveNativeActions(tx,actor,{bearer:req.headers.authorization});
     return readPayrollBonusBasis(tx,actor,query);
    },{actorId,networkId,isolation:'repeatable read'});
    return output(res,200,result);
   }
   if(req.method==='GET'&&url.pathname==='/v1/payroll/overview'){
    requireThat(networkId&&/^\d+$/.test(networkId),'NETWORK_REQUIRED','Укажите сеть');
    const query={};for(const [key,value] of url.searchParams){requireThat(!Object.hasOwn(query,key),'DUPLICATE_QUERY_PARAMETER','Параметр указан повторно',422,{field:key});requireThat(['networkId','branchId','dateFrom','dateTo','employeeId','view'].includes(key),'UNKNOWN_QUERY_PARAMETER','Неизвестный параметр запроса',422,{field:key});query[key]=value;}
    const result=await db.transaction(async tx=>readPayrollOverview(tx,await actorContext(tx,actorId,networkId),query,{calculateSourceOverview:process.env.EPILANIYA_PAYROLL_PROJECTION==='1'?readProjectedPayrollPreview:readCurrentPayrollPreview}),{actorId,networkId,isolation:'repeatable read'});
    return output(res,200,result);
   }
   if(req.method==='GET'&&url.pathname==='/v1/finance/accounting'){
    requireThat(networkId&&/^\d+$/.test(networkId),'NETWORK_REQUIRED','Укажите сеть');
    const seen=new Set();
    for(const key of url.searchParams.keys()){
     requireThat(!seen.has(key),'DUPLICATE_QUERY_PARAMETER','Параметр указан повторно',422,{field:key});seen.add(key);
     requireThat(['networkId','branchId','runId'].includes(key),'UNKNOWN_QUERY_PARAMETER','Неизвестный параметр запроса',422,{field:key});
    }
    const result=await db.transaction(async tx=>{
     await tx.query('SET TRANSACTION READ ONLY');
     return readFinanceAccounting(tx,await actorContext(tx,actorId,networkId),{branchId:url.searchParams.get('branchId'),runId:url.searchParams.get('runId')});
    },{actorId,networkId,isolation:'repeatable read'});
    return output(res,200,result);
   }
   if(req.method==='GET'&&['/v1/finance/summary','/v1/finance/cash'].includes(url.pathname)){
    requireThat(networkId&&/^\d+$/.test(networkId),'NETWORK_REQUIRED','Укажите сеть');
    const seen=new Set();for(const key of url.searchParams.keys()){requireThat(!seen.has(key),'DUPLICATE_QUERY_PARAMETER','Параметр указан повторно',422,{field:key});seen.add(key);requireThat(['networkId','branchId'].includes(key),'UNKNOWN_QUERY_PARAMETER','Неизвестный параметр запроса',422,{field:key});}
    const result=await db.transaction(async tx=>{
     const actor=await actorContext(tx,actorId,networkId),options={branchId:url.searchParams.get('branchId')};
     return url.pathname==='/v1/finance/cash'?readCashSummary(tx,actor,options):readFinanceSummary(tx,actor,options);
    },{actorId,networkId});
    return output(res,200,result);
   }
   if(req.method==='GET'&&url.pathname==='/v1/finance/debtors'){
    requireThat(networkId&&/^\d+$/.test(networkId),'NETWORK_REQUIRED','Укажите сеть');
    const seen=new Set();for(const key of url.searchParams.keys()){requireThat(!seen.has(key),'DUPLICATE_QUERY_PARAMETER','Параметр указан повторно',422,{field:key});seen.add(key);requireThat(['networkId','branchId','clientId','sourceId','limit','offset'].includes(key),'UNKNOWN_QUERY_PARAMETER','Неизвестный параметр запроса',422,{field:key});}
    const queryNumber=(key,fallback)=>{const raw=url.searchParams.get(key);if(raw===null)return fallback;requireThat(/^\d+$/.test(raw)&&Number.isSafeInteger(Number(raw)),'INVALID_PAGINATION','Неверные параметры страницы',422,{field:key});return Number(raw);};
    const result=await db.transaction(async tx=>readDebtors(tx,await actorContext(tx,actorId,networkId),{
     branchId:url.searchParams.get('branchId'),clientId:url.searchParams.get('clientId'),sourceId:url.searchParams.get('sourceId'),
     limit:queryNumber('limit',100),offset:queryNumber('offset',0),
    }),{actorId,networkId});
    return output(res,200,result);
   }
   if(pieces[0]==='v1'&&pieces[1]==='records'){
    requireThat(networkId&&/^\d+$/.test(networkId),'NETWORK_REQUIRED','Укажите сеть');const handle=pieces[2];requireThat(definitions[handle],'UNKNOWN_MODULE','Неизвестная сущность',404);
    if(req.method==='GET'){const projection=handle==='visits'&&url.searchParams.get('projection')==='calendar_services';const result=await db.transaction(async tx=>{if(projection)await tx.query('SET TRANSACTION READ ONLY');const actor=await actorContext(tx,actorId,networkId);return pieces[3]?readRecord(tx,actor,handle,pieces[3]):readRecords(tx,actor,handle,url.searchParams);},{actorId,networkId,...(projection?{isolation:'repeatable read'}:{})});return output(res,200,result);}
    if(req.method==='POST'||req.method==='PATCH'){const r=await body(req);const result=await db.transaction(async tx=>{const actor=await actorContext(tx,actorId,networkId);if(handle==='visit_categories'){requireThat(req.method===(pieces[3]?'PATCH':'POST'),'INVALID_METHOD','Создайте или измените категорию соответствующим методом',405);return saveVisitCategory(tx,actor,r,{recordId:pieces[3]??null});}authorizeEdit(actor,handle,r.values??{});const values=r.values??{};for(const name of Object.keys(values)){const field=definitions[handle].fields.find(f=>f.name===name);requireThat(field&&!field.read_only,'READ_ONLY_FIELD','Поле недоступно для изменения',403,{field:name});}
     if(handle==='motivation_components')await guardMotivationComponentMutation(tx,{recordId:pieces[3],values});
     if(handle==='motivation_schemes')await tx.lock(`policy:${tx.networkId}:motivation_schemes`);
     if(handle==='employee_services'){const current=pieces[3]?await tx.get(handle,pieces[3]):null;for(const employeeId of [...new Set([current?.employee_id,values.employee_id].filter(Boolean))].sort())await tx.lock(employeeServicesLock(tx.networkId,employeeId));}
     if(pieces[3]){const current=handle==='leads'&&['client_id','branch_id'].some(key=>Object.hasOwn(values,key))?await guardLeadIdentityPatch(tx,actor,pieces[3],values):await tx.get(handle,pieces[3],{lock:['retail_items','cash_accounts'].includes(handle)});if(handle==='retail_items')authorizeRetailItemPatch(actor,current,values);else requireRecord(actor,current);if(handle==='cash_accounts')await guardCashAccountPatch(tx,current,values);authorizeLifecycleEdit(handle,values,current);requireThat(!definitions[handle].versioned||current.publication_state==='draft','POLICY_IMMUTABLE','Опубликованная версия неизменяема',409);requireThat(r.expectedRevision!==undefined,'REVISION_REQUIRED','Передайте версию записи');return tx.update(handle,pieces[3],values,{expectedRevision:r.expectedRevision,audit:true});}
     if(handle==='retail_items')authorizeRetailItemCreate(actor,values);
     authorizeLifecycleEdit(handle,values);
     return definitions[handle].versioned?createPolicyDraft(tx,handle,values):tx.create(handle,values,{audit:true});},{actorId,networkId});return output(res,req.method==='POST'?201:200,result);}
   }
   if(req.method==='POST'&&pieces[0]==='v1'&&pieces[1]==='actions'){
    const r=await body(req),code=pieces[2],request=r.request??r;requireExpectedActor(actorId,r.expectedActorId);rejectRawCertificateWire(request);const key=r.operationKey??req.headers['idempotency-key'];requireThat(request.networkId,'NETWORK_REQUIRED','Укажите сеть');
    await db.transaction(async tx=>{const actor=await actorContext(tx,actorId,String(request.networkId));actor.allowedActions=await resolveNativeActions(tx,actor,{bearer:req.headers.authorization});authorizeCommand(actor,code);authorizeGiftInvocation(actor,code,request);},{actorId,networkId:String(request.networkId)});
    const flow=readRegistry().workflows[code];requireThat(flow?.workflowID,'WORKFLOW_NOT_CONFIGURED','Процесс не настроен',503);
    const response=await fetch(settings().corteza+`/api/automation/workflows/${flow.workflowID}/exec`,{method:'POST',headers:{authorization:req.headers.authorization,'content-type':'application/json',accept:'application/json'},body:JSON.stringify({stepID:flow.stepID,input:{request:{'@type':'String','@value':JSON.stringify(request)},operationKey:{'@type':'String','@value':key}},wait:true,async:false,trace:false}),signal:AbortSignal.timeout(120000)});
    const raw=await response.text();let result;try{result=JSON.parse(raw);}catch{requireThat(false,'WORKFLOW_EXECUTION_FAILED','Corteza не смогла прочитать вход процесса',502);}if(result.error){const receipt=(await db.pool.query('SELECT status,response,request_hash FROM epilaniya_command_receipts WHERE network_id=$1 AND operation_key=$2 AND actor_id=$3 AND command=$4',[String(request.networkId),key,actorId,code])).rows[0];if(receipt){const receiptBody=await db.transaction(async tx=>{const actor=await actorContext(tx,actorId,String(request.networkId));if(requiresStoredReceiptReplayAuthorization(code,request)){actor.allowedActions=await resolveNativeActions(tx,actor,{bearer:req.headers.authorization});authorizeCommand(actor,code);}const projected=await authorizeStoredReceiptReplay(tx,actor,code,request,receipt.response,{certificateRuntime,certificateSourceStaging});requireWorkflowReceiptHash(receipt,digest({code,request}));return projected;},{actorId,networkId:String(request.networkId)});return output(res,receipt.status,{...receiptBody,workflow:code});}}requireWorkflowExecution(result,response);const execution=result.response??result;const value=execution.results?.resultJSON?.['@value'];requireThat(value,'WORKFLOW_RESULT_MISSING','Процесс не вернул итог операции',502);let domainResult;try{domainResult=JSON.parse(value);}catch{requireThat(false,'WORKFLOW_RESULT_INVALID','Некорректный итог процесса',502);}return output(res,Number(execution.results?.statusCode?.['@value']??200),{...domainResult,workflow:code,sessionId:execution.sessionID});
   }
   return output(res,404,{error:{code:'NOT_FOUND',message:'Маршрут не найден'}});
  }catch(original){const error=failure(databaseError(original));if(error.status===500)console.error(JSON.stringify({event:'request_failed',name:original.name,code:original.code,message:'Request failed'}));return output(res,error.status,{ok:false,error:error.error});}
 });
 server.requestTimeout=130000;server.headersTimeout=15000;server.keepAliveTimeout=5000;
 let processing=false;
 const retry=setInterval(async()=>{if(processing)return;processing=true;try{await processAccessChanges(db);}catch(error){console.error(JSON.stringify({event:'access_worker_failed',code:error.code??error.name}));}finally{processing=false;}},10000);retry.unref();server.on('close',()=>clearInterval(retry));
 return{server,engine,db};
}
if(process.argv[1]===fileURLToPath(import.meta.url)){requireThat(fs.existsSync(path.join(ROOT,'.runtime/action-access-cutover.json')),'AUTHORIZATION_SETUP_REQUIRED','Перед запуском выберите и примените начальную матрицу действий Corteza (scripts/runtime/migrate-action-access.py).',503);const {server,db}=await createServer();server.listen(settings().port,'127.0.0.1',()=>console.log(`Epilaniya domain listening on http://127.0.0.1:${settings().port}`));for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>server.close(async()=>{await db.close();process.exit(0);}));}
