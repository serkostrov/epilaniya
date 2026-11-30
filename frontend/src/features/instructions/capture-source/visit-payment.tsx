"use client";

import { useEffect, useRef, useState } from "react";
import useSWR from "swr";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { ErrorState, LoadingState } from "@/components/shared/async-state";
import { CommandSummary } from "@/features/commands/command-summary";
import { ReferencePicker } from "@/features/records/reference-picker";
import { BookingClientUnitPicker } from "@/features/commands/booking-client-unit-picker";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { loadVisitItems } from "@/features/visits/visit-items";
import {
  availableVisitTransitions,
  visitTransitionRequiresReason,
} from "@/features/visits/visit-status";
import { validateCursorRecordPage } from "@/features/records/record-list-cursor";
import { instantToLocal, type Draft } from "@/features/commands/schema-model";
import { ApiError, api, executeAction, fetcher, recordPath } from "@/lib/api";
import { decimalToMinor, minorToDecimal, money } from "@/lib/format";
import type { CursorRecordPage, RecordData, RecordPage } from "@/lib/types";
import {
  advancePaymentPlan,
  eligibleVisitCredit,
  paymentOperationKey,
  paymentPlanKey,
  preservePaymentPlan,
  readPaymentPlan,
  serviceAmount,
  type PaymentContext,
  type VisitPaymentPlan,
} from "./visit-payment-plan";

type Method = "card" | "cash" | "all" | "package";
type Line = {
  key: string;
  visitItemId?: string;
  serviceId: string;
  quantity: string;
  price: string;
  discountBps: string;
  manual: boolean;
  resourceId?: string;
  clientProductUnitId?: string;
};
type Props = { record: RecordData; onSuccess: () => void };

async function relatedRecords(
  module: string,
  networkId: string,
  filters: Record<string, string>,
) {
  const records: RecordData[] = [],
    seen = new Set<string>(),
    cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = validateCursorRecordPage(
      await api<CursorRecordPage>(
        recordPath(module, networkId, {
          ...filters,
          pagination: "cursor",
          limit: 100,
          cursor,
        }),
      ),
      100,
    );
    for (const record of page.records) {
      if (seen.has(record.recordID))
        throw new Error("Данные изменились при загрузке. Обновите визит.");
      seen.add(record.recordID);
      records.push(record);
    }
    if (records.length > 5000)
      throw new Error("Финансовую историю клиента нужно уточнить");
    cursor = page.nextCursor ?? undefined;
    if (cursor && cursors.has(cursor))
      throw new Error("Не удалось полностью прочитать финансовые данные");
    if (cursor) cursors.add(cursor);
  } while (cursor);
  return records;
}

export function VisitPayment({ record, onSuccess }: Props) {
  const { identity, networkId, branchId, schema } = useWorkspace();
  const [method, setMethod] = useState<Method | null>(null);
  const canPay = ["WF-08", "WF-09"].some((code) =>
    schema.permissions.actions.includes(code),
  );
  const canUseProduct = ["WF-05", "WF-06"].every((code) =>
    schema.permissions.actions.includes(code),
  );
  if (!canPay && !canUseProduct) return null;
  return (
    <>
      <div className="flex flex-wrap gap-2" aria-label="Оплата визита">
        {canPay ? (
          <>
            <Button variant="outline" onClick={() => setMethod("card")}>
              Карта
            </Button>
            <Button variant="outline" onClick={() => setMethod("cash")}>
              Наличные
            </Button>
            <Button variant="outline" onClick={() => setMethod("all")}>
              Все способы
            </Button>
          </>
        ) : null}
        {canUseProduct ? (
          <Button variant="outline" onClick={() => setMethod("package")}>
            Абонемент
          </Button>
        ) : null}
      </div>
      {method ? (
        <VisitPaymentLoader
          key={JSON.stringify([
            identity.userId,
            networkId,
            branchId,
            record.recordID,
            record.revision,
            schema.actor,
            schema.permissions,
            method,
          ])}
          record={record}
          method={method}
          onClose={() => setMethod(null)}
          onSuccess={onSuccess}
        />
      ) : null}
    </>
  );
}

