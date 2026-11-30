import {HISTORICAL_CASH_PROFILE} from './imports/source-money-historical-profile.mjs';

/**
 * Canonical public request shapes for the domain workflows.
 * JSON Schema draft 2020-12; no runtime, filesystem or database dependency.
 * These describe request (inside { operationKey, request }), not native typed input.
 * The command engine does not enforce this catalogue yet. Live role, record,
 * policy, balance, availability and approval checks remain in the handlers.
 */

const ID = { type: 'string', pattern: '^[0-9]+$' };
const STRING = { type: 'string' };
const TEXT = { type: 'string', minLength: 1 };
const BOOL = { type: 'boolean' };
const DATE = { type: 'string', format: 'date', pattern: '^\\d{4}-\\d{2}-\\d{2}$' };
const TIME = { type: 'string', format: 'date-time' };
const REVISION = { type: 'integer', minimum: 1 };
const MONEY = { type: 'string', pattern: '^(0|[1-9][0-9]{0,14})$', description: 'Целое число копеек, 0–999999999999999; строка для точности.' };
const POSITIVE_MONEY = { ...MONEY, pattern: '^[1-9][0-9]{0,14}$' };
const BPS = { type: 'string', pattern: '^(0|[1-9][0-9]{0,3}|10000)$', description: 'Целые базисные пункты: 10000 = 100%.' };
const QUANTITY = { type: 'string', pattern: '^[0-9]+(?:\\.[0-9]{1,4})?$', not: { pattern: '^0+(?:\\.0{1,4})?$' }, description: 'Положительное количество, не более четырёх знаков после точки.' };
const NONNEGATIVE_QUANTITY = { type: 'string', pattern: '^[0-9]+(?:\\.[0-9]{1,4})?$' };
const OBJECT = { type: 'object' };
const JSON = { type: ['object', 'array'] };
const enumeration = (...values) => ({ type: 'string', enum: values });
const list = (items, extra = {}) => ({ type: 'array', items, ...extra });
const ids = (extra = {}) => list(ID, { uniqueItems: true, ...extra });
const object = (properties, required = [], extra = {}) => ({ type: 'object', additionalProperties: false, properties, ...(required.length ? { required } : {}), ...extra });
const needs = (...required) => ({ required });
const isMode = value => ({ properties: { mode: { const: value } }, required: ['mode'] });
const condition = (ifSchema, thenSchema) => ({ if: ifSchema, then: thenSchema });
const ifPresent = (property, thenSchema) => condition(needs(property), thenSchema);
const byMode = (mode, required = [], extra = {}) => ({ ...isMode(mode), required: ['mode', ...required], ...extra });
const rangeProperties = { periodFrom: DATE, periodTo: DATE, branchIds: ids({ minItems: 1 }) };
const periodSelection = { anyOf: [needs('periodId'), needs('periodFrom', 'periodTo')] };
const origin = enumeration('admin', 'widget', 'integration', 'import');
const sourceOverlapProperties={preserveSourceOverlap:{const:true},sourceOverlapReason:{type:'string',pattern:'\\S'}};
const sourceOverlapRules={allOf:[ifPresent('preserveSourceOverlap',needs('sourceOverlapReason','endsAt')),ifPresent('sourceOverlapReason',needs('preserveSourceOverlap','endsAt'))]};
const yclientsVisitSourceTenants = ['641454','705004','710247','1039752'];
const yclientsFinanceSourceTenants = ['641454','705004','710247','1039752'];

function workflow(code, title, properties, required = [], extra = {}) {
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: `urn:epilaniya:workflow:${code}:request`,
    title,
    ...object({ networkId: ID, reason: TEXT, ...properties }, ['networkId', ...required], extra),
  };
}

const contact = object({ kind: enumeration('phone', 'email', 'messenger'), value: TEXT, primary: BOOL }, ['kind', 'value']);
const clientProperties = {
  clientId: ID, fullName: TEXT, firstName: {...STRING,maxLength:120}, lastName: {...STRING,maxLength:120}, middleName: {...STRING,maxLength:120}, birthDate: DATE, note: STRING,
  personalDiscountBps: BPS, responsibleEmployeeId: ID,
  contacts: list(contact), sourceId: ID, occurredAt: TIME,
  sourceSystem: STRING, rawSource: STRING, evidence: OBJECT,
  expectedRevision: REVISION,
};
const attributionProperties = {
  utmSource: STRING, utmMedium: STRING, utmCampaign: STRING,
  utmContent: STRING, utmTerm: STRING,
};
const clientIdentity = { anyOf: [needs('clientId'), needs('fullName'),needs('firstName'),needs('lastName'),needs('middleName'), { required: ['contacts'], properties: { contacts: { minItems: 1 } } }] };
const transitionProperties = { stateId: ID, actionCode: TEXT, expectedRevision: REVISION };
const visitRetailItems=list(object({retailItemId:ID,quantity:QUANTITY,discountBps:BPS},['retailItemId']),{maxItems:50});
const visitItem = object({ serviceId: ID, quantity: QUANTITY, discountBps: BPS, resourceId: ID, clientProductUnitId: ID }, ['serviceId']);
const visitProperties = {
  clientId: ID, branchId: ID, employeeId: ID, resourceId: ID,
  startsAt: TIME, items: list(visitItem, { minItems: 1, maxItems: 50 }),
  policyId: ID, sourceId: ID, leadId: ID, seriesId: ID,
  origin, purpose: enumeration('new_sale', 'repayment', 'existing_product'),
  discountBps: BPS, sumDurations: BOOL,
  durationMinutes: { type: 'integer', minimum: 1, maximum: 1440 }, note: STRING,
};
const visitRequired = ['clientId', 'branchId', 'employeeId', 'startsAt', 'items'];
const publicBookingProperties = {
  attribution: object(Object.fromEntries(['utmSource','utmMedium','utmCampaign','utmContent','utmTerm'].map(key=>[key,{type:'string',maxLength:200}]))),
  widgetId: {type:'string',pattern:'^[a-zA-Z0-9_-]{3,80}$'},
  serviceIds: ids({minItems:1,maxItems:12}),
  customer: object({firstName:{...TEXT,maxLength:80},lastName:{...STRING,maxLength:80},middleName:{...STRING,maxLength:80},phone:{...TEXT,maxLength:30},email:{...STRING,maxLength:254},comment:{...STRING,maxLength:1000}},['firstName','phone']),
  consents: {type:'object',additionalProperties:BOOL}, configVersion:TEXT,
  phoneVerification: {type:'string',pattern:'^[A-Za-z0-9_-]{43}\\.[A-Za-z0-9_-]{43}$'},
  phoneSessionHash: {type:'string',pattern:'^[a-f0-9]{64}$',description:'Server-derived widget authentication context; not a public form field'},
};
const pipelineStage = object({pipelineCode:{type:'string',pattern:'^[a-z][a-z0-9_-]{0,63}$'},pipelineName:TEXT,sourcePipelineId:{anyOf:[ID,{type:'null'}]},sourceStatusId:{anyOf:[ID,{type:'null'}]},recordID:ID,code:TEXT,name:TEXT,color:{type:['string','null']},sortOrder:STRING,isInitial:BOOL,isTerminal:BOOL,occupiesSlot:BOOL,countsAsAttended:BOOL,active:BOOL},['code','name','isInitial','isTerminal','active']);
const pipelineTransition = object({recordID:ID,name:{type:'string',minLength:1,maxLength:120},fromStateId:TEXT,toStateId:TEXT,actionCode:TEXT,allowedRoleIds:ids(),conditions:list(OBJECT),effectCodes:list({}, {description:'Зарегистрированное действие create_task: title, dueInMinutes, assignment. Ранее выполненные неизвестные действия сохраняются.'}),active:BOOL},['fromStateId','toStateId','allowedRoleIds','active']);
const visitBonusPayment = object({cardId:ID,amountMinor:POSITIVE_MONEY},['cardId','amountMinor']);
const paymentProperties = {
  clientId: ID, cashAccountId: ID, categoryId: ID, amountMinor: POSITIVE_MONEY,
  saleId: ID, visitId: ID, policyId: ID, occurredAt: TIME, requireFullSettlement:{const:true},
  connectionId: ID, providerPaymentId: TEXT, paymentIntentId: ID,
  allocations: list(object({ receivableId: ID, amountMinor: POSITIVE_MONEY }, ['receivableId', 'amountMinor'])),
};
const paymentDependencies = [ifPresent('providerPaymentId', needs('connectionId'))];
const saleItem = object({
  kind: enumeration('service', 'retail', 'package', 'certificate'),
  serviceId: ID, retailItemId: ID, productTemplateId: ID,
  quantity: QUANTITY, discountBps: BPS, unitPriceMinor: MONEY,
  visitItemId: ID, productCode: TEXT,
}, ['kind'], { oneOf: [
  { properties: { kind: { const: 'service' } }, required: ['serviceId'] },
  { properties: { kind: { const: 'retail' } }, required: ['retailItemId'] },
  { properties: { kind: { enum: ['package', 'certificate'] } }, required: ['productTemplateId'] },
] });

