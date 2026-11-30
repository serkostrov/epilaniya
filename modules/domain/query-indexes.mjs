import { createHash } from 'node:crypto';
import { definitions } from './config.mjs';
import { identifier } from './store.mjs';
import { requireThat } from './errors.mjs';

// These are deliberately small, workload-specific indexes. All business
// records live in Corteza tables and their fields are JSON values, so every
// expression below must stay text-compatible with read-query/lead-timeline.
const valueAt = field => `("values"->'${field}'->>0)`;

const TARGETS = Object.freeze([
  {
    handle: 'leads',
    key: 'network_stage_branch_created',
    kind: 'btree',
    fields: ['network_id', 'stage_id', 'branch_id'],
    suffix: ', created_at DESC NULLS LAST, id DESC',
    reason: 'Фильтры канбана по сети, этапу и филиалу с сортировкой по созданию',
  },
  {
    handle: 'leads',
    key: 'network_branch_created',
    kind: 'btree',
    fields: ['network_id', 'branch_id'],
    suffix: ', created_at DESC NULLS LAST, id DESC',
    reason: 'Список заявок филиала с сортировкой по созданию',
  },
  {
    handle: 'clients',
    key: 'full_name_trgm',
    kind: 'gin_trgm',
    expressionField: 'full_name',
    expression: `${valueAt('full_name')} COLLATE "und-x-icu"`,
    reason: 'ILIKE-поиск имени клиента из read-query',
  },
  {
    handle: 'client_contacts',
    key: 'raw_value_trgm',
    kind: 'gin_trgm',
    expressionField: 'raw_value',
    expression: valueAt('raw_value'),
    reason: 'ILIKE-поиск исходного телефона контакта',
  },
  {
    handle: 'client_contacts',
    key: 'normalized_value_trgm',
    kind: 'gin_trgm',
    expressionField: 'normalized_value',
    expression: valueAt('normalized_value'),
    reason: 'ILIKE-поиск нормализованного телефона контакта',
  },
  {
    handle: 'client_contacts',
    key: 'normalized_digits_trgm',
    kind: 'gin_trgm',
    expressionField: 'normalized_value',
    expression: `regexp_replace(${valueAt('normalized_value')},'[^0-9]','','g')`,
    reason: 'Поиск цифр телефона после regexp_replace из read-query',
  },
  {
    handle: 'messages',
    key: 'network_thread_client_occurred',
    kind: 'btree',
    fields: ['network_id', 'thread_id', 'client_id'],
    suffix: `, ${valueAt('occurred_at')} DESC, id DESC`,
    reason: 'История сообщения по связанному thread, клиенту и времени',
  },
  {
    handle: 'calls',
    key: 'network_lead_started',
    kind: 'btree',
    fields: ['network_id', 'lead_id'],
    suffix: `, ${valueAt('started_at')} DESC, id DESC`,
    reason: 'История звонков заявки',
  },
  {
    handle: 'visits',
    key: 'network_lead_created',
    kind: 'btree',
    fields: ['network_id', 'lead_id'],
    suffix: ', created_at DESC NULLS LAST, id DESC',
    reason: 'История визитов заявки',
  },
  {
    handle: 'sales',
    key: 'network_lead_sold',
    kind: 'btree',
    fields: ['network_id', 'lead_id'],
    suffix: `, ${valueAt('sold_at')} DESC, id DESC`,
    reason: 'История продаж заявки',
  },
  {
    handle: 'sales_tasks',
    key: 'network_lead_done',
    kind: 'btree',
    fields: ['network_id', 'lead_id'],
    requiredFields: ['done_at'],
    suffix: `, ${valueAt('done_at')} DESC NULLS LAST, id DESC`,
    predicateSuffix: ` AND NULLIF(${valueAt('done_at')},'') IS NOT NULL`,
    reason: 'Выполненные задачи в истории заявки по done_at',
  },
  {
    handle: 'sales_tasks',
    key: 'network_lead_due_open',
    kind: 'btree',
    fields: ['network_id', 'lead_id'],
    requiredFields: ['done_at', 'due_at'],
    suffix: `, ${valueAt('due_at')} ASC NULLS LAST, id ASC`,
    predicateSuffix: ` AND NULLIF(${valueAt('done_at')},'') IS NULL`,
    reason: 'Открытые задачи заявки в порядке due_at',
  },
  {
    handle: 'audit_events',
    key: 'network_entity_record_occurred',
    kind: 'btree',
    fields: ['network_id', 'entity_kind', 'record_id'],
    suffix: `, ${valueAt('occurred_at')} DESC, id DESC`,
    reason: 'Stage history и add_note по сети, сущности, записи и времени',
  },
  // Reporting source lookups. These pairs are the actual client and child
  // relationships used by accounting, attribution and payroll; they are kept
  // separate from the list/timeline plan so new report joins are explicit.
  {
    handle: 'sales',
    key: 'network_client_sold',
    kind: 'btree',
    fields: ['network_id', 'client_id'],
    suffix: ', id ASC',
    reason: 'Keyset-выборка продаж отчёта по сети и клиенту',
  },
  {
    handle: 'visits',
    key: 'network_client_started',
    kind: 'btree',
    fields: ['network_id', 'client_id'],
    suffix: ', id ASC',
    reason: 'Keyset-выборка визитов отчёта по сети и клиенту',
  },
  {
    handle: 'money_movements',
    key: 'network_client_occurred',
    kind: 'btree',
    fields: ['network_id', 'client_id'],
    suffix: ', id ASC',
    reason: 'Keyset-выборка денежных движений отчёта по сети и клиенту',
  },
  {
    handle: 'money_movements',
    key: 'network_cash_account_state',
    kind: 'btree',
    fields: ['network_id', 'cash_account_id', 'state'],
    suffix: ', id ASC',
    reason: 'Сопоставление опубликованных движений с исходной cash account',
  },
  {
    handle: 'money_movements',
    key: 'network_destination_kind_state',
    kind: 'btree',
    fields: ['network_id', 'destination_account_id', 'kind', 'state'],
    suffix: ', id ASC',
    reason: 'Сопоставление опубликованных переводов с destination cash account',
  },
  {
    handle: 'refunds',
    key: 'network_client_approved',
    kind: 'btree',
    fields: ['network_id', 'client_id'],
    suffix: ', id ASC',
    reason: 'Keyset-выборка возвратов отчёта по сети и клиенту',
  },
  {
    handle: 'receivables',
    key: 'network_client_due',
    kind: 'btree',
    fields: ['network_id', 'client_id'],
    suffix: ', id ASC',
    reason: 'Keyset-выборка обязательств отчёта по сети и клиенту',
  },
  {
    handle: 'touchpoints',
    key: 'network_client_occurred',
    kind: 'btree',
    fields: ['network_id', 'client_id'],
    suffix: ', id ASC',
    reason: 'Keyset-выборка касаний отчёта по сети и клиенту',
  },
  {
    handle: 'service_deliveries',
    key: 'network_client_id',
    kind: 'btree',
    fields: ['network_id', 'client_id'],
    suffix: ', id ASC',
    reason: 'Keyset-выборка оказаний отчёта по сети и клиенту',
  },
  {
    handle: 'client_products',
    key: 'network_client_id',
    kind: 'btree',
    fields: ['network_id', 'client_id'],
    suffix: ', id ASC',
    reason: 'Keyset-выборка продуктов клиента отчёта',
  },
  {
    handle: 'refunds',
    key: 'network_sale',
    kind: 'btree',
    fields: ['network_id', 'sale_id'],
    suffix: ', id DESC',
    reason: 'Связь возврата с исходной продажей',
  },
  {
    handle: 'refunds',
    key: 'network_money_movement_state',
    kind: 'btree',
    fields: ['network_id', 'money_movement_id', 'state'],
    suffix: ', id DESC',
    reason: 'Поиск возврата по денежному движению при закрытии payroll',
  },
  {
    handle: 'sale_items',
    key: 'network_sale',
    kind: 'btree',
    fields: ['network_id', 'sale_id'],
    suffix: ', id DESC',
    reason: 'Связь строк отчёта с продажей',
  },
  {
    handle: 'service_deliveries',
    key: 'network_sale_item',
    kind: 'btree',
    fields: ['network_id', 'sale_item_id'],
    suffix: `, ${valueAt('occurred_at')} DESC NULLS LAST, id DESC`,
    reason: 'Связь оказаний с проданной позицией',
  },
  {
    handle: 'service_deliveries',
    key: 'network_visit',
    kind: 'btree',
    fields: ['network_id', 'visit_id'],
    suffix: ', id DESC',
    reason: 'Связь оказаний с визитом при выборке клиента',
  },
  {
    handle: 'refund_items',
    key: 'network_refund',
    kind: 'btree',
    fields: ['network_id', 'refund_id'],
    suffix: ', id DESC',
    reason: 'Связь строк возврата с возвратом',
  },
  {
    handle: 'refund_items',
    key: 'network_sale_item',
    kind: 'btree',
    fields: ['network_id', 'sale_item_id'],
    suffix: ', id DESC',
    reason: 'Связь строк возврата с проданной позицией',
  },
  {
    handle: 'payment_allocations',
    key: 'network_money_movement',
    kind: 'btree',
    fields: ['network_id', 'money_movement_id'],
    suffix: `, ${valueAt('allocated_at')} DESC NULLS LAST, id DESC`,
    reason: 'Связь зачёта с денежным движением',
  },
  {
    handle: 'payment_allocations',
    key: 'network_receivable',
    kind: 'btree',
    fields: ['network_id', 'receivable_id'],
    suffix: `, ${valueAt('allocated_at')} DESC NULLS LAST, id DESC`,
    reason: 'Связь зачёта с обязательством',
  },
  {
    handle: 'payment_allocations',
    key: 'network_operation',
    kind: 'btree',
    fields: ['network_id', 'operation_id'],
    suffix: ', id DESC',
    reason: 'Поиск reversal allocations по бизнес-операции',
  },
  {
    handle: 'payment_allocations',
    key: 'network_reverses',
    kind: 'btree',
    fields: ['network_id', 'reverses_id'],
    suffix: ', id DESC',
    reason: 'Поиск дочерних reversal allocations при сверке',
  },
  {
    handle: 'receivables',
    key: 'network_sale_item',
    kind: 'btree',
    fields: ['network_id', 'sale_item_id'],
    suffix: ', id DESC',
    reason: 'Связь обязательства с проданной позицией',
  },
  {
    handle: 'client_products',
    key: 'network_sale_item',
    kind: 'btree',
    fields: ['network_id', 'sale_item_id'],
    suffix: ', id DESC',
    reason: 'Связь продукта клиента с проданной позицией',
  },
  {
    handle: 'client_product_units',
    key: 'network_client_product',
    kind: 'btree',
    fields: ['network_id', 'client_product_id'],
    suffix: ', id DESC',
    reason: 'Связь единиц продукта с продуктом клиента',
  },
  {
    handle: 'product_movements',
    key: 'network_unit',
    kind: 'btree',
    fields: ['network_id', 'unit_id'],
    suffix: `, ${valueAt('occurred_at')} DESC NULLS LAST, id DESC`,
    reason: 'Связь движения продукта с единицей',
  },
  {
    handle: 'product_movements',
    key: 'network_service_delivery',
    kind: 'btree',
    fields: ['network_id', 'service_delivery_id'],
    suffix: `, ${valueAt('occurred_at')} DESC NULLS LAST, id DESC`,
    reason: 'Связь движения продукта с оказанием',
  },
  {
    handle: 'money_movements',
    key: 'network_expense',
    kind: 'btree',
    fields: ['network_id', 'expense_id'],
    suffix: `, ${valueAt('occurred_at')} DESC NULLS LAST, id DESC`,
    reason: 'Связь денежных движений с расходом',
  },
  {
    handle: 'accounting_entries',
    key: 'network_policy_source_record',
    kind: 'btree',
    fields: ['network_id', 'accounting_policy_id', 'source_entity', 'source_record_id'],
    suffix: ', id DESC',
    reason: 'Поиск исходного начисления при сторнировании отчёта',
  },
  {
    handle: 'sales',
    key: 'network_seller_client',
    kind: 'btree',
    fields: ['network_id', 'seller_id', 'client_id'],
    suffix: ', id ASC',
    reason: 'Выбор клиентов продавца для payroll candidates',
  },
  {
    handle: 'service_deliveries',
    key: 'network_employee_client',
    kind: 'btree',
    fields: ['network_id', 'employee_id', 'client_id'],
    suffix: ', id ASC',
    reason: 'Выбор клиентов исполнителя для payroll candidates',
  },
  {
    handle: 'visits',
    key: 'network_employee_client',
    kind: 'btree',
    fields: ['network_id', 'employee_id', 'client_id'],
    suffix: ', id ASC',
    reason: 'Выбор клиентов сотрудника по визитам для payroll candidates',
  },
  {
    handle: 'calculation_runs',
    key: 'network_kind_state_period',
    kind: 'btree',
    fields: ['network_id', 'kind', 'state', 'period_from', 'period_to'],
    suffix: ', id DESC',
    reason: 'Поиск завершённого расчёта по типу и периоду',
  },
  {
    handle: 'calculation_runs',
    key: 'network_supersedes',
    kind: 'btree',
    fields: ['network_id', 'supersedes_id'],
    suffix: ', id DESC',
    reason: 'Поиск расчётов, заменяющих выбранный run',
  },
  {
    handle: 'payroll_lines',
    key: 'network_payroll_run_adjusts_line',
    kind: 'btree',
    fields: ['network_id', 'payroll_run_id', 'adjusts_line_id'],
    suffix: ', id ASC',
    reason: 'Поиск корректировок payroll run и проверка цепочки',
  },
  {
    handle: 'employee_targets',
    key: 'network_employee',
    kind: 'btree',
    fields: ['network_id', 'employee_id'],
    suffix: ', id ASC',
    reason: 'Загрузка планов сотрудника для payroll',
  },
  {
    handle: 'attendance_records',
    key: 'network_employee_branch_work_date',
    kind: 'btree',
    fields: ['network_id', 'employee_id', 'branch_id', 'work_date'],
    suffix: ', id ASC',
    reason: 'Проверка табеля сотрудника по филиалу и дате',
  },
  {
    handle: 'work_intervals',
    key: 'network_employee',
    kind: 'btree',
    fields: ['network_id', 'employee_id'],
    suffix: ', id ASC',
    reason: 'Загрузка рабочих интервалов сотрудника для payroll',
  },
]);