function VisitPaymentLoader({
  record,
  method,
  onClose,
  onSuccess,
}: Props & { method: Method; onClose: () => void }) {
  const { identity, networkId, branchId, schema } = useWorkspace();
  const scope = JSON.stringify([
    identity.userId,
    networkId,
    branchId,
    record.recordID,
    record.revision,
    schema.actor,
    schema.permissions,
  ]);
  const data = useSWR(["visit-payment", scope, method], async () => {
    if (!record.client_id || !record.employee_id || !record.branch_id)
      throw new Error("Сначала заполните клиента, сотрудника и филиал записи");
    const [
      items,
      receivables,
      metrics,
      states,
      transitions,
      policies,
      movements,
    ] = await Promise.all([
      loadVisitItems(networkId, record.recordID),
      relatedRecords("receivables", networkId, {
        "filter.client_id": String(record.client_id),
      }),
      api<RecordPage>(
        recordPath("client_metrics", networkId, {
          "filter.client_id": String(record.client_id),
          limit: 1,
        }),
      ),
      api<RecordPage>(
        recordPath("lifecycle_states", networkId, {
          "filter.entity_kind": "visit",
          limit: 500,
        }),
      ),
      method === "package"
        ? api<RecordPage>(
            recordPath("lifecycle_transitions", networkId, {
              "filter.entity_kind": "visit",
              "filter.from_state_id": String(record.state_id),
              "filter.active": "true",
              limit: 500,
            }),
          )
        : Promise.resolve({ records: [] } as unknown as RecordPage),
      method !== "package"
        ? relatedRecords("sales_policies", networkId, {
            "filter.publication_state": "published",
          })
        : Promise.resolve([]),
      method !== "package"
        ? relatedRecords("money_movements", networkId, {
            "filter.client_id": String(record.client_id),
            "filter.state": "posted",
          })
        : Promise.resolve([]),
    ]);
    if (items.length > 50) throw new Error("Визит содержит больше 50 услуг");
    const state = states.records.find(
      (row) => row.recordID === record.state_id,
    );
    const targets = availableVisitTransitions(
      record,
      transitions.records,
      states.records,
      schema.actor,
    ).filter(({ target }) => target.counts_as_attended === true);
    let eligibleCredit = 0n;
    if (method !== "package") {
      const now = new Date().toISOString();
      const active = policies.filter(
        (policy) =>
          policy.effective_from &&
          String(policy.effective_from) <= now &&
          (!policy.effective_to || String(policy.effective_to) > now) &&
          (!Array.isArray(policy.branch_ids) ||
            !policy.branch_ids.length ||
            policy.branch_ids.includes(record.branch_id)),
      );
      if (active.length !== 1)
        throw new Error("Нужно одно действующее правило продаж для филиала");
      const receipts = movements.filter(
        (row) => row.kind === "receipt" && row.affects_client_balance !== false,
      );
      const allocations: RecordData[] = [];
      for (let offset = 0; offset < receipts.length; offset += 8) {
        const pages = await Promise.all(
          receipts.slice(offset, offset + 8).map((row) =>
            relatedRecords("payment_allocations", networkId, {
              "filter.money_movement_id": row.recordID,
            }),
          ),
        );
        allocations.push(...pages.flat());
        if (allocations.length > 5000)
          throw new Error("Историю зачётов клиента нужно уточнить");
      }
      eligibleCredit = eligibleVisitCredit(
        movements,
        allocations,
        String(record.branch_id),
        active[0].repayment_branch_mode,
      );
    }
    return {
      items,
      receivables,
      metric: metrics.records[0],
      state,
      targets,
      eligibleCredit,
    };
  });
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        aria-describedby={undefined}
        className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl"
      >
        <DialogHeader>
          <DialogTitle>
            {method === "package" ? "Оплата абонементом" : "Оплата визита"}
          </DialogTitle>
        </DialogHeader>
        {data.error ? (
          <ErrorState
            error={data.error.message}
            onRetry={() => void data.mutate()}
          />
        ) : !data.data ? (
          <LoadingState />
        ) : (
          <VisitPaymentForm
            record={record}
            method={method}
            data={data.data}
            onClose={onClose}
            onSuccess={onSuccess}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function VisitPaymentForm({
  record,
  method,
  data,
  onClose,
  onSuccess,
}: Props & {
  method: Method;
  onClose: () => void;
  data: {
    items: RecordData[];
    receivables: RecordData[];
    metric?: RecordData;
    state?: RecordData;
    eligibleCredit: bigint;
    targets: ReturnType<typeof availableVisitTransitions>;
  };
}) {
  const { identity, networkId, schema, branches, timeZone } = useWorkspace();
  const context: PaymentContext = {
    userId: identity.userId,
    networkId,
    visitId: record.recordID,
    branchId: String(record.branch_id),
  };
  const [starting] = useState(() => {
    try {
      return { plan: readPaymentPlan(sessionStorage, context), error: "" };
    } catch (error) {
      return {
        plan: null,
        error:
          error instanceof Error
            ? error.message
            : "Не удалось прочитать сохранённую оплату",
      };
    }
  });
  const [plan, setPlan] = useState<VisitPaymentPlan | null>(starting.plan);
  const [error, setError] = useState(starting.error);
  const [pending, setPending] = useState(false);
  const [storageBlocked, setStorageBlocked] = useState(Boolean(starting.error));
  const [lines, setLines] = useState<Line[]>(() =>
    data.items.map((item) => ({
      key: item.recordID,
      visitItemId: item.recordID,
      serviceId: String(item.service_id ?? ""),
      quantity: String(item.quantity ?? "1"),
      price: minorToDecimal(item.base_unit_price_minor),
      discountBps: String(item.discount_bps ?? "0"),
      manual: false,
      resourceId: item.resource_id ? String(item.resource_id) : undefined,
      clientProductUnitId: item.client_product_unit_id
        ? String(item.client_product_unit_id)
        : undefined,
    })),
  );
  const [accountId, setAccountId] = useState("");
  const [categoryId, setCategoryId] = useState("");
  const [amount, setAmount] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const [sellerId, setSellerId] = useState(schema.actor.employeeId ?? "");
  const [targetId, setTargetId] = useState(
    data.targets.length === 1 ? data.targets[0].target.recordID : "",
  );
  const alive = useRef(true),
    busy = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const accounts = useSWR<RecordPage>(
    recordPath("cash_accounts", networkId, {
      "filter.branch_id": context.branchId,
      "filter.active": "true",
      ...(method === "cash"
        ? { "filter.kind": "cash" }
        : method === "card"
          ? { "filter.kind": "acquiring" }
          : {}),
      limit: 500,
    }),
    fetcher,
  );
  const categories = useSWR<RecordPage>(
    recordPath("finance_categories", networkId, {
      "filter.kind": "income",
      "filter.active": "true",
      limit: 500,
    }),
    fetcher,
  );
  const chosenAccount =
    accountId ||
    (accounts.data?.records.length === 1
      ? accounts.data.records[0].recordID
      : "");
  const chosenCategory =
    categoryId ||
    (categories.data?.records.length === 1
      ? categories.data.records[0].recordID
      : "");
  const linkedIds = new Set(
    data.items.map((item) => String(item.sale_item_id ?? "")).filter(Boolean),
  );
  const hasSale = linkedIds.size > 0;
  const mixedSale =
    hasSale &&
    data.items.some(
      (item) => !item.sale_item_id && !item.client_product_unit_id,
    );
  const unknown = plan?.state === "unknown";
  const locked = Boolean(pending || plan || storageBlocked);
  const canEdit =
    schema.permissions.actions.includes("WF-05") &&
    !hasSale &&
    !data.state?.is_terminal &&
    !data.state?.counts_as_attended;
  const editSchema = schema.workflows.find(
    (flow) => flow.code === "WF-05",
  )?.inputSchema;
  const canChangePrice = Boolean(
    editSchema?.properties?.items?.items?.properties?.unitPriceMinor,
  );
  const zone = String(
    branches.find((branch) => branch.recordID === record.branch_id)?.timezone ??
      timeZone,
  );
  const startsLocal = instantToLocal(String(record.starts_at), zone);
  let total = 0n,
    totalError = "";
  try {
    total = lines
      .filter((line) => method === "package" || !line.clientProductUnitId)
      .reduce(
        (sum, line) =>
          sum +
          serviceAmount(
            decimalToMinor(line.price),
            line.quantity,
            line.discountBps,
          ),
        0n,
      );
  } catch (failure) {
    totalError =
      failure instanceof Error ? failure.message : "Проверьте услуги";
  }
  const existingDue = data.receivables
    .filter((row) => linkedIds.has(String(row.sale_item_id)))
    .reduce(
      (sum, row) => sum + BigInt(String(row.outstanding_minor ?? "0")),
      0n,
    );
  const credit = data.eligibleCredit;
  const expectedDue = hasSale
    ? existingDue
    : total > credit
      ? total - credit
      : 0n;
  const amountValue = amount ?? minorToDecimal(expectedDue.toString());
  function changeLine(key: string, patch: Partial<Line>) {
    if (locked) return;
    setLines((current) =>
      current.map((line) => (line.key === key ? { ...line, ...patch } : line)),
    );
  }
  function buildPlan(): VisitPaymentPlan {
    if (plan?.state === "unknown") return plan;
    if (mixedSale)
      throw new Error(
        "Часть услуг уже проведена. Оплатите существующую продажу в карточке клиента.",
      );
    if (totalError) throw new Error(totalError);
    if (!lines.length || lines.some((line) => !line.serviceId))
      throw new Error("Выберите услуги");
    const selectedAmount = BigInt(decimalToMinor(amountValue));
    if (
      method !== "package" &&
      selectedAmount > 0n &&
      (!chosenAccount || !chosenCategory)
    )
      throw new Error("Выберите кассу и статью оплаты");
    if (method !== "package" && selectedAmount > expectedDue)
      throw new Error("Оплата превышает остаток визита");
    const base = { networkId, visitId: record.recordID };
    const operation: VisitPaymentPlan = {
      version: 1,
      context,
      id: crypto.randomUUID(),
      code: "WF-08",
      state: "unknown",
      request: {},
    };
    if (method === "package") {
      if (hasSale)
        throw new Error(
          "Услуги уже проданы. Привязка абонемента требует отдельной корректировки.",
        );
      if (!canEdit || !lines.every((line) => line.clientProductUnitId))
        throw new Error("Выберите абонемент для каждой услуги");
      const target = data.targets.find(
        (row) => row.target.recordID === targetId,
      );
      if (!target)
        throw new Error("Нет доступного перехода к оказанному визиту");
      operation.next = {
        code: "WF-06",
        request: {
          ...base,
          stateId: target.target.recordID,
          actionCode: target.transition.action_code,
          ...(visitTransitionRequiresReason(target.transition)
            ? { reason: reason.trim() }
            : {}),
        },
      };
      if (visitTransitionRequiresReason(target.transition) && !reason.trim())
        throw new Error("Укажите причину завершения визита");
    } else if (hasSale) {
      if (!schema.permissions.actions.includes("WF-09"))
        throw new Error("Нет права принять оплату");
      if (selectedAmount <= 0n) throw new Error("Визит уже оплачен");
      let remaining = selectedAmount;
      const allocations = data.receivables
        .filter(
          (row) =>
            linkedIds.has(String(row.sale_item_id)) &&
            BigInt(String(row.outstanding_minor ?? "0")) > 0n,
        )
        .flatMap((row) => {
          const due = BigInt(String(row.outstanding_minor)),
            value = remaining < due ? remaining : due;
          remaining -= value;
          return value > 0n
            ? [{ receivableId: row.recordID, amountMinor: value.toString() }]
            : [];
        });
      operation.code = "WF-09";
      operation.request = {
        ...base,
        clientId: record.client_id,
        cashAccountId: chosenAccount,
        categoryId: chosenCategory,
        amountMinor: selectedAmount.toString(),
        allocations,
      };
      return operation;
    } else {
      if (!schema.permissions.actions.includes("WF-08"))
        throw new Error("Нет права провести продажу");
      if (!sellerId) throw new Error("Выберите продавца");
      if (total <= 0n)
        throw new Error(
          "Добавьте услугу с положительной стоимостью или используйте списание абонемента",
        );
      if (selectedAmount < 0n)
        throw new Error("Сумма оплаты не может быть отрицательной");
      if (!canEdit && data.items.some((item) => item.client_product_unit_id))
        throw new Error("Для смешанной оплаты сначала уточните услуги визита");
      const saleRequest: Draft = {
        ...base,
        clientId: record.client_id,
        branchId: context.branchId,
        sellerId,
        expectedRevision: record.revision,
        ...(record.lead_id ? { leadId: record.lead_id } : {}),
        ...(record.source_id ? { sourceId: record.source_id } : {}),
        items: data.items
          .filter((item) => !item.client_product_unit_id)
          .map((item) => ({
            kind: "service",
            serviceId: item.service_id,
            quantity: item.quantity,
            discountBps: item.discount_bps,
            visitItemId: item.recordID,
          })),
        ...(selectedAmount > 0n
          ? {
              payment: {
                cashAccountId: chosenAccount,
                categoryId: chosenCategory,
                amountMinor: selectedAmount.toString(),
              },
            }
          : {}),
      };
      if (!canEdit) {
        operation.request = saleRequest;
        return operation;
      }
      operation.next = { code: "WF-08", request: saleRequest };
    }
    if (lines.some((line) => line.manual) && !reason.trim())
      throw new Error("Укажите причину изменения цены");
    operation.code = "WF-05";
    operation.request = {
      ...base,
      mode: "edit_items",
      expectedRevision: record.revision,
      reason: reason.trim() || "Подготовка услуг визита к оплате",
      items: lines.map((line) => ({
        serviceId: line.serviceId,
        quantity: line.quantity,
        discountBps: line.discountBps,
        ...(line.visitItemId ? { visitItemId: line.visitItemId } : {}),
        ...(line.resourceId ? { resourceId: line.resourceId } : {}),
        ...(line.manual ? { unitPriceMinor: decimalToMinor(line.price) } : {}),
        ...(line.clientProductUnitId
          ? { clientProductUnitId: line.clientProductUnitId }
          : {}),
      })),
    };
    return operation;
  }
  async function submit() {
    if (busy.current || storageBlocked) return;
    busy.current = true;
    setPending(true);
    setError("");
    let active: VisitPaymentPlan | null = null;
    try {
      active = buildPlan();
      while (active && alive.current) {
        sessionStorage.setItem(paymentPlanKey(context), JSON.stringify(active));
        setPlan(active);
        const outcome = await executeAction(
          active.code,
          active.request,
          paymentOperationKey(active),
          active.context.userId,
        );
        if (outcome.ok !== true)
          throw new ApiError(
            502,
            "INVALID_RESPONSE",
            "Сервер не подтвердил результат. Повторите сохранённый запрос.",
          );
        const next = advancePaymentPlan(active, outcome);
        if (next) {
          sessionStorage.setItem(paymentPlanKey(context), JSON.stringify(next));
          if (alive.current) setPlan(next);
          active = next;
        } else {
          sessionStorage.removeItem(paymentPlanKey(context));
          const completedCode = active.code;
          active = null;
          if (alive.current) {
            setPlan(null);
            toast.success(
              completedCode === "WF-06"
                ? "Абонемент списан, визит завершён"
                : "Оплата проведена",
            );
            onSuccess();
            onClose();
          }
        }
      }
    } catch (failure) {
      if (alive.current)
        setError(
          failure instanceof Error
            ? failure.message
            : "Не удалось провести оплату",
        );
      if (active && !preservePaymentPlan(failure)) {
        const rejected = { ...active, state: "rejected" as const };
        try {
          sessionStorage.setItem(
            paymentPlanKey(context),
            JSON.stringify(rejected),
          );
          if (alive.current) setPlan(rejected);
        } catch {
          if (alive.current) setStorageBlocked(true);
        }
      }
    } finally {
      busy.current = false;
      if (alive.current) setPending(false);
    }
  }
  function resetRejected() {
    if (plan?.state !== "rejected" || pending) return;
    try {
      sessionStorage.removeItem(paymentPlanKey(context));
      onSuccess();
      onClose();
    } catch {
      setStorageBlocked(true);
      setError("Браузер не смог удалить отклонённый запрос");
    }
  }
  return (
    <form
      className="flex flex-col gap-5"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      {error ? <ErrorState error={error} /> : null}
      {unknown ? (
        <p role="status" className="text-sm">
          Результат запроса неизвестен. Повтор сохранит исходные услуги, кассу,
          сумму и ключ операции.
        </p>
      ) : null}
      {plan?.state === "rejected" ? (
        <Button
          type="button"
          variant="outline"
          disabled={pending}
          onClick={resetRejected}
        >
          Перечитать визит после отклонённого запроса
        </Button>
      ) : null}
      {unknown && plan ? (
        <CommandSummary
          code={plan.code}
          request={plan.request}
          schema={
            schema.workflows.find((flow) => flow.code === plan.code)
              ?.inputSchema ?? {}
          }
          timeZone={zone}
        />
      ) : null}
      <FieldGroup>
        {lines.map((line, index) => (
          <VisitPaymentLine
            key={line.key}
            line={line}
            index={index}
            branchId={context.branchId}
            clientId={String(record.client_id)}
            startsLocal={startsLocal}
            packageMode={method === "package"}
            disabled={locked || !canEdit}
            canChangePrice={canChangePrice}
            onChange={(patch) => changeLine(line.key, patch)}
            onRemove={() =>
              setLines((current) =>
                current.filter((item) => item.key !== line.key),
              )
            }
          />
        ))}
        {canEdit && !hasSale ? (
          <Button
            type="button"
            variant="outline"
            disabled={locked || lines.length >= 50}
            onClick={() =>
              setLines((current) => [
                ...current,
                {
                  key: crypto.randomUUID(),
                  serviceId: "",
                  quantity: "1",
                  price: "",
                  discountBps: "0",
                  manual: false,
                },
              ])
            }
          >
            Добавить услугу
          </Button>
        ) : null}
        {method !== "package" ? (
          <>
            {!hasSale ? (
              <Field>
                <FieldLabel htmlFor="visit-payment-seller">Продавец</FieldLabel>
                <ReferencePicker
                  id="visit-payment-seller"
                  label="Продавец"
                  module="employees"
                  value={sellerId}
                  onChange={setSellerId}
                  disabled={locked}
                  filters={{ "filter.status": "active" }}
                />
              </Field>
            ) : null}
            <Field>
              <FieldLabel htmlFor="visit-payment-account">
                Касса или счёт
              </FieldLabel>
              <ReferencePicker
                id="visit-payment-account"
                label="Касса или счёт"
                module="cash_accounts"
                value={chosenAccount}
                onChange={setAccountId}
                disabled={locked}
                filters={{
                  "filter.branch_id": context.branchId,
                  "filter.active": "true",
                  ...(method === "cash"
                    ? { "filter.kind": "cash" }
                    : method === "card"
                      ? { "filter.kind": "acquiring" }
                      : {}),
                }}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="visit-payment-category">
                Статья оплаты
              </FieldLabel>
              <ReferencePicker
                id="visit-payment-category"
                label="Статья оплаты"
                module="finance_categories"
                value={chosenCategory}
                onChange={setCategoryId}
                disabled={locked}
                filters={{ "filter.kind": "income", "filter.active": "true" }}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="visit-payment-amount">
                Сумма оплаты, ₽
              </FieldLabel>
              <Input
                id="visit-payment-amount"
                value={amountValue}
                onChange={(event) => setAmount(event.target.value)}
                disabled={locked}
                inputMode="decimal"
              />
            </Field>
          </>
        ) : data.targets.length > 1 ? (
          <Field>
            <FieldLabel htmlFor="visit-payment-status">
              Статус после списания
            </FieldLabel>
            <ReferencePicker
              id="visit-payment-status"
              label="Статус после списания"
              module="lifecycle_states"
              value={targetId}
              onChange={setTargetId}
              disabled={locked}
              filters={{
                "filter.entity_kind": "visit",
                "filter.counts_as_attended": "true",
                "filter.active": "true",
              }}
            />
          </Field>
        ) : null}
        {lines.some((line) => line.manual) || method === "package" ? (
          <Field>
            <FieldLabel htmlFor="visit-payment-reason">Причина</FieldLabel>
            <Input
              id="visit-payment-reason"
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              disabled={locked}
            />
          </Field>
        ) : null}
      </FieldGroup>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
        <dt>Стоимость услуг</dt>
        <dd className="text-right tabular-nums">
          {totalError || money(total.toString())}
        </dd>
        <dt>Аванс клиента</dt>
        <dd className="text-right tabular-nums">
          {money(data.metric?.unallocated_credit_minor)}
        </dd>
        <dt>Долг клиента</dt>
        <dd className="text-right tabular-nums">
          {money(data.metric?.outstanding_minor)}
        </dd>
        {method !== "package" ? (
          <>
            <dt>К оплате</dt>
            <dd className="text-right tabular-nums">
              {money(expectedDue.toString())}
            </dd>
          </>
        ) : null}
      </dl>
      <DialogFooter>
        <Button
          type="button"
          variant="outline"
          disabled={pending}
          onClick={onClose}
        >
          Закрыть
        </Button>
        <Button
          type="submit"
          disabled={pending || storageBlocked || plan?.state === "rejected"}
        >
          {pending
            ? "Выполняем…"
            : unknown
              ? "Повторить сохранённый запрос"
              : method === "package"
                ? "Списать и завершить визит"
                : expectedDue === 0n
                  ? "Зачесть аванс"
                  : "Принять оплату"}
        </Button>
      </DialogFooter>
    </form>
  );
}

function VisitPaymentLine({
  line,
  index,
  branchId,
  clientId,
  startsLocal,
  packageMode,
  disabled,
  canChangePrice,
  onChange,
  onRemove,
}: {
  line: Line;
  index: number;
  branchId: string;
  clientId: string;
  startsLocal: string;
  packageMode: boolean;
  disabled: boolean;
  canChangePrice: boolean;
  onChange: (patch: Partial<Line>) => void;
  onRemove: () => void;
}) {
  const { networkId } = useWorkspace();
  const offer = useSWR<RecordPage>(
    line.serviceId
      ? recordPath("service_offers", networkId, {
          "filter.service_id": line.serviceId,
          "filter.branch_id": branchId,
          "filter.active": "true",
          limit: 2,
        })
      : null,
    fetcher,
  );
  const service = useSWR<RecordData>(
    line.serviceId
      ? `/v1/records/services/${line.serviceId}?networkId=${networkId}`
      : null,
    fetcher,
  );
  const catalog =
    offer.data?.records.length === 1
      ? String(
          offer.data.records[0].price_minor ??
            service.data?.base_price_minor ??
            "",
        )
      : "";
  useEffect(() => {
    if (!disabled && !line.manual && !line.price && catalog)
      onChange({ price: minorToDecimal(catalog) });
  }, [catalog, disabled, line.manual, line.price, onChange]);
  const prefix = `visit-pay-${line.key}`;
  return (
    <FieldGroup className="rounded-lg border p-4">
      <Field>
        <FieldLabel htmlFor={`${prefix}-service`}>
          Услуга {index + 1}
        </FieldLabel>
        <ReferencePicker
          id={`${prefix}-service`}
          label={`Услуга ${index + 1}`}
          module="services"
          value={line.serviceId}
          onChange={(serviceId) =>
            onChange({
              serviceId,
              price: "",
              manual: false,
              visitItemId: undefined,
              clientProductUnitId: undefined,
            })
          }
          disabled={disabled}
          filters={{ "filter.active": "true" }}
        />
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field>
          <FieldLabel htmlFor={`${prefix}-quantity`}>Количество</FieldLabel>
          <Input
            id={`${prefix}-quantity`}
            value={line.quantity}
            onChange={(event) =>
              onChange({ quantity: event.target.value.replace(",", ".") })
            }
            disabled={disabled}
            inputMode="decimal"
          />
        </Field>
        <Field>
          <FieldLabel htmlFor={`${prefix}-price`}>Цена, ₽</FieldLabel>
          <Input
            id={`${prefix}-price`}
            value={line.price}
            onChange={(event) =>
              onChange({ price: event.target.value, manual: true })
            }
            disabled={disabled || !canChangePrice}
            inputMode="decimal"
          />
        </Field>
      </div>
      {service.data?.requires_resource ? (
        <Field>
          <FieldLabel htmlFor={`${prefix}-resource`}>Аппарат</FieldLabel>
          <ReferencePicker
            id={`${prefix}-resource`}
            label="Аппарат"
            module="resources"
            value={line.resourceId ?? ""}
            onChange={(resourceId) => onChange({ resourceId })}
            disabled={disabled}
            filters={{ "filter.branch_id": branchId, "filter.active": "true" }}
          />
        </Field>
      ) : null}
      {packageMode ? (
        <Field>
          <FieldLabel htmlFor={`${prefix}-product`}>Абонемент</FieldLabel>
          <BookingClientUnitPicker
            id={`${prefix}-product`}
            clientId={clientId}
            branchId={branchId}
            serviceId={line.serviceId}
            startsAt={startsLocal}
            value={line.clientProductUnitId ?? ""}
            onChange={(clientProductUnitId) =>
              onChange({ clientProductUnitId })
            }
            disabled={disabled}
          />
        </Field>
      ) : null}
      <Button
        type="button"
        variant="outline"
        disabled={disabled}
        onClick={onRemove}
      >
        Убрать услугу
      </Button>
      {offer.error || service.error ? (
        <p role="alert" className="text-sm text-destructive">
          Не удалось проверить прайс услуги
        </p>
      ) : null}
    </FieldGroup>
  );
}
