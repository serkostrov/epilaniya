"use client";

import { useEffect, useRef, useState } from "react";
import useSWR from "swr";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { VisitBonusFields } from "./visit-payment-bonus";
import { availableVisitBonusCards } from "./visit-payment-bonus-model";
import { ErrorState } from "@/components/shared/async-state";
import { CommandSummary } from "@/features/commands/command-summary";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { loadVisitItems } from "@/features/visits/visit-items";
import { api, executeAction } from "@/lib/api";
import { money } from "@/lib/format";
import type { RecordData } from "@/lib/types";
import {
  hasConfirmedSourceCoverage,
  loadVisitPaymentContext,
  visitNeedsPaymentReview,
  type VisitReceipt,
} from "./visit-payment-context";
import {
  matchesPaymentOperation,
  paymentOperationKey,
  paymentPlanKey,
  preservePaymentPlan,
  readPaymentPlan,
  settlePaymentPlan,
  type PaymentContext,
  type VisitPaymentPlan,
} from "./visit-payment-plan";
import {
  currentVisitMatches,
  quickVisitPaymentPlan,
  quickVisitReversalPlan,
  verifyQuickVisitOutcome,
  visitAmountDue,
  visitUnpostedAmount,
  type QuickMethod,
} from "./visit-payment-quick-model";

