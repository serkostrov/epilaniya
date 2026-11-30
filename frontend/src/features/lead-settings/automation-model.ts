import { canonical, type Intent } from "../commands/intent";

/** A definite rejection finished the old operation; the next attempt needs a fresh key. */
export function pendingAutomationIntent(intent: Intent | null) {
  return intent?.state === "unknown" ? intent : null;
}

export const automationEvents = {
  lead_created: "Создание сделки",
  stage_entered: "Вход на этап",
  created_or_entered: "Создание или вход на этап",
  visit_changed: "Изменение визита",
  product_changed: "Изменение продукта",
} as const;

export const automationEffects = {
  create_task: "Создать задачу",
  send_message: "Сообщение Telegram",
  confirmation: "Подтверждение визита",
  set_fields: "Заполнить поля",
  assign_responsible: "Назначить ответственного",
  transition: "Перевести сделку",
  classify_product: "Проверить остаток продукта",
  repeat_lead: "Создать повторную сделку",
  link_client: "Связать существующего клиента",
} as const;

export type AutomationEffect = { code: string; [key: string]: unknown };
export type AutomationPredicate = {
  branchIds?: string[];
  excludedBranchIds?: string[];
  refusalReasonIds?: string[];
  responsibleEmployeeIds?: string[];
  responsibleRoleIds?: string[];
  remainingUnits?: string;
  [key: string]: unknown;
};
export type AutomationRule = {
  id: string;
  sourceRuleId?: string;
  name: string;
  event: keyof typeof automationEvents;
  stageIds: string[];
  predicate: AutomationPredicate;
  delayMinutes: number;
  effects: AutomationEffect[];
  enabled: boolean;
  version: number;
  exclusionReason?: string;
  anchor?: "visit_start" | "product_expiry";
  offsetMinutes?: number;
  enabledAt?: string;
  branchIds?: string[];
  [key: string]: unknown;
};
export type AutomationSnapshot = { version: string; rules: AutomationRule[]; activationAllowed?: boolean };

