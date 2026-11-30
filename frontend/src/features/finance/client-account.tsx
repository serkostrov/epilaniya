"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import useSWR, { useSWRConfig } from "swr";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { Alert, AlertTitle } from "@/components/ui/alert";
import { Separator } from "@/components/ui/separator";
import { ErrorState, LoadingState } from "@/components/shared/async-state";
import { ReferencePicker } from "@/features/records/reference-picker";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import {
  prepareIntent,
  persistIntent,
  settleIntent,
  retainsUnresolvedIntent,
  type Intent,
} from "@/features/commands/intent";
import { api, ApiError, executeAction, recordPath } from "@/lib/api";
import { dateLabel, money, minorToDecimal } from "@/lib/format";
import type { RecordData, RecordPage } from "@/lib/types";
import { defaultIncomeCategory } from "./income-category-default";
import {
  accountMinor,
  availableSaleCredit,
  clientAccountIntentScope,
  clientAccountScope,
  existingCreditRequest,
  loadClientFinanceContext,
  readClientAccountIntent,
  saleOutstanding,
  topUpRequest,
  verifyTopUpMovement,
  verifyAccountCredit,
  type ClientAccountContext,
} from "./client-account-model";

type Props = {
  clientId: string;
  selectedSaleId?: string;
  onClose: () => void;
  onSuccess?: () => void;
};

export function ClientAccountButton({
  clientId,
  onSuccess,
}: {
  clientId: string;
  onSuccess?: () => void;
}) {
  const { schema, branchId } = useWorkspace();
  const [open, setOpen] = useState(false);
  if (!branchId || !schema.permissions.actions.includes("WF-09")) return null;
  return (
    <>
      <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
        Счёт клиента
      </Button>
      {open ? (
        <ClientAccountDialog
          clientId={clientId}
          onClose={() => setOpen(false)}
          onSuccess={onSuccess}
        />
      ) : null}
    </>
  );
}

export function ClientAccountDialog(props: Props) {
  const { identity, networkId, branchId, schema } = useWorkspace();
  const context = {
    userId: identity.userId,
    actorId: schema.actor.id,
    networkId,
    branchId,
    clientId: props.clientId,
  };
  const scope = JSON.stringify([
    clientAccountScope(context),
    schema.actor,
    schema.permissions,
    props.selectedSaleId,
  ]);
  return (
    <ScopedClientAccount
      key={scope}
      {...props}
      context={context}
      scope={scope}
    />
  );
}