export function VisitQuickPayment({
  record,
  onSuccess,
  onAdvanced,
  onOperationLock,
  disabled,
}: {
  record: RecordData;
  disabled?: boolean;
  onSuccess: () => void;
  onAdvanced: () => void;
  onOperationLock?: (locked: boolean) => void;
}) {
  const { identity, networkId, branchId, schema, timeZone } = useWorkspace();
  const context: PaymentContext = {
    userId: identity.userId,
    networkId,
    branchId: String(record.branch_id),
    visitId: record.recordID,
    clientId: String(record.client_id ?? ""),
    employeeId: String(record.employee_id ?? ""),
  };
  const scope = JSON.stringify([
    context,
    branchId,
    record.revision,
    schema.actor,
    schema.permissions,
  ]);
  const [plan, setPlan] = useState<VisitPaymentPlan | null>(null);
  const [bonusOpen, setBonusOpen] = useState(false);
  const [bonusCardId, setBonusCardId] = useState("");
  const [bonusAmount, setBonusAmount] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [storageBlocked, setStorageBlocked] = useState(false);
  const [storageReady, setStorageReady] = useState(false);
  const busy = useRef(false),
    alive = useRef(true),
    currentScope = useRef(scope),
    generation = useRef(0);
  if (currentScope.current !== scope) {
    currentScope.current = scope;
    generation.current += 1;
  }
  useEffect(() => {
    alive.current = true;
    setBonusOpen(false);
    setBonusCardId("");
    setBonusAmount("");
    try {
      setPlan(readPaymentPlan(sessionStorage, context));
      setStorageBlocked(false);
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "Не удалось прочитать сохранённую оплату",
      );
      setStorageBlocked(true);
    }
    setStorageReady(true);
    return () => {
      alive.current = false;
    };
  }, [scope]);
  const data = useSWR(
    [
      "visit-payment-context",
      identity.userId,
      networkId,
      branchId,
      record.recordID,
      record.revision,
      JSON.stringify([schema.actor, schema.permissions]),
    ],
    () => loadVisitPaymentContext(record, networkId, identity.userId),
    { keepPreviousData: true },
  );
  const unknown = plan?.state === "unknown",
    locked = pending || Boolean(plan) || storageBlocked || !storageReady;
  useEffect(() => {
    onOperationLock?.(locked);
    return () => onOperationLock?.(false);
  }, [locked, onOperationLock]);
  const currentData =
    data.data?.visitRevision === record.revision &&
    data.data.visitId === context.visitId &&
    data.data.actorId === context.userId &&
    data.data.networkId === context.networkId &&
    data.data.branchId === context.branchId &&
    data.data.clientId === context.clientId &&
    !data.error
      ? data.data
      : undefined;
  const due = currentData ? visitAmountDue(currentData) : 0n;
  const unposted = currentData ? visitUnpostedAmount(currentData) : 0n;
  const needsReview = Boolean(currentData && visitNeedsPaymentReview(currentData));
  const settledAtSource = Boolean(currentData && hasConfirmedSourceCoverage(currentData) &&
    !needsReview && (currentData.hasSale ? due === 0n && unposted === 0n : unposted === 0n));
  const bonusCards =
    currentData && !needsReview && !settledAtSource &&
    schema.permissions.actions.includes(currentData.hasSale ? "WF-09" : "WF-08")
      ? availableVisitBonusCards(
          currentData,
          currentData.hasSale ? due : unposted,
        )
      : [];
  const bonusCard = bonusCards.find((card) => card.cardId === bonusCardId);
  async function submit(method?: QuickMethod, receipt?: VisitReceipt) {
    if (
      (disabled && !unknown) ||
      busy.current ||
      storageBlocked ||
      !storageReady ||
      plan?.state === "rejected"
    )
      return;
    if (plan?.next || (plan && !["WF-08", "WF-09"].includes(plan.code))) {
      onAdvanced();
      return;
    }
    const submittedScope = scope,
      submittedGeneration = generation.current;
    const isCurrent = () =>
      alive.current &&
      currentScope.current === submittedScope &&
      generation.current === submittedGeneration;
    busy.current = true;
    setPending(true);
    setError("");
    let active: VisitPaymentPlan | null = null;
    try {
      if (plan?.state === "unknown") active = plan;
      else {
        const fresh = await api<RecordData>(
          `/v1/records/visits/${context.visitId}?networkId=${context.networkId}`,
        );
        if (!currentVisitMatches(fresh, record, context))
          throw new Error(
            "Клиент, филиал или сотрудник записи изменён. Обновите визит.",
          );
        const [paymentContext, items] = await Promise.all([
          loadVisitPaymentContext(fresh, networkId, identity.userId),
          receipt
            ? Promise.resolve([])
            : loadVisitItems(networkId, fresh.recordID),
        ]);
        if (!isCurrent()) return;
        if (receipt) {
          const original = paymentContext.payments.find(
            (row) =>
              row.movementId === receipt.movementId &&
              row.revision === receipt.revision,
          );
          if (!original) throw new Error("Оплата изменена. Обновите визит.");
          active = quickVisitReversalPlan(
            fresh,
            paymentContext,
            original,
            identity.userId,
            schema.permissions.actions,
          );
        } else {
          if (!method) throw new Error("Выберите способ оплаты");
          active = quickVisitPaymentPlan(
            fresh,
            items,
            paymentContext,
            identity.userId,
            method,
            schema.permissions.actions,
            schema.actor.employeeId,
          );
        }
      }
      const stored = readPaymentPlan(sessionStorage, active.context);
      if (
        stored?.state === "unknown" &&
        !matchesPaymentOperation(stored, active)
      )
        throw new Error(
          "Сохранена другая незавершённая оплата. Откройте исходный визит для повтора.",
        );
      sessionStorage.setItem(
        paymentPlanKey(active.context),
        JSON.stringify(active),
      );
      setPlan(active);
      const outcome = await executeAction(
        active.code,
        active.request,
        paymentOperationKey(active),
        active.context.userId,
      );
      if (!isCurrent()) return;
      await verifyQuickVisitOutcome(active, record, outcome);
      if (
        !isCurrent() ||
        !settlePaymentPlan(sessionStorage, active, null, true)
      )
        return;
      const reversed = active.request.mode === "payment_reversal";
      const paidWithBonus = Boolean(active.request.bonus);
      setPlan(null);
      setBonusOpen(false);
      setBonusCardId("");
      setBonusAmount("");
      toast.success(
        reversed
          ? "Оплата отменена"
          : paidWithBonus
            ? "Бонусы списаны в оплату визита"
            : active.request.payment || active.code === "WF-09"
              ? "Оплата проведена"
              : "Аванс зачтён",
      );
      onSuccess();
      void data.mutate();
    } catch (failure) {
      if (!isCurrent()) return;
      setError(
        failure instanceof Error
          ? failure.message
          : "Не удалось выполнить оплату",
      );
      if (active && !preservePaymentPlan(failure)) {
        try {
          const rejected = { ...active, state: "rejected" as const };
          if (settlePaymentPlan(sessionStorage, active, rejected, true))
            setPlan(rejected);
        } catch {
          setStorageBlocked(true);
        }
      }
    } finally {
      busy.current = false;
      if (isCurrent()) setPending(false);
    }
  }
  function resetRejected() {
    if (plan?.state !== "rejected" || pending) return;
    try {
      const stored = readPaymentPlan(sessionStorage, context);
      if (!stored || !matchesPaymentOperation(stored, plan))
        throw new Error("Сохранённая операция изменена. Обновите визит.");
      sessionStorage.removeItem(paymentPlanKey(context));
      setPlan(null);
      setError("");
      onSuccess();
      void data.mutate();
    } catch (failure) {
      setStorageBlocked(true);
      setError(
        failure instanceof Error
          ? failure.message
          : "Браузер не смог удалить отклонённый запрос",
      );
    }
  }
  const canPay = ["WF-08", "WF-09"].some((code) =>
    schema.permissions.actions.includes(code),
  );
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {error || data.error ? (
        <ErrorState
          error={error || data.error.message}
          onRetry={
            !plan
              ? () => {
                  onSuccess();
                  void data.mutate();
                }
              : undefined
          }
        />
      ) : null}
      {unknown && plan && !pending ? (
        <div className="flex flex-col gap-3">
          <p role="status" className="text-sm">
            Результат запроса неизвестен. Повтор сохранит исходные визит, оплату
            и ключ операции.
          </p>
          <CommandSummary
            code={plan.code}
            request={plan.request}
            schema={
              schema.workflows.find((flow) => flow.code === plan.code)
                ?.inputSchema ?? {}
            }
            timeZone={timeZone}
          />
          <Button
            variant="outline"
            disabled={pending}
            onClick={() => void submit()}
          >
            {pending ? "Выполняем…" : "Повторить сохранённый запрос"}
          </Button>
        </div>
      ) : plan?.state === "rejected" ? (
        <Button variant="outline" disabled={pending} onClick={resetRejected}>
          Перечитать визит после отклонённого запроса
        </Button>
      ) : null}
      {needsReview ? <p role="status" className="text-sm">Уточните подтверждённую оплату услуг</p> : null}
      {settledAtSource ? <p role="status" className="text-sm">Оплата услуг подтверждена</p> : null}
      <div className="flex flex-wrap gap-2" aria-label="Оплата визита">
        {canPay && !needsReview && !settledAtSource && (!currentData || due > 0n) ? (
          <>
            <Button
              variant="outline"
              disabled={disabled || locked || !currentData}
              onClick={() => void submit("card")}
            >
              Карта
            </Button>
            <Button
              variant="outline"
              disabled={disabled || locked || !currentData}
              onClick={() => void submit("cash")}
            >
              Наличные
            </Button>
          </>
        ) : canPay &&
          currentData &&
          !needsReview &&
          !currentData.hasSale &&
          unposted > 0n ? (
          <Button
            variant="outline"
            disabled={disabled || locked}
            onClick={() => void submit("credit")}
          >
            Оплатить авансом
          </Button>
        ) : null}
        {bonusCards.length > 0 ? (
          <Button
            type="button"
            variant="outline"
            disabled={disabled || locked}
            aria-expanded={bonusOpen}
            onClick={() => setBonusOpen((open) => !open)}
          >
            Бонусами
          </Button>
        ) : null}
        {canPay && ((!needsReview && !settledAtSource) || plan?.next) ? (
          <Button
            variant="outline"
            disabled={
              disabled ||
              pending ||
              storageBlocked ||
              Boolean(
                plan && !plan.next && ["WF-08", "WF-09"].includes(plan.code),
              )
            }
            onClick={onAdvanced}
          >
            Все способы оплаты
          </Button>
        ) : null}
      </div>
      {bonusOpen && bonusCards.length > 0 && !plan ? (
        <div className="grid gap-3 rounded-lg border p-3">
          <VisitBonusFields
            cards={bonusCards}
            cardId={bonusCard?.cardId ?? ""}
            amount={bonusAmount}
            disabled={Boolean(disabled || locked)}
            onCard={(id) => {
              setBonusCardId(id);
              setBonusAmount("");
            }}
            onAmount={setBonusAmount}
          />
          <Button
            type="button"
            className="justify-self-end"
            disabled={disabled || locked || !bonusCard || !bonusAmount.trim()}
            onClick={() => void submit({ bonusCardId, bonusAmount })}
          >
            Оплатить бонусами
          </Button>
        </div>
      ) : null}
      {currentData?.bonusPayments?.length ? (
        <ul className="flex flex-col gap-2" aria-label="Оплаты бонусами">
          {currentData.bonusPayments.map((entry) => (
            <li key={entry.entryId} className="text-sm tabular-nums">
              Бонусами · {money(entry.amountMinor)}
              {BigInt(entry.restoredMinor ?? "0") > 0n
                ? ` · Возвращено ${money(entry.restoredMinor)}`
                : ""}
            </li>
          ))}
        </ul>
      ) : null}
      {data.data?.payments.length &&
      schema.permissions.actions.includes("WF-09") ? (
        <div className="flex flex-col gap-2" aria-label="Проведённые оплаты">
          {data.data.payments.map((receipt) => (
            <div
              key={receipt.movementId}
              className="flex flex-wrap items-center justify-between gap-2"
            >
              <span className="text-sm tabular-nums">
                {receipt.accountKind === "cash"
                  ? "Наличные"
                  : receipt.accountKind === "acquiring"
                    ? "Карта"
                    : receipt.accountKind === "bank"
                      ? "Счёт"
                      : "Оплата"}{" "}
                · {money(receipt.amountMinor)}
              </span>
              <Button
                variant="outline"
                size="sm"
                disabled={disabled || locked || !receipt.canReverse}
                title={receipt.unavailableReason}
                onClick={() => void submit(undefined, receipt)}
              >
                Отменить оплату
              </Button>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
