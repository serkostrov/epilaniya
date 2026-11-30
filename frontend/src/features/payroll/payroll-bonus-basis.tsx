"use client";

import { useId, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  prepareIntent,
  readIntent,
  persistIntent,
  retainsUnresolvedIntent,
  settleIntent,
  type Intent,
} from "@/features/commands/intent";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { ApiError, executeAction } from "@/lib/api";
import { usePayrollRead, usePayrollRefresh } from "./use-payroll-read";

const basisLabels = {
  net_service_price: "Цена услуги после скидок",
  paid_money: "Только фактически оплаченные деньги",
};
type Basis = keyof typeof basisLabels;
type Version = {
  branchId: string;
  schemeId: string;
  version: number;
  basis: Basis;
  effectiveFrom: string;
  operationId: string;
};
type Setting = {
  today: string;
  schemeStart: string | null;
  editable: boolean;
  current: Version | null;
  latest: Version | null;
};
const knownBasis = (value: unknown): value is Basis =>
  typeof value === "string" && Object.hasOwn(basisLabels, value);

export function PayrollBonusBasis({
  schemeId,
  branchId,
}: {
  schemeId: string;
  branchId: string;
}) {
  const {
    identity,
    schema,
    networkId,
    branchId: workspaceBranch,
  } = useWorkspace();
  const context = JSON.stringify([
    identity.userId,
    schema.actor.id,
    networkId,
    workspaceBranch,
    branchId,
    schemeId,
  ]);
  return (
    <BonusBasisSetting key={context} {...{ context, schemeId, branchId }} />
  );
}

