"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { api, executeAction, recordPath } from "@/lib/api";
import { recordLabel } from "@/lib/format";
import type { RecordData, RecordPage } from "@/lib/types";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Field,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  NativeSelect,
  NativeSelectOption,
} from "@/components/ui/native-select";
import { LoadingState } from "@/components/shared/async-state";
import {
  prepareIntent,
  persistIntent,
  readIntent,
  retainsUnresolvedIntent,
  settleIntent,
  type Intent,
} from "@/features/commands/intent";
import {
  checkedWazzupLinkContext,
  validWazzupLinkRequest,
  wazzupLinkContextPath,
  wazzupLinkDefaultBranch,
  wazzupLinkIntentStorage,
  wazzupLinkReadCurrent,
  wazzupLinkRequest,
  type WazzupChatAddress,
  type WazzupLinkContext,
} from "./wazzup-entity-link";

export type WazzupClientLinkDialogProps = {
  address: WazzupChatAddress;
  networkId: string;
  userId: string;
  workspaceBranchId: string;
  scope: string;
  allowedActions: readonly string[];
  onClose: (linked: boolean) => void;
  onOpenClient: (clientId: string) => void;
};
const message = (error: unknown) =>
  error instanceof Error ? error.message : "Не удалось сохранить связь";

/** Mounted by the exact iframe/actor/branch scope. Stored intents remain tied to the original chat. */
export function WazzupClientLinkDialog(props: WazzupClientLinkDialogProps) {
  const {
    address,
    networkId,
    userId,
    workspaceBranchId,
    scope,
    allowedActions,
    onClose,
    onOpenClient,
  } = props;
  const canLink = allowedActions.includes("WF-18"),
    canLinkDeals = allowedActions.includes("WF-03");
  const controlId = useId();
  const [restored, setRestored] = useState(false);
  const [storageError, setStorageError] = useState("");
  const [intent, setIntent] = useState<Intent | null>(null);
  const [selectedClientId, setSelectedClientId] = useState("");
  const [branchId, setBranchId] = useState("");
  const [dealIds, setDealIds] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const [reload, setReload] = useState(0);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [linkedClientId, setLinkedClientId] = useState("");
  const [contextRead, setContextRead] = useState<{
    key: string;
    data?: WazzupLinkContext;
    error?: string;
  }>();
  const [searchRead, setSearchRead] = useState<{
    key: string;
    records?: RecordData[];
    total?: number;
    error?: string;
  }>();
  const mounted = useRef(false);
  const sending = useRef(false);
  const current = useRef(scope);
  current.current = scope;
  const readKey = JSON.stringify([scope, selectedClientId, reload]);
  const currentRead = useRef(readKey);
  currentRead.current = readKey;
  const searchKey = JSON.stringify([scope, query]);
  const currentSearch = useRef(searchKey);
  currentSearch.current = searchKey;
  const unknown = intent?.state === "unknown";
  const locked = pending || unknown || Boolean(linkedClientId);
  const context = contextRead?.key === readKey ? contextRead.data : undefined;
  const readError =
    contextRead?.key === readKey ? contextRead.error : undefined;
  const results = searchRead?.key === searchKey ? searchRead : undefined;
  const intentScope = { userId, networkId, code: "WF-18" };

  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    try {
      const storage = wazzupLinkIntentStorage(window.localStorage, address);
      const saved = readIntent(
        storage,
        { userId, networkId, code: "WF-18" },
        (request) => validWazzupLinkRequest(request, networkId, address),
      );
      if (saved?.state === "unknown") {
        setIntent(saved);
        setSelectedClientId(String(saved.request.clientId));
        setBranchId(String(saved.request.branchId));
        setDealIds(
          (saved.request.leads as { leadId: string }[]).map(
            (lead) => lead.leadId,
          ),
        );
      }
      setRestored(true);
    } catch (failure) {
      setStorageError(message(failure));
      setRestored(true);
    }
  }, [address.channelId, address.chatId, networkId, userId]);

  useEffect(() => {
    if (!restored || !canLink || linkedClientId || storageError) return;
    const controller = new AbortController();
    const started = readKey;
    setContextRead({ key: started });
    void api<unknown>(
      wazzupLinkContextPath(networkId, address, selectedClientId || undefined),
      { signal: controller.signal },
    )
      .then((value) => {
        if (
          !wazzupLinkReadCurrent(started, {
            scope: currentRead.current,
            mounted: mounted.current,
            aborted: controller.signal.aborted,
          })
        )
          return;
        const checked = checkedWazzupLinkContext(
          value,
          selectedClientId || undefined,
        );
        setContextRead({ key: started, data: checked });
        if (!unknown)
          setBranchId((value) =>
            checked.branches.some((branch) => branch.recordID === value)
              ? value
              : wazzupLinkDefaultBranch(checked, workspaceBranchId),
          );
      })
      .catch((failure) => {
        if (
          wazzupLinkReadCurrent(started, {
            scope: currentRead.current,
            mounted: mounted.current,
            aborted: controller.signal.aborted,
          })
        )
          setContextRead({ key: started, error: message(failure) });
      });
    return () => controller.abort();
  }, [
    readKey,
    restored,
    canLink,
    networkId,
    address.channelId,
    address.chatId,
    selectedClientId,
    workspaceBranchId,
    unknown,
    linkedClientId,
    storageError,
  ]);

  useEffect(() => {
    if (!restored || !canLink || locked || storageError || !query.trim())
      return;
    const controller = new AbortController(),
      started = searchKey;
    const timer = setTimeout(() => {
      setSearchRead({ key: started });
      void api<RecordPage>(
        recordPath("clients", networkId, {
          q: query.trim(),
          limit: 20,
          "filter.active": "true",
        }),
        { signal: controller.signal },
      )
        .then((page) => {
          if (
            !Array.isArray(page.records) ||
            !Number.isSafeInteger(page.total) ||
            page.total < page.records.length ||
            page.records.some(
              (record) =>
                record.module !== "clients" ||
                record.network_id !== networkId ||
                typeof record.recordID !== "string" ||
                !/^[1-9]\d*$/.test(record.recordID),
            ) ||
            new Set(page.records.map((record) => record.recordID)).size !==
              page.records.length
          )
            throw new Error("Не удалось проверить найденных клиентов");
          if (
            wazzupLinkReadCurrent(started, {
              scope: currentSearch.current,
              mounted: mounted.current,
              aborted: controller.signal.aborted,
            })
          )
            setSearchRead({
              key: started,
              records: page.records,
              total: page.total,
            });
        })
        .catch((failure) => {
          if (
            wazzupLinkReadCurrent(started, {
              scope: currentSearch.current,
              mounted: mounted.current,
              aborted: controller.signal.aborted,
            })
          )
            setSearchRead({ key: started, error: message(failure) });
        });
    }, 250);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [searchKey, restored, canLink, locked, storageError, query, networkId]);

  useEffect(() => {
    if (!locked || linkedClientId) return;
    const beforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [locked, linkedClientId]);

  const submit = async () => {
    if (
      sending.current ||
      pending ||
      !restored ||
      storageError ||
      !canLink ||
      linkedClientId
    )
      return;
    sending.current = true;
    const started = scope;
    const isCurrent = () =>
      wazzupLinkReadCurrent(started, {
        scope: current.current,
        mounted: mounted.current,
      });
    let operation: Intent | undefined,
      sent = false,
      received = false;
    const wasUnknown = Boolean(unknown);
    try {
      const storage = wazzupLinkIntentStorage(window.localStorage, address);
      operation = unknown
        ? intent
        : prepareIntent(
            intentScope,
            wazzupLinkRequest(
              networkId,
              address,
              checkedWazzupLinkContext(context, selectedClientId || undefined),
              branchId,
              dealIds,
              canLinkDeals,
            ),
            intent,
          );
      if (
        !operation ||
        !validWazzupLinkRequest(operation.request, networkId, address)
      )
        throw new Error("Не удалось проверить сохранённую операцию");
      persistIntent(storage, operation);
      setIntent(operation);
      setPending(true);
      setError("");
      sent = true;
      const outcome = await executeAction(
        "WF-18",
        operation.request,
        operation.key,
        userId,
      );
      received = true;
      const result = outcome.result;
      if (
        !outcome.ok ||
        result?.state !== "linked" ||
        result.clientId !== operation.request.clientId ||
        typeof result.threadId !== "string" ||
        !/^[1-9]\d*$/.test(result.threadId)
      )
        throw new Error(
          "Не удалось проверить результат. Повторите исходный запрос.",
        );
      if (!isCurrent()) return;
      settleIntent(storage, operation, "clear", true);
      setIntent(null);
      setLinkedClientId(result.clientId as string);
    } catch (failure) {
      if (!isCurrent()) return;
      if (operation && sent) {
        const unresolved = retainsUnresolvedIntent(
          failure,
          wasUnknown,
          received,
        );
        if (!unresolved)
          settleIntent(
            wazzupLinkIntentStorage(window.localStorage, address),
            operation,
            "rejected",
            true,
          );
        setIntent(unresolved ? operation : { ...operation, state: "rejected" });
      }
      setError(message(failure));
    } finally {
      sending.current = false;
      if (isCurrent()) setPending(false);
    }
  };

  const close = () => {
    if (!sending.current && !pending && !unknown)
      onClose(Boolean(linkedClientId));
  };
  const availableDeals =
    context?.deals.filter((deal) => deal.branchId === branchId) ?? [];
  const currentClientId = selectedClientId || context?.client?.recordID || "";
  const clientOptions = [...(results?.records ?? [])];
  if (
    context?.client &&
    !clientOptions.some(
      (client) => client.recordID === context.client?.recordID,
    )
  )
    clientOptions.unshift({
      recordID: context.client.recordID,
      module: "clients",
      revision: context.client.revision,
      full_name: context.client.label,
    });

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) close();
      }}
    >
      <DialogContent
        aria-describedby={undefined}
        className="sm:max-w-xl"
        showCloseButton={!pending && !unknown}
        onEscapeKeyDown={(event) => {
          if (sending.current || pending || unknown) event.preventDefault();
        }}
        onInteractOutside={(event) => {
          if (sending.current || pending || unknown) event.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>
            {linkedClientId ? "Связано" : "Связать с клиентом"}
          </DialogTitle>
        </DialogHeader>
        {linkedClientId ? (
          <Alert role="status" aria-live="polite">
            <AlertDescription>
              Связь сохранена. Меню Wazzup обновится автоматически.
            </AlertDescription>
          </Alert>
        ) : !canLink ? (
          <Alert variant="destructive">
            <AlertDescription>Нет права связывать чаты</AlertDescription>
          </Alert>
        ) : !restored ? (
          <LoadingState label="Проверяем сохранённую операцию…" />
        ) : (
          <FieldGroup>
            <Field data-disabled={locked || Boolean(storageError)}>
              <FieldLabel htmlFor={`${controlId}-query`}>
                Имя или телефон
              </FieldLabel>
              <Input
                id={`${controlId}-query`}
                name="clientSearch"
                type="search"
                autoComplete="off"
                maxLength={200}
                placeholder="Например, Мария или +7…"
                value={query}
                disabled={locked || Boolean(storageError)}
                onChange={(event) => setQuery(event.target.value)}
              />
            </Field>
            {query.trim() && !locked ? (
              <div role="status" aria-live="polite">
                {results?.error
                  ? results.error
                  : !results?.records
                    ? "Поиск…"
                    : !results.records.length
                      ? "Клиенты не найдены"
                      : results.total && results.total > 20
                        ? "Уточните поиск: показаны первые 20 клиентов."
                        : null}
              </div>
            ) : null}
            <Field data-disabled={locked || Boolean(storageError)}>
              <FieldLabel htmlFor={`${controlId}-client`}>Клиент</FieldLabel>
              <NativeSelect
                id={`${controlId}-client`}
                name="clientId"
                value={currentClientId}
                disabled={locked || Boolean(storageError)}
                onChange={(event) => {
                  setSelectedClientId(event.target.value);
                  setDealIds([]);
                  setError("");
                }}
              >
                <NativeSelectOption value="">
                  Выберите клиента
                </NativeSelectOption>
                {currentClientId &&
                !clientOptions.some(
                  (client) => client.recordID === currentClientId,
                ) ? (
                  <NativeSelectOption value={currentClientId}>
                    Клиент #{currentClientId}
                  </NativeSelectOption>
                ) : null}
                {clientOptions.map((client) => (
                  <NativeSelectOption
                    key={client.recordID}
                    value={client.recordID}
                  >
                    {recordLabel(client) || "Клиент"} · #{client.recordID}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
              {context?.client?.phones?.length ? (
                <span className="break-words">
                  {context.client.phones.join(", ")}
                </span>
              ) : null}
            </Field>
            {readError ? (
              <Alert variant="destructive">
                <AlertDescription>{readError}</AlertDescription>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={pending}
                  onClick={() => setReload((value) => value + 1)}
                >
                  Повторить проверку
                </Button>
              </Alert>
            ) : !context ? (
              <LoadingState label="Проверяем чат…" />
            ) : null}
            <Field data-disabled={locked || !context}>
              <FieldLabel htmlFor={`${controlId}-branch`}>Филиал</FieldLabel>
              <NativeSelect
                id={`${controlId}-branch`}
                name="branchId"
                value={branchId}
                disabled={locked || !context}
                onChange={(event) => {
                  setBranchId(event.target.value);
                  setDealIds([]);
                  setError("");
                }}
              >
                <NativeSelectOption value="">
                  Выберите филиал
                </NativeSelectOption>
                {unknown &&
                branchId &&
                !context?.branches.some(
                  (branch) => branch.recordID === branchId,
                ) ? (
                  <NativeSelectOption value={branchId}>
                    Филиал #{branchId}
                  </NativeSelectOption>
                ) : null}
                {context?.branches.map((branch) => (
                  <NativeSelectOption
                    key={branch.recordID}
                    value={branch.recordID}
                  >
                    {branch.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </Field>
            {context?.client && canLinkDeals && availableDeals.length ? (
              <FieldSet disabled={locked}>
                <FieldLegend>Сделки — по желанию</FieldLegend>
                <FieldGroup>
                  {availableDeals.map((deal) => (
                    <Field
                      key={deal.recordID}
                      orientation="horizontal"
                      data-disabled={locked}
                    >
                      <Checkbox
                        id={`${controlId}-deal-${deal.recordID}`}
                        checked={dealIds.includes(deal.recordID)}
                        disabled={locked}
                        onCheckedChange={(checked) =>
                          setDealIds((ids) =>
                            checked === true
                              ? [
                                  ...ids.filter((id) => id !== deal.recordID),
                                  deal.recordID,
                                ]
                              : ids.filter((id) => id !== deal.recordID),
                          )
                        }
                      />
                      <FieldLabel
                        htmlFor={`${controlId}-deal-${deal.recordID}`}
                        className="break-words"
                      >
                        {deal.label} · #{deal.recordID}
                      </FieldLabel>
                    </Field>
                  ))}
                </FieldGroup>
              </FieldSet>
            ) : null}
            {unknown ? (
              <Alert role="status" aria-live="polite">
                <AlertDescription>
                  Итог запроса неизвестен. Повторите сохранённый запрос без
                  изменений.
                </AlertDescription>
              </Alert>
            ) : null}
            {storageError || error ? (
              <Alert variant="destructive">
                <AlertDescription>{storageError || error}</AlertDescription>
              </Alert>
            ) : null}
          </FieldGroup>
        )}
        <DialogFooter>
          {linkedClientId ? (
            <Button
              type="button"
              onClick={() => {
                onClose(true);
                onOpenClient(linkedClientId);
              }}
            >
              Открыть карточку
            </Button>
          ) : canLink ? (
            <Button
              type="button"
              disabled={pending || !restored || Boolean(storageError)}
              onClick={() => void submit()}
            >
              {pending
                ? "Сохраняем…"
                : unknown
                  ? "Повторить исходный запрос"
                  : "Связать"}
            </Button>
          ) : null}
          <Button
            type="button"
            variant="outline"
            disabled={pending || unknown}
            onClick={close}
          >
            Закрыть
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