const certificateAllocationTarget=object({receivableId:ID,amountMinor:POSITIVE_MONEY,expectedRevision:REVISION},['receivableId','amountMinor','expectedRevision']);
const certificateTarget=object({clientId:ID,branchId:ID,productId:ID,unitId:ID,expectedProductRevision:REVISION,expectedUnitRevision:REVISION,amountMinor:POSITIVE_MONEY,visitId:ID,expectedVisitRevision:REVISION,allocations:list(certificateAllocationTarget,{minItems:1,maxItems:100})},['clientId','branchId','productId','unitId','expectedProductRevision','expectedUnitRevision','amountMinor']);
const certificateIntent={type:'string',pattern:'^[A-Za-z0-9_-]{32}$'};
const refundLeg=object({kind:enumeration('cash','certificate','bonus'),allocationId:ID,amountMinor:POSITIVE_MONEY},['kind','allocationId','amountMinor']);

const messageProperties = {
  mode: enumeration('message', 'call'), branchId: ID, connectionId: ID,
  clientId: ID, leadId: ID, contactId: ID, threadId: ID, channelCode: {type:'string',minLength:1,maxLength:80}, text: { type: 'string', maxLength: 10000 },
  templateId: ID, variables: { type: 'object', additionalProperties: { type: 'string', maxLength: 1000 } },
  attachmentIds: ids({ maxItems: 20 }), employeeId: ID,
};
const messageContent = {
  allOf: [{anyOf:[needs('threadId'),needs('channelCode')]}],
  anyOf: [
    { required: ['text'], properties: { text: { minLength: 1 } } },
    needs('templateId'),
    { required: ['attachmentIds'], properties: { attachmentIds: { minItems: 1 } } },
  ],
  not: { required: ['text', 'templateId'] },
};

const employeeProperties = {
  full_name: TEXT, position_id: ID,
  sales_specialization: enumeration('lead', 'farmer', 'hunter', 'master'),
  phone: STRING, email: STRING, status: enumeration('active', 'inactive'),
  hired_on: DATE, left_on: DATE,
};
const fieldResolution = object({
  full_name: STRING, birth_date: DATE, note: STRING,
  personal_discount_bps: BPS, responsible_employee_id: ID,
});

