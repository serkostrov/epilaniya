"use client";

import { visitSaleLine } from "./visit-sale-line";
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
import { PackageServiceFields } from "./package-service-fields";
import { VisitQuickPayment } from "./visit-payment-quick";
import {
  defaultVisitSeller,
  remainingVisitSaleLines,
  visitUnpostedAmount,
  verifyQuickVisitOutcome,
} from "./visit-payment-quick-model";
import { VisitBonusFields } from "./visit-payment-bonus";
import {
  availableVisitBonusCards,
  visitBonusPayment,
} from "./visit-payment-bonus-model";
import { validatePackageProcedureLines } from "./package-procedure-balance";
import {
  packageVisitItemsRequest,
  type PackageVisitLine,
} from "./package-visit-selection";
import { defaultIncomeCategory } from "./income-category-default";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { loadVisitItems } from "@/features/visits/visit-items";
import {
  availableVisitTransitions,
  visitTransitionRequiresReason,
} from "@/features/visits/visit-status";
import { instantToLocal, type Draft } from "@/features/commands/schema-model";
import { ApiError, api, executeAction, fetcher, recordPath } from "@/lib/api";
import { decimalToMinor, minorToDecimal, money } from "@/lib/format";
import type { RecordData, RecordPage } from "@/lib/types";
import {
  advancePaymentPlan,
  paymentOperationKey,
  paymentPlanKey,
  preservePaymentPlan,
  settlePaymentPlan,
  matchesPaymentOperation,
  readPaymentPlan,
  recoveryVisitRecord,
  type PaymentContext,
  type VisitPaymentPlan,
} from "./visit-payment-plan";
import {
  hasConfirmedSourceCoverage,
  loadVisitPaymentContext,
  visitNeedsPaymentReview,
  procedureCoverageLabel,
  type VisitPaymentContext,
} from "./visit-payment-context";
import {
  visitPaymentPriceLine,
  visitPaymentLineAmount,
  visitPaymentMoneyFields,
  percentToBps,
  type VisitPaymentPriceLine,
} from "./visit-payment-price-model";

type Method = "card" | "cash" | "all" | "package";
type Line = VisitPaymentPriceLine & {
  key: string;
  visitItemId?: string;
  resourceId?: string;
  clientProductUnitId?: string;
  packageReady?: boolean;
  packageAvailableQuantity?: string;
};
type Props = {
  record: RecordData;
  onSuccess: () => void;
  disabled?: boolean;
  onOperationLock?: (locked: boolean) => void;
};

