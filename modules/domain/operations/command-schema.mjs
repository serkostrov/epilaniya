import {canAccess} from '../access/access-policy.mjs';
import {operationPermission} from '../access/operation-permissions.mjs';

const clone=value=>structuredClone(value);

function removeProperty(schema,name){
 if(schema.properties)delete schema.properties[name];
}

function removeNestedProperty(schema,parent,name){
 const child=schema.properties?.[parent]?.items;
 if(child?.properties)delete child.properties[name];
}

function removeCondition(schema,predicate){
 if(Array.isArray(schema.allOf))schema.allOf=schema.allOf.filter(rule=>!predicate(rule));
 if(schema.allOf?.length===0)delete schema.allOf;
}

function conditionRequires(rule,name){
 return Array.isArray(rule?.if?.required)&&rule.if.required.includes(name);
}

function projectClient(schema,actor){
 if(!operationPermission(actor,'personal_discount'))removeProperty(schema,'personalDiscountBps');
}

function projectBooking(schema,actor,code){
 if(code==='WF-04'){
  // Public booking has its own audience and form; never offer machine input in the CRM.
  for(const name of ['widgetId','serviceIds','customer','consents','configVersion','attribution','phoneVerification','phoneSessionHash','intervals'])removeProperty(schema,name);
  schema.oneOf=schema.oneOf.filter(branch=>!['public_booking','work_interval_delete'].includes(branch.properties?.mode?.const));
  schema.properties.mode={const:'work_interval'};
  schema.properties.employeeId={type:'string',pattern:'^[0-9]+$'};
 }
 if(!operationPermission(actor,'manual_duration')){
  removeProperty(schema,'durationMinutes');
  removeCondition(schema,rule=>conditionRequires(rule,'durationMinutes'));
 }
 if(code==='WF-04'&&!operationPermission(actor,'work_interval')){
  const branches=Array.isArray(schema.oneOf)?schema.oneOf:[];
  schema.oneOf=branches.filter(branch=>branch.properties?.mode?.const!=='work_interval');
  // The canonical schema uses a const property to expose the optional mode.
  // Once its only branch is projected out, leaving that property would make
  // the ordinary visit form offer an impossible value.
  removeProperty(schema,'mode');
 }
}

function projectSale(schema,actor){
 if(!operationPermission(actor,'manual_price')){
  removeNestedProperty(schema,'items','unitPriceMinor');
  removeCondition(schema,rule=>rule?.if?.properties?.items?.contains?.required?.includes('unitPriceMinor'));
 }
}

function projectPayroll(schema,actor){
 const modes={
  create_period:operationPermission(actor,'payroll_create_period'),
  record_attendance:operationPermission(actor,'payroll_attendance'),
  calculate:true,
  adjust_prior:operationPermission(actor,'payroll_adjust_prior'),
 };
 if(schema.properties?.mode?.enum)
  schema.properties.mode.enum=schema.properties.mode.enum.filter(mode=>modes[mode]!==false);
 if(Array.isArray(schema.oneOf))
  schema.oneOf=schema.oneOf.filter(branch=>{
   const mode=branch.properties?.mode?.const;
   return mode===undefined||modes[mode]!==false;
  });
 if(!operationPermission(actor,'payroll_approve_attendance'))removeProperty(schema,'approve');
}

function projectFinance(schema,actor){
 if(operationPermission(actor,'payroll_payout'))return;
 if(schema.properties?.mode?.enum)schema.properties.mode.enum=schema.properties.mode.enum.filter(mode=>mode!=='payroll_payout');
 if(Array.isArray(schema.oneOf))schema.oneOf=schema.oneOf.filter(branch=>branch.properties?.mode?.const!=='payroll_payout');
 for(const name of ['periodId','runId','employeeId'])removeProperty(schema,name);
}

export function commandSchemaFor(actor,code,canonicalSchema){
 const schema=clone(canonicalSchema);
 if(code==='WF-01'||code==='WF-02')projectClient(schema,actor);
 if(code==='WF-02'){for(const name of ['mode','widgetId','configVersion','customer','consents','attribution','website'])removeProperty(schema,name);schema.oneOf=schema.oneOf.filter(branch=>branch.properties?.mode?.const!=='public_gift_wheel');}
 if(code==='WF-01'){
  // Categories and bonuses have dedicated editors; keep the ordinary client form unchanged.
  const categoryFields=['categoryId','linkId','expectedLinkRevision'];
  const bonusFields=['cardId','cardTypeId','direction','amountMinor'];
  for(const field of ['mode','nameClassification','sourceTenant','sourceYclientsClientId','sourceFileSha256','phoneChange',...categoryFields,...bonusFields])
   removeProperty(schema,field);
  removeCondition(schema,rule=>['name_classification','amocrm_import_client','category_add','category_revoke','bonus_adjust','bonus_issue'].includes(rule.if?.properties?.mode?.const)||
   [...categoryFields,...bonusFields,'nameClassification','phoneChange'].some(field=>conditionRequires(rule,field)));
  if(schema.allOf?.length===0)delete schema.allOf;
 }
 if(code==='WF-03'){
  const specializedFields=['noteId','pinned','expectedPinRevision','expectedNoteRevision','giftCode','giftState','expectedGiftRevision'];
  for(const name of ['text','expectedActorId','sourceClientId','targetClientId','phone','previewHash','confirm',...specializedFields])removeProperty(schema,name);
  schema.properties.mode={const:'link_thread'};
  schema.oneOf=schema.oneOf.filter(branch=>!['add_note','edit_note','relink_client','set_note_pin','gift_wheel_status'].includes(branch.properties?.mode?.const));
  removeCondition(schema,rule=>specializedFields.some(field=>conditionRequires(rule,field)));
 }
 if(code==='WF-04'||code==='WF-07')projectBooking(schema,actor,code);
 if(code==='WF-04'&&!actor.allowedActions?.includes('WF-06')){
  removeProperty(schema,'initialStateId');
  removeCondition(schema,rule=>conditionRequires(rule,'initialStateId'));
 }
 if((code==='WF-04'||code==='WF-05')&&!canAccess(actor,'readableModules','retail_items')){
  removeProperty(schema,'retailItems');
  removeCondition(schema,rule=>conditionRequires(rule,'retailItems'));
  if(code==='WF-05'){
   schema.properties.mode.enum=schema.properties.mode.enum.filter(mode=>mode!=='edit_retail');
   schema.oneOf=schema.oneOf.filter(branch=>branch.properties?.mode?.const!=='edit_retail');
  }
 }
 // Automatic service-duration end times are accepted for every booking editor.
 // A manual departure is checked against the historical lines in the command.
 if(code==='WF-08'||code==='WF-05')projectSale(schema,actor);
 if(code==='WF-22')projectPayroll(schema,actor);
 if(code==='WF-30')projectFinance(schema,actor);
 if(code==='WF-24'){
  for(const key of ['mode','expectedVersion','stages','transitions','rules','stage','policies','settings','sourceProofSha256','previewHash'])removeProperty(schema,key);
  schema.oneOf=schema.oneOf.filter(branch=>!branch.properties?.mode?.const);
 }
 // Role management has a dedicated, version-aware editor in Settings.
 if(code==='WF-29'){
  for(const key of ['mode','roleId','roleIds','expectedVersion','name','description','permissions','branchId','serviceIds'])removeProperty(schema,key);
  schema.oneOf=schema.oneOf.filter(branch=>!branch.properties?.mode?.const);
 }
 return schema;
}
