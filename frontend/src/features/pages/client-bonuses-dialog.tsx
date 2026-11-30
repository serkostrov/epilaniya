"use client";

import { useId, useLayoutEffect, useRef, useState } from "react";
import useSWR, { useSWRConfig } from "swr";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { executeAction } from "@/lib/api";
import { dateLabel, minorToDecimal, recordLabel } from "@/lib/format";
import {
  persistIntent,
  prepareIntent,
  retainsUnresolvedIntent,
  settleIntent,
  type Intent,
} from "@/features/commands/intent";
import { ErrorState, LoadingState } from "@/components/shared/async-state";
import { Alert, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  NativeSelect,
  NativeSelectOption,
} from "@/components/ui/native-select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import {
  activeBonusBalance,
  bonusExportQuery,
  bonusIntentScope,
  confirmBonusAdjustment,
  confirmBonusIssuance,
  defaultBonusExportPeriod,
  loadClientBonuses,
  makeBonusAdjustment,
  makeBonusIssuance,
  readBonusIntent,
  type BonusCard,
  type BonusContext,
  type BonusDirection,
  type BonusEntry,
} from "./client-bonuses-model";

type BonusOperation = BonusDirection | "issue";

const submitLabels: Record<BonusOperation, string> = {
  credit: "Начислить бонусы",
  debit: "Списать бонусы",
  issue: "Выпустить карту",
};

function points(minor: string | null) {
  return minorToDecimal(minor).replace(".", ",").replace(/,00$/, "");
}

function cardLabel(card: BonusCard) {
  return [card.name, card.number].filter(Boolean).join(" · ");
}

const kindLabels: Record<BonusEntry["kind"], string> = {
  credit: "Начисление",
  debit: "Списание",
  expiry: "Сгорание",
  reversal: "Отмена операции",
  opening: "Начальный баланс",
};

const sourceLabels: Record<string, string> = {
  accrual: "Начисление по акции",
  redemption: "Оплата бонусами",
  manual_credit: "Ручное начисление",
  manual_debit: "Ручное списание",
  cutover_reconciliation: "Сверка при переносе",
};

function operationLabel(entry: BonusEntry) {
  if (entry.sourceSystem === "yclients")
    return sourceLabels[entry.sourceType ?? ""] ?? kindLabels[entry.kind];
  if (entry.sourceType === "manual_credit") return "Ручное начисление";
  if (entry.sourceType === "manual_debit") return "Ручное списание";
  return kindLabels[entry.kind];
}

function restoreIntent(context: BonusContext) {
  try {
    return { intent: readBonusIntent(sessionStorage, context), error: "" };
  } catch (failure) {
    return { intent: null, error: errorMessage(failure) };
  }
}

function errorMessage(failure: unknown) {
  return failure instanceof Error
    ? failure.message
    : "Не удалось сохранить операцию.";
}

