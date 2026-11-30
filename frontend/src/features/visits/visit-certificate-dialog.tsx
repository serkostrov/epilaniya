"use client";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, ApiError } from "@/lib/api";
import { decimalToMinor, minorToDecimal, money } from "@/lib/format";
import type { ActionOutcome, RecordData } from "@/lib/types";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { unknownOutcome, canonical } from "@/features/commands/intent";
import { validStoredRequest } from "@/features/commands/schema-model";
import { ReferencePicker } from "@/features/records/reference-picker";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { NativeSelect } from "@/components/ui/native-select";
import { Field, FieldLabel, FieldGroup } from "@/components/ui/field";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { Alert, AlertTitle } from "@/components/ui/alert";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetFooter,
} from "@/components/ui/sheet";
import {
  boundedRecords,
  completeSafeOperation,
  freshSpendRequest,
  loadFreshVisit,
  minor,
  operationStorageKey,
  readOperation,
  retrySafeOperation,
  saleDues,
  saveOperation,
  spendRequest,
  validateChoice,
  validateFunding,
  visitSales,
  type CertificateChoice,
  type Funding,
  type FreshVisit,
  type SafeOperation,
  type VisitScope,
} from "./certificate-model";

type BilledData = {
  kind: "billed";
  sale: RecordData;
  items: RecordData[];
  dues: RecordData[];
  funding?: Funding;
  remaining: Record<string, string>;
};
type Data =
  | BilledData
  | (FreshVisit & {
      kind: "fresh";
      dues: RecordData[];
      funding?: undefined;
      remaining: Record<string, string>;
    });
