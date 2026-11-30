import {packageRefreshRunIds} from '../finance/package-source-refresh-v2.mjs';
import { definitions } from "../config.mjs";
import { requireThat } from "../errors.mjs";
import { decode, identifier } from "../store.mjs";

const DEFAULT_PAGE_SIZE = 500;
const GLOBAL_REPORT_HANDLES = new Set([
  "channels",
  "lifecycle_states",
  "branches",
  "employees",
]);
const RELATIONAL_CLIENT_HANDLES = new Set([
  "visit_items",
  "sale_items",
  "import_runs",
  "refund_items",
  "receivables",
  "payment_allocations",
  "certificate_allocations",
  "client_products",
  "client_product_units",
  "product_movements",
  "service_deliveries",
  "money_movements",
]);

const valueAt = (alias, field) =>
  `${alias}."values"->'${String(field).replaceAll("'", "''")}'->>0`;

function requireDefinition(handle) {
  const definition = definitions[handle];
  requireThat(
    definition,
    "UNKNOWN_REPORT_SOURCE",
    `Неизвестный источник отчёта: ${String(handle)}`,
    404,
  );
  return definition;
}

function requireTransactionScope(tx) {
  requireThat(
    tx && typeof tx.query === "function" && tx.registry,
    "REPORT_SOURCE_TRANSACTION_REQUIRED",
    "Источник отчёта требует PostgreSQL-транзакцию",
    500,
  );
  requireThat(
    /^\d+$/.test(String(tx.networkId ?? "")) && String(tx.networkId) !== "0",
    "REPORT_SOURCE_NETWORK_REQUIRED",
    "Источник отчёта требует сеть",
    422,
  );
  requireThat(
    /^\d+$/.test(String(tx.registry.namespaceID ?? "")) &&
      String(tx.registry.namespaceID) !== "0",
    "REPORT_SOURCE_NAMESPACE_REQUIRED",
    "Источник отчёта требует пространство имён",
    500,
  );
}

function moduleInfo(tx, handle) {
  const definition = requireDefinition(handle);
  requireThat(
    typeof tx.module === "function",
    "REPORT_SOURCE_TRANSACTION_REQUIRED",
    "Источник отчёта требует модульный PostgreSQL reader",
    500,
  );
  const module = tx.module(handle);
  requireThat(
    module && /^\d+$/.test(String(module.moduleID ?? "")),
    "REPORT_SOURCE_MODULE_REQUIRED",
    `Не найден модуль источника отчёта: ${handle}`,
    500,
  );
  return { definition, module };
}

function normalizedIds(value, field) {
  if (value === undefined) return undefined;
  requireThat(
    Array.isArray(value),
    "REPORT_SCOPE_IDS_REQUIRED",
    `${field} должны быть списком идентификаторов`,
    422,
  );
  const result = [...new Set(value.map((item) => String(item)))];
  requireThat(
    result.every((item) => /^\d+$/.test(item) && item !== "0"),
    "REPORT_SCOPE_IDS_INVALID",
    `${field} содержат недопустимый идентификатор`,
    422,
  );
  return result;
}

function normalizedPageSize(value) {
  const pageSize = value === undefined ? DEFAULT_PAGE_SIZE : Number(value);
  requireThat(
    Number.isSafeInteger(pageSize) && pageSize > 0 && pageSize <= DEFAULT_PAGE_SIZE,
    "REPORT_PAGE_SIZE_INVALID",
    `Размер страницы источника отчёта должен быть от 1 до ${DEFAULT_PAGE_SIZE}`,
    422,
  );
  return pageSize;
}

function normalizedWhere(definition, where) {
  requireThat(
    where && typeof where === "object" && !Array.isArray(where),
    "REPORT_WHERE_INVALID",
    "Фильтры источника отчёта должны быть объектом",
    422,
  );
  const fields = new Set(definition.fields.map((field) => field.name));
  for (const field of Object.keys(where))
    requireThat(
      fields.has(field),
      "REPORT_WHERE_FIELD_UNKNOWN",
      `Неизвестное поле фильтра отчёта: ${field}`,
      422,
      { field },
    );
  return where;
}