// Native field names are intentionally snake_case inside WF-27 records[].data.
// Missing required fields are allowed in preview so the handler can return issues.
const sourceLocalTime = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}$' };
const sourceHash = { type: 'string', pattern: '^[a-f0-9]{64}$' };
const amocrmBudgetUpdate = object({
  leadId: ID, branchId: ID, sourceRecordId: ID, sourceCsvRecordOrdinal: {type:'string',pattern:'^[1-9][0-9]*$'},
  sourceRowSha256: sourceHash, budgetMinor: MONEY, expectedRevision: REVISION,
}, ['leadId','branchId','sourceRecordId','sourceCsvRecordOrdinal','sourceRowSha256','budgetMinor','expectedRevision']);
const yclientsRetailMetadataUpdate = object({
  retailItemId: ID, branchId: ID, sourceProductId: ID,
  sourceExcelRow: {type:'integer',minimum:2}, metadataSha256: sourceHash,
  expectedRevision: REVISION,
}, ['retailItemId','branchId','sourceProductId','sourceExcelRow','metadataSha256','expectedRevision']);
const importDataShapes = {
  amocrm_lead_sync:object({sourceFileSha256:sourceHash,sourceAttachmentSha256:sourceHash,sourceCsvRecordOrdinal:{type:'string',pattern:'^[1-9][0-9]*$'},sourceRowSha256:sourceHash,clientId:ID,branchId:ID,expectedClientRevision:REVISION,expectedRevision:{type:'integer',minimum:0},expectedLeadId:ID},['sourceFileSha256','sourceCsvRecordOrdinal','sourceRowSha256','clientId','branchId','expectedClientRevision','expectedRevision']),
  yclients_webhook_new_visits: object({receiptId:{type:'string',pattern:'^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$'},payloadSha256:{type:'string',pattern:'^[a-f0-9]{64}$'},clientId:ID,expectedClientRevision:REVISION,baselineImportRunId:ID},['receiptId','payloadSha256','clientId','expectedClientRevision','baselineImportRunId']),
  yclients_webhook_archive_aliases: object({receiptId:{type:'string',pattern:'^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$'},payloadSha256:sourceHash,visitId:ID,expectedRevision:REVISION,legacyVisitId:ID,expectedLegacyRevision:REVISION},['receiptId','payloadSha256','visitId','expectedRevision','legacyVisitId','expectedLegacyRevision']),
  yclients_webhook_visits: object({receiptId:{type:'string',pattern:'^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$'},payloadSha256:sourceHash,visitId:ID,expectedRevision:REVISION,legacyVisitId:ID,expectedLegacyRevision:REVISION},['receiptId','payloadSha256','visitId','expectedRevision','legacyVisitId','expectedLegacyRevision']),
  yclients_visit_source_aliases: object({legacyVisitId:ID,expectedLegacyRevision:REVISION,visitId:ID,expectedVisitRevision:REVISION,fresh:{type:'object',additionalProperties:true}},['legacyVisitId','expectedLegacyRevision','visitId','expectedVisitRevision','fresh']),
  yclients_visit_snapshot_updates: object({visitId:ID,expectedRevision:REVISION,legacyVisitId:ID,expectedSourceContentHash:sourceHash,expectedSourceKey:sourceHash,fresh:{type:'object',additionalProperties:true},endsAt:TIME,...sourceOverlapProperties},['visitId','expectedRevision','legacyVisitId','expectedSourceContentHash','expectedSourceKey','fresh'],sourceOverlapRules),
  cities: object({ code: TEXT, name: TEXT, timezone: TEXT, active: BOOL }),
  branches: object({ code: TEXT, name: TEXT, city_id: ID, address: TEXT,
    timezone: TEXT, opening_hours_json: JSON, active: BOOL, sort_order: STRING }),
  clients: object({ full_name: STRING, birth_date: DATE, personal_discount_bps: BPS,
    first_source_id: ID, first_touchpoint_id: ID, first_source_known_at: TIME,
    responsible_employee_id: ID, bonus_balance_minor: MONEY, files: ids(),
    note: STRING, merged_into_id: ID, active: BOOL }),
  leads: object({ client_id: ID, branch_id: ID, stage_id: ID, source_id: ID,
    origin: { const: 'import' }, source_system: { const: 'amocrm' },
    source_tenant: TEXT, source_record_id: { type: 'string', pattern: '^[0-9]+$' },
    source_pipeline: TEXT, source_stage: TEXT, source_channel_raw: STRING,
    source_company_yclients_id: { type: 'string', pattern: '^[0-9]+$' },
    source_created_at_local: sourceLocalTime, source_updated_at_local: sourceLocalTime,
    source_file_sha256: sourceHash,
    source_csv_record_ordinal: { type: 'string', pattern: '^[0-9]+$' },
    source_row_sha256: sourceHash }),
  channels: object({ code: TEXT, name: TEXT, group_name: STRING, is_direct: BOOL, is_unknown: BOOL, active: BOOL }),
  source_aliases: object({ source_system: TEXT, raw_key: TEXT, normalized_key: TEXT, channel_id: ID, active: BOOL }),
  services: object({ code: TEXT, name: TEXT, category: STRING, base_price_minor: MONEY,
    duration_minutes: { type: 'string', pattern: '^[1-9][0-9]*$' }, resource_type_ids: ids(),
    requires_resource: BOOL, is_promotion: BOOL, for_new_clients: BOOL, active: BOOL }),
  service_offers: object({ service_id: ID, branch_id: ID, price_minor: MONEY,
    duration_minutes: { type: 'string', pattern: '^[1-9][0-9]*$' },
    online_available: BOOL, active: BOOL }),
  retail_items: object({ code: TEXT, name: TEXT, price_minor: MONEY, branch_ids: ids(), active: BOOL }),
  yclients_client_category_links: object({ client_source_key: sourceHash, category_id: ID }),
  yclients_client_links: object({
    branch_id: ID, source_file_sha256: sourceHash,
    source_row_start: {type:'string',pattern:'^[1-9][0-9]*$'},
    content_hash: sourceHash, full_name: STRING, phone: STRING, email: STRING,
    decision: enumeration('link','create'), target_client_id: ID,
    expected_revision: REVISION,
  }, [], {allOf:[condition({properties:{decision:{const:'link'}},required:['decision']},
    {required:['target_client_id','expected_revision']})]}),
  legacy_visits: object({ branch_id: ID, source_key: TEXT, source_file_sha256: {
    type: 'string', pattern: '^[a-f0-9]{64}$' }, source_row_start: STRING,
    source_row_end: STRING, content_hash: { type: 'string', pattern: '^[a-f0-9]{64}$' },
    logical_candidate_key: { type: 'string', pattern: '^[a-f0-9]{64}$' },
    starts_at_local: STRING, visit_date_local: DATE, employee_name: STRING, client_name: STRING,
    status: STRING, services_json: JSON, source_visit_json: JSON,
    client_source_key: STRING, review_state: enumeration('client_candidate', 'needs_review'),
  }),
};
const importRequired = {
  amocrm_lead_sync:['sourceFileSha256','sourceCsvRecordOrdinal','sourceRowSha256','clientId','branchId','expectedClientRevision','expectedRevision'],
  yclients_webhook_new_visits: ['receiptId','payloadSha256','clientId','expectedClientRevision','baselineImportRunId'],
  yclients_webhook_archive_aliases: ['receiptId','payloadSha256','visitId','expectedRevision','legacyVisitId','expectedLegacyRevision'],
  yclients_webhook_visits: ['receiptId','payloadSha256','visitId','expectedRevision','legacyVisitId','expectedLegacyRevision'],
  yclients_visit_snapshot_updates: ['visitId','expectedRevision','legacyVisitId','expectedSourceContentHash','expectedSourceKey','fresh'],
  cities: ['code', 'name', 'timezone', 'active'],
  branches: ['code', 'name', 'city_id', 'address', 'timezone', 'opening_hours_json', 'active'],
  clients: ['active'], channels: ['code', 'name', 'is_direct', 'is_unknown', 'active'],
  leads: ['client_id', 'branch_id', 'stage_id', 'source_id', 'origin',
    'source_system', 'source_tenant', 'source_record_id', 'source_pipeline',
    'source_stage', 'source_channel_raw', 'source_company_yclients_id', 'source_created_at_local',
    'source_updated_at_local', 'source_file_sha256', 'source_csv_record_ordinal',
    'source_row_sha256'],
  source_aliases: ['source_system', 'raw_key', 'normalized_key', 'channel_id', 'active'],
  services: ['code', 'name', 'base_price_minor', 'duration_minutes', 'requires_resource', 'is_promotion', 'for_new_clients', 'active'],
  service_offers: ['service_id', 'branch_id', 'online_available', 'active'],
  retail_items: ['code', 'name', 'price_minor', 'active'],
  yclients_client_category_links: ['client_source_key','category_id'],
  yclients_client_links: ['branch_id','source_file_sha256','source_row_start',
    'content_hash','full_name','decision'],
  legacy_visits: ['branch_id', 'source_key', 'source_file_sha256', 'source_row_start',
    'source_row_end', 'content_hash', 'logical_candidate_key', 'starts_at_local', 'visit_date_local',
    'employee_name', 'status', 'services_json', 'source_visit_json', 'review_state'],
};
// Keep exactly one direct module discriminator per row variant so typed forms
// retain the selected module's fields and required-field error locations.
const importRow = (complete = false, zeroSource = false, openingSource = false) => ({ oneOf: [
 ...Object.entries(importDataShapes).map(([handle, data]) => {
  const shape=complete?{...data,required:importRequired[handle]}:data;
  if(handle!=='services'||!zeroSource)return object({module:{const:handle},externalId:TEXT,data:shape},['module','externalId','data']);
  const zeroIds=['12260770','12260771'];
  return object({module:{const:handle},externalId:TEXT,data:{...shape,properties:{...shape.properties,duration_minutes:{type:'string',pattern:'^(0|[1-9][0-9]*)$'}}}},
   ['module','externalId','data'],{allOf:[condition({properties:{data:{properties:{duration_minutes:{const:'0'}},required:['duration_minutes']}},required:['data']},
    {properties:{externalId:{enum:zeroIds},data:{required:importRequired.services}},allOf:zeroIds.map(id=>condition({properties:{externalId:{const:id}},required:['externalId']},
     {properties:{data:{properties:{...importDataShapes.services.properties,code:{const:`YC-${id}`},duration_minutes:{const:'0'}}}}}))})]});
 }),...(openingSource?[sourceOpeningRow()]:[]),
] });
const zeroSourceServiceProfile = {properties:{mappingVersion:{const:'catalog-package-services-20260930-v1'}},required:['mappingVersion']};
const signedBonusAmount = {type:'string',pattern:'^(0|-?[1-9][0-9]{0,14})$'};
const sourceBonusOwner = object({branchSourceId:ID,clientSourceId:ID},['branchSourceId','clientSourceId']);
const sourceBonusEntry = object({
  sourceReference:ID,sourceType:enumeration('accrual','redemption','manual_credit','manual_debit','expiry'),
  kind:enumeration('credit','debit','expiry'),amountMinor:signedBonusAmount,effectiveAt:TIME,
  sourcePayload:object({programId:ID,visitId:ID,originalOperationId:ID,itemId:ID,itemTypeId:ID,
    itemRecordId:ID,servicesTransactionId:ID,goodsTransactionId:ID,branchSourceId:ID,operationStatus:ID,typeId:ID,
    isDiscount:BOOL,isLoyaltyWithdraw:BOOL}),
},['sourceReference','sourceType','kind','amountMinor','effectiveAt','sourcePayload']);
const sourceBonusRow = object({
  module:{const:'yclients_bonus_cards'},externalId:ID,
  data:object({
    cardTypeId:ID,name:TEXT,ownerKeys:list(sourceBonusOwner,{minItems:1,maxItems:16}),
    reportedBalanceMinor:signedBonusAmount,openingBalanceMinor:signedBonusAmount,
    entries:list(sourceBonusEntry,{maxItems:1000}),
    sourcePayload:object({cardNumber:TEXT,createdLocal:TEXT,openingCapturedAt:TIME,balanceCapturedAt:TIME,
      openingEvidence:sourceHash,closingEvidence:sourceHash,balanceMethod:{const:'cutover_reconciliation'},
      historyEvidence:sourceHash,historyCompleteThrough:TIME},
      ['balanceCapturedAt','closingEvidence'],{oneOf:[
        {required:['openingCapturedAt','openingEvidence'],not:{anyOf:[{required:['balanceMethod']},{required:['historyEvidence']},{required:['historyCompleteThrough']}] }},
        {required:['balanceMethod','historyEvidence','historyCompleteThrough'],not:{anyOf:[{required:['openingCapturedAt']},{required:['openingEvidence']}] }},
      ]}),
  },['cardTypeId','name','ownerKeys','reportedBalanceMinor','entries','sourcePayload'],{oneOf:[
    {required:['openingBalanceMinor'],properties:{sourcePayload:{not:{required:['balanceMethod']}}}},
    {not:{required:['openingBalanceMinor']},properties:{sourcePayload:{required:['balanceMethod']}}},
  ]}),
},['module','externalId','data']);
const sourceOpeningProfile = {properties:{mappingVersion:{const:'yclients-opening-v1'}},required:['mappingVersion']};
const sourceOpeningRow = () => object({
 module:{const:'yclients_package_openings'},externalId:{type:'string',pattern:'^[1-9][0-9]*$'},
 data:object({sourceInstanceId:{type:'string',pattern:'^[1-9][0-9]*$'},
  sourceKey:{type:'string',pattern:'^yclients:624783:package:[1-9][0-9]*$'},
  sourceFileSha256:{const:'ce51472ca35ab36644425cc2ce4e1317b1c728e7f39c9875c671d87747ca18b6'},
  capturedAt:TIME,number:STRING,title:TEXT,statusRaw:STRING,rawSourceJson:OBJECT,
  ownerProof:{type:['object','null']},branchId:ID,rules:OBJECT,
  pools:list(object({poolKey:TEXT,remainingQuantity:{type:'string',pattern:'^[0-9]+\\.[0-9]{4}$'},allowedServiceIds:ids(),
   allowedServiceIdsByBranch:{type:'object',propertyNames:{pattern:'^[0-9]+$'},additionalProperties:ids()}},['poolKey','remainingQuantity','allowedServiceIds'])),
 },['sourceInstanceId','sourceKey','sourceFileSha256','capturedAt','number','title','statusRaw','rawSourceJson','branchId','rules','pools']),
},['module','externalId','data']);
const profiledImportRow = complete => importRow(complete,true,true);

/** Each value is independently JSON-serializable and contains its own full shape. */
function certificateSourceImport(legacy){
 const {$id,...legacyArm}=legacy;
 const {allOf,...catalogue}=legacy;
 const source=object({mode:{const:'certificate_source_opening'},networkId:ID,batchId:{type:'string',pattern:'^[A-Za-z0-9_-]{43}$'},batchDigest:{type:'string',pattern:'^[a-f0-9]{64}$'}},['mode','networkId','batchId','batchDigest']);
 return{...catalogue,properties:{...legacy.properties,mode:enumeration('preview','apply','certificate_source_opening'),batchId:source.properties.batchId,batchDigest:source.properties.batchDigest},required:['mode','networkId'],oneOf:[legacyArm,source]};
}