function BonusBasisSetting({
  context,
  schemeId,
  branchId,
}: {
  context: string;
  schemeId: string;
  branchId: string;
}) {
  const { identity, schema, networkId } = useWorkspace();
  const scope = { userId: identity.userId, networkId, code: "WF-41" };
  const query = new URLSearchParams({ networkId, branchId, schemeId });
  const setting = usePayrollRead<Setting>(
    context,
    `/v1/payroll/bonus-basis?${query}`,
  );
  const refresh = usePayrollRefresh();
  const prefix = useId();
  const active = useRef(false);
  const busy = useRef(false);
  const matches = (intent: Intent) => {
    const values = intent.request.values as Record<string, unknown> | undefined;
    return (
      intent.request.action === "bonus_basis_publish" &&
      values?.branchId === branchId &&
      values.schemeId === schemeId
    );
  };
  const [restored] = useState(() => {
    if (typeof window === "undefined") return { intent: null, error: "" };
    try {
      const intent = readIntent(sessionStorage, scope);
      return {
        intent: intent?.state === "unknown" && matches(intent) ? intent : null,
        error: "",
      };
    } catch (error) {
      return { intent: null, error: (error as Error).message };
    }
  });
  const [intent, setIntent] = useState(restored.intent);
  const savedValues = intent?.request.values as
    Record<string, unknown> | undefined;
  const [basis, setBasis] = useState<Basis | "">(
    knownBasis(savedValues?.bonusCommissionBasis)
      ? savedValues.bonusCommissionBasis
      : "",
  );
  const [date, setDate] = useState(
    typeof savedValues?.effectiveFrom === "string"
      ? savedValues.effectiveFrom
      : "",
  );
  const [error, setError] = useState(restored.error);
  const [pending, setPending] = useState(false);
  const [published, setPublished] = useState(false);
  useLayoutEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);

  async function publish() {
    if (
      !setting.data?.editable ||
      busy.current ||
      (!intent && (!basis || !date))
    )
      return;
    busy.current = true;
    setPending(true);
    setPublished(false);
    setError("");
    let operation: Intent | undefined;
    let received = false;
    try {
      const existing = readIntent(sessionStorage, scope);
      if (existing?.state === "unknown" && !matches(existing)) {
        throw new Error("Завершите сохранение в исходной настройке.");
      }
      const request = intent?.request ?? {
        networkId,
        action: "bonus_basis_publish",
        values: {
          branchId,
          schemeId,
          effectiveFrom: date,
          bonusCommissionBasis: basis,
          expectedVersion: setting.data.latest?.version ?? 0,
        },
      };
      operation = prepareIntent(scope, request, existing);
      persistIntent(sessionStorage, operation);
      setIntent(operation);
      const outcome = await executeAction(
        "WF-41",
        operation.request,
        operation.key,
        schema.actor.id,
      );
      received = true;
      const result = outcome.result as
        { action?: string; networkId?: string; basis?: Version } | undefined;
      const expected = operation.request.values as Record<string, unknown>;
      if (
        result?.action !== "bonus_basis_publish" ||
        result.networkId !== networkId ||
        result.basis?.branchId !== branchId ||
        result.basis.schemeId !== schemeId ||
        result.basis.basis !== expected.bonusCommissionBasis ||
        result.basis.effectiveFrom !== expected.effectiveFrom ||
        result.basis.version !== Number(expected.expectedVersion) + 1 ||
        result.basis.operationId !== outcome.operationId
      ) {
        throw new ApiError(
          502,
          "WORKFLOW_RESULT_INVALID",
          "Сервер не подтвердил сохранённую версию. Повторите исходный запрос.",
        );
      }
      settleIntent(sessionStorage, operation, "clear", active.current);
      if (!active.current) return;
      setIntent(null);
      setDate("");
      setPublished(true);
      await Promise.all([setting.mutate(), refresh()]);
    } catch (failure) {
      if (!active.current) return;
      if (
        operation &&
        !retainsUnresolvedIntent(failure, Boolean(intent), received)
      ) {
        settleIntent(sessionStorage, operation, "rejected", active.current);
        setIntent(null);
        if (failure instanceof ApiError && failure.code === "REVISION_CONFLICT")
          void setting.mutate();
      }
      setError(
        failure instanceof Error
          ? failure.message
          : "Не удалось сохранить настройку",
      );
    } finally {
      busy.current = false;
      if (active.current) setPending(false);
    }
  }

  const current = setting.data?.current;
  const latest = setting.data?.latest;
  return (
    <section
      className="space-y-3 rounded-lg border p-4"
      aria-labelledby={`${prefix}-heading`}
    >
      <h3 id={`${prefix}-heading`} className="font-semibold">
        База зарплаты при оплате бонусами
      </h3>
      {setting.error ? (
        <p role="alert" className="text-sm text-destructive">
          {setting.error.message}
        </p>
      ) : !setting.data ? (
        <p role="status" className="text-sm">
          Загрузка…
        </p>
      ) : (
        <>
          <p className="text-sm">
            {current ? basisLabels[current.basis] : "Не выбрана"}
          </p>
          {latest && latest.version !== current?.version ? (
            <p className="text-sm">
              С {latest.effectiveFrom} · {basisLabels[latest.basis]}
            </p>
          ) : null}
          {setting.data.editable ? (
            <form
              className="flex flex-wrap items-end gap-3"
              onSubmit={(event) => {
                event.preventDefault();
                void publish();
              }}
            >
              <Field className="w-full sm:w-72">
                <FieldLabel htmlFor={`${prefix}-basis`}>
                  База расчёта
                </FieldLabel>
                <Select
                  value={basis}
                  onValueChange={(value) => {
                    if (knownBasis(value)) setBasis(value);
                  }}
                  disabled={pending || !!intent}
                >
                  <SelectTrigger id={`${prefix}-basis`}>
                    <SelectValue placeholder="Выберите базу" />
                  </SelectTrigger>
                  <SelectContent>
                    {Object.entries(basisLabels).map(([value, label]) => (
                      <SelectItem key={value} value={value}>
                        {label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              <Field className="w-40">
                <FieldLabel htmlFor={`${prefix}-date`}>Действует с</FieldLabel>
                <Input
                  id={`${prefix}-date`}
                  type="date"
                  min={
                    intent
                      ? undefined
                      : latest
                        ? setting.data.today
                        : (setting.data.schemeStart ?? setting.data.today)
                  }
                  value={date}
                  onChange={(event) => setDate(event.target.value)}
                  disabled={pending || !!intent}
                />
              </Field>
              <Button
                type="submit"
                disabled={pending || (!intent && (!basis || !date))}
              >
                {pending
                  ? "Сохраняем…"
                  : intent
                    ? "Повторить запрос"
                    : "Сохранить версию"}
              </Button>
            </form>
          ) : null}
        </>
      )}
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {published ? (
        <p role="status" className="text-sm">
          Версия сохранена
        </p>
      ) : null}
    </section>
  );
}