function builder(tx, handle, options, cursor, scopePredicate) {
  const { definition, module } = moduleInfo(tx, handle);
  const args = [
    String(module.moduleID),
    String(tx.registry.namespaceID),
    String(tx.networkId),
    String(cursor),
  ];
  const param = (value) => {
    args.push(value);
    return `$${args.length}`;
  };
  const predicates = [
    `r.rel_module=$1`,
    `r.rel_namespace=$2`,
    `r.deleted_at IS NULL`,
    `${valueAt("r", "network_id")}=$3`,
    `r.id>$4::bigint`,
  ];
  const where = normalizedWhere(definition, options.where ?? {});
  for (const [field, value] of Object.entries(where)) {
    const fieldValue = valueAt("r", field);
    if (value === null) {
      predicates.push(`${fieldValue} IS NULL`);
    } else if (Array.isArray(value)) {
      requireThat(
        value.every(
          (item) => item === null || ["string", "number", "boolean"].includes(typeof item),
        ),
        "REPORT_WHERE_VALUE_INVALID",
        `Недопустимое значение фильтра отчёта: ${field}`,
        422,
        { field },
      );
      predicates.push(`${fieldValue}=ANY(${param(value.map(String))}::text[])`);
    } else {
      requireThat(
        ["string", "number", "boolean"].includes(typeof value),
        "REPORT_WHERE_VALUE_INVALID",
        `Недопустимое значение фильтра отчёта: ${field}`,
        422,
        { field },
      );
      predicates.push(`${fieldValue}=${param(String(value))}`);
    }
  }
  if (options.ids !== undefined) {
    const ids = normalizedIds(options.ids, "ids");
    predicates.push(`r.id=ANY(${param(ids)}::bigint[])`);
  }
  if (options.clientIds !== undefined) {
    const clientIds = normalizedIds(options.clientIds, "clientIds");
    requireThat(
      handle === "clients" ||
        definition.fields.some((field) => field.name === "client_id"),
      "REPORT_CLIENT_SCOPE_UNSUPPORTED",
      `Источник ${handle} не поддерживает прямую выборку по клиентам`,
      422,
    );
    predicates.push(
      handle === "clients"
        ? `r.id=ANY(${param(clientIds)}::bigint[])`
        : `${valueAt("r", "client_id")} = ANY(${param(clientIds)}::text[])`,
    );
  }
  // Client relations can contain OR: keep every branch inside the mandatory
  // module, namespace, network, deletion and pagination predicates.
  if (scopePredicate) predicates.push(`(${scopePredicate({ param, valueAt })})`);
  const limit = param(normalizedPageSize(options.pageSize));
  return {
    sql: `SELECT r.* FROM ${identifier(module.table)} r WHERE ${predicates.join(" AND ")} ORDER BY r.id ASC LIMIT ${limit}::integer`,
    args,
  };
}

async function* scanRows(tx, handle, options, scopePredicate) {
  requireTransactionScope(tx);
  requireDefinition(handle);
  const pageSize = normalizedPageSize(options.pageSize);
  let cursor = "0";
  while (true) {
    const source = builder(tx, handle, { ...options, pageSize }, cursor, scopePredicate);
    const result = await tx.query(source.sql, source.args);
    const rawRows = Array.isArray(result?.rows) ? result.rows : [];
    let previous = cursor;
    for (const raw of rawRows) {
      const rawID = String(raw.id ?? "");
      requireThat(
        /^\d+$/.test(rawID) && rawID !== "0" && BigInt(rawID) > BigInt(previous),
        "REPORT_CURSOR_INVALID",
        "Источник отчёта вернул некорректный порядок идентификаторов",
        500,
      );
      previous = rawID;
      yield decode(handle, raw);
    }
    if (rawRows.length < pageSize) return;
    requireThat(previous !== cursor, "REPORT_CURSOR_STALLED", "Источник отчёта не продвигает cursor", 500);
    cursor = previous;
  }
}