function bonusSourceImport(schema){
 const {$id,...bonus}=workflow('WF-27','Проверить или перенести бонусы YCLIENTS',{
  mode:enumeration('preview','apply'),sourceSystem:{const:'yclients'},sourceTenant:{const:'624783'},
  sourceFileIds:ids({minItems:1}),checksums:{type:'object',additionalProperties:sourceHash},
  mappingVersion:{const:'yclients-bonuses-v1'},records:list(sourceBonusRow,{minItems:1,maxItems:100}),
  previewHash:TEXT,confirm:BOOL,backupReference:TEXT,
 },['mode','sourceSystem','sourceTenant','sourceFileIds','checksums','mappingVersion','records'],{allOf:[
  condition(isMode('apply'),{required:['previewHash','confirm','backupReference'],properties:{confirm:{const:true}}}),
 ]});
 return{...schema,oneOf:[...schema.oneOf,bonus]};
}

function payrollSourceImport(schema){
 const profiles=enumeration('yclients-payroll-settings-v1','yclients-payroll-employee-aliases-v1','yclients-payroll-facts-v1','yclients-payroll-catalog-v1');
 const {$id,...payroll}=workflow('WF-27','Проверить или применить импорт зарплаты',{
  mode:enumeration('preview','apply'),sourceSystem:{const:'yclients'},
  sourceFileIds:ids({minItems:1}),checksums:{type:'object',additionalProperties:TEXT},
  mappingVersion:profiles,profile:profiles,packet:OBJECT,previewHash:TEXT,confirm:BOOL,backupReference:TEXT,
 },['mode','sourceSystem','sourceFileIds','checksums','mappingVersion','packet'],{allOf:[condition(isMode('apply'),{required:['previewHash','confirm','backupReference'],properties:{confirm:{const:true}}})]});
 return{...schema,properties:{...schema.properties,profile:profiles,packet:OBJECT},oneOf:[...schema.oneOf,payroll]};
}