type Props = {
  record: RecordData;
  mode: "spend" | "refund";
  onClose: () => void;
  onSuccess: () => void;
  onRefreshVisit: () => void;
};
export function VisitCertificateDialog(props: Props) {
  const w = useWorkspace();
  return (
    <Session
      key={JSON.stringify([
        w.identity.userId,
        w.networkId,
        w.branchId,
        props.record.recordID,
        props.record.client_id,
        props.record.branch_id,
        props.record.revision,
        w.schema.actor,
        w.schema.permissions,
        props.mode,
      ])}
      {...props}
    />
  );
}
function Session({ record, mode, onClose, onSuccess, onRefreshVisit }: Props) {
  const w = useWorkspace();
  const scope: VisitScope = {
    actorId: w.identity.userId,
    networkId: w.networkId,
    branchId: String(record.branch_id),
    clientId: String(record.client_id),
    visitId: record.recordID,
    visitRevision: record.revision,
  };
  const contextAllowed = Boolean(
    w.schema.actor.id === scope.actorId &&
    w.schema.actor.networkId === scope.networkId &&
    /^[1-9]\d*$/.test(scope.clientId) &&
    Number.isSafeInteger(scope.visitRevision) &&
    scope.visitRevision >= 0 &&
    record.module === "visits" &&
    record.network_id === scope.networkId &&
    (!w.branchId || scope.branchId === w.branchId) &&
    w.branches.some((b) => b.recordID === scope.branchId),
  );
  const [initial] = useState(() => {
    try {
      return { operation: readOperation(sessionStorage, scope), error: "" };
    } catch {
      return {
        operation: null,
        error:
          "Не удалось прочитать сохранённую операцию. Проверьте журнал операций.",
      };
    }
  });
  const [operation, setOperation] = useState<SafeOperation | null>(
    initial.operation,
  );
  const [error, setError] = useState(initial.error);
  const [sales, setSales] = useState<RecordData[] | null>(null),
    [saleId, setSaleId] = useState(
      String(initial.operation?.request.saleId ?? ""),
    );
  const [data, setData] = useState<Data | null>(null),
    [loading, setLoading] = useState(true),
    [pending, setPending] = useState(false);
  const [code, setCode] = useState(""),
    [choice, setChoice] = useState<CertificateChoice | null>(null),
    [amounts, setAmounts] = useState<Record<string, string>>({});
  const [selected, setSelected] = useState<string[]>([]),
    [reason, setReason] = useState(""),
    [cashAccountId, setAccount] = useState(""),
    [categoryId, setCategory] = useState("");
  const [reload, setReload] = useState(0);
  const [confirm, setConfirm] = useState(false);
  // A prepared WF-08 remains WF-08 after a lost successful reply creates its sale.
  const command =
    operation?.command ??
    (mode === "refund" ? "WF-11" : sales?.length === 0 ? "WF-08" : "WF-09");
  const workflow = w.schema.workflows.find((f) => f.code === command);
  const permission = (code: string) =>
    w.schema.permissions.actions.includes(code) &&
    w.schema.workflows.some((f) => f.code === code);
  const canLoad =
    contextAllowed &&
    (operation
      ? permission(operation.command)
      : mode === "refund"
        ? permission("WF-11")
        : permission("WF-08") || permission("WF-09"));
  const allowed = contextAllowed && Boolean(workflow) && permission(command);
  const operationModeMatches =
    !operation || (operation.command === "WF-11") === (mode === "refund");
  const errorRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (error) errorRef.current?.focus();
  }, [error]);
  const alive = useRef(true),
    busy = useRef(false);
  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    if (!canLoad || initial.error) {
      setLoading(false);
      return;
    }
    let active = true;
    setLoading(true);
    setSales(null);
    visitSales(scope)
      .then((rows) => {
        if (!active) return;
        setSales(rows);
        if (saleId && !rows.some((r) => r.recordID === saleId))
          throw new Error("Исходная продажа недоступна в этом визите");
        if (!saleId && rows.length === 1) setSaleId(rows[0].recordID);
      })
      .catch((e) => {
        if (active) setError(e.message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
    // Scope is immutable for this keyed session.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canLoad, reload]);
  async function loadData(sale: RecordData): Promise<BilledData> {
    const { items, dues } = await saleDues(scope, sale);
    if (mode === "spend")
      return { kind: "billed", sale, items, dues, remaining: {} };
    const funding = validateFunding(
      await api<Funding>(
        `/v1/certificates/refund-funding?networkId=${scope.networkId}&saleId=${sale.recordID}`,
      ),
      scope,
      sale,
      dues,
    );
    const refunds = await boundedRecords(
      "refunds",
      scope.networkId,
      { sale_id: sale.recordID, state: "posted" },
      50,
    );
    const returned: Record<string, bigint> = {};
    const quantity = (v: unknown) => {
      const s = String(v);
      if (!/^\d+(?:\.\d{1,4})?$/.test(s))
        throw new Error("Не удалось подтвердить количество возврата");
      const [a, b = ""] = s.split(".");
      return BigInt(a) * 10000n + BigInt(b.padEnd(4, "0"));
    };
    for (const refund of refunds)
      for (const row of await boundedRecords("refund_items", scope.networkId, {
        refund_id: refund.recordID,
      }))
        returned[String(row.sale_item_id)] =
          (returned[String(row.sale_item_id)] ?? 0n) + quantity(row.quantity);
    const remaining: Record<string, string> = {};
    for (const item of items.filter((i) =>
      ["service", "retail"].includes(String(i.kind)),
    )) {
      const n = quantity(item.quantity) - (returned[item.recordID] ?? 0n);
      if (n < 0n) throw new Error("Не удалось подтвердить историю возвратов");
      if (n > 0n)
        remaining[item.recordID] =
          `${n / 10000n}.${String(n % 10000n).padStart(4, "0")}`;
    }
    return { kind: "billed", sale, items, dues, funding, remaining };
  }
  useEffect(() => {
    setData(null);
    setChoice(null);
    setCode("");
    setAmounts({});
    setSelected([]);
    if (!sales || initial.operation?.command === "WF-08") return;
    const sale = sales.find((r) => r.recordID === saleId);
    const fresh = mode === "spend" && sales.length === 0 && permission("WF-08");
    if (!sale && !fresh) return;
    let active = true;
    setLoading(true);
    (fresh
      ? loadFreshVisit(scope).then((value): Data => ({
          ...value,
          kind: "fresh",
          dues: [],
          remaining: {},
        }))
      : loadData(sale!)
    )
      .then((value) => {
        if (active) setData(value);
      })
      .catch((e) => {
        if (active) setError(e.message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saleId, sales, reload]);
  const locked = pending || Boolean(operation) || Boolean(initial.error);
  const spendRows =
    data?.kind === "fresh"
      ? data.lines.map((line) => ({
          recordID: line.recordID,
          label: line.label,
          amountMinor: line.amountMinor,
        }))
      : (data?.dues ?? []).map((due) => ({
          recordID: due.recordID,
          label: String(
            data?.items.find((i) => i.recordID === due.sale_item_id)
              ?.title_snapshot ?? "Услуга",
          ),
          amountMinor: String(due.outstanding_minor),
        }));
  const cash =
    data?.funding?.choices
      .filter((c) => selected.includes(c.saleItemId) && c.kind === "cash")
      .reduce((n, c) => n + minor(c.availableMinor), 0n) ?? 0n;
  async function resolve() {
    if (busy.current || locked || !allowed || !code || !data) return;
    busy.current = true;
    setPending(true);
    setError("");
    try {
      const value = validateChoice(
        await api<CertificateChoice>("/v1/certificates/resolve", {
          method: "POST",
          body: JSON.stringify({
            expectedActorId: scope.actorId,
            networkId: scope.networkId,
            command,
            code,
            clientId: scope.clientId,
            branchId: scope.branchId,
          }),
        }),
      );
      if (alive.current) setChoice(value);
    } catch (e) {
      if (alive.current)
        setError(e instanceof Error ? e.message : "Сертификат недоступен");
    } finally {
      busy.current = false;
      if (alive.current) setPending(false);
    }
  }
  async function submit() {
    if (
      busy.current ||
      !allowed ||
      initial.error ||
      (!operation && !data) ||
      !workflow
    )
      return;
    if (
      operation &&
      operation.command !== "WF-08" &&
      !sales?.some((s) => s.recordID === operation.request.saleId)
    ) {
      setError("Сохранённая продажа недоступна в текущем визите");
      return;
    }
    if (!operationModeMatches) {
      setError("Сначала завершите сохранённую операцию оплаты или возврата");
      return;
    }
    busy.current = true;
    setPending(true);
    setError("");
    let current = operation;
    let receivedReceipt = false;
    try {
      if (!current) {
        if (mode === "spend") {
          if (!choice || !code) throw new Error("Проверьте номер сертификата");
          const coverage = Object.fromEntries(
            Object.entries(amounts).map(([k, v]) => [
              k,
              decimalToMinor(v || "0"),
            ]),
          );
          const built =
            data!.kind === "fresh"
              ? freshSpendRequest(
                  scope,
                  data!.visit,
                  data!.items,
                  choice,
                  coverage,
                )
              : spendRequest(scope, saleId, choice, data!.dues, coverage);
          if (
            !validStoredRequest(workflow.inputSchema, {
              ...built.request,
              certificateIntentId: "a".repeat(32),
            })
          )
            throw new Error("Контракт оплаты сертификатом недоступен");
          current = {
            scope,
            command: data!.kind === "fresh" ? "WF-08" : "WF-09",
            key: crypto.randomUUID(),
            request: built.request,
            phase: "preparation",
          };
          saveOperation(sessionStorage, current);
          setOperation(current);
          try {
            const prepared = await api<{ certificateIntentId: string }>(
              "/v1/certificates/prepare",
              {
                method: "POST",
                body: JSON.stringify({
                  expectedActorId: scope.actorId,
                  networkId: scope.networkId,
                  command: current.command,
                  operationKey: current.key,
                  request: current.request,
                  code,
                  leg: built.leg,
                }),
              },
            );
            if (!/^[A-Za-z0-9_-]{32}$/.test(prepared.certificateIntentId))
              throw new ApiError(
                502,
                "INVALID_RESPONSE",
                "Сервер не подтвердил подготовку сертификата",
              );
            current = {
              ...current,
              request: {
                ...current.request,
                certificateIntentId: prepared.certificateIntentId,
              },
              phase: "execution",
            };
            saveOperation(sessionStorage, current);
            if (alive.current) {
              setOperation(current);
              setCode("");
            }
          } catch (e) {
            if (alive.current) setCode("");
            throw e;
          }
        } else {
          if (
            !reason.trim() ||
            !selected.length ||
            (cash > 0n && (!cashAccountId || !categoryId))
          )
            throw new Error(
              "Укажите позиции, причину и кассу денежной части возврата",
            );
          const freshSale = await api<RecordData>(
            `/v1/records/sales/${saleId}?networkId=${scope.networkId}`,
          );
          const fresh = await loadData(freshSale);
          if (canonical(fresh) !== canonical(data))
            throw new Error(
              "Данные продажи изменились. Обновите их перед возвратом.",
            );
          if (!alive.current) return;
          const items = selected.map((saleItemId) => ({
            saleItemId,
            quantity: data!.remaining[saleItemId],
            refundLegs: data!
              .funding!.choices.filter((c) => c.saleItemId === saleItemId)
              .map((c) => ({
                kind: c.kind,
                allocationId: c.allocationId,
                amountMinor: c.availableMinor,
              })),
          }));
          if (items.some((i) => !i.quantity))
            throw new Error("Позиция недоступна для возврата");
          current = {
            scope,
            command: "WF-11",
            key: crypto.randomUUID(),
            phase: "execution",
            request: {
              networkId: scope.networkId,
              saleId,
              branchId: scope.branchId,
              items,
              reason: reason.trim(),
              ...(cash > 0n ? { cashAccountId, categoryId } : {}),
            },
          };
          saveOperation(sessionStorage, current);
          setOperation(current);
        }
      }
      const result = (await retrySafeOperation(current, {
        isCurrent: () => alive.current,
        save: (next) => {
          current = next;
          saveOperation(sessionStorage, next);
          if (alive.current) setOperation(next);
        },
        recover: (op) =>
          api<{ certificateIntentId: string }>(
            "/v1/certificates/recover-preparation",
            {
              method: "POST",
              body: JSON.stringify({
                expectedActorId: op.scope.actorId,
                networkId: op.scope.networkId,
                command: op.command,
                operationKey: op.key,
                request: op.request,
              }),
            },
          ),
        execute: (op) => {
          if (!validStoredRequest(workflow.inputSchema, op.request))
            throw new Error(
              "Контракт процесса изменился. Проверьте сохранённую операцию в журнале.",
            );
          return api<ActionOutcome>(`/v1/actions/${op.command}`, {
            method: "POST",
            body: JSON.stringify({
              expectedActorId: op.scope.actorId,
              request: op.request,
              operationKey: op.key,
            }),
          });
        },
      })) as ActionOutcome | null;
      if (!result || !alive.current) return;
      if (result.ok !== true)
        throw new ApiError(
          502,
          "INVALID_RESPONSE",
          "Повторите сохранённую операцию",
        );
      receivedReceipt = true;
      if (
        !(await completeSafeOperation(current, result, {
          storage: sessionStorage,
          isCurrent: () => alive.current,
        }))
      )
        return;
      setOperation(null);
      onSuccess();
    } catch (e) {
      if (!alive.current) return;
      setError(
        e instanceof Error ? e.message : "Не удалось выполнить действие",
      );
      // A rejected preparation can be edited; recovery failure is deliberately retained.
      if (
        !operation &&
        current &&
        !receivedReceipt &&
        !unknownOutcome(e) &&
        (!(e instanceof ApiError) ||
          current.phase === "execution" ||
          e.code !== "CERTIFICATE_PRIVATE_UNAVAILABLE")
      ) {
        if (e instanceof ApiError) {
          sessionStorage.removeItem(operationStorageKey(scope));
          setOperation(null);
          setChoice(null);
          setCode("");
        }
      }
    } finally {
      busy.current = false;
      if (alive.current) setPending(false);
    }
  }
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
    >
      <SheetContent
        aria-describedby={undefined}
        className="overflow-y-auto overscroll-contain sm:max-w-xl"
      >
        <SheetHeader>
          <SheetTitle>
            {mode === "spend" ? "Оплата сертификатом" : "Возврат оплаты визита"}
          </SheetTitle>
        </SheetHeader>
        {!contextAllowed || (!loading && !allowed) ? (
          <Alert>
            <AlertTitle>Действие недоступно</AlertTitle>
          </Alert>
        ) : (
          <FieldGroup>
            {error ? (
              <Alert
                variant="destructive"
                role="alert"
                ref={errorRef}
                tabIndex={-1}
              >
                <AlertTitle>{error}</AlertTitle>
              </Alert>
            ) : null}
            {operation && !pending ? (
              <Alert>
                <AlertTitle>
                  Итог операции неизвестен. Повтор сохранит исходные данные и
                  ключ.
                </AlertTitle>
              </Alert>
            ) : null}
            {!operationModeMatches ? (
              <Alert variant="destructive" role="alert">
                <AlertTitle>
                  Сначала завершите сохранённую операцию оплаты или возврата
                </AlertTitle>
              </Alert>
            ) : null}
            {sales?.length && operation?.command !== "WF-08" ? (
              <Field>
                <FieldLabel htmlFor="certificate-sale">Продажа</FieldLabel>
                <NativeSelect
                  id="certificate-sale"
                  value={saleId}
                  disabled={locked}
                  onChange={(e) => {
                    setSaleId(e.target.value);
                    setError("");
                  }}
                >
                  <option value="">Выберите продажу</option>
                  {sales.map((s) => (
                    <option key={s.recordID} value={s.recordID}>
                      {String(s.number ?? s.recordID)}
                    </option>
                  ))}
                </NativeSelect>
              </Field>
            ) : null}
            {loading ? (
              <p role="status">Загрузка оплаты…</p>
            ) : sales?.length === 0 && mode === "refund" ? (
              <Alert>
                <AlertTitle>Нет продажи для возврата</AlertTitle>
              </Alert>
            ) : null}
            {data && mode === "spend" ? (
              <>
                <Field>
                  <FieldLabel htmlFor="certificate-code">
                    Номер сертификата
                  </FieldLabel>
                  <Input
                    id="certificate-code"
                    name="certificateCode"
                    spellCheck={false}
                    type="password"
                    autoComplete="off"
                    value={code}
                    disabled={locked}
                    onChange={(e) => {
                      setCode(e.target.value);
                      setChoice(null);
                    }}
                  />
                </Field>
                <Button
                  variant="outline"
                  disabled={locked || !code}
                  onClick={() => void resolve()}
                >
                  Проверить сертификат
                </Button>
                {choice ? (
                  <p>
                    {choice.label}: остаток {money(choice.remainingMinor)}
                  </p>
                ) : null}
                {spendRows
                  .filter((row) => minor(row.amountMinor) > 0n)
                  .map((row) => (
                    <Field key={row.recordID}>
                      <FieldLabel htmlFor={`due-${row.recordID}`}>
                        {row.label} · к оплате {money(row.amountMinor)}
                      </FieldLabel>
                      <Input
                        id={`due-${row.recordID}`}
                        inputMode="decimal"
                        value={amounts[row.recordID] ?? ""}
                        placeholder={minorToDecimal(row.amountMinor)}
                        disabled={locked || !choice}
                        onChange={(e) =>
                          setAmounts((a) => ({
                            ...a,
                            [row.recordID]: e.target.value,
                          }))
                        }
                      />
                    </Field>
                  ))}
              </>
            ) : null}
            {data && mode === "refund" ? (
              <>
                {data.items
                  .filter((i) => data.remaining[i.recordID])
                  .map((i) => (
                    <Field key={i.recordID} orientation="horizontal">
                      <Checkbox
                        id={`refund-${i.recordID}`}
                        checked={selected.includes(i.recordID)}
                        disabled={locked}
                        onCheckedChange={(checked) =>
                          setSelected((s) =>
                            checked
                              ? [...s, i.recordID]
                              : s.filter((id) => id !== i.recordID),
                          )
                        }
                      />
                      <FieldLabel htmlFor={`refund-${i.recordID}`}>
                        {String(i.title_snapshot ?? "Услуга")} ·{" "}
                        {data.remaining[i.recordID]}
                      </FieldLabel>
                    </Field>
                  ))}
                {data.funding?.choices
                  .filter((c) => selected.includes(c.saleItemId))
                  .map((c) => (
                    <p key={`${c.kind}:${c.allocationId}`}>
                      {c.label}: {money(c.availableMinor)}
                    </p>
                  ))}
                {cash > 0n ? (
                  <>
                    <Field>
                      <FieldLabel>Касса возврата</FieldLabel>
                      <ReferencePicker
                        module="cash_accounts"
                        value={cashAccountId}
                        onChange={setAccount}
                        label="Касса возврата"
                        disabled={locked}
                        filters={{
                          "filter.branch_id": scope.branchId,
                          "filter.active": "true",
                        }}
                      />
                    </Field>
                    <Field>
                      <FieldLabel>Статья возврата</FieldLabel>
                      <ReferencePicker
                        module="finance_categories"
                        value={categoryId}
                        onChange={setCategory}
                        label="Статья возврата"
                        disabled={locked}
                        filters={{
                          "filter.kind": "income",
                          "filter.active": "true",
                        }}
                      />
                    </Field>
                  </>
                ) : null}
                <Field>
                  <FieldLabel htmlFor="certificate-refund-reason">
                    Причина возврата
                  </FieldLabel>
                  <Textarea
                    id="certificate-refund-reason"
                    value={reason}
                    disabled={locked}
                    onChange={(e) => setReason(e.target.value)}
                  />
                </Field>
              </>
            ) : null}
          </FieldGroup>
        )}
        <SheetFooter>
          <Button
            variant="outline"
            disabled={pending || Boolean(operation)}
            onClick={() => {
              setError("");
              setReload((v) => v + 1);
              onRefreshVisit();
            }}
          >
            Обновить данные
          </Button>
          <Button
            disabled={
              !allowed ||
              pending ||
              (!operation && (loading || !data)) ||
              Boolean(initial.error) ||
              (operation
                ? !operationModeMatches ||
                  (operation.command !== "WF-08" &&
                    !sales?.some(
                      (sale) => sale.recordID === operation.request.saleId,
                    ))
                : mode === "spend"
                  ? !choice
                  : !selected.length)
            }
            onClick={() => (operation ? void submit() : setConfirm(true))}
          >
            {pending
              ? "Выполняется…"
              : operation
                ? "Повторить исходную операцию"
                : mode === "spend"
                  ? "Оплатить сертификатом"
                  : "Оформить возврат"}
          </Button>
        </SheetFooter>
      </SheetContent>
      <Dialog open={confirm} onOpenChange={setConfirm}>
        <DialogContent aria-describedby={undefined}>
          <DialogHeader>
            <DialogTitle>
              {mode === "spend"
                ? "Подтвердить оплату сертификатом"
                : "Подтвердить возврат"}
            </DialogTitle>
          </DialogHeader>
          <div className="flex flex-col gap-3">
            {mode === "spend"
              ? spendRows
                  .filter((row) => amounts[row.recordID])
                  .map((row) => (
                    <p key={row.recordID}>
                      {row.label}: {amounts[row.recordID]} ₽
                    </p>
                  ))
              : data?.funding?.choices
                  .filter((c) => selected.includes(c.saleItemId))
                  .map((c) => (
                    <p key={`${c.kind}:${c.allocationId}`}>
                      {c.label}: {money(c.availableMinor)}
                    </p>
                  ))}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirm(false)}>
              Назад
            </Button>
            <Button
              disabled={pending}
              onClick={() => {
                setConfirm(false);
                void submit();
              }}
            >
              {mode === "spend" ? "Оплатить сертификатом" : "Оформить возврат"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Sheet>
  );
}