export async function* scanReportRows(
  tx,
  handle,
  { where = {}, pageSize = DEFAULT_PAGE_SIZE, clientIds, ids } = {},
) {
  yield* scanRows(tx, handle, { where, pageSize, clientIds, ids });
}

export async function readReportRows(tx, handle, options = {}) {
  const rows = [];
  for await (const row of scanReportRows(tx, handle, options)) rows.push(row);
  return rows;
}

function parentModule(tx, handle) {
  return moduleInfo(tx, handle).module;
}

function existsByParent(
  tx,
  childAlias,
  childField,
  parentHandle,
  clientParam,
  context,
  stack,
) {
  const parent = parentModule(tx, parentHandle);
  const parentAlias = stack.length<=1 ? "p" : `p${stack.length}`;
  const moduleParam = context.param(String(parent.moduleID));
  const namespaceParam = context.param(String(tx.registry.namespaceID));
  const networkParam = context.param(String(tx.networkId));
  const parentClientPredicate = clientPredicate(
    tx,
    parentHandle,
    parentAlias,
    clientParam,
    context,
    stack,
  );
  requireThat(
    parentClientPredicate,
    "REPORT_BATCH_HANDLE_UNSUPPORTED",
    `Не удалось построить клиентскую область для ${parentHandle}`,
    422,
  );
  const childReference = valueAt(childAlias, childField);
  // The parent set depends on the client batch, not on each child row. A
  // semi-join lets PostgreSQL reuse it even inside another relation's OR.
  return `(CASE WHEN (${childReference}) ~ '^[0-9]+$' THEN (${childReference})::numeric END) IN (SELECT ${parentAlias}.id FROM ${identifier(parent.table)} ${parentAlias} WHERE ${parentAlias}.rel_module=${moduleParam} AND ${parentAlias}.rel_namespace=${namespaceParam} AND ${parentAlias}.deleted_at IS NULL AND ${valueAt(parentAlias, "network_id")}=${networkParam} AND (${parentClientPredicate}))`;
}

function existsByChildReference(
  tx,
  parentAlias,
  childHandle,
  childField,
  clientParam,
  context,
  stack,
) {
  const child = parentModule(tx, childHandle);
  const childAlias = stack.length<=1 ? "c" : `c${stack.length}`;
  const moduleParam = context.param(String(child.moduleID));
  const namespaceParam = context.param(String(tx.registry.namespaceID));
  const networkParam = context.param(String(tx.networkId));
  const childClientPredicate = clientPredicate(
    tx,
    childHandle,
    childAlias,
    clientParam,
    context,
    stack,
  );
  requireThat(
    childClientPredicate,
    "REPORT_BATCH_HANDLE_UNSUPPORTED",
    `Не удалось построить клиентскую область для ${childHandle}`,
    422,
  );
  const childReference = valueAt(childAlias, childField);
  return `${parentAlias}.id IN (SELECT CASE WHEN (${childReference}) ~ '^[0-9]+$' THEN (${childReference})::numeric END FROM ${identifier(child.table)} ${childAlias} WHERE ${childAlias}.rel_module=${moduleParam} AND ${childAlias}.rel_namespace=${namespaceParam} AND ${childAlias}.deleted_at IS NULL AND ${valueAt(childAlias, "network_id")}=${networkParam} AND (${childClientPredicate}))`;
}

function existsByPaymentAllocationReceivable(
  tx,
  parentAlias,
  clientParam,
  context,
  stack,
) {
  const allocation = parentModule(tx, "payment_allocations");
  const moduleParam = context.param(String(allocation.moduleID));
  const namespaceParam = context.param(String(tx.registry.namespaceID));
  const networkParam = context.param(String(tx.networkId));
  const receivableScope = existsByParent(
    tx,
    "pa",
    "receivable_id",
    "receivables",
    clientParam,
    context,
    stack,
  );
  const moneyReference = valueAt("pa", "money_movement_id");
  return `${parentAlias}.id IN (SELECT CASE WHEN (${moneyReference}) ~ '^[0-9]+$' THEN (${moneyReference})::numeric END FROM ${identifier(allocation.table)} pa WHERE pa.rel_module=${moduleParam} AND pa.rel_namespace=${namespaceParam} AND pa.deleted_at IS NULL AND ${valueAt("pa", "network_id")}=${networkParam} AND (${receivableScope}))`;
}