function ScopedClientAccount({
  clientId,
  selectedSaleId,
  onClose,
  onSuccess,
  context,
  scope,
}: Props & { context: ClientAccountContext; scope: string }) {
  const { schema, timeZone } = useWorkspace();
  const { mutate } = useSWRConfig();
  const canPay =
    schema.permissions.actions.includes("WF-09") && Boolean(context.branchId);
  const finance = useSWR(
    canPay ? ["client-account-finance", scope] : null,
    () => loadClientFinanceContext(context),
    { keepPreviousData: false },
  );
  const accountsPath = recordPath("cash_accounts", context.networkId, {
    "filter.branch_id": context.branchId,
    "filter.active": "true",
    limit: 500,
  });
  const categoriesPath = recordPath("finance_categories", context.networkId, {
    "filter.kind": "income",
    "filter.active": "true",
    limit: 500,
  });
  const accounts = useSWR<RecordPage>(
    canPay ? ["client-account-accounts", scope] : null,
    () => api(accountsPath),
    { keepPreviousData: false },
  );
  const categories = useSWR<RecordPage>(
    canPay ? ["client-account-categories", scope] : null,
    () => api(categoriesPath),
    { keepPreviousData: false },
  );
  const [mode, setMode] = useState(selectedSaleId ? "credit" : "topup");
  const [saleId, setSaleId] = useState(selectedSaleId ?? "");
  const [amount, setAmount] = useState("");
  const [creditAmount, setCreditAmount] = useState<string | null>(null);
  const [accountId, setAccountId] = useState("");
  const [categoryId, setCategoryId] = useState("");
  const [intent, setIntent] = useState<Intent | null>(null);
  const [storageReady, setStorageReady] = useState(false);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const busy = useRef(false),
    alive = useRef(false);
  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    try {
      const restored = readClientAccountIntent(sessionStorage, context);
      setIntent(restored);
      if (restored?.state === "unknown") {
        const credit = restored.request.mode === "existing_credit";
        setMode(credit ? "credit" : "topup");
        if (credit) {
          setSaleId(String(restored.request.saleId));
          setCreditAmount(minorToDecimal(restored.request.amountMinor));
        } else {
          setAmount(minorToDecimal(restored.request.amountMinor));
          setAccountId(String(restored.request.cashAccountId));
          setCategoryId(String(restored.request.categoryId));
        }
      }
      setStorageReady(true);
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Не удалось прочитать сохранённую операцию",
      );
    }
  }, [
    context.userId,
    context.actorId,
    context.networkId,
    context.clientId,
    context.branchId,
  ]);
  const unknown = intent?.state === "unknown";
  const locked = pending || unknown || !storageReady;
  const data = finance.data;
  const selected = data?.sales.find((row) => row.recordID === saleId);
  const maximum = data && selected ? availableSaleCredit(data, saleId) : 0n;
  const chosenAccount =
    accountId ||
    (accounts.data?.records.length === 1
      ? accounts.data.records[0].recordID
      : "");
  const chosenCategory =
    categoryId ||
    defaultIncomeCategory(
      categories.data?.records ?? [],
      context.networkId,
      "account_top_up",
    );

  async function submit() {
    if (busy.current || !storageReady || !canPay || (!unknown && !data)) return;
    busy.current = true;
    setPending(true);
    setError("");
    let submitted: Intent | null = null,
      received = false;
    const wasUnknown = unknown === true;
    try {
      const stored = readClientAccountIntent(sessionStorage, context);
      const request =
        stored?.state === "unknown"
          ? stored.request
          : mode === "credit"
            ? existingCreditRequest(
                context,
                data!,
                saleId,
                creditAmount ?? minorToDecimal(maximum.toString()),
              )
            : topUpRequest(context, chosenAccount, chosenCategory, amount);
      if (!stored || stored.state !== "unknown") {
        if (mode === "topup") {
          const account = accounts.data?.records.find(
            (row) => row.recordID === chosenAccount,
          );
          const category = categories.data?.records.find(
            (row) => row.recordID === chosenCategory,
          );
          if (
            accounts.error ||
            categories.error ||
            !account ||
            account.module !== "cash_accounts" ||
            account.network_id !== context.networkId ||
            account.branch_id !== context.branchId ||
            account.active !== true ||
            !category ||
            category.module !== "finance_categories" ||
            category.network_id !== context.networkId ||
            category.active !== true ||
            category.kind !== "income"
          )
            throw new Error("Выберите доступные кассу и статью поступления");
        }
      }
      submitted =
        stored?.state === "unknown"
          ? stored
          : prepareIntent(clientAccountIntentScope(context), request, stored);
      persistIntent(sessionStorage, submitted);
      setIntent(submitted);
      const outcome = await executeAction(
        "WF-09",
        submitted.request,
        submitted.key,
        context.actorId,
      );
      if (outcome.ok !== true)
        throw new ApiError(
          502,
          "INVALID_RESPONSE",
          "Итог операции неизвестен. Повторите исходный запрос.",
        );
      received = true;
      if (!alive.current) return;
      if (submitted.request.mode === "existing_credit") {
        const allocations = outcome.result?.allocations as
          RecordData[] | undefined;
        const sale = outcome.result?.sale as RecordData | undefined;
        if (
          !allocations?.length ||
          outcome.result?.movement !== undefined ||
          outcome.result?.allocatedMinor !== submitted.request.amountMinor ||
          !sale ||
          sale.recordID !== submitted.request.saleId ||
          sale.client_id !== clientId ||
          sale.network_id !== context.networkId ||
          sale.branch_id !== context.branchId ||
          allocations.some(
            (row) =>
              row.module !== "payment_allocations" ||
              row.network_id !== context.networkId ||
              row.operation_id !== outcome.operationId,
          ) ||
          allocations.reduce(
            (sum, row) => sum + accountMinor(row.amount_minor),
            0n,
          ) !== accountMinor(submitted.request.amountMinor)
        )
          throw new ApiError(
            502,
            "INVALID_RESPONSE",
            "Не удалось подтвердить зачёт аванса. Повторите исходный запрос.",
          );
        await verifyAccountCredit(
          context,
          submitted.request,
          allocations,
          outcome.operationId,
        );
        const fresh = await api<RecordData>(
          `/v1/records/sales/${sale.recordID}?networkId=${context.networkId}`,
        );
        if (
          fresh.network_id !== context.networkId ||
          fresh.client_id !== clientId ||
          fresh.branch_id !== context.branchId ||
          fresh.recordID !== sale.recordID ||
          fresh.revision < sale.revision
        )
          throw new ApiError(
            502,
            "INVALID_RESPONSE",
            "Не удалось подтвердить исходную продажу",
          );
      } else {
        if (
          !Array.isArray(outcome.result?.allocations) ||
          outcome.result.allocations.length !== 0 ||
          outcome.result.unallocatedMinor !== submitted.request.amountMinor
        )
          throw new ApiError(
            502,
            "INVALID_RESPONSE",
            "Не удалось подтвердить пополнение счёта клиента",
          );
        await verifyTopUpMovement(
          context,
          submitted.request,
          outcome.result?.movement as RecordData | undefined,
          outcome.operationId,
        );
      }
      const fresh = await loadClientFinanceContext(context);
      if (
        !alive.current ||
        !settleIntent(sessionStorage, submitted, "clear", true)
      )
        return;
      setIntent(null);
      setAmount("");
      setCreditAmount(null);
      await finance.mutate(fresh, { revalidate: false });
      void mutate(
        (key) =>
          Array.isArray(key) &&
          [
            "visit-summary-metrics",
            "client-workspace-metrics",
            "client-packages",
            "client-account-finance",
            "visit-payment",
            "visit-payment-context",
            "visit-workspace-record",
          ].includes(String(key[0])),
      );
      if (!alive.current) return;
      toast.success(
        submitted.request.mode === "existing_credit"
          ? "Аванс зачтён в оплату продажи"
          : "Счёт клиента пополнен",
      );
      onSuccess?.();
    } catch (cause) {
      if (!alive.current) return;
      setError(
        cause instanceof Error ? cause.message : "Не удалось провести операцию",
      );
      if (submitted && !retainsUnresolvedIntent(cause, wasUnknown, received)) {
        try {
          if (settleIntent(sessionStorage, submitted, "rejected", true))
            setIntent({ ...submitted, state: "rejected" });
        } catch (storageError) {
          setStorageReady(false);
          setError(
            storageError instanceof Error
              ? storageError.message
              : "Не удалось сохранить результат операции",
          );
        }
      }
    } finally {
      busy.current = false;
      if (alive.current) setPending(false);
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
    >
      <DialogContent
        aria-describedby={undefined}
        className="max-h-[90dvh] overflow-y-auto sm:max-w-xl"
      >
        <DialogHeader>
          <DialogTitle>Счёт клиента</DialogTitle>
        </DialogHeader>
        {!canPay ? (
          <ErrorState error="Нет доступа к счёту клиента в выбранном филиале" />
        ) : (
          <>
            {finance.error ? (
              <ErrorState
                error={finance.error.message}
                onRetry={() => void finance.mutate()}
              />
            ) : !data ? (
              <LoadingState />
            ) : (
              <>
                <dl className="grid grid-cols-2 gap-4">
                  <div>
                    <dt className="text-sm text-muted-foreground">
                      Доступный аванс
                    </dt>
                    <dd className="tabular-nums">
                      {money(data.eligibleCreditMinor)}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-sm text-muted-foreground">
                      Долг в филиале
                    </dt>
                    <dd className="tabular-nums">
                      {money(data.outstandingMinor)}
                    </dd>
                  </div>
                </dl>
                <Separator />
                <Tabs
                  value={mode}
                  onValueChange={(next) => {
                    if (!locked) setMode(next);
                  }}
                >
                  <TabsList>
                    <TabsTrigger value="topup" disabled={locked}>
                      Пополнить счёт
                    </TabsTrigger>
                    <TabsTrigger value="credit" disabled={locked}>
                      Оплатить авансом
                    </TabsTrigger>
                  </TabsList>
                  <TabsContent value="topup">
                    <FieldGroup>
                      <Field>
                        <FieldLabel htmlFor="client-account-cash">
                          Касса или счёт
                        </FieldLabel>
                        <ReferencePicker
                          id="client-account-cash"
                          label="Касса или счёт"
                          module="cash_accounts"
                          value={chosenAccount}
                          onChange={setAccountId}
                          disabled={locked}
                          filters={{
                            "filter.branch_id": context.branchId,
                            "filter.active": "true",
                          }}
                        />
                      </Field>
                      <Field>
                        <FieldLabel htmlFor="client-account-category">
                          Статья поступления
                        </FieldLabel>
                        <ReferencePicker
                          id="client-account-category"
                          label="Статья поступления"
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
                      <Field>
                        <FieldLabel htmlFor="client-account-topup">
                          Сумма пополнения
                        </FieldLabel>
                        <Input
                          id="client-account-topup"
                          inputMode="decimal"
                          value={amount}
                          onChange={(event) => setAmount(event.target.value)}
                          disabled={locked}
                        />
                      </Field>
                    </FieldGroup>
                  </TabsContent>
                  <TabsContent value="credit">
                    <FieldGroup>
                      <Field>
                        <FieldLabel htmlFor="client-account-sale">
                          Исходная продажа
                        </FieldLabel>
                        <Select
                          value={saleId}
                          onValueChange={(value) => {
                            setSaleId(value);
                            setCreditAmount(null);
                          }}
                          disabled={locked}
                        >
                          <SelectTrigger
                            id="client-account-sale"
                            className="w-full"
                          >
                            <SelectValue placeholder="Выберите продажу" />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectGroup>
                              {data.sales.map((sale) => (
                                <SelectItem
                                  key={sale.recordID}
                                  value={sale.recordID}
                                >
                                  Продажа №{" "}
                                  {sale.number
                                    ? String(sale.number)
                                    : sale.recordID}{" "}
                                  · {dateLabel(sale.sold_at, timeZone)} · долг{" "}
                                  {money(
                                    saleOutstanding(
                                      data,
                                      sale.recordID,
                                    ).toString(),
                                  )}
                                </SelectItem>
                              ))}
                            </SelectGroup>
                          </SelectContent>
                        </Select>
                      </Field>
                      {selectedSaleId && !selected ? (
                        <Alert>
                          <AlertTitle>
                            Исходная продажа недоступна в выбранном филиале
                          </AlertTitle>
                        </Alert>
                      ) : null}
                      <Field>
                        <FieldLabel htmlFor="client-account-credit">
                          Сумма зачёта (до {money(maximum.toString())})
                        </FieldLabel>
                        <Input
                          id="client-account-credit"
                          inputMode="decimal"
                          value={
                            creditAmount ?? minorToDecimal(maximum.toString())
                          }
                          onChange={(event) =>
                            setCreditAmount(event.target.value)
                          }
                          disabled={locked || !selected}
                        />
                      </Field>
                    </FieldGroup>
                  </TabsContent>
                </Tabs>
              </>
            )}
            {unknown && !pending ? (
              <Alert>
                <AlertTitle>
                  Итог предыдущей операции неизвестен. Повтор:{" "}
                  {money(intent?.request.amountMinor)}
                  {intent?.request.saleId
                    ? ` · продажа № ${String(intent.request.saleId)}`
                    : " · пополнение счёта"}
                  .
                </AlertTitle>
              </Alert>
            ) : null}
            {error ? <ErrorState error={error} /> : null}
            <DialogFooter>
              <Button variant="outline" onClick={onClose} disabled={pending}>
                Закрыть
              </Button>
              <Button
                onClick={() => void submit()}
                disabled={
                  pending ||
                  !storageReady ||
                  (!unknown &&
                    (Boolean(finance.error) ||
                      !data ||
                      (mode === "credit" && (!selected || maximum <= 0n))))
                }
              >
                {pending
                  ? "Проверка…"
                  : unknown
                    ? "Повторить исходную операцию"
                    : mode === "credit"
                      ? "Зачесть аванс"
                      : "Пополнить счёт"}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
