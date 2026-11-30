import {requireThat} from '../errors.mjs';

export function canReadFinanceOverview(actor) {
 return actor.superuser === true || (actor.roles ?? []).some(role => ['owner','epilaniya-owner','epilaniya_owner'].includes(role));
}
export function requireFinanceOverview(actor) {
 requireThat(canReadFinanceOverview(actor),'FINANCE_OVERVIEW_FORBIDDEN','Общие финансовые показатели доступны главному администратору',403);
}
export const overviewModules = new Set(['accounting_entries','attribution_entries','calculation_runs']);
export const overviewActions = new Set(['WF-28','WF-31','WF-32','WF-33']);
const scopedFinanceModules = new Set(['sales','sale_items','money_movements','receivables','payment_allocations','certificate_allocations','client_metrics','client_branch_metrics','installment_plans','payment_intents','source_client_account_events','source_client_account_snapshots']);
export function requireFinanceReadScope(actor,handle,query) {
 if(canReadFinanceOverview(actor)||!scopedFinanceModules.has(handle))return;
 const scoped=Boolean(query.ids?.length)||query.filters.some(filter=>['client_id','sale_id','visit_id','receivable_id','money_movement_id'].includes(filter.field)&&/^[1-9]\d*$/.test(filter.value));
 requireThat(scoped,'FINANCE_CLIENT_SCOPE_REQUIRED','Выберите клиента или визит для просмотра финансовых операций',403);
}
export const cashPrivateFields = new Set(['opening_balance_minor','opening_balance_at']);
export const financePrivateFields=handle=>handle==='cash_accounts'?cashPrivateFields:new Set(handle==='business_operations'?['result_json']:handle==='audit_events'?['before_json','after_json']:[]);
export function visibleFinanceRecord(actor,handle,record) {
 if(canReadFinanceOverview(actor))return record;
 const fields=financePrivateFields(handle);
 return Object.fromEntries(Object.entries(record).filter(([key]) => !fields.has(key)));
}