function clientPredicate(tx, handle, alias, clientParam, context, stack = []) {
  const definition = requireDefinition(handle);
  if (handle === "clients") return `${alias}.id=ANY(${clientParam}::bigint[])`;
  requireThat(
    !stack.includes(handle),
    "REPORT_BATCH_RELATION_CYCLE",
    `Циклическая зависимость источника отчёта: ${handle}`,
    422,
  );
  const nextStack = [...stack, handle];
  const direct = definition.fields.some((field) => field.name === "client_id")
    ? `${valueAt(alias, "client_id")}=ANY(${clientParam}::text[])`
    : null;
  let relation = null;
  switch (handle) {
    case "visit_items":
      relation = existsByParent(tx, alias, "visit_id", "visits", clientParam, context, nextStack);
      break;
    case "sale_items":
      relation = existsByParent(
        tx,
        alias,
        "sale_id",
        "sales",
        clientParam,
        context,
        nextStack,
      );
      break;
    case "refund_items":
      relation = existsByParent(
        tx,
        alias,
        "refund_id",
        "refunds",
        clientParam,
        context,
        nextStack,
      );
      break;
    case "refunds":
      relation = existsByParent(
        tx,
        alias,
        "sale_id",
        "sales",
        clientParam,
        context,
        nextStack,
      );
      break;
    case "receivables":
      relation = existsByParent(
        tx,
        alias,
        "sale_item_id",
        "sale_items",
        clientParam,
        context,
        nextStack,
      );
      break;
    case "certificate_allocations":
      relation = existsByParent(tx,alias,"receivable_id","receivables",clientParam,context,nextStack);
      break;
    case "payment_allocations":
      relation = [
        existsByParent(
          tx,
          alias,
          "receivable_id",
          "receivables",
          clientParam,
          context,
          nextStack,
        ),
        existsByParent(
          tx,
          alias,
          "money_movement_id",
          "money_movements",
          clientParam,
          context,
          nextStack,
        ),
      ].join(" OR ");
      break;
    case "import_runs":
      relation = existsByChildReference(tx, alias, "source_package_snapshots", "import_run_id", clientParam, context, nextStack);
      break;
    case "client_products":
      relation = existsByParent(
        tx,
        alias,
        "sale_item_id",
        "sale_items",
        clientParam,
        context,
        nextStack,
      );
      break;
    case "client_product_units":
      relation = existsByParent(
        tx,
        alias,
        "client_product_id",
        "client_products",
        clientParam,
        context,
        nextStack,
      );
      break;
    case "product_movements":
      relation = existsByParent(
        tx,
        alias,
        "unit_id",
        "client_product_units",
        clientParam,
        context,
        nextStack,
      );
      break;
    case "service_deliveries":
      relation = [
        existsByParent(
          tx,
          alias,
          "visit_id",
          "visits",
          clientParam,
          context,
          nextStack,
        ),
        existsByParent(
          tx,
          alias,
          "sale_item_id",
          "sale_items",
          clientParam,
          context,
          nextStack,
        ),
      ].join(" OR ");
      break;
    case "money_movements":
      relation = [
        existsByParent(
          tx,
          alias,
          "sale_id",
          "sales",
          clientParam,
          context,
          nextStack,
        ),
        existsByParent(
          tx,
          alias,
          "visit_id",
          "visits",
          clientParam,
          context,
          nextStack,
        ),
        existsByPaymentAllocationReceivable(
          tx,
          alias,
          clientParam,
          context,
          nextStack,
        ),
        existsByChildReference(
          tx,
          alias,
          "refunds",
          "money_movement_id",
          clientParam,
          context,
          nextStack,
        ),
      ].join(" OR ");
      break;
    default:
      break;
  }
  requireThat(
    direct || relation,
    "REPORT_BATCH_HANDLE_UNSUPPORTED",
    `Источник ${handle} не имеет разрешённой зависимости от клиента`,
    422,
  );
  return direct && relation ? `(${direct} OR ${relation})` : direct || relation;
}