export function objectValue(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
const stringList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((id) => typeof id === "string" && !!id);

export function isAutomationRule(value: unknown): value is AutomationRule {
  const rule = objectValue(value);
  return (
    typeof rule.id === "string" &&
    !!rule.id &&
    (rule.sourceRuleId === undefined ||
      typeof rule.sourceRuleId === "string") &&
    typeof rule.name === "string" &&
    Object.hasOwn(automationEvents, String(rule.event)) &&
    stringList(rule.stageIds) &&
    !!rule.predicate &&
    typeof rule.predicate === "object" &&
    !Array.isArray(rule.predicate) &&
    Number.isSafeInteger(rule.delayMinutes) &&
    Number(rule.delayMinutes) >= 0 &&
    Array.isArray(rule.effects) &&
    rule.effects.every(
      (effect) => typeof objectValue(effect).code === "string",
    ) &&
    typeof rule.enabled === "boolean" &&
    Number.isSafeInteger(rule.version) &&
    Number(rule.version) >= 1 &&
    (rule.exclusionReason === undefined ||
      typeof rule.exclusionReason === "string") &&
    (rule.branchIds === undefined || stringList(rule.branchIds)) &&
    (rule.anchor === undefined ||
      ["visit_start", "product_expiry"].includes(String(rule.anchor))) &&
    (rule.offsetMinutes === undefined ||
      Number.isSafeInteger(rule.offsetMinutes)) &&
    (rule.enabledAt === undefined ||
      (typeof rule.enabledAt === "string" &&
        Number.isFinite(Date.parse(rule.enabledAt))))
  );
}
export function isAutomationSnapshot(
  value: unknown,
): value is AutomationSnapshot {
  const data = objectValue(value);
  return (
    typeof data.version === "string" &&
    !!data.version &&
    Array.isArray(data.rules) &&
    data.rules.every(isAutomationRule)
  );
}
export function validAutomationRequest(request: Record<string, unknown>) {
  return (
    Object.keys(request).every((key) =>
      ["networkId", "mode", "expectedVersion", "rules"].includes(key),
    ) &&
    typeof request.networkId === "string" &&
    !!request.networkId &&
    request.mode === "lead_automation_rules" &&
    isAutomationSnapshot({
      version: request.expectedVersion,
      rules: request.rules,
    })
  );
}
export function replaceAutomationRule(
  snapshot: AutomationSnapshot,
  rule: AutomationRule,
  expectedVersion: string,
) {
  if (snapshot.version !== expectedVersion)
    throw new Error(
      "Правила уже изменены. Загрузите актуальную версию и откройте правило заново.",
    );
  const saved = snapshot.rules.find((item) => item.id === rule.id);
  const content = (value: AutomationRule) => {
    const { version, enabledAt, ...rest } = value;
    return rest;
  };
  const next = {
    ...structuredClone(rule),
    version: saved
      ? saved.version +
        (canonical(content(saved)) === canonical(content(rule)) ? 0 : 1)
      : 1,
  };
  return saved
    ? snapshot.rules.map((item) =>
        item.id === rule.id ? next : structuredClone(item),
      )
    : [...structuredClone(snapshot.rules), next];
}
export function newAutomationEffect(
  code: keyof typeof automationEffects,
): AutomationEffect {
  switch (code) {
    case "create_task":
      return {
        code,
        title: "Связаться с клиентом",
        dueInMinutes: 60,
        assignment: "lead_responsible",
      };
    case "send_message":
      return { code, templateId: "", connectionId: "", channel: "telegram" };
    case "confirmation":
      return {
        code,
        templateId: "",
        thankYouTemplateId: "",
        connectionId: "",
        targetStageId: "",
      };
    case "set_fields":
      return { code, target: "lead", fields: {} };
    case "assign_responsible":
      return { code, employeeId: "", relatedClient: false };
    case "classify_product":
      return { code, emptyStageId: "", presentStageId: "" };
    case "transition":
    case "repeat_lead":
      return { code, targetStageId: "" };
    default:
      return { code };
  }
}

export function automationIntentCode(branchId: string) {
  return `WF-24:lead_automation_rules:branch:${branchId || "all"}`;
}
export function automationReconcileIntentCode(
  branchId: string,
  actionId: string,
) {
  return `WF-15:automation_reconcile:branch:${branchId || "all"}:action:${actionId}`;
}
export function validAutomationReconcileRequest(
  request: Record<string, unknown>,
  actionId: string,
) {
  return (
    Object.keys(request).every((key) =>
      ["networkId", "mode", "actionId"].includes(key),
    ) &&
    typeof request.networkId === "string" &&
    !!request.networkId &&
    request.mode === "automation_reconcile" &&
    request.actionId === actionId &&
    /^[1-9]\d*$/.test(actionId)
  );
}
export const automationStates: Record<string, string> = {
  pending: "Ожидает",
  claimed: "Исполняется",
  retry: "Повтор",
  done: "Выполнено",
  skipped: "Пропущено",
  cancelled: "Отменено",
  failed: "Ошибка",
  waiting: "Ждёт ответа",
  unknown: "Итог неизвестен",
  completed: "Выполнено",
  confirmed: "Подтверждено",
  needs_attention: "Требует сверки",
  timeout_task_created: "Ответ не получен · создана задача",
  other_reply: "Получен другой ответ",
};
export function journalContext(record: Record<string, unknown>) {
  const payload = objectValue(record.payload_json);
  const request = objectValue(payload.request);
  const result = objectValue(record.result_json);
  return { payload, request, result };
}
export function journalReason(record: Record<string, unknown>) {
  const { result } = journalContext(record);
  const error = objectValue(result.error);
  if (
    result.outcome &&
    ["pending", "retry", "claimed"].includes(String(record.state))
  )
    return String(record.last_error_code ?? "");
  return String(
    result.reason ??
      result.skipReason ??
      result.cancelReason ??
      error.message ??
      record.last_error_code ??
      "",
  );
}
const reasonLabels: Record<string, string> = {
  predicate_not_matched: "Условия правила не выполнены",
  active_visit_required: "Нет однозначного активного визита",
  product_expiry_required: "Не подтверждён срок выбранного продукта",
  anchor_trigger_already_passed: "Время действия уже прошло",
  stage_entry_changed: "Сделка перешла на другой этап",
  rule_disabled_or_replaced: "Правило отключено или заменено новой версией",
  visit_anchor_changed_or_terminal: "Визит перенесён, отменён или завершён",
  unknown_send: "Итог отправки неизвестен: требуется сверка",
  send_receipt_overdue: "Подтверждение отправки не получено: требуется сверка",
  send_failed: "Отправка завершилась ошибкой",
};
export function journalReasonLabel(record: Record<string, unknown>) {
  const reason = journalReason(record);
  return reasonLabels[reason] ?? reason;
}
export function journalOutcome(record: Record<string, unknown>) {
  const { result, payload } = journalContext(record);
  if (["pending", "retry", "claimed"].includes(String(record.state)))
    return payload.step === "await_reply" ? "waiting" : String(record.state);
  return String(result.outcome ?? record.state);
}
export function journalLinks(
  record: Record<string, unknown>,
): Array<{ id: string; module: string; href?: string; label: string }> {
  const { payload, request, result } = journalContext(record);
  const links: Array<{
    id: string;
    module: string;
    href?: string;
    label: string;
  }> = [];
  const add = (id: unknown, module: string, label: string) => {
    if (
      typeof id === "string" &&
      /^\d+$/.test(id) &&
      !links.some((link) => link.module === module && link.id === id)
    )
      links.push({
        id,
        module,
        ...(module === "leads"
          ? { href: `/leads?leadId=${encodeURIComponent(id)}` }
          : {}),
        label,
      });
  };
  add(
    request.leadId ??
      payload.leadId ??
      (record.entity_kind === "leads" ? record.record_id : undefined),
    "leads",
    "Сделка",
  );
  for (const id of Array.isArray(result.taskIds)
    ? result.taskIds
    : [result.taskId ?? objectValue(result.task).recordID])
    add(id, "sales_tasks", "Задача");
  add(request.visitId ?? payload.visitId ?? result.visitId, "visits", "Визит");
  add(
    result.messageId ??
      objectValue(result.message).recordID ??
      objectValue(payload.send).messageId ??
      objectValue(payload.requestSend).messageId,
    "messages",
    "Сообщение",
  );
  for (const completed of Array.isArray(result.effects) ? result.effects : []) {
    const effect = objectValue(objectValue(completed).result);
    for (const id of Array.isArray(effect.taskIds)
      ? effect.taskIds
      : [effect.taskId])
      add(id, "sales_tasks", "Задача");
    add(effect.messageId, "messages", "Сообщение");
    add(effect.leadId, "leads", "Повторная сделка");
  }
  return links;
}