function integerLiteral(value, field) {
  requireThat(/^\d+$/.test(String(value)), 'INVALID_QUERY_INDEX_ID', `Некорректный идентификатор ${field}`);
  return BigInt(value).toString();
}

function fieldsOf(handle) {
  return new Set((definitions[handle]?.fields ?? []).map(field => field.name));
}

function availableTarget(target, mapped) {
  if (!mapped?.moduleID || !mapped.table) return false;
  const fields = fieldsOf(target.handle);
  return [...(target.fields ?? []), ...(target.requiredFields ?? []), ...(target.expressionField ? [target.expressionField] : [])]
    .every(field => fields.has(field));
}

function indexName(target, sql) {
  const digest = createHash('sha256').update(sql).digest('hex').slice(0, 12);
  const suffix = `_${digest}`;
  const base = `epi_qi_${target.handle}_${target.key}`.slice(0, 63 - suffix.length);
  return `${base}${suffix}`;
}

function buildIndex(target, mapped, namespaceID) {
  const moduleID = integerLiteral(mapped.moduleID, `${target.handle}.moduleID`);
  const namespace = integerLiteral(namespaceID, 'namespaceID');
  const table = identifier(mapped.table);
  const predicate = `deleted_at IS NULL AND rel_module=${moduleID} AND rel_namespace=${namespace}${target.predicateSuffix ?? ''}`;
  const keys = target.expression
    ? [`(${target.expression}) gin_trgm_ops`]
    : target.fields.map(field => target.nativeFields?.includes(field) ? identifier(field) : valueAt(field));
  const using = target.kind === 'gin_trgm' ? ' USING gin' : '';
  const draft = `CREATE INDEX ON ${table}${using} (${keys.join(', ')}${target.suffix ?? ''}) WHERE ${predicate}`;
  const name = indexName(target, draft);
  const sql = draft.replace('CREATE INDEX ON ', `CREATE INDEX IF NOT EXISTS ${identifier(name)} ON `);
  return Object.freeze({ name, handle: target.handle, key: target.key, table: mapped.table, kind: target.kind, reason: target.reason, sql, moduleID, namespaceID: namespace });
}

/** Build an identity-aware plan without querying or changing the database. */
export function buildQueryIndexPlan(registry) {
  requireThat(registry && typeof registry === 'object', 'INVALID_QUERY_INDEX_REGISTRY', 'Нужен registry Corteza');
  const indexes = [];
  for (const target of TARGETS) {
    const mapped = registry.modules?.[target.handle];
    if (!availableTarget(target, mapped)) continue;
    indexes.push(buildIndex(target, mapped, registry.namespaceID));
  }
  return Object.freeze(indexes);
}

/** Apply only this index plan. Existing data and indexes are never dropped. */
export async function ensureQueryIndexes(tx) {
  requireThat(tx?.registry, 'INVALID_QUERY_INDEX_TRANSACTION', 'Нужна транзакция с registry Corteza');
  await tx.query('CREATE EXTENSION IF NOT EXISTS pg_trgm');
  const indexes = buildQueryIndexPlan(tx.registry);
  for (const index of indexes) await tx.query(index.sql);
  return { extension: 'pg_trgm', indexes };
}

export const queryIndexTargets = TARGETS;