export const WORKFLOW_INPUT_SCHEMAS = Object.freeze({
  'WF-01': workflow('WF-01', 'Сохранить клиента и контакты', {
    ...clientProperties, mode: enumeration('amocrm_import_client', 'category_add', 'category_revoke','name_classification','bonus_adjust','bonus_issue'),
    branchId: ID, cardId: ID, cardTypeId: ID, direction: enumeration('credit','debit'), amountMinor: POSITIVE_MONEY,
    nameClassification: object({originalName:STRING,status:enumeration('complete','partial','ambiguous','empty'),model:TEXT},['originalName','status','model']),
    phoneChange: object({contactId:ID,expectedRevision:REVISION,value:{...TEXT,maxLength:64}},['value'],{allOf:[ifPresent('contactId',needs('expectedRevision'))]}),
    sourceTenant: TEXT, sourceYclientsClientId: ID, sourceFileSha256: sourceHash,
    categoryId: ID, linkId: ID, expectedLinkRevision: REVISION,
  }, [], {
    ...clientIdentity,
    allOf: [condition(isMode('name_classification'),needs('clientId','expectedRevision','firstName','lastName','middleName','nameClassification')),ifPresent('nameClassification',{required:['mode'],properties:{mode:{const:'name_classification'}}}),ifPresent('phoneChange',needs('clientId','expectedRevision')),condition(isMode('amocrm_import_client'), {
      required: ['fullName', 'contacts', 'sourceSystem', 'sourceTenant',
                 'sourceYclientsClientId', 'sourceFileSha256'],
      properties: {
        sourceSystem: { const: 'amocrm' },
        sourceTenant: { const: 'epilaniya:amocrm:main' },
        contacts: list(object({kind: {const:'phone'}, value: TEXT, primary: {const:true}},
                              ['kind','value','primary']), {minItems:1,maxItems:1}),
      },
    }),
    condition(isMode('category_add'), object({networkId: ID, mode: {const:'category_add'},
      clientId: ID, expectedRevision: REVISION, categoryId: ID, reason: TEXT},
      ['networkId','mode','clientId','expectedRevision','categoryId'])),
    condition(isMode('category_revoke'), object({networkId: ID, mode: {const:'category_revoke'},
      clientId: ID, expectedRevision: REVISION, linkId: ID, expectedLinkRevision: REVISION, reason: TEXT},
      ['networkId','mode','clientId','expectedRevision','linkId','expectedLinkRevision'])),
    ifPresent('categoryId',{required:['mode'],properties:{mode:{const:'category_add'}}}),
    ifPresent('linkId',{required:['mode'],properties:{mode:{const:'category_revoke'}}}),
    ifPresent('expectedLinkRevision',{required:['mode'],properties:{mode:{const:'category_revoke'}}}),
    condition(isMode('bonus_adjust'), object({networkId: ID, mode: {const:'bonus_adjust'}, clientId: ID,
      branchId: ID, cardId: ID, direction: enumeration('credit','debit'), amountMinor: POSITIVE_MONEY,
      reason: {...TEXT,maxLength:500,pattern:'\\S'}},
      ['networkId','mode','clientId','branchId','cardId','direction','amountMinor','reason'])),
    ...['cardId','direction','amountMinor'].map(field=>ifPresent(field,isMode('bonus_adjust'))),
    condition(isMode('bonus_issue'), object({networkId: ID, mode: {const:'bonus_issue'}, clientId: ID,
      branchId: ID, cardTypeId: ID, reason: {...TEXT,maxLength:500,pattern:'\\S'}},
      ['networkId','mode','clientId','branchId','cardTypeId','reason'])),
    ifPresent('cardTypeId',isMode('bonus_issue'))],
  }),

  'WF-02': workflow('WF-02', 'Создать заявку', {
    mode:enumeration('public_gift_wheel'),widgetId:TEXT,configVersion:TEXT,customer:object({firstName:TEXT,phone:TEXT},['firstName','phone']),consents:OBJECT,attribution:OBJECT,website:STRING,
    pipelineCode:{type:'string',pattern:'^[a-z][a-z0-9_-]{0,63}$'},
    ...clientProperties, ...attributionProperties, branchId: ID, origin, serviceId: ID,
    preferredAt: TIME, nextContactAt: TIME, externalEventId: TEXT,
  }, [], {oneOf:[{allOf:[needs('sourceId'),clientIdentity],not:needs('mode')},byMode('public_gift_wheel',['widgetId','configVersion','customer','consents'])]}),

  'WF-03': workflow('WF-03', 'Перевести заявку на этап', {
    leadId: ID, ...transitionProperties, declineReasonId: ID, note: STRING, nextContactAt: TIME,
    mode: enumeration('link_thread','add_note','edit_note','select_product','relink_client','set_note_pin','gift_wheel_status'), expectedActorId:ID,sourceClientId:ID,targetClientId:ID,phone:STRING,previewHash:{type:'string',pattern:'^[a-f0-9]{64}$'},confirm:{const:true}, clientProductId:{anyOf:[ID,{type:'null'}]}, threadId: ID, text:{type:'string',minLength:1,maxLength:10000},
    noteId:ID, expectedNoteRevision:ID, pinned:BOOL, expectedPinRevision:{anyOf:[ID,{type:'null'}]},
    giftCode:TEXT,giftState:enumeration('confirmed','used'),expectedGiftRevision:REVISION,
  }, [], {
    oneOf: [
      byMode('gift_wheel_status',['leadId','giftCode','giftState','expectedGiftRevision']),
      { required: ['leadId', 'stateId'], not: { anyOf: [needs('mode'),needs('threadId'),needs('text')] } },
      byMode('relink_client',['expectedActorId','sourceClientId','targetClientId','leadId','phone','expectedRevision','previewHash','confirm'],{not:{anyOf:['reason','stateId','actionCode','declineReasonId','threadId','note','nextContactAt','text','clientProductId'].map(key=>needs(key))}}),
      byMode('select_product',['leadId','expectedRevision','clientProductId'],{not:{anyOf:['stateId','actionCode','declineReasonId','threadId','note','nextContactAt','text'].map(key=>needs(key))}}),
      byMode('link_thread',['leadId','threadId','expectedRevision'],{not:{anyOf:[needs('stateId'),needs('text')]}}),
      byMode('set_note_pin',['leadId','noteId','pinned','expectedPinRevision'],{propertyNames:{enum:['networkId','mode','leadId','noteId','pinned','expectedPinRevision']}}),
      byMode('edit_note',['leadId','noteId','expectedNoteRevision','text'],{propertyNames:{enum:['networkId','mode','leadId','noteId','expectedNoteRevision','text']}}),
      byMode('add_note',['leadId','text'],{not:{anyOf:['stateId','actionCode','declineReasonId','threadId','note','nextContactAt'].map(key=>needs(key))}}),
    ],
    allOf:[ifPresent('clientProductId',{required:['mode'],properties:{mode:{const:'select_product'}}}),
      ifPresent('expectedNoteRevision',isMode('edit_note')),
      ifPresent('noteId',{required:['mode'],properties:{mode:enumeration('set_note_pin','edit_note')}}),
      ...['pinned','expectedPinRevision'].map(field=>ifPresent(field,isMode('set_note_pin')))],
  }),

  'WF-04': workflow('WF-04', 'Создать визит или рабочий интервал', {
    ...visitProperties, initialStateId: ID, retailItems:visitRetailItems, expectedLeadRevision: REVISION, ...publicBookingProperties, mode: enumeration('work_interval','work_interval_delete','public_booking'),
    employeeId: {anyOf:[ID,{type:'null'}]},
    intervalId: ID, endsAt: TIME, kind: enumeration('work', 'break', 'absence', 'maintenance', 'online_block'),
    intervals: list(object({intervalId: ID, expectedRevision: REVISION}, ['intervalId', 'expectedRevision']), {minItems: 1, maxItems: 100}),
    expectedRevision: REVISION,
  }, [], {
    'x-resource-selection': 'automatic',
    allOf: [ifPresent('durationMinutes', needs('reason')),ifPresent('initialStateId',{not:needs('mode')}),ifPresent('retailItems',{not:needs('mode')})],
    oneOf: [
      { required: visitRequired, not: { required: ['mode'] }, allOf: [{if:{not:needs('leadId')},then:needs('sourceId')}] },
      byMode('work_interval', ['branchId', 'startsAt', 'endsAt', 'kind'], {
        allOf: [ifPresent('intervalId', needs('expectedRevision'))],
        oneOf: [
          { required: ['employeeId'], not: { required: ['resourceId'] } },
          { required: ['resourceId'], not: { required: ['employeeId'] } },
        ],
      }),
      byMode('work_interval_delete', ['branchId', 'employeeId', 'intervals'], {propertyNames: {enum: ['networkId','mode','branchId','employeeId','intervals','reason']}}),
      byMode('public_booking',['widgetId','branchId','serviceIds','startsAt','customer','consents','configVersion']),
    ],
  }),

  'WF-05': workflow('WF-05', 'Изменить запись', {
    visitId: ID, mode: enumeration('move', 'cancel', 'edit', 'edit_items', 'edit_retail', 'change_client'), ...transitionProperties,
    retailItems:visitRetailItems,clientId:ID,
    items:list(object({...visitItem.properties,unitPriceMinor:MONEY,visitItemId:ID},['serviceId']),{minItems:1,maxItems:50}),
    startsAt: TIME, branchId: ID, employeeId: ID, resourceId: ID, policyId: ID,
    patch: object({clientId:{anyOf:[ID,{type:'null'}]},employeeId:{anyOf:[ID,{type:'null'}]},leadId:{type:'string',pattern:'^[1-9][0-9]*$'},
      startsAt: TIME,endsAt:{anyOf:[TIME,{type:'null'}]},stateId:ID,note:{type:'string',maxLength:10000},categoryIds:list({type:'string',pattern:'^[1-9][0-9]*$','x-reference':'visit_categories'},{maxItems:50,uniqueItems:true})},[]),
    itemResources: { type: 'object', propertyNames: ID, additionalProperties: ID },
  }, ['visitId', 'mode'], { oneOf: [byMode('move', ['startsAt']), byMode('cancel', ['stateId', 'reason']),byMode('edit',['expectedRevision','reason','patch'],{anyOf:[{properties:{patch:{minProperties:1}}},needs('items')]}),byMode('edit_items',['expectedRevision','items']),byMode('edit_retail',['expectedRevision','retailItems'],{propertyNames:{enum:['networkId','mode','visitId','expectedRevision','retailItems','branchId']}}),byMode('change_client',['expectedRevision','clientId'],{propertyNames:{enum:['networkId','mode','visitId','expectedRevision','clientId','branchId']}})] }),

  'WF-06': workflow('WF-06', 'Изменить состояние и завершить визит', {
    visitId: ID, mode:enumeration('consume_products','complete_services','attendance'), ...transitionProperties,
  }, ['visitId'], {allOf:[{if:{properties:{mode:{enum:['consume_products','complete_services']}},required:['mode']},then:{required:['expectedRevision'],not:{anyOf:[needs('stateId'),needs('actionCode')]}},else:needs('stateId')},{if:{properties:{mode:{const:'attendance'}},required:['mode']},then:needs('expectedRevision')}] }),

  'WF-07': workflow('WF-07', 'Создать серию визитов', {
    ...Object.fromEntries(Object.entries(visitProperties).filter(([key]) => !['startsAt', 'seriesId'].includes(key))),
    startsAtList: list(TIME, { minItems: 1, maxItems: 52 }),
  }, ['clientId', 'branchId', 'employeeId', 'items', 'startsAtList'], { allOf: [ifPresent('durationMinutes', needs('reason')),{if:{not:needs('leadId')},then:needs('sourceId')}] }),

  'WF-08': workflow('WF-08', 'Провести продажу и зачесть существующий аванс', {
    clientId: ID, branchId: ID, sellerId: ID, sourceId: ID, requireFullSettlement:{const:true},
    items: list(saleItem, { minItems: 1, maxItems: 100 }),
    salesPolicyId: ID, accountingPolicyId: ID, visitId: ID, leadId: ID, expectedRevision: REVISION,
    certificateIntentId:certificateIntent,certificateTarget,bonus:visitBonusPayment,number: TEXT, soldAt: TIME, note: STRING,
    installments: list(object({ dueAt: TIME, amountMinor: POSITIVE_MONEY }, ['dueAt', 'amountMinor']), { minItems: 1, maxItems: 120 }),
    payment: object(Object.fromEntries(Object.entries(paymentProperties).filter(([key]) => !['clientId', 'saleId'].includes(key))),
      ['cashAccountId', 'categoryId', 'amountMinor'], { allOf: paymentDependencies }),
  }, ['clientId', 'branchId', 'sellerId', 'items'], {
    allOf: [condition(needs('bonus','visitId'),needs('expectedRevision')),ifPresent('certificateIntentId',needs('certificateTarget')),ifPresent('certificateTarget',needs('certificateIntentId')),condition({ properties: { items: { contains: { required: ['unitPriceMinor'] } } }, required: ['items'] }, needs('reason'))],
  }),

  'WF-09': workflow('WF-09', 'Принять оплату или погасить долг', {...paymentProperties,mode:enumeration('cash','certificate','existing_credit','payment_reversal','bonus'),bonus:visitBonusPayment,branchId:ID,expectedRevision:REVISION,moneyMovementId:ID,expectedMovementRevision:REVISION,expectedSaleRevision:REVISION,certificateIntentId:certificateIntent,certificateTarget},
    ['clientId'], { oneOf: [
      {properties:{mode:{const:'bonus'}},required:['mode','visitId','branchId','expectedRevision','bonus'],
        propertyNames:{enum:['networkId','mode','clientId','visitId','branchId','expectedRevision','bonus']}},
      {properties:{mode:{const:'payment_reversal'}},required:['mode','visitId','moneyMovementId','expectedRevision','expectedMovementRevision'],propertyNames:{enum:['networkId','mode','clientId','visitId','moneyMovementId','expectedRevision','expectedMovementRevision','reason']}},{not:{properties:{mode:{enum:['payment_reversal','bonus']}},required:['mode']},allOf: [{not:needs('bonus')},...paymentDependencies,{if:{properties:{mode:{const:'certificate'}},required:['mode']},then:{required:['branchId','certificateIntentId','certificateTarget'],not:{anyOf:[needs('cashAccountId'),needs('categoryId'),needs('amountMinor'),needs('allocations')]}},else:{if:{properties:{mode:{const:'existing_credit'}},required:['mode']},then:{required:['branchId','saleId','amountMinor','expectedSaleRevision'],not:{anyOf:['cashAccountId','categoryId','allocations','certificateIntentId','certificateTarget','connectionId','providerPaymentId','paymentIntentId','occurredAt'].map(key=>needs(key))}},else:{required:['cashAccountId','categoryId','amountMinor'],not:{anyOf:[needs('certificateIntentId'),needs('certificateTarget'),needs('expectedSaleRevision')]}}}}]}] }),

  'WF-10': workflow('WF-10', 'Восстановить списание или завершить срок продукта', {
    productId: ID, mode: enumeration('restore', 'expire'), movementId: ID,certificateAllocationId:ID,amountMinor:POSITIVE_MONEY,
  }, ['productId', 'mode', 'reason'], { oneOf: [byMode('expire',[],{not:{anyOf:[needs('certificateAllocationId'),needs('amountMinor')]}}), byMode('restore', ['movementId'])],allOf:[ifPresent('certificateAllocationId',needs('amountMinor')),ifPresent('amountMinor',needs('certificateAllocationId'))] }),

  'WF-11': workflow('WF-11', 'Оформить возврат продажи', {
    saleId: ID, branchId: ID, cashAccountId: ID, categoryId: ID,
    items: list(object({ saleItemId: ID, quantity: QUANTITY,refundLegs:list(refundLeg,{minItems:0,maxItems:100}) }, ['saleItemId']), { minItems: 1 }),
  }, ['saleId', 'items', 'reason']),

  'WF-12': workflow('WF-12', 'Пересчитать показатели клиента', { clientId: ID }, ['clientId']),

  'WF-13': workflow('WF-13', 'Задачи и подсказки', { clientId: ID, mode: { const: 'task_save' }, taskId: ID, expectedRevision: REVISION, leadId: ID, branchId: ID, title: { ...TEXT, maxLength: 500 }, dueAt: { anyOf: [TIME, { type: 'null' }] }, assignedTo: { anyOf: [ID, { type: 'null' }] }, done: BOOL }, [], { oneOf: [{ not: needs('mode') }, byMode('task_save', [], { anyOf: [needs('taskId', 'expectedRevision'), { required: ['title'], anyOf: [needs('leadId'), needs('clientId')] }] })] }),

  'WF-14': workflow('WF-14', 'Запланировать действие', {
    entityKind: { ...TEXT, description: 'Handle модуля из GET /v1/schema.' }, recordId: ID,
    actionCode: enumeration('send_message', 'start_call', 'refresh_metrics', 'refresh_hints', 'create_task'),
    dueAt: TIME, dedupeKey: TEXT, ruleId: ID,
    payload: { type: 'object', description: 'request целевого WF-18/WF-12/WF-13 либо {title} для create_task; networkId берётся из задания, clientId может быть взят из исходной записи.' },
  }, ['entityKind', 'recordId', 'actionCode', 'dueAt']),

  'WF-15': workflow('WF-15', 'Выполнить готовые отложенные действия', {
    mode:enumeration('automation_reconcile'),
    actionId: ID, limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
  }),

  'WF-16': workflow('WF-16', 'Найти или изменить сопоставление источника', {
    mode: { const: 'resolve' }, sourceSystem: TEXT, rawKey: TEXT, channelId: ID, clientId: ID,
  }, ['sourceSystem', 'rawKey'], { oneOf: [
    byMode('resolve'),
    { required: ['channelId', 'reason'], not: { required: ['mode'] } },
  ] }),

  'WF-17': workflow('WF-17', 'Проверить подключение или обработать проверенное событие', {
    action: { const: 'check' }, connectionId: ID, eventId: ID,
  }, [], { oneOf: [
    { required: ['action', 'connectionId'], not: { required: ['eventId'] } },
    { required: ['eventId'], not: { required: ['action'] } },
  ] }),

  'WF-18': workflow('WF-18', 'Связать диалог или поставить сообщение и звонок в очередь', {
    ...messageProperties, mode: enumeration('message','call','wazzup_link_existing'),
    expectedActorId: ID, channelId: {type:'string',pattern:'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'},
    chatType:{const:'telegram'},chatId:{type:'string',pattern:'^[0-9]+$',maxLength:64},expectedClientRevision:REVISION,
    leads:list(object({leadId:ID,expectedRevision:REVISION},['leadId','expectedRevision']),{maxItems:100}),confirm:{const:true},
  }, ['mode'], {oneOf:[
    object({networkId:ID,reason:TEXT,...messageProperties},['networkId','mode','branchId','connectionId','clientId','contactId'],{allOf:[condition(isMode('message'),messageContent)]}),
    object({networkId:ID,expectedActorId:ID,mode:{const:'wazzup_link_existing'},branchId:ID,connectionId:ID,
      channelId:{type:'string',pattern:'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'},
      chatType:{const:'telegram'},chatId:{type:'string',pattern:'^[0-9]+$',maxLength:64},clientId:ID,expectedClientRevision:REVISION,
      leads:list(object({leadId:ID,expectedRevision:REVISION},['leadId','expectedRevision']),{maxItems:100}),confirm:{const:true}},
      ['networkId','mode','branchId','connectionId','channelId','chatType','chatId','clientId','expectedClientRevision','leads','confirm']),
  ]}),

  'WF-19': workflow('WF-19', 'Создать платёжное намерение', {
    branchId: ID, connectionId: ID, clientId: ID, saleId: ID, visitId: ID,
    reservationId: ID, policyId: ID, purpose: enumeration('new_sale', 'repayment', 'existing_product'),
    amountMinor: { type: 'string', pattern: '^[1-9][0-9]*$', maxLength: 16, description: 'Положительные копейки; handler дополнительно ограничивает сумму Number.MAX_SAFE_INTEGER.' },
    currency: { type: 'string', pattern: '^[A-Z]{3}$' },
    description: { type: 'string', maxLength: 500 }, returnUrl: { type: 'string', format: 'uri' },
  }, ['branchId', 'connectionId', 'clientId', 'purpose', 'amountMinor', 'currency'], {
    allOf: [
      condition({ properties: { purpose: { const: 'new_sale' } }, required: ['purpose'] }, { anyOf: [needs('saleId'), needs('visitId')] }),
      condition({ properties: { purpose: { const: 'existing_product' } }, required: ['purpose'] }, needs('saleId')),
      ifPresent('reservationId', needs('visitId')),
    ],
  }),

  'WF-20': workflow('WF-20', 'Обработать проверенное событие звонка', { eventId: ID }, ['eventId']),

  'WF-21': workflow('WF-21', 'Запросить разбор звонка или обработать его результат', {
    eventId: ID, callId: ID, connectionId: ID, scriptVersion: { type: 'string', maxLength: 200 },
  }, [], { oneOf: [
    { required: ['eventId'], not: { required: ['callId'] } },
    { required: ['callId', 'connectionId'], not: { required: ['eventId'] } },
  ] }),

  'WF-22': workflow('WF-22', 'Записать табель, рассчитать или скорректировать зарплату', {
    mode: enumeration('create_period', 'record_attendance', 'calculate', 'adjust_prior'), ...rangeProperties,
    periodId: ID, employeeIds: ids({ minItems: 1 }), accountingRunId: ID,
    employeeId: ID, branchId: ID, workDate: DATE,
    hours: { ...NONNEGATIVE_QUANTITY, description: 'Фактические часы дня, от 0 до 24.' },
    shifts: { ...NONNEGATIVE_QUANTITY, description: 'Фактические смены дня, от 0 до 1.' },
    source: OBJECT, approve: BOOL, expectedRevision: REVISION, createOnly: BOOL,
    priorLineId: ID, sourceEntity: enumeration('refund_items', 'money_movements', 'accounting_entries'), sourceRecordId: ID, confirm: BOOL,
  }, ['mode'], { oneOf: [
    byMode('create_period', ['periodFrom', 'periodTo']),
    byMode('record_attendance', ['employeeId', 'branchId', 'workDate', 'hours', 'shifts', 'source']),
    byMode('calculate', [], periodSelection),
    byMode('adjust_prior', ['periodId', 'priorLineId', 'sourceEntity', 'sourceRecordId', 'reason', 'confirm'], { properties: { mode: { const: 'adjust_prior' }, confirm: { const: true }, reason: { type: 'string', pattern: '\\S' } } }),
  ] }),

  'WF-23': workflow('WF-23', 'Утвердить расчёт и закрыть зарплатный период', {
    periodId: ID, runId: ID, confirmScope: BOOL,
  }, ['periodId', 'runId']),

  'WF-24': workflow('WF-24', 'Опубликовать версию правил', {
    mode:enumeration('lead_pipeline','lead_incoming_rules','lead_automation_rules','bonus_policy','gift_wheel_settings'),expectedVersion:TEXT,settings:OBJECT,
    stage:enumeration('preview','publish'),policies:list(OBJECT,{minItems:1,maxItems:10}),sourceProofSha256:sourceHash,previewHash:sourceHash,
    rules:{anyOf:[list(object({recordID:ID,fromStateId:ID,toStateId:ID,effectCodes:list(OBJECT,{maxItems:10}),active:BOOL},['fromStateId','toStateId','effectCodes','active']),{maxItems:100}),list(object({id:TEXT,sourceRuleId:TEXT,name:TEXT,event:enumeration('lead_created','stage_entered','created_or_entered','visit_changed','product_changed'),stageIds:ids({minItems:1,maxItems:100}),predicate:OBJECT,delayMinutes:{type:'integer',minimum:0,maximum:525600},effects:list(OBJECT,{maxItems:20}),enabled:BOOL,version:REVISION,exclusionReason:STRING,anchor:enumeration('visit_start','product_expiry'),offsetMinutes:{type:'integer'},enabledAt:TIME,branchIds:ids()},['id','name','event','stageIds','delayMinutes','effects','enabled','version']),{maxItems:500})]},
    stages:list(pipelineStage,{minItems:1,maxItems:100}),transitions:list(pipelineTransition,{maxItems:1000}),
    module: enumeration('booking_policies', 'sales_policies', 'accounting_policies', 'attribution_policies', 'motivation_schemes', 'automation_rules'),
    recordId: ID, effectiveFrom: TIME, effectiveTo: TIME,
  }, [], {oneOf:[{required:['module','recordId'],not:needs('mode')},byMode('lead_pipeline',['expectedVersion','stages','transitions']),byMode('lead_incoming_rules',['expectedVersion','rules']),byMode('lead_automation_rules',['expectedVersion','rules']),
    byMode('gift_wheel_settings',['expectedVersion','settings']),
    byMode('bonus_policy',['stage','policies','sourceProofSha256'],{allOf:[condition({properties:{stage:{const:'publish'}},required:['stage']},needs('previewHash'))]})]}),

  'WF-25': workflow('WF-25', 'Сравнить версии правил и применить проверенный пересчёт', {
    mode: enumeration('preview', 'activate'), family: enumeration('accounting', 'attribution', 'payroll'),
    oldPolicyId: ID, newPolicyId: ID, ...rangeProperties, periodId: ID,
    basis: enumeration('sales', 'cash', 'revenue', 'debt'), accountingRunId: ID,
    employeeIds: ids({ minItems: 1 }), previewRunId: ID, expectedWatermark: TEXT,
  }, ['mode'], { oneOf: [
    byMode('activate', ['previewRunId', 'expectedWatermark']),
    byMode('preview', ['family', 'oldPolicyId', 'newPolicyId'], { allOf: [
      condition({ properties: { family: { enum: ['accounting', 'attribution'] } } }, needs('periodFrom', 'periodTo')),
      condition({ properties: { family: { const: 'attribution' } } }, needs('basis')),
      condition({ properties: { family: { const: 'payroll' } } }, periodSelection),
      condition({ properties: { family: { const: 'attribution' }, basis: { const: 'revenue' } }, required: ['basis'] }, needs('accountingRunId')),
    ] }),
  ] }),

  'WF-26': workflow('WF-26', 'Найти, проверить или объединить дубли клиентов', {
    mode: enumeration('scan', 'propose', 'preview', 'merge'), caseId: ID, canonicalClientId: ID,
    clientIds:ids({minItems:2,maxItems:2}),expectedClientRevisions:{type:'object',minProperties:2,maxProperties:2,propertyNames:ID,additionalProperties:REVISION},
    previewHash: TEXT, confirm: BOOL, fieldResolution,
  }, ['mode'], { oneOf: [
    byMode('scan'),byMode('propose',['clientIds','expectedClientRevisions','reason']), byMode('preview', ['caseId', 'canonicalClientId']),
    byMode('merge', ['caseId', 'canonicalClientId', 'previewHash', 'reason', 'confirm'], { properties: { mode: { const: 'merge' }, confirm: { const: true } } }),
  ] }),

  'WF-27': bonusSourceImport(payrollSourceImport(certificateSourceImport(workflow('WF-27', 'Проверить или применить импорт', {
    mode: enumeration('preview', 'apply'), sourceSystem: enumeration('yclients', 'amocrm', 'platrum', 'test'),
    sourceTenant: TEXT, sourceFileIds: ids({ minItems: 1 }),
    checksums: { type: 'object', additionalProperties: TEXT }, mappingVersion: TEXT,
    records: list(profiledImportRow(false), { maxItems: 1000 }),
    previewHash: TEXT, confirm: BOOL, backupReference: TEXT,
  }, ['mode', 'sourceSystem', 'sourceTenant', 'sourceFileIds', 'checksums', 'mappingVersion', 'records'], { allOf: [
    condition(isMode('apply'), { required: ['previewHash', 'confirm', 'backupReference'], properties: { confirm: { const: true }, records: { items: profiledImportRow(true) } } }),
    {if:zeroSourceServiceProfile,then:{properties:{sourceSystem:{const:'yclients'},sourceTenant:{const:'624783'},records:{items:importRow(false,true)}}},
     else:{if:sourceOpeningProfile,then:{properties:{sourceSystem:{const:'yclients'},sourceTenant:{const:'624783'},records:{minItems:1,maxItems:100,items:sourceOpeningRow()}}},
      else:{properties:{records:{items:importRow()}}}}},
  ] })))),

  'WF-41': workflow('WF-41', 'Настроить расчёт зарплат', {
    action: enumeration('rule_draft_save','criterion_draft_save','scheme_draft_save','assignment_save','assignment_revise','assignment_bind','adjustment_save','bonus_basis_publish'),
    recordId: ID, expectedRevision: REVISION,
    values: object({branchId:ID,name:TEXT,ruleJson:OBJECT,criterionJson:object({metric:enumeration('services_revenue','goods_revenue','hours'),op:enumeration('eq','gte','lte'),value:{type:'string',pattern:'^-?[0-9]+$'}},['metric','op','value']),policyKey:TEXT,
      standardRuleId:ID,conditionalLinks:list(object({ruleId:ID,criterionId:ID},['ruleId','criterionId'])),rawScheme:OBJECT,
      employeeId:ID,schemeId:ID,validFrom:DATE,validTo:{...DATE,type:['string','null']},individualParameters:OBJECT,
      expectedSchemeRevision:REVISION, snapshots:list(object({id:ID,revision:REVISION},['id','revision']),{minItems:1,maxItems:1000}),
      evidence:OBJECT,evidenceFileId:ID,evidenceFileSha256:TEXT,sourceFileId:ID,stage:enumeration('preview','apply'),previewHash:TEXT,
      previousAssignmentId:ID,expectedPreviousRevision:REVISION,
      kind:enumeration('bonus','penalty'),amountMinor:POSITIVE_MONEY,occurredAt:TIME,reason:TEXT,
      effectiveFrom:DATE,expectedVersion:{type:'integer',minimum:0,maximum:2147483646},bonusCommissionBasis:enumeration('net_service_price','paid_money')}),
  }, ['action','values'], {allOf:[ifPresent('recordId',needs('expectedRevision'))],oneOf:[
    {properties:{action:{const:'rule_draft_save'},values:{required:['branchId','name','ruleJson']}}},
    {properties:{action:{const:'criterion_draft_save'},values:{required:['branchId','name','criterionJson']}}},
    {properties:{action:{const:'scheme_draft_save'},values:{required:['branchId','name','standardRuleId','conditionalLinks']}}},
    {properties:{action:{const:'bonus_basis_publish'},values:object({branchId:ID,schemeId:ID,effectiveFrom:DATE,
      expectedVersion:{type:'integer',minimum:0,maximum:2147483646},bonusCommissionBasis:enumeration('net_service_price','paid_money')},
      ['branchId','schemeId','effectiveFrom','expectedVersion','bonusCommissionBasis'])}},
    {properties:{action:{const:'assignment_save'},values:{required:['employeeId','branchId','schemeId','validFrom']}}},
    ...['assignment_revise','assignment_bind'].map(action=>({required:['recordId','expectedRevision'],properties:{action:{const:action},
      values:{required:['employeeId','branchId','schemeId','expectedSchemeRevision','validFrom','snapshots','evidence','evidenceFileId','evidenceFileSha256','sourceFileId','stage',
        ...(action==='assignment_bind'?['previousAssignmentId','expectedPreviousRevision']:[])],
        allOf:[condition({properties:{stage:{const:'apply'}}},needs('previewHash'))]}}})),
    {properties:{action:{const:'adjustment_save'},values:{required:['employeeId','branchId','kind','amountMinor','occurredAt','reason']}}},
  ]}),

  'WF-28': workflow('WF-28', 'Сверить факты, обязательства и остатки', rangeProperties, ['periodFrom', 'periodTo']),

  'WF-29': workflow('WF-29', 'Управлять сотрудниками, ролями и доступом', {
    mode: enumeration('staff', 'staff_services', 'access_role_save', 'access_assign_roles'),
    employeeId: ID, userId: ID, accessRoleId: ID, employee: object(employeeProperties), expectedRevision: REVISION,
    branchId: ID, serviceIds: ids(),
    branches: list(object({ branchId: ID, validFrom: DATE, validTo: DATE, canReceiveVisits: BOOL, onlineAvailable: BOOL }, ['branchId'])),
    roleId: ID, roleIds: ids(), expectedVersion: TEXT, name: TEXT, description: STRING,
    permissions: object({ actions: {type:'object', additionalProperties: enumeration('allow','deny','inherit')}, readableModules: list(STRING), editableModules: list(STRING), operations: list(STRING), allBranches: BOOL, ownEmployeeOnly: BOOL, allEmployees: BOOL }, ['actions','readableModules','editableModules','operations','allBranches','ownEmployeeOnly','allEmployees']),
  }, [], {
    oneOf: [
      byMode('access_role_save',['name','permissions'],{allOf:[ifPresent('roleId',needs('expectedVersion'))]}),
      byMode('access_assign_roles',['userId','roleIds','expectedVersion']),
      byMode('staff_services',['employeeId','branchId','serviceIds','expectedVersion'],{not:{anyOf:['employee','branches','userId','roleId','roleIds','permissions','name','description','expectedRevision'].map(key=>needs(key))}}),
      {not:{properties:{mode:{enum:['staff_services','access_role_save','access_assign_roles']}},required:['mode']},anyOf:[needs('employeeId'),needs('employee')],allOf:[condition({not:{required:['employeeId']}},{required:['employee'],properties:{employee:{required:['full_name','status']}},anyOf:[needs('accessRoleId'),{properties:{employee:{required:['position_id']}}}]})]},
    ],
  }),

  'WF-30': workflow('WF-30', 'Провести расход, перемещение или выплату зарплаты', {
    mode: enumeration('expense', 'transfer', 'payroll_payout'), cashAccountId: ID, categoryId: ID, accrualBranchId: ID,
    amountMinor: POSITIVE_MONEY, destinationAccountId: ID, channelId: ID,
    occurredAt: TIME, incurredAt: TIME, periodFrom: DATE, periodTo: DATE,
    allocation: JSON, note: STRING, periodId: ID, runId: ID, employeeId: ID,
  }, ['mode', 'cashAccountId', 'categoryId', 'amountMinor'], {
    oneOf: [byMode('expense'), byMode('transfer', ['destinationAccountId']), byMode('payroll_payout', ['periodId', 'runId', 'employeeId'])],
  }),

  'WF-31': workflow('WF-31', 'Рассчитать управленческий учёт', {
    ...rangeProperties, policyId: ID, mode: enumeration('preview', 'activate'),
  }, ['periodFrom', 'periodTo', 'policyId', 'mode']),

  'WF-32': workflow('WF-32', 'Рассчитать атрибуцию источников', {
    ...rangeProperties, policyIds: ids({ minItems: 1 }), basis: enumeration('sales', 'cash', 'revenue', 'debt'),
    mode: enumeration('preview', 'activate'), accountingRunId: ID,
  }, ['periodFrom', 'periodTo', 'policyIds', 'basis', 'mode'], { allOf: [
    condition({ properties: { basis: { const: 'revenue' } }, required: ['basis'] }, needs('accountingRunId')),
  ] }),

  'WF-33': workflow('WF-33', 'Рассчитать метрики по выбранной модели источников', {
    ...rangeProperties, metricIds: ids({ minItems: 1 }), attributionRunId: ID, policyId: ID,
  }, ['periodFrom', 'periodTo', 'metricIds', 'attributionRunId', 'policyId']),

  'WF-34': workflow('WF-34', 'Скорректировать запись', {
    legacyVisitId: ID, expectedRevision: REVISION,
    reason: {type:'string',minLength:1,maxLength:1000},
    matchEvidence: object({
      sourceKey:{type:'string',pattern:'^[a-f0-9]{64}$'},
      clientSourceKey:{type:'string',pattern:'^[a-f0-9]{64}$'},
      sourceTenant:enumeration(...yclientsVisitSourceTenants),
      expectedPhone:{type:'string',pattern:'^7[0-9]{10}$'},
      evidence:enumeration('UNIQUE_PHONE','EXACT_PHONE_AND_NAME','VISIT_ONLY_UNIQUE_PHONE'),
      matchNameTokens:list({type:'string',pattern:'^[а-яa-z]+$',maxLength:80},{maxItems:20}),
      expectedBranchCode:enumeration(...yclientsVisitSourceTenants.map(tenant=>`YC-${tenant}`)),
    },['sourceKey','clientSourceKey','sourceTenant','expectedPhone','evidence','expectedBranchCode'],{
      allOf:[
        {oneOf:yclientsVisitSourceTenants.map(tenant=>({properties:{
          sourceTenant:{const:tenant},expectedBranchCode:{const:`YC-${tenant}`},
        }}))},
        condition({properties:{evidence:{const:'EXACT_PHONE_AND_NAME'}},required:['evidence']},
          {required:['matchNameTokens'],properties:{matchNameTokens:{minItems:2}}}),
        condition({properties:{evidence:{enum:['UNIQUE_PHONE','VISIT_ONLY_UNIQUE_PHONE']}},required:['evidence']},
          {properties:{matchNameTokens:{maxItems:0}}}),
      ],
    }),
    patch: object({
      startsAtLocal:{type:['string','null'],pattern:'^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}$'},
      clientName:{type:['string','null'],minLength:1,maxLength:240},
      employeeName:{type:['string','null'],minLength:1,maxLength:240},
      status:{type:['string','null'],minLength:1,maxLength:240},
      serviceNames:{anyOf:[{type:'null'},list({type:'string',minLength:1,maxLength:240},{maxItems:50})]},
      note:{type:['string','null'],maxLength:4000},
      clientId:{anyOf:[{type:'null'},ID]},
    },[],{minProperties:1}),
  }, ['legacyVisitId','expectedRevision','reason','patch'], {
    allOf:[ifPresent('matchEvidence',{properties:{patch:{required:['clientId'],properties:{clientId:ID}}}})],
  }),

  'WF-35': workflow('WF-35', 'Дополнить плановый бюджет заявки amoCRM', {
    mode: enumeration('preview','apply'), sourceTenant: TEXT,
    sourceFileId: ID, sourceFileSha256: sourceHash,
    budgetUpdates: list(amocrmBudgetUpdate,{minItems:1,maxItems:100}),
    previewHash: sourceHash, confirm: BOOL, backupReference: TEXT,
  }, ['mode','sourceTenant','sourceFileId','sourceFileSha256','budgetUpdates'], {
    allOf:[condition(isMode('apply'),{required:['previewHash','confirm','backupReference'],properties:{confirm:{const:true}}})],
  }),

  'WF-36': workflow('WF-36', 'Дополнить реквизиты товаров', {
    mode: enumeration('preview','apply'),
    sourceTenant: enumeration(...yclientsVisitSourceTenants),
    sourceFileId: ID, sourceFileSha256: sourceHash,
    packetFileId: ID, packetFileSha256: sourceHash,
    metadataUpdates: list(yclientsRetailMetadataUpdate,{minItems:1,maxItems:100}),
    previewHash: sourceHash, confirm: BOOL, backupReference: TEXT,
  }, ['mode','sourceTenant','sourceFileId','sourceFileSha256','packetFileId',
      'packetFileSha256','metadataUpdates'], {
    allOf:[condition(isMode('apply'),{required:['previewHash','confirm','backupReference'],
      properties:{confirm:{const:true}}})],
  }),

  'WF-37': workflow('WF-37', 'Перенести записи в журнал', {
    mode: enumeration('preview','apply'), branchId: ID,
    sourceTenant: enumeration(...yclientsVisitSourceTenants),
    rows: list(object({legacyVisitId: ID,expectedRevision: REVISION,endsAt:TIME,...sourceOverlapProperties},['legacyVisitId','expectedRevision'],sourceOverlapRules),{minItems:1,maxItems:100}),
    previewHash: sourceHash, confirm: BOOL, backupReference: TEXT,
  }, ['mode','branchId','sourceTenant','rows'], {
    allOf:[condition(isMode('apply'),{required:['previewHash','confirm','backupReference'],properties:{confirm:{const:true}}})],
  }),

  'WF-38': workflow('WF-38', 'Перенести денежные операции', {
    sourceProfile:enumeration('yclients-cash-source-refresh-v1',HISTORICAL_CASH_PROFILE),batchId:{const:'cash-20261008-v1'},
    baselineFileId:ID,baselineFileSha256:sourceHash,manifestFileId:ID,manifestSha256:{const:'efd634c9a205ca0979d221c00c6347d23c6a1f364f763e8645a04f3fe06e9bf3'},
    mode: enumeration('preview','apply'), branchId: ID, sourceTenant: enumeration(...yclientsFinanceSourceTenants),
    sourceFileId: ID, sourceFileSha256: sourceHash,
    rows: list(object({sourceKey: sourceHash},['sourceKey']),{minItems:1,maxItems:100}),
    accounts: list(object({sourceName: TEXT,cashAccountId: ID,expectedRevision: REVISION},['sourceName','cashAccountId','expectedRevision']),{minItems:1,maxItems:100}),
    categories: list(object({sourceName: TEXT,categoryId: ID,expectedRevision: REVISION},['sourceName','categoryId','expectedRevision']),{minItems:1,maxItems:100}),
    previewHash: sourceHash, confirm: BOOL, backupReference: TEXT,
  }, ['mode','branchId','sourceTenant','sourceFileId','sourceFileSha256','rows','accounts','categories'], {
    oneOf:[
      {not:{anyOf:['sourceProfile','batchId','baselineFileId','baselineFileSha256','manifestFileId','manifestSha256'].map(field=>needs(field))}},
      {required:['sourceProfile','batchId','baselineFileId','baselineFileSha256','manifestFileId','manifestSha256'],
       properties:{sourceProfile:{const:'yclients-cash-source-refresh-v1'}}},
      {required:['sourceProfile'],properties:{sourceProfile:{const:HISTORICAL_CASH_PROFILE},rows:{maxItems:8},accounts:{maxItems:8},categories:{maxItems:8}},
       not:{anyOf:['batchId','baselineFileId','baselineFileSha256','manifestFileId','manifestSha256'].map(field=>needs(field))}},
    ],
    allOf:[condition(isMode('apply'),{required:['previewHash','confirm','backupReference'],properties:{confirm:{const:true}}})],
  }),

  'WF-39': workflow('WF-39', 'Перенести операции по счетам клиентов', {
    mode: enumeration('preview','apply'), networkId: ID, sourceTenant: enumeration('624783'),
    operationsFileId: ID, operationsFileSha256: sourceHash,
    accountsFileId: ID, accountsFileSha256: sourceHash,
    rows: list(object({sourceKey: sourceHash},['sourceKey']),{minItems:1,maxItems:100}),
    previewHash: sourceHash, confirm: BOOL, backupReference: TEXT,
  }, ['mode','networkId','sourceTenant','operationsFileId','operationsFileSha256','accountsFileId','accountsFileSha256','rows'], {
    allOf:[condition(isMode('apply'),{required:['previewHash','confirm','backupReference'],properties:{confirm:{const:true}}})],
  }),
});