function BonusExport({
  networkId,
  cardId,
}: {
  networkId: string;
  cardId: string;
}) {
  const input = useId();
  const [period, setPeriod] = useState(defaultBonusExportPeriod);
  const [exportError, setExportError] = useState("");
  const [downloading, setDownloading] = useState(false);
  const active = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => active.current?.abort(), []);

  async function download() {
    if (active.current) return;
    const query = bonusExportQuery(
      networkId,
      cardId,
      period.from,
      period.through,
    );
    if (!query) {
      setExportError("Укажите корректный период выгрузки.");
      return;
    }
    const controller = new AbortController();
    active.current = controller;
    setExportError("");
    setDownloading(true);
    const unavailable = "Не удалось выгрузить операции. Повторите запрос.";
    try {
      const response = await fetch(
        `/api/domain/v1/client-bonuses/export?${query}`,
        {
          credentials: "same-origin",
          cache: "no-store",
          headers: { Accept: "text/csv, application/json" },
          signal: controller.signal,
        },
      );
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        if (!controller.signal.aborted)
          setExportError(
            typeof body?.error?.message === "string"
              ? body.error.message
              : unavailable,
          );
        return;
      }
      if (response.headers.get("Content-Type") !== "text/csv; charset=utf-8")
        throw new Error(unavailable);
      const blob = await response.blob();
      if (controller.signal.aborted) return;
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `bonus-ledger-${cardId}-${period.from}-${period.through}.csv`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      if (!controller.signal.aborted) setExportError(unavailable);
    } finally {
      active.current = null;
      if (!controller.signal.aborted) setDownloading(false);
    }
  }

  return (
    <details>
      <summary className="w-fit cursor-pointer text-sm font-medium">
        Выгрузить CSV
      </summary>
      <form
        className="mt-2 grid gap-2 rounded-lg border p-3"
        onSubmit={(event) => {
          event.preventDefault();
          void download();
        }}
      >
        <div className="grid items-end gap-2 sm:grid-cols-[1fr_1fr_auto]">
          <Field>
            <FieldLabel htmlFor={`${input}-from`}>Дата начала (UTC)</FieldLabel>
            <Input
              id={`${input}-from`}
              type="date"
              required
              max={period.through || undefined}
              value={period.from}
              disabled={downloading}
              onChange={(event) =>
                setPeriod({ ...period, from: event.target.value })
              }
            />
          </Field>
          <Field>
            <FieldLabel htmlFor={`${input}-through`}>
              Дата окончания (UTC)
            </FieldLabel>
            <Input
              id={`${input}-through`}
              type="date"
              required
              min={period.from || undefined}
              value={period.through}
              disabled={downloading}
              onChange={(event) =>
                setPeriod({ ...period, through: event.target.value })
              }
            />
          </Field>
          <Button type="submit" variant="outline" disabled={downloading}>
            {downloading ? "Выгружаем…" : "Скачать"}
          </Button>
        </div>
        {exportError ? (
          <Alert variant="destructive">
            <AlertTitle>{exportError}</AlertTitle>
          </Alert>
        ) : null}
      </form>
    </details>
  );
}