function clientScope(tx, handle, clientIds, context) {
  const clientParam = context.param(clientIds);
  return clientPredicate(tx, handle, "r", clientParam, context);
}

function supportsClientScope(handle) {
  if (handle === "clients" || RELATIONAL_CLIENT_HANDLES.has(handle)) return true;
  return definitions[handle].fields.some((field) => field.name === "client_id");
}

function batchHandleKind(handle) {
  if (GLOBAL_REPORT_HANDLES.has(handle) || handle.startsWith("motivation_"))
    return "global";
  return "client";
}

export async function loadClientReportBatch(
  tx,
  handles,
  clientIds,
  { whereByHandle = {} } = {},
) {
  requireTransactionScope(tx);
  requireThat(
    Array.isArray(handles) && handles.length > 0 && handles.every((handle) => typeof handle === "string"),
    "REPORT_BATCH_HANDLES_REQUIRED",
    "Укажите источники отчёта",
    422,
  );
  const uniqueHandles = [...new Set(handles.map(String))];
  requireThat(
    whereByHandle && typeof whereByHandle === "object" && !Array.isArray(whereByHandle),
    "REPORT_BATCH_WHERE_INVALID",
    "Фильтры источников отчёта должны быть объектом",
    422,
  );
  for (const handle of uniqueHandles) {
    requireDefinition(handle);
    const where = whereByHandle[handle] ?? {};
    normalizedWhere(definitions[handle], where);
    requireThat(
      !Object.hasOwn(whereByHandle, handle) || whereByHandle[handle] !== undefined,
      "REPORT_BATCH_WHERE_INVALID",
      `Фильтр источника ${handle} не может быть undefined`,
      422,
    );
    if (batchHandleKind(handle) === "client") {
      requireThat(
        supportsClientScope(handle),
        "REPORT_BATCH_HANDLE_UNSUPPORTED",
        `Источник ${handle} недоступен в клиентской выборке`,
        422,
      );
    }
  }
  for (const handle of Object.keys(whereByHandle))
    requireThat(
      uniqueHandles.includes(handle),
      "REPORT_BATCH_WHERE_HANDLE_UNKNOWN",
      `Фильтр указан для источника, которого нет в выборке: ${handle}`,
      422,
      { handle },
    );
  const ids = normalizedIds(clientIds, "clientIds") ?? [];
  const result = {};
  for (const handle of uniqueHandles) {
    if (batchHandleKind(handle) === "global") {
      result[handle] = await readReportRows(tx, handle, {
        where: whereByHandle[handle] ?? {},
      });
      continue;
    }
    if (!ids.length) {
      result[handle] = [];
      continue;
    }
    result[handle] = [];
    const options = {
      pageSize: DEFAULT_PAGE_SIZE,
      where: whereByHandle[handle] ?? {},
    };
    const context = {
      args: [],
      param(value) {
        this.args.push(value);
        return `$${this.args.length}`;
      },
    };
    // scanRows owns cursoring and decoding. The scope parameters are rebuilt
    // per page so every page remains a bounded PostgreSQL query.
    for await (const row of scanRows(tx, handle, options, ({ param }) =>
      clientScope(tx, handle, ids, { param, valueAt }),
    )) result[handle].push(row);
  }
  if(uniqueHandles.includes('certificate_allocations'))result.certificate_dependencies=await loadCertificateReportDependencies(tx,result);
  // A source snapshot points to its immutable opening run. Reconciliations are
  // separate immutable proofs referenced by the current product marker.
  if(uniqueHandles.includes('import_runs')){
    const ids=[...new Set((result.client_products??[]).flatMap(packageRefreshRunIds))];
    const known=new Set((result.import_runs??[]).map(r=>r.recordID));
    for(let i=0;i<ids.length;i+=250)for(const row of await readReportRows(tx,'import_runs',{ids:ids.slice(i,i+250)}))if(!known.has(row.recordID)){result.import_runs.push(row);known.add(row.recordID);}
  }
  return result;
}