export function VisitPayment({
  record,
  onSuccess,
  onOperationLock,
  disabled,
}: Props) {
  const { identity, networkId, branchId, schema } = useWorkspace();
  const [method, setMethod] = useState<Method | null>(null);
  const [quickLocked, setQuickLocked] = useState(false);
  useEffect(() => {
    onOperationLock?.(quickLocked || method !== null);
    return () => onOperationLock?.(false);
  }, [quickLocked, method, onOperationLock]);
  const canPay = ["WF-08", "WF-09"].some((code) =>
    schema.permissions.actions.includes(code),
  );
  const canUseProduct = ["WF-05", "WF-06"].every((code) =>
    schema.permissions.actions.includes(code),
  );
  if (!canPay && !canUseProduct) return null;
  return (
    <>
      {canPay ? (
        <VisitQuickPayment
          key={JSON.stringify([
            identity.userId,
            networkId,
            branchId,
            record.recordID,
            record.branch_id,
            record.client_id,
            record.employee_id,
            schema.actor,
            schema.permissions,
          ])}
          record={record}
          disabled={disabled}
          onSuccess={onSuccess}
          onAdvanced={() => setMethod("all")}
          onOperationLock={setQuickLocked}
        />
      ) : null}
      <div className="flex flex-wrap gap-2">
        {canUseProduct ? (
          <Button
            variant="outline"
            disabled={quickLocked || disabled}
            onClick={() => setMethod("package")}
          >
            Списать услуги с абонементов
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
    const recovery = await recoveryVisitRecord(
      sessionStorage,
      {
        userId: identity.userId,
        networkId,
        visitId: record.recordID,
        branchId: String(record.branch_id),
        clientId: String(record.client_id ?? ""),
        employeeId: String(record.employee_id ?? ""),
      },
      record,
      (path) => api<RecordData>(path),
    );
    const currentRecord = recovery.record;
    const [items, states, transitions, paymentContext] = await Promise.all([
      loadVisitItems(networkId, record.recordID),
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
              "filter.from_state_id": String(currentRecord.state_id),
              "filter.active": "true",
              limit: 500,
            }),
          )
        : Promise.resolve({ records: [] } as unknown as RecordPage),
      loadVisitPaymentContext(currentRecord, networkId, identity.userId),
    ]);
    if (items.length > 50) throw new Error("Визит содержит больше 50 услуг");
    const savedPackagePlan = recovery.plan;
    if (method === "package" && savedPackagePlan?.state !== "unknown") {
      if (visitNeedsPaymentReview(paymentContext))
        throw new Error("Уточните подтверждённую оплату услуг");
      if (procedureCoverageLabel(paymentContext))
        throw new Error("Услуги уже списаны с абонемента");
      if (hasConfirmedSourceCoverage(paymentContext))
        throw new Error("Списание всего визита недоступно после подтверждённой оплаты части услуг");
    }
    const state = states.records.find(
      (row) => row.recordID === currentRecord.state_id,
    );
    const targets = availableVisitTransitions(
      currentRecord,
      transitions.records,
      states.records,
      schema.actor,
    ).filter(({ target }) => target.counts_as_attended === true);
    let eligibleCredit = 0n;
    if (method !== "package") {
      if (paymentContext?.eligibleCreditMinor == null)
        throw new Error("Не удалось прочитать доступный аванс клиента");
      eligibleCredit = BigInt(paymentContext.eligibleCreditMinor);
    }
    return {
      record: currentRecord,
      items,
      state,
      targets,
      eligibleCredit,
      paymentContext,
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
            {method === "package" ? "Списание услуг записи" : "Оплата визита"}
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
            key={data.data.record.revision}
            record={data.data.record}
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
    state?: RecordData;
    eligibleCredit: bigint;
    paymentContext: VisitPaymentContext;
    targets: ReturnType<typeof availableVisitTransitions>;
  };
}) {
  const { identity, networkId, schema, branches, timeZone } = useWorkspace();
  const context: PaymentContext = {
    userId: identity.userId,
    networkId,
    visitId: record.recordID,
    branchId: String(record.branch_id),
    clientId: String(record.client_id ?? ""),
    employeeId: String(record.employee_id ?? ""),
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
  const serviceItems = data.items.filter((item) => !item.retail_item_id);
  const retailItems = data.items.filter((item) => item.retail_item_id);
  const [startingLines] = useState<Line[]>(() =>
    serviceItems.map((item) => ({
      ...(method === "package"
        ? {
            serviceId: String(item.service_id ?? ""),
            quantity: String(item.quantity ?? "1"),
            price: minorToDecimal(item.base_unit_price_minor),
            discountPercent: "",
            manual: false,
          }
        : visitPaymentPriceLine(item)),
      key: item.recordID,
      visitItemId: item.recordID,
      resourceId: item.resource_id ? String(item.resource_id) : undefined,
      clientProductUnitId: item.client_product_unit_id
        ? String(item.client_product_unit_id)
        : undefined,
    })),
  );
  const [lines, setLines] = useState(startingLines);
  const [accountId, setAccountId] = useState("");
  const [categoryId, setCategoryId] = useState("");
  const [amount, setAmount] = useState<string | null>(null);
  const [bonusCardId, setBonusCardId] = useState("");
  const [bonusAmount, setBonusAmount] = useState("");
  const [reason, setReason] = useState("");
  const [sellerId, setSellerId] = useState(() =>
    defaultVisitSeller(
      data.paymentContext,
      schema.actor.employeeId,
      String(record.employee_id ?? ""),
    ),
  );
  const [targetId, setTargetId] = useState(
    data.targets.length === 1 ? data.targets[0].target.recordID : "",
  );
  const paymentContext = JSON.stringify(context);
  const paymentContextRef = useRef(paymentContext);
  const contextGenerationRef = useRef(0);
  if (paymentContextRef.current !== paymentContext) {
    paymentContextRef.current = paymentContext;
    contextGenerationRef.current += 1;
  }
  const alive = useRef(true),
    busy = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const accountsPath = recordPath("cash_accounts", networkId, {
    "filter.branch_id": context.branchId,
    "filter.active": "true",
    ...(method === "cash"
      ? { "filter.kind": "cash" }
      : method === "card"
        ? { "filter.kind": "acquiring" }
        : {}),
    limit: 500,
  });
  const accounts = useSWR<RecordPage>(
    method !== "package"
      ? [
          "visit-payment-accounts",
          paymentContext,
          schema.actor,
          schema.permissions,
          accountsPath,
        ]
      : null,
    () => fetcher(accountsPath),
  );
  const categoriesPath = recordPath("finance_categories", networkId, {
    "filter.kind": "income",
    "filter.active": "true",
    limit: 500,
  });
  const categories = useSWR<RecordPage>(
    method !== "package"
      ? [
          "visit-payment-categories",
          paymentContext,
          schema.actor,
          schema.permissions,
          categoriesPath,
        ]
      : null,
    () => fetcher(categoriesPath),
  );
  const chosenAccount =
    accountId ||
    (method === "cash"
      ? data.paymentContext.quickAccounts.cash?.recordID
      : data.paymentContext.quickAccounts.card?.recordID) ||
    data.paymentContext.quickAccounts.cash?.recordID ||
    (accounts.data?.records.length === 1
      ? accounts.data.records[0].recordID
      : "");
  const chosenCategory =
    categoryId ||
    data.paymentContext.category?.recordID ||
    defaultIncomeCategory(
      categories.data?.records ?? [],
      networkId,
      "services",
    );
  const hasSale = data.paymentContext.hasSale;
  const saleLines = remainingVisitSaleLines(data.items, data.paymentContext);
  const mixedSale = hasSale && (data.paymentContext.mixedSale ??
    saleLines.some(item => !item.sale_item_id));
  const needsReview = visitNeedsPaymentReview(data.paymentContext);
  const sourceCovered = hasConfirmedSourceCoverage(data.paymentContext);
  const unknown = plan?.state === "unknown";
  const locked = Boolean(pending || plan || storageBlocked);
  const canEdit =
    schema.permissions.actions.includes("WF-05") &&
    !hasSale && !needsReview && !sourceCovered &&
    !data.state?.is_terminal &&
    (!data.state?.counts_as_attended || data.state?.code === "arrived");
  const editSchema = schema.workflows.find(
    (flow) => flow.code === "WF-05",
  )?.inputSchema;
  const canChangePrice = Boolean(
    editSchema?.properties?.items?.items?.properties?.unitPriceMinor,
  );
  const canChangeDiscount = Boolean(
    editSchema?.properties?.items?.items?.properties?.discountBps,
  );
  const zone = String(
    branches.find((branch) => branch.recordID === record.branch_id)?.timezone ??
      timeZone,
  );
  const startsLocal = instantToLocal(String(record.starts_at), zone);
  let total = 0n,
    totalError = "";
  try {
    if (method !== "package")
      total =
        lines
          .filter((line) => !line.clientProductUnitId)
          .reduce((sum, line) => sum + visitPaymentLineAmount(line), 0n) +
        retailItems.reduce(
          (sum, item) => sum + BigInt(String(item.final_amount_minor)),
          0n,
        );
  } catch (failure) {
    totalError =
      failure instanceof Error ? failure.message : "Проверьте услуги";
  }
  const unposted = sourceCovered ? visitUnpostedAmount(data.paymentContext) : total;
  const existingDue = BigInt(data.paymentContext.outstandingMinor);
  const payable = hasSale ? existingDue : unposted;
  const credit = data.eligibleCredit;
  const expectedDue = needsReview ? 0n : hasSale ? existingDue : payable > credit ? payable - credit : 0n;
  const bonusCards =
    method !== "package" &&
    !mixedSale && !needsReview &&
    schema.permissions.actions.includes(hasSale ? "WF-09" : "WF-08")
      ? availableVisitBonusCards(
          data.paymentContext,
          hasSale ? expectedDue : unposted,
        )
      : [];
  const useBonus = method !== "package" && Boolean(bonusCardId);
  const cashPayment = !hasSale || !useBonus;
  let bonusPreview = 0n;
  try {
    if (useBonus && bonusAmount.trim())
      bonusPreview = BigInt(
        visitBonusPayment(bonusCards, bonusCardId, bonusAmount).amountMinor,
      );
  } catch {
    // An invalid amount stays in the field until it is corrected.
  }
  const remainingBeforeCredit = needsReview ? 0n : payable - bonusPreview;
  const remainingDue = hasSale
    ? remainingBeforeCredit
    : remainingBeforeCredit > credit
      ? remainingBeforeCredit - credit
      : 0n;
  const amountValue = amount ?? minorToDecimal(remainingDue.toString());
  let zeroPaymentAmount = false;
  try {
    zeroPaymentAmount = decimalToMinor(amountValue) === "0";
  } catch {
    // The submit handler reports an incomplete or invalid amount.
  }
  function changeLine(key: string, patch: Partial<Line>) {
    if (locked) return;
    setLines((current) =>
      current.map((line) => (line.key === key ? { ...line, ...patch } : line)),
    );
  }
  function buildPlan(): VisitPaymentPlan {
    if (plan?.state === "unknown") return plan;
    if (needsReview) throw new Error("Уточните подтверждённую оплату услуг");
    if (mixedSale)
      throw new Error(
        "Часть услуг уже проведена. Оплатите существующую продажу в карточке клиента.",
      );
    if (totalError && !sourceCovered) throw new Error(totalError);
    if (method === "package" && lines.some((line) => !line.packageReady))
      throw new Error(
        "Выберите абонемент для каждой услуги и дождитесь проверки остатка",
      );
    if (
      (!lines.length && (!useBonus || !retailItems.length)) ||
      lines.some((line) => !line.serviceId)
    )
      throw new Error("Выберите услуги");
    if (useBonus && lines !== startingLines)
      throw new Error(
        "Сначала сохраните изменения услуг в визите, затем откройте оплату бонусами",
      );
    const bonus = useBonus
      ? visitBonusPayment(bonusCards, bonusCardId, bonusAmount)
      : undefined;
    const selectedAmount =
      method === "package" || !cashPayment
        ? 0n
        : BigInt(decimalToMinor(amountValue));
    if (
      method !== "package" &&
      selectedAmount > 0n &&
      (!chosenAccount || !chosenCategory)
    )
      throw new Error("Выберите кассу и статью оплаты");
    if (method !== "package" && selectedAmount > remainingDue)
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
      validatePackageProcedureLines(lines);
      if (hasSale)
        throw new Error(
          "Услуги уже проданы. Привязка абонемента или сертификата требует отдельной корректировки.",
        );
      if (!canEdit || !lines.every((line) => line.clientProductUnitId))
        throw new Error("Выберите абонемент или сертификат для каждой услуги");
      if (data.state?.counts_as_attended === true) {
        operation.next = {
          code: "WF-06",
          request: {
            ...base,
            mode: "consume_products",
            expectedRevision: record.revision,
          },
        };
      } else {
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
      }
    } else if (hasSale) {
      if (!schema.permissions.actions.includes("WF-09"))
        throw new Error("Нет права принять оплату");
      if (!bonus && selectedAmount <= 0n) throw new Error("Визит уже оплачен");
      operation.code = "WF-09";
      operation.request = {
        ...base,
        clientId: record.client_id,
        expectedRevision: record.revision,
        ...(bonus
          ? { branchId: context.branchId, mode: "bonus", bonus }
          : {
              cashAccountId: chosenAccount,
              categoryId: chosenCategory,
              amountMinor: selectedAmount.toString(),
            }),
      };
      return operation;
    } else {
      if (!schema.permissions.actions.includes("WF-08"))
        throw new Error("Нет права провести продажу");
      if (!sellerId) throw new Error("Выберите продавца");
      if (unposted <= 0n)
        throw new Error(sourceCovered ? "Оплата услуг подтверждена" :
          "Добавьте услугу с положительной стоимостью или используйте списание абонемента или сертификата");
      if (selectedAmount < 0n)
        throw new Error("Сумма оплаты не может быть отрицательной");
      if (
        !canEdit &&
        !sourceCovered &&
        !bonus &&
        data.items.some((item) => item.client_product_unit_id)
      )
        throw new Error("Для смешанной оплаты сначала уточните услуги визита");
      const saleRequest: Draft = {
        ...base,
        clientId: record.client_id,
        branchId: context.branchId,
        sellerId,
        expectedRevision: record.revision,
        ...(record.lead_id ? { leadId: record.lead_id } : {}),
        ...(record.source_id ? { sourceId: record.source_id } : {}),
        items: saleLines.map(visitSaleLine),
        ...(bonus ? { bonus } : {}),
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
      if (!canEdit || bonus) {
        operation.request = saleRequest;
        return operation;
      }
      operation.next = { code: "WF-08", request: saleRequest };
    }
    if (
      method !== "package" &&
      lines.some((line) => line.manual) &&
      !reason.trim()
    )
      throw new Error("Укажите причину изменения цены");
    operation.code = "WF-05";
    operation.request = {
      ...base,
      mode: "edit_items",
      expectedRevision: record.revision,
      reason:
        reason.trim() ||
        (method === "package"
          ? "Подготовка услуг визита к списанию"
          : "Подготовка услуг визита к оплате"),
      items:
        method === "package"
          ? packageVisitItemsRequest(serviceItems, lines)
          : lines.map((line) => ({
              serviceId: line.serviceId,
              ...visitPaymentMoneyFields(line),
              ...(line.visitItemId ? { visitItemId: line.visitItemId } : {}),
              ...(line.resourceId ? { resourceId: line.resourceId } : {}),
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
    const requestContext = paymentContext;
    const requestGeneration = contextGenerationRef.current;
    const currentRequest = () =>
      alive.current &&
      paymentContextRef.current === requestContext &&
      contextGenerationRef.current === requestGeneration;
    try {
      active = buildPlan();
      while (active && currentRequest()) {
        const stored = readPaymentPlan(sessionStorage, active.context);
        if (
          stored?.state === "unknown" &&
          !matchesPaymentOperation(stored, active)
        )
          throw new Error(
            "Сохранена другая незавершённая оплата. Откройте исходный визит для повтора.",
          );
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
        if (!currentRequest()) return;
        const next = advancePaymentPlan(active, outcome);
        if (next) {
          if (
            !settlePaymentPlan(sessionStorage, active, next, currentRequest())
          )
            return;
          if (alive.current) setPlan(next);
          active = next;
        } else {
          const completedCode = active.code;
          const paidWithBonus = Boolean(active.request.bonus);
          try {
            if (paidWithBonus) {
              await verifyQuickVisitOutcome(active, record, outcome);
            } else {
              const freshVisit = await api<RecordData>(
                `/v1/records/visits/${active.context.visitId}?networkId=${active.context.networkId}`,
              );
              if (
                freshVisit.recordID !== active.context.visitId ||
                freshVisit.branch_id !== active.context.branchId ||
                freshVisit.client_id !== record.client_id ||
                (completedCode === "WF-06" &&
                  freshVisit.state_id !==
                    (active.request.mode === "consume_products"
                      ? record.state_id
                      : active.request.stateId))
              )
                throw new Error("Не удалось подтвердить изменения визита");
              if (completedCode === "WF-06") {
                const coverage = await loadVisitPaymentContext(
                  freshVisit,
                  active.context.networkId,
                  active.context.userId,
                );
                if (
                  coverage.procedureCoverage?.length !== serviceItems.length ||
                  !coverage.procedureCoverage.every((line) => line.fullyCovered)
                )
                  throw new Error(
                    "Не удалось подтвердить списание всех услуг визита",
                  );
              }
              if (completedCode === "WF-08") {
                const sale = outcome.result?.sale as RecordData | undefined;
                if (!sale?.recordID)
                  throw new Error("Сервер не вернул проведённую продажу");
                const freshSale = await api<RecordData>(
                  `/v1/records/sales/${sale.recordID}?networkId=${active.context.networkId}`,
                );
                if (
                  freshSale.recordID !== sale.recordID ||
                  freshSale.network_id !== active.context.networkId ||
                  freshSale.visit_id !== active.context.visitId ||
                  freshSale.client_id !== record.client_id ||
                  freshSale.branch_id !== active.context.branchId ||
                  freshSale.state !== "posted" ||
                  !outcome.operationId ||
                  freshSale.operation_id !== outcome.operationId
                )
                  throw new Error(
                    "Не удалось подтвердить продажу услуг визита",
                  );
              }
              const payment = outcome.result?.payment as
                { movement?: RecordData } | undefined;
              const movement = (outcome.result?.movement ??
                payment?.movement) as RecordData | undefined;
              if (movement?.recordID) {
                const originalPayment =
                  completedCode === "WF-09"
                    ? active.request
                    : (active.request.payment as Draft | undefined);
                const freshMovement = await api<RecordData>(
                  `/v1/records/money_movements/${movement.recordID}?networkId=${active.context.networkId}`,
                );
                if (
                  freshMovement.recordID !== movement.recordID ||
                  freshMovement.network_id !== active.context.networkId ||
                  freshMovement.client_id !== record.client_id ||
                  freshMovement.visit_id !== active.context.visitId ||
                  freshMovement.state !== "posted" ||
                  freshMovement.kind !== "receipt" ||
                  !outcome.operationId ||
                  freshMovement.operation_id !== outcome.operationId ||
                  !originalPayment ||
                  freshMovement.cash_account_id !==
                    originalPayment.cashAccountId ||
                  freshMovement.category_id !== originalPayment.categoryId ||
                  String(freshMovement.amount_minor) !==
                    String(originalPayment.amountMinor) ||
                  String(freshMovement.amount_minor) !==
                    String(movement.amount_minor)
                )
                  throw new Error("Не удалось подтвердить оплату визита");
              } else if (completedCode === "WF-09" || active.request.payment) {
                throw new Error("Сервер не вернул проведённую оплату");
              }
            }
          } catch (failure) {
            if (
              failure instanceof ApiError &&
              failure.code === "INVALID_RESPONSE"
            )
              throw failure;
            throw new ApiError(
              502,
              "INVALID_RESPONSE",
              failure instanceof Error
                ? `${failure.message}. Повторите сохранённый запрос.`
                : "Проверьте результат повтором сохранённого запроса.",
            );
          }
          if (!currentRequest()) return;
          if (
            !settlePaymentPlan(sessionStorage, active, null, currentRequest())
          )
            return;
          const completedWithPayment = Boolean(
            outcome.result?.movement || outcome.result?.payment,
          );
          const appliedAdvance =
            Array.isArray(outcome.result?.existingCreditAllocations) &&
            outcome.result.existingCreditAllocations.length > 0;
          active = null;
          if (alive.current) {
            setPlan(null);
            toast.success(
              completedCode === "WF-06"
                ? "Услуги списаны с абонементов"
                : paidWithBonus
                  ? "Бонусы списаны в оплату визита"
                  : completedWithPayment
                    ? "Оплата проведена"
                    : appliedAdvance
                      ? "Продажа проведена, аванс зачтён"
                      : "Продажа услуг проведена",
            );
            onSuccess();
            onClose();
          }
        }
      }
    } catch (failure) {
      if (!currentRequest()) return;
      if (alive.current)
        setError(
          failure instanceof Error
            ? failure.message
            : "Не удалось провести оплату",
        );
      if (active && !preservePaymentPlan(failure)) {
        const rejected = { ...active, state: "rejected" as const };
        try {
          if (
            !settlePaymentPlan(
              sessionStorage,
              active,
              rejected,
              currentRequest(),
            )
          )
            return;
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
  const serviceFields = (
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
          packageLines={lines}
          disabled={locked || !canEdit}
          canChangePrice={canChangePrice}
          canChangeDiscount={canChangeDiscount}
          onChange={(patch) => changeLine(line.key, patch)}
          onRemove={() =>
            setLines((current) =>
              current.filter((item) => item.key !== line.key),
            )
          }
        />
      ))}
      {method !== "package" && retailItems.length ? (
        <ul className="flex flex-col gap-2" aria-label="Товары к оплате">
          {retailItems.map((item) => (
            <li key={item.recordID} className="flex justify-between gap-3">
              <span>
                {String(item.name_snapshot ?? "Товар")} ×{" "}
                {String(item.quantity ?? "1")}
              </span>
              <span className="tabular-nums">
                {money(item.final_amount_minor)}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {method !== "package" && canEdit && !hasSale ? (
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
                discountPercent: "0",
                manual: false,
              },
            ])
          }
        >
          Добавить услугу
        </Button>
      ) : null}
    </FieldGroup>
  );
  return (
    <form
      className="flex flex-col gap-5"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      {error ? <ErrorState error={error} /> : null}
      {unknown && !pending ? (
        <p role="status" className="text-sm">
          Результат запроса неизвестен. Повтор сохранит исходные данные оплаты и
          ключ операции.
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
        {method === "package" ? (
          serviceFields
        ) : (
          <details>
            <summary className="cursor-pointer text-sm font-medium">
              Услуги
            </summary>
            <div className="pt-4">{serviceFields}</div>
          </details>
        )}
        {method !== "package" ? (
          <>
            {!hasSale ? (
              <details>
                <summary className="cursor-pointer text-sm font-medium">
                  Продавец
                </summary>
                <FieldGroup className="pt-4">
                  <Field>
                    <FieldLabel htmlFor="visit-payment-seller">
                      Продавец
                    </FieldLabel>
                    <ReferencePicker
                      id="visit-payment-seller"
                      label="Продавец"
                      module="employees"
                      value={sellerId}
                      onChange={setSellerId}
                      disabled={locked}
                      filters={{ "filter.status": "active" }}
                      allowedRecordIds={data.paymentContext.eligibleSellers.map(
                        (seller) => seller.recordID,
                      )}
                    />
                  </Field>
                </FieldGroup>
              </details>
            ) : null}
            {bonusCards.length && (!unknown || bonusCardId) ? (
              <VisitBonusFields
                cards={bonusCards}
                cardId={bonusCardId}
                amount={bonusAmount}
                disabled={locked}
                onCard={(id) => {
                  setBonusCardId(id);
                  setBonusAmount("");
                }}
                onAmount={setBonusAmount}
              />
            ) : null}
            {cashPayment ? (
              <>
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
                <details>
                  <summary className="cursor-pointer text-sm font-medium">
                    Статья оплаты
                  </summary>
                  <FieldGroup className="pt-4">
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
                        filters={{
                          "filter.kind": "income",
                          "filter.active": "true",
                        }}
                      />
                    </Field>
                  </FieldGroup>
                </details>
                <Field>
                  <FieldLabel htmlFor="visit-payment-amount">
                    {useBonus ? "Оплата через кассу, ₽" : "Сумма оплаты, ₽"}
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
            ) : null}
          </>
        ) : !data.state?.counts_as_attended && data.targets.length > 1 ? (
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
        {(
          method === "package"
            ? !data.state?.counts_as_attended &&
              data.targets.some(
                (row) =>
                  row.target.recordID === targetId &&
                  visitTransitionRequiresReason(row.transition),
              )
            : lines.some((line) => line.manual)
        ) ? (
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
      {method !== "package" ? (
        <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
          <dt>Стоимость услуг</dt>
          <dd className="text-right tabular-nums">
            {sourceCovered || hasSale
              ? money(data.paymentContext.quotedVisitMinor ?? data.paymentContext.totalMinor)
              : totalError || money(total.toString())}
          </dd>
          <dt>Аванс клиента</dt>
          <dd className="text-right tabular-nums">
            {money(data.eligibleCredit.toString())}
          </dd>
          <dt>К оплате</dt>
          <dd className="text-right tabular-nums">
            {needsReview ? "Требуется сверка" : money(remainingDue.toString())}
          </dd>
        </dl>
      ) : null}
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
          disabled={pending || storageBlocked || plan?.state === "rejected" ||
            (!unknown && (needsReview || (sourceCovered && payable <= 0n)))}
        >
          {pending
            ? "Выполняем…"
            : unknown
              ? "Повторить сохранённый запрос"
              : method === "package"
                ? data.state?.counts_as_attended
                  ? "Списать все услуги"
                  : "Списать все услуги и завершить визит"
                : useBonus && (!cashPayment || zeroPaymentAmount)
                  ? "Оплатить бонусами"
                  : expectedDue === 0n
                    ? "Зачесть аванс"
                    : zeroPaymentAmount
                      ? "Провести продажу услуг"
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
  packageLines,
  disabled,
  canChangePrice,
  canChangeDiscount,
  onChange,
  onRemove,
}: {
  line: Line;
  index: number;
  branchId: string;
  clientId: string;
  startsLocal: string;
  packageMode: boolean;
  packageLines: readonly PackageVisitLine[];
  disabled: boolean;
  canChangePrice: boolean;
  canChangeDiscount: boolean;
  onChange: (patch: Partial<Line>) => void;
  onRemove: () => void;
}) {
  const { networkId } = useWorkspace();
  const offer = useSWR<RecordPage>(
    !packageMode && line.serviceId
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
    if (
      !packageMode &&
      !disabled &&
      !line.manual &&
      catalog &&
      (!line.visitItemId || !line.price) &&
      !offer.isValidating &&
      !service.isValidating &&
      line.price !== minorToDecimal(catalog)
    )
      onChange({ price: minorToDecimal(catalog) });
  }, [
    catalog,
    packageMode,
    disabled,
    line.manual,
    line.price,
    line.visitItemId,
    offer.isValidating,
    service.isValidating,
    onChange,
  ]);
  const prefix = `visit-pay-${line.key}`;
  let invalidDiscount = false;
  try {
    if (line.discountPercent.trim()) percentToBps(line.discountPercent);
  } catch {
    invalidDiscount = true;
  }
  return (
    <FieldGroup className="rounded-lg border p-4">
      {packageMode ? (
        <PackageServiceFields
          prefix={prefix}
          index={index}
          lineKey={line.key}
          serviceTitle={String(service.data?.name ?? "")}
          clientId={clientId}
          branchId={branchId}
          startsLocal={startsLocal}
          unitId={line.clientProductUnitId ?? ""}
          serviceId={line.serviceId}
          verified={Boolean(line.packageReady)}
          availableQuantity={line.packageAvailableQuantity}
          lines={packageLines}
          disabled={disabled}
          onChange={onChange}
        />
      ) : (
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
      )}
      <FieldGroup className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        <Field>
          <FieldLabel htmlFor={`${prefix}-quantity`}>Количество</FieldLabel>
          <Input
            id={`${prefix}-quantity`}
            value={line.quantity}
            onChange={(event) =>
              onChange({ quantity: event.target.value.replace(",", ".") })
            }
            disabled={disabled || packageMode}
            inputMode="decimal"
          />
        </Field>
        {!packageMode ? (
          <>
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
            <Field
              data-invalid={invalidDiscount || undefined}
              data-disabled={disabled || !canChangeDiscount || undefined}
            >
              <FieldLabel htmlFor={`${prefix}-discount`}>Скидка, %</FieldLabel>
              <Input
                id={`${prefix}-discount`}
                name={`${prefix}-discount`}
                autoComplete="off"
                value={line.discountPercent}
                aria-invalid={invalidDiscount || undefined}
                onChange={(event) =>
                  onChange({ discountPercent: event.target.value })
                }
                disabled={disabled || !canChangeDiscount}
                inputMode="decimal"
              />
            </Field>
          </>
        ) : null}
      </FieldGroup>
      {service.data?.requires_resource ? (
        <Field>
          <FieldLabel htmlFor={`${prefix}-resource`}>Аппарат</FieldLabel>
          <ReferencePicker
            id={`${prefix}-resource`}
            label="Аппарат"
            module="resources"
            value={line.resourceId ?? ""}
            onChange={(resourceId) => onChange({ resourceId })}
            disabled={disabled || packageMode}
            filters={{ "filter.branch_id": branchId, "filter.active": "true" }}
          />
        </Field>
      ) : null}
      {!packageMode ? (
        <Button
          type="button"
          variant="outline"
          disabled={disabled}
          onClick={onRemove}
        >
          Убрать услугу
        </Button>
      ) : null}
      {offer.error || service.error ? (
        <p role="alert" className="text-sm text-destructive">
          {packageMode
            ? "Не удалось проверить услугу"
            : "Не удалось проверить прайс услуги"}
        </p>
      ) : null}
    </FieldGroup>
  );
}