export function ClientBonusesDialog({
  clientId,
  clientName,
  onClose,
}: {
  clientId: string;
  clientName: string;
  onClose: () => void;
}) {
  const workspace = useWorkspace();
  const {
    identity,
    networkId,
    branchId: workspaceBranch,
    schema,
    timeZone,
  } = workspace;
  const context: BonusContext = {
    userId: identity.userId,
    actorId: schema.actor.id,
    networkId,
    clientId,
  };
  const scope = JSON.stringify([context, workspaceBranch, schema.permissions]);
  const input = useId();
  const [restored] = useState(() => restoreIntent(context));
  const [intent, setIntent] = useState<Intent | null>(restored.intent);
  const unresolved = intent?.state === "unknown" ? intent : null;
  const [chosenCard, setChosenCard] = useState(() =>
    String(unresolved?.request.cardId ?? ""),
  );
  const [chosenBranch, setChosenBranch] = useState(() =>
    String(unresolved?.request.branchId ?? workspaceBranch),
  );
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const [operationChoice, setOperationChoice] = useState<BonusOperation | null>(
    null,
  );
  const [cardTypeId, setCardTypeId] = useState(() =>
    String(unresolved?.request.cardTypeId ?? ""),
  );
  const [amount, setAmount] = useState(() =>
    unresolved ? points(String(unresolved.request.amountMinor)) : "",
  );
  const [reason, setReason] = useState(() =>
    String(unresolved?.request.reason ?? ""),
  );
  const [error, setError] = useState(restored.error);
  const [storageError, setStorageError] = useState(Boolean(restored.error));
  const [success, setSuccess] = useState("");
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const alive = useRef(false);
  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const cursor = cursors.at(-1) ?? null;
  const { mutate: refreshCache } = useSWRConfig();
  const snapshot = useSWR(
    ["client-bonuses", scope, chosenCard, cursor],
    async () => ({
      scope,
      chosenCard,
      cursor,
      value: await loadClientBonuses(context, chosenCard, cursor),
    }),
    { keepPreviousData: true, shouldRetryOnError: false },
  );
  const data = snapshot.data?.scope === scope ? snapshot.data.value : undefined;
  const cards = data?.cards ?? [];
  const cardId = chosenCard || data?.history.cardId || "";
  const card = cards.find((item) => item.id === cardId);
  const activeCard = card?.status === "active";
  const current =
    snapshot.data?.scope === scope &&
    snapshot.data.chosenCard === chosenCard &&
    snapshot.data.cursor === cursor;
  const allowedBranches = workspace.branches.filter(
    (branch) =>
      data?.editableBranchIds.includes(branch.recordID) &&
      (!workspaceBranch || branch.recordID === workspaceBranch),
  );
  const types = data?.issuableCardTypes ?? [];
  const issueBranches = allowedBranches.filter((branch) =>
    types.some((type) => type.branchIds.includes(branch.recordID)),
  );
  const mayIssue = issueBranches.length > 0;
  const operationMode = unresolved
    ? unresolved.request.mode === "bonus_issue"
      ? "issue"
      : unresolved.request.direction === "debit"
        ? "debit"
        : "credit"
    : operationChoice === "issue" && mayIssue
      ? "issue"
      : activeCard
        ? operationChoice === "debit"
          ? "debit"
          : "credit"
        : "issue";
  const issuing = operationMode === "issue";
  const operationBranches =
    issuing && !unresolved ? issueBranches : allowedBranches;
  const branch = operationBranches.some(
    (item) => item.recordID === chosenBranch,
  )
    ? chosenBranch
    : !chosenBranch && operationBranches.length === 1
      ? operationBranches[0].recordID
      : "";
  const branchAllowed = operationBranches.some(
    (item) => item.recordID === branch,
  );
  const branchTypes = types.filter((type) => type.branchIds.includes(branch));
  const cardType = branchTypes.find((type) => type.id === cardTypeId);
  const storedTypeName = cards.find(
    (item) => item.sourceCardTypeId === cardTypeId,
  )?.name;
  const mayOperate =
    schema.permissions.actions.includes("WF-01") &&
    schema.permissions.operations?.includes("adjust_client_bonuses") &&
    allowedBranches.length > 0 &&
    !snapshot.error;
  const canRetry = Boolean(
    unresolved &&
    (issuing || card?.id === unresolved.request.cardId) &&
    branchAllowed &&
    branch === unresolved.request.branchId,
  );
  const blocked = pending || storageError || Boolean(unresolved);
  const ready = current && !snapshot.isValidating;
  const showForm =
    mayOperate && (canRetry || (!unresolved && (activeCard || mayIssue)));
  const operationReady =
    branchAllowed && (issuing ? Boolean(cardType) : activeCard);

  function selectCard(id: string) {
    setChosenCard(id);
    setCursors([null]);
    setOperationChoice(null);
    setCardTypeId("");
    setAmount("");
    setReason("");
    setError("");
    setSuccess("");
  }

  async function submit() {
    if (busy.current || !mayOperate || !ready || storageError) return;
    if (unresolved ? !canRetry : !operationReady) return;
    busy.current = true;
    setPending(true);
    setError("");
    setSuccess("");
    let operation: Intent | null = null;
    let wasUnknown = false;
    let received = false;
    try {
      const stored = readBonusIntent(sessionStorage, context);
      wasUnknown = stored?.state === "unknown";
      if (wasUnknown && (!unresolved || stored?.key !== unresolved.key))
        throw new Error(
          "В карточке есть незавершённая операция. Откройте бонусы заново.",
        );
      let request = unresolved?.request;
      if (!request && issuing && cardType)
        request = makeBonusIssuance(context, cardType, branch, reason);
      if (!request && !issuing && card)
        request = makeBonusAdjustment(
          context,
          card,
          branch,
          operationMode,
          amount,
          reason,
        );
      if (!request) return;
      const prepared = prepareIntent(
        bonusIntentScope(context),
        request,
        stored,
      );
      persistIntent(sessionStorage, prepared);
      operation = prepared;
      setIntent(operation);
      const outcome = await executeAction(
        "WF-01",
        operation.request,
        operation.key,
        context.actorId,
      );
      received = true;
      const issued =
        operation.request.mode === "bonus_issue"
          ? confirmBonusIssuance(outcome, operation.request, context)
          : null;
      const entry = issued
        ? null
        : confirmBonusAdjustment(outcome, operation.request, context);
      if (!alive.current) return;
      if (!settleIntent(sessionStorage, operation, "clear", true))
        throw new Error(
          "Не удалось завершить сохранённую операцию. Откройте бонусы заново.",
        );
      setIntent(null);
      if (issued) {
        setChosenCard(issued.id);
        setOperationChoice(null);
        setCardTypeId("");
      }
      setAmount("");
      setReason("");
      setCursors([null]);
      setSuccess(
        issued
          ? "Бонусная карта выпущена."
          : entry?.kind === "credit"
            ? "Бонусы начислены."
            : "Бонусы списаны.",
      );
      await refreshCache(
        (key) =>
          Array.isArray(key) && key[0] === "client-bonuses" && key[1] === scope,
      );
    } catch (failure) {
      if (!alive.current) return;
      setError(errorMessage(failure));
      if (
        operation &&
        !retainsUnresolvedIntent(failure, wasUnknown, received)
      ) {
        try {
          if (settleIntent(sessionStorage, operation, "rejected", true))
            setIntent({ ...operation, state: "rejected" });
        } catch (storageFailure) {
          setStorageError(true);
          setError(errorMessage(storageFailure));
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
        className="sm:max-w-3xl"
        aria-describedby={undefined}
        showCloseButton={!pending}
      >
        <DialogHeader className="pr-8">
          <DialogTitle>Бонусы клиента</DialogTitle>
          <p className="break-words text-sm text-muted-foreground">
            {clientName}
          </p>
        </DialogHeader>
        {snapshot.error ? (
          <ErrorState
            error={snapshot.error.message}
            onRetry={() => void snapshot.mutate()}
          />
        ) : null}
        {!data && !snapshot.error ? (
          <LoadingState label="Загружаем бонусы…" />
        ) : null}
        {data && !snapshot.error ? (
          <>
            {!cards.length ? (
              <p role="status">Бонусных карт нет.</p>
            ) : (
              <>
                <dl className="grid grid-cols-2 gap-3 rounded-lg border p-3">
                  <div>
                    <dt className="text-sm text-muted-foreground">
                      Баланс активных карт
                    </dt>
                    <dd className="text-lg font-semibold tabular-nums">
                      {cards.some((item) => item.status === "active")
                        ? points(activeBonusBalance(cards))
                        : "—"}
                    </dd>
                  </div>
                  {card ? (
                    <div>
                      <dt className="text-sm text-muted-foreground">
                        Баланс выбранной карты
                      </dt>
                      <dd className="text-lg font-semibold tabular-nums">
                        {card.balanceMinor === null
                          ? "На сверке"
                          : points(card.balanceMinor)}
                      </dd>
                    </div>
                  ) : null}
                </dl>
                <Field>
                  <FieldLabel htmlFor={`${input}-card`}>
                    Бонусная карта
                  </FieldLabel>
                  <NativeSelect
                    id={`${input}-card`}
                    className="w-full"
                    value={cardId}
                    disabled={pending || Boolean(unresolved)}
                    onChange={(event) => selectCard(event.target.value)}
                  >
                    {cards.map((item) => (
                      <NativeSelectOption key={item.id} value={item.id}>
                        {cardLabel(item)}
                        {item.status === "reconciliation_required"
                          ? " (на сверке)"
                          : item.status === "inactive"
                            ? " (неактивна)"
                            : ` · ${points(item.balanceMinor)}`}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </Field>
                {card?.status === "reconciliation_required" ? (
                  <Alert>
                    <AlertTitle>Баланс карты требует сверки.</AlertTitle>
                  </Alert>
                ) : null}
              </>
            )}
            {showForm ? (
              <form
                className="grid gap-3 rounded-lg border p-3"
                onSubmit={(event) => {
                  event.preventDefault();
                  void submit();
                }}
              >
                <div className="grid gap-3 sm:grid-cols-3">
                  <Field>
                    <FieldLabel htmlFor={`${input}-branch`}>Филиал</FieldLabel>
                    <NativeSelect
                      id={`${input}-branch`}
                      className="w-full"
                      required
                      value={branch}
                      disabled={blocked || Boolean(workspaceBranch)}
                      onChange={(event) => {
                        setChosenBranch(event.target.value);
                        setCardTypeId("");
                      }}
                    >
                      <NativeSelectOption value="">
                        Выберите филиал
                      </NativeSelectOption>
                      {operationBranches.map((item) => (
                        <NativeSelectOption
                          key={item.recordID}
                          value={item.recordID}
                        >
                          {recordLabel(item)}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </Field>
                  <Field>
                    <FieldLabel htmlFor={`${input}-direction`}>
                      Операция
                    </FieldLabel>
                    <NativeSelect
                      id={`${input}-direction`}
                      className="w-full"
                      value={operationMode}
                      disabled={blocked}
                      onChange={(event) => {
                        const choice = event.target.value;
                        if (
                          choice === "credit" ||
                          choice === "debit" ||
                          choice === "issue"
                        ) {
                          setOperationChoice(choice);
                          setCardTypeId("");
                          setAmount("");
                          setReason("");
                          setError("");
                          setSuccess("");
                        }
                      }}
                    >
                      {activeCard || (unresolved && !issuing) ? (
                        <>
                          <NativeSelectOption value="credit">
                            Начисление
                          </NativeSelectOption>
                          <NativeSelectOption value="debit">
                            Списание
                          </NativeSelectOption>
                        </>
                      ) : null}
                      {mayIssue || (unresolved && issuing) ? (
                        <NativeSelectOption value="issue">
                          Выпуск карты
                        </NativeSelectOption>
                      ) : null}
                    </NativeSelect>
                  </Field>
                  {issuing ? (
                    <Field>
                      <FieldLabel htmlFor={`${input}-card-type`}>
                        Тип карты
                      </FieldLabel>
                      <NativeSelect
                        id={`${input}-card-type`}
                        className="w-full"
                        required
                        value={cardTypeId}
                        disabled={blocked || !branchAllowed}
                        onChange={(event) => setCardTypeId(event.target.value)}
                      >
                        <NativeSelectOption value="">
                          Выберите тип карты
                        </NativeSelectOption>
                        {branchTypes.map((type) => (
                          <NativeSelectOption key={type.id} value={type.id}>
                            {type.name}
                          </NativeSelectOption>
                        ))}
                        {unresolved && !cardType ? (
                          <NativeSelectOption value={cardTypeId}>
                            {storedTypeName ?? `Тип карты ${cardTypeId}`}
                          </NativeSelectOption>
                        ) : null}
                      </NativeSelect>
                    </Field>
                  ) : (
                    <Field>
                      <FieldLabel htmlFor={`${input}-amount`}>
                        Количество баллов
                      </FieldLabel>
                      <Input
                        id={`${input}-amount`}
                        inputMode="decimal"
                        maxLength={16}
                        required
                        value={amount}
                        disabled={blocked}
                        onChange={(event) => setAmount(event.target.value)}
                      />
                    </Field>
                  )}
                </div>
                <Field>
                  <FieldLabel htmlFor={`${input}-reason`}>Причина</FieldLabel>
                  <Textarea
                    id={`${input}-reason`}
                    rows={2}
                    maxLength={500}
                    required
                    value={reason}
                    disabled={blocked}
                    onChange={(event) => setReason(event.target.value)}
                  />
                </Field>
                <Button
                  className="justify-self-end"
                  type="submit"
                  disabled={
                    pending ||
                    storageError ||
                    !ready ||
                    (unresolved
                      ? !canRetry
                      : !operationReady ||
                        (!issuing && !amount.trim()) ||
                        !reason.trim())
                  }
                >
                  {pending
                    ? "Сохраняем…"
                    : unresolved
                      ? "Повторить исходный запрос"
                      : submitLabels[operationMode]}
                </Button>
              </form>
            ) : null}
            {cards.length ? (
              <section
                className="grid gap-2"
                aria-labelledby={`${input}-history`}
              >
                <h3 id={`${input}-history`} className="font-semibold">
                  История операций
                </h3>
                {data.canExport && card ? (
                  <BonusExport
                    key={JSON.stringify([scope, card.id])}
                    networkId={networkId}
                    cardId={card.id}
                  />
                ) : null}
                {current ? (
                  <>
                    {data.history.entries.length ? (
                      <Table aria-labelledby={`${input}-history`}>
                        <TableHeader>
                          <TableRow>
                            <TableHead>Дата</TableHead>
                            <TableHead>Операция</TableHead>
                            <TableHead className="text-right">Баллы</TableHead>
                            <TableHead>Причина</TableHead>
                            <TableHead>Источник</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {data.history.entries.map((entry) => (
                            <TableRow key={entry.id}>
                              <TableCell>
                                {dateLabel(entry.effectiveAt, timeZone, true)}
                              </TableCell>
                              <TableCell>{operationLabel(entry)}</TableCell>
                              <TableCell className="text-right tabular-nums">
                                {BigInt(entry.amountMinor) > 0n ? "+" : ""}
                                {points(entry.amountMinor)}
                              </TableCell>
                              <TableCell className="min-w-32 whitespace-normal break-words">
                                {entry.reason || "—"}
                              </TableCell>
                              <TableCell>
                                {entry.actorName ||
                                  (entry.sourceSystem === "yclients"
                                    ? "YCLIENTS"
                                    : "CRM")}
                              </TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    ) : (
                      <p role="status" className="text-muted-foreground">
                        Операций пока нет.
                      </p>
                    )}
                    {cursors.length > 1 || data.history.nextBeforeId ? (
                      <div className="flex flex-wrap justify-end gap-2">
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={pending || cursors.length === 1}
                          onClick={() =>
                            setCursors((value) => value.slice(0, -1))
                          }
                        >
                          Предыдущая страница
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={pending || !data.history.nextBeforeId}
                          onClick={() => {
                            setChosenCard(cardId);
                            setCursors((value) => [
                              ...value,
                              data.history.nextBeforeId,
                            ]);
                          }}
                        >
                          Следующая страница
                        </Button>
                      </div>
                    ) : null}
                  </>
                ) : (
                  <LoadingState label="Загружаем историю операций…" />
                )}
              </section>
            ) : null}
          </>
        ) : null}
        {error ? (
          <Alert variant="destructive">
            <AlertTitle>{error}</AlertTitle>
          </Alert>
        ) : null}
        {unresolved && !pending ? (
          <Alert>
            <AlertTitle>
              {canRetry && mayOperate
                ? "Результат операции неизвестен. Повторите исходный запрос."
                : "Откройте исходный филиал с правом менять бонусы, чтобы завершить операцию."}
            </AlertTitle>
          </Alert>
        ) : null}
        {success ? <p role="status">{success}</p> : null}
      </DialogContent>
    </Dialog>
  );
}