export async function loadCertificateReportDependencies(tx,data){
 const allocations=data.certificate_allocations??[],externalProducts=(data.client_products??[]).filter(p=>p.configuration_snapshot_json?.externalCertificateConsumptionV1),externalIds=new Set(externalProducts.map(p=>p.recordID)),unitIds=[...new Set([...allocations.map(a=>a.unit_id),...(data.client_product_units??[]).filter(u=>externalIds.has(u.client_product_id)).map(u=>u.recordID)])];
 const out={};const merge=(handle,rows)=>{out[handle]=[...(out[handle]??[]),...rows].filter((r,i,a)=>a.findIndex(x=>x.recordID===r.recordID)===i);};
 const get=async(handle,ids)=>{const rows=[];for(let i=0;i<ids.length;i+=250)rows.push(...await readReportRows(tx,handle,{ids:ids.slice(i,i+250)}));merge(handle,rows);return rows;};
 for(let i=0;i<unitIds.length;i+=250)merge('certificate_allocations',await readReportRows(tx,'certificate_allocations',{where:{unit_id:unitIds.slice(i,i+250)}}));
 for(let i=0;i<unitIds.length;i+=250)merge('product_movements',await readReportRows(tx,'product_movements',{where:{unit_id:unitIds.slice(i,i+250)}}));
 const units=await get('client_product_units',unitIds),products=await get('client_products',[...new Set(units.map(u=>u.client_product_id))]);
 const externalRunIds=[...new Set(products.map(p=>p.configuration_snapshot_json?.externalCertificateConsumptionV1?.importRunId).filter(Boolean))];await get('import_runs',externalRunIds);
 const dues=await get('receivables',[...new Set((out.certificate_allocations??[]).map(a=>a.receivable_id))]);
 const itemIds=[...new Set([...dues.map(d=>d.sale_item_id),...products.map(p=>p.sale_item_id).filter(Boolean)])],items=await get('sale_items',itemIds);
 const sales=await get('sales',[...new Set(items.map(i=>i.sale_id))]);
 const buyerIds=[...new Set(products.filter(p=>p.kind==='certificate').map(p=>p.configuration_snapshot_json?.certificate?.originalBuyerClientId).filter(Boolean))];await get('clients',buyerIds);for(let i=0;i<buyerIds.length;i+=250)merge('touchpoints',await readReportRows(tx,'touchpoints',{where:{client_id:buyerIds.slice(i,i+250)}}));
 for(let i=0;i<itemIds.length;i+=250){merge('service_deliveries',await readReportRows(tx,'service_deliveries',{where:{sale_item_id:itemIds.slice(i,i+250)}}));merge('refund_items',await readReportRows(tx,'refund_items',{where:{sale_item_id:itemIds.slice(i,i+250)}}));}
 const serviceItemIds=[...new Set([...(data.sale_items??[]).filter(i=>i.kind==='service').map(i=>i.recordID),...items.filter(i=>i.kind==='service').map(i=>i.recordID)])];
 for(let i=0;i<serviceItemIds.length;i+=250){const ids=serviceItemIds.slice(i,i+250);merge('service_deliveries',await readReportRows(tx,'service_deliveries',{where:{sale_item_id:ids}}));merge('visit_items',await readReportRows(tx,'visit_items',{where:{sale_item_id:ids}}));}
 await get('refunds',[...new Set((out.refund_items??[]).map(r=>r.refund_id))]);
 // Only safe immutable recognition basis/rules reach report trace/watermarks.
 out.client_products=(out.client_products??[]).map(p=>({...p,code:undefined,configuration_snapshot_json:p.kind==='certificate'?{certificate:p.configuration_snapshot_json?.certificate,...(p.configuration_snapshot_json?.externalCertificateConsumptionV1?{origin:p.configuration_snapshot_json.origin,certificateOpening:p.configuration_snapshot_json.certificateOpening,externalCertificateConsumptionV1:p.configuration_snapshot_json.externalCertificateConsumptionV1}:{})}:p.configuration_snapshot_json}));
 return out;
}
