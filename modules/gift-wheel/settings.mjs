import {initialLeadStage} from '../domain/crm/lead-pipeline-scope.mjs';
import {authorizeCommand,requireRecord,requireBranch} from '../domain/access/auth.mjs';
import {requireThat} from '../domain/errors.mjs';
import {digest} from '../domain/store.mjs';
import {defaultGiftSettings,validateSettings} from './validation.mjs';
export async function giftSnapshot(tx){const rows=await tx.list('lifecycle_transitions',{where:{entity_kind:'gift_wheel',action_code:'gift_wheel'},limit:2});requireThat(rows.length<=1,'GIFT_CONFIG_AMBIGUOUS','Настройки колеса неоднозначны',409);const settings=rows[0]?.automation_config_json??structuredClone(defaultGiftSettings);return{version:digest(settings),settings,row:rows[0]};}
export async function readGiftSettings(tx,actor){authorizeCommand(actor,'WF-24');const {version,settings}=await giftSnapshot(tx);return{version,settings};}
export async function saveGiftSettings(tx,actor,r){authorizeCommand(actor,'WF-24');requireThat(String(r.networkId)===tx.networkId&&Object.keys(r).every(k=>['networkId','mode','expectedVersion','settings'].includes(k))&&r.mode==='gift_wheel_settings','GIFT_INPUT_INVALID','Некорректные настройки');await tx.lock(`lead-pipeline:${tx.networkId}`);const current=await giftSnapshot(tx);requireThat(r.expectedVersion===current.version,'GIFT_CONFIG_CHANGED','Настройки уже изменены',409);const s=validateSettings(r.settings);
 if(s.sourceId){const x=await tx.get('channels',s.sourceId);requireRecord(actor,x);requireThat(x.active,'SOURCE_INACTIVE','Источник отключён');}
 if(s.initialStageId){const x=await tx.get('lifecycle_states',s.initialStageId);requireRecord(actor,x);requireThat(x.entity_kind==='lead'&&x.active&&!x.is_terminal,'INVALID_STATE','Этап недоступен');}
 if(s.branchId){requireBranch(actor,s.branchId);const x=await tx.get('branches',s.branchId);requireRecord(actor,x);requireThat(x.active!==false,'BRANCH_INACTIVE','Филиал отключён');}
 if(s.responsibleEmployeeId){const x=await tx.get('employees',s.responsibleEmployeeId);requireRecord(actor,x);requireThat(x.status==='active','EMPLOYEE_INACTIVE','Сотрудник отключён');}
 const storageStageId=s.initialStageId||(await initialLeadStage(tx)).recordID;
 const fields={entity_kind:'gift_wheel',action_code:'gift_wheel',name:'Колесо подарков',from_state_id:storageStageId,to_state_id:storageStageId,allowed_role_ids_json:[],conditions_json:[],effect_codes_json:[],automation_config_json:s,active:s.enabled};
 if(current.row)await tx.update('lifecycle_transitions',current.row.recordID,fields,{audit:true});else await tx.create('lifecycle_transitions',fields,{audit:true});return{giftWheelSettings:{version:digest(s),settings:s}};}
