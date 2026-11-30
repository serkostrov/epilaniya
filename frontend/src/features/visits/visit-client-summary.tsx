"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import useSWR from "swr";
import { Copy, Check, ChevronLeft, History, UserRound } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Alert, AlertTitle } from "@/components/ui/alert";
import { Skeleton } from "@/components/ui/skeleton";
import { Separator } from "@/components/ui/separator";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { ClientAccountButton } from "@/features/finance/client-account";
import { dateLabel, money } from "@/lib/format";
import type { RecordData } from "@/lib/types";
import type { ClientProfileContext } from "@/features/pages/client-profile-model";
import { VisitClientProfileFields } from "./visit-client-profile-fields";
import {
  canReadClientSummaryModule,
  clientSummaryScope,
  loadSummaryClient,
  loadSummaryContacts,
  loadSummaryMetrics,
  scopedSummaryValue,
  summaryClientId,
  summaryVisitInContext,
  summaryResolutionScope,
  resolveSummaryClient,
  summaryContacts,
  summaryCount,
  summaryLoyaltyPoints,
  summaryText,
  type ScopedSummary,
  type SummaryContact,
  type SummaryClientResolution,
} from "./visit-client-summary-model";

type SummaryBlock<T> = {
  value?: T;
  state?: "loading" | "denied";
  error?: string;
  retry?: () => void;
};

type Props = {
  record: RecordData;
  refreshVersion?: number;
  onClientOpen?: (clientId: string) => void;
  onClientLink?: (clientId: string) => void;
  onClientHistory?: (clientId: string) => void;
  onChangeClient?: () => void;
  changeClientDisabled?: boolean;
};

export function VisitClientSummary(props: Props) {
  const { identity, networkId, branchId, schema, branches } = useWorkspace();
  const allowedBranchIds = branches.map((branch) => branch.recordID);
  const clientId = summaryClientId(props.record, {
    userId: identity.userId,
    networkId,
    branchId,
    schema,
    allowedBranchIds,
  });
  const scope = clientSummaryScope({
    userId: identity.userId,
    networkId,
    branchId,
    schema,
    clientId,
    allowedBranchIds,
  });
  const context = {
    userId: identity.userId,
    networkId,
    branchId,
    schema,
    allowedBranchIds,
  };
  if (!summaryVisitInContext(props.record, context)) return null;
  if (!clientId) {
    const resolutionScope = summaryResolutionScope(props.record, context);
    return (
      <SourceVisitClientSummary
        key={resolutionScope}
        {...props}
        scope={resolutionScope}
      />
    );
  }
  return (
    <ScopedVisitClientSummary
      key={scope}
      {...props}
      clientId={clientId}
      scope={scope}
    />
  );
}

export function BookingClientSummary({clientId, branchId}: {clientId: string; branchId: string}) {
  const { identity, networkId, schema, branches } = useWorkspace();
  if (!clientId || !branches.some((row) => row.recordID === branchId)) return null;
  const scope = clientSummaryScope({
    userId: identity.userId, networkId, schema, clientId, branchId,
    allowedBranchIds: branches.map((row) => row.recordID),
  });
  return <ScopedVisitClientSummary key={scope} scope={scope} clientId={clientId} editBranchId={branchId} />;
}

function SourceVisitClientSummary({
  scope,
  ...props
}: Props & { scope: string }) {
  const { identity, networkId, branchId, schema, branches } = useWorkspace();
  const context = {
    userId: identity.userId,
    networkId,
    branchId,
    schema,
    allowedBranchIds: branches.map((branch) => branch.recordID),
  };
  const resolution = useSWR<ScopedSummary<SummaryClientResolution>>(
    ["visit-summary-source", scope],
    async () => ({
      scope,
      value: await resolveSummaryClient(props.record, context),
    }),
    { keepPreviousData: false },
  );
  const current = !resolution.error
    ? scopedSummaryValue(resolution.data, scope)
    : undefined;
  if (current?.kind === "confirmed-source" && current.clientId) {
    const clientScope = JSON.stringify([
      scope,
      clientSummaryScope({ ...context, clientId: current.clientId }),
    ]);
    return (
      <ScopedVisitClientSummary
        key={clientScope}
        {...props}
        clientId={current.clientId}
        scope={clientScope}
        sourceClient
      />
    );
  }
  return (
    <UnlinkedVisitClientCard
      record={props.record}
      onClientLink={
        schema.permissions.actions.includes("WF-05") && props.onClientLink
          ? () => props.onClientLink!("")
          : undefined
      }
      block={
        resolution.error
          ? {
              error: "Не удалось проверить связь с исходным клиентом.",
              retry: () => {
                void resolution.mutate();
              },
            }
          : !current
            ? { state: "loading" }
            : { value: current }
      }
    />
  );
}

export function UnlinkedVisitClientCard({
  record,
  block,
  onClientLink,
}: {
  record: RecordData;
  block: SummaryBlock<SummaryClientResolution>;
  onClientLink?: () => void;
}) {
  return (
    <Card size="sm" className="min-w-0" aria-label="Клиент записи">
      <CardHeader>
        <CardTitle>
          <h3>Клиент записи</h3>
        </CardTitle>
      </CardHeader>
      <CardContent className="flex min-w-0 flex-col gap-3">
        <p className="font-medium wrap-anywhere">
          {summaryText(record.client_name_snapshot) || "Не указан"}
        </p>
        <BlockState block={block} label="Связь с клиентом">
          <Alert>
            <AlertTitle>Карточка клиента не связана с записью</AlertTitle>
          </Alert>
        </BlockState>
      </CardContent>
      {onClientLink && block.state !== "loading" ? (
        <CardFooter>
          <Button
            variant="outline"
            size="sm"
            className="w-full"
            onClick={onClientLink}
          >
            Выбрать клиента
          </Button>
        </CardFooter>
      ) : null}
    </Card>
  );
}

function ScopedVisitClientSummary({
  record,
  clientId,
  scope,
  refreshVersion = 0,
  onClientOpen,
  onClientLink,
  onClientHistory,
  onChangeClient,
  changeClientDisabled,
  sourceClient = false,
  editBranchId,
}: Omit<Props, "record"> & { record?: RecordData; clientId: string; scope: string; sourceClient?: boolean; editBranchId?: string }) {
  const { identity, branchId, networkId, schema, timeZone } = useWorkspace();
  const canReadClient = canReadClientSummaryModule(schema, "clients");
  const canReadContacts = canReadClientSummaryModule(schema, "client_contacts");
  const canReadMetrics = canReadClientSummaryModule(schema, "client_metrics");
  const metricsScope = JSON.stringify([scope, record?.recordID]);
  const client = useSWR<ScopedSummary<RecordData>>(
    canReadClient ? ["visit-summary-client", scope] : null,
    async () => ({
      scope,
      value: await loadSummaryClient(networkId, clientId),
    }),
    { keepPreviousData: false },
  );
  const contacts = useSWR<ScopedSummary<RecordData[]>>(
    canReadContacts ? ["visit-summary-contacts", scope] : null,
    async () => ({
      scope,
      value: await loadSummaryContacts(networkId, clientId),
    }),
    { keepPreviousData: false },
  );
  const metrics = useSWR<ScopedSummary<RecordData | null>>(
    canReadMetrics ? ["visit-summary-metrics", metricsScope] : null,
    async () => ({
      scope: metricsScope,
      value: await loadSummaryMetrics(networkId, clientId),
    }),
    { keepPreviousData: false },
  );
  const metricsVersion = JSON.stringify([record?.state_id, refreshVersion]);
  const previousMetricsVersion = useRef(metricsVersion);
  const refreshMetrics = metrics.mutate;
  useEffect(() => {
    if (previousMetricsVersion.current === metricsVersion) return;
    previousMetricsVersion.current = metricsVersion;
    if (canReadMetrics) void refreshMetrics();
  }, [canReadMetrics, metricsVersion, refreshMetrics]);
  function block<T>(
    canRead: boolean,
    source: { data?: ScopedSummary<T>; error?: unknown; mutate: () => unknown },
    readScope = scope,
  ): SummaryBlock<T> {
    if (!canRead) return { state: "denied" };
    if (source.error)
      return {
        error: "Не удалось загрузить данные.",
        retry: () => {
          void source.mutate();
        },
      };
    const value = scopedSummaryValue(source.data, readScope);
    return value === undefined ? { state: "loading" } : { value };
  }
  const clientBlock = block(canReadClient, client);
  const fields = schema.workflows.find((item) => item.code === "WF-01")?.inputSchema.properties;
  const editable = !sourceClient && clientBlock.value && String(clientBlock.value.active) === "true" &&
    !clientBlock.value.merged_into_id && schema.permissions.actions.includes("WF-01")
    ? (["birthDate", "note"] as const).filter((field) => fields && Object.hasOwn(fields, field))
    : [];
  return (
    <VisitClientSummaryCard
      editContext={editable.length ? { userId: identity.userId, networkId, clientId,
        branchId: editBranchId ?? String(record?.branch_id ?? branchId ?? "") } : undefined}
      editable={editable}
      onProfileSaved={(value) => { void client.mutate({ scope, value }, { revalidate: false }); }}
      accountAction={
        !sourceClient && record?.module === "visits" && canReadClient ? (
          <ClientAccountButton
            clientId={clientId}
            onSuccess={() => {
              void metrics.mutate();
            }}
          />
        ) : undefined
      }
      clientId={clientId}
      networkId={networkId}
      timeZone={timeZone}
      client={clientBlock}
      contacts={block(canReadContacts, contacts)}
      metrics={block(canReadMetrics, metrics, metricsScope)}
      onClientOpen={
        canReadClient && onClientOpen ? () => onClientOpen(clientId) : undefined
      }
      onChangeClient={onChangeClient}
      changeClientDisabled={changeClientDisabled}
      onClientHistory={onClientHistory ? () => onClientHistory(clientId) : undefined}
      sourceClient={
        sourceClient
          ? {
              onLink:
                schema.permissions.actions.includes("WF-05") && onClientLink
                  ? () => onClientLink(clientId)
                  : undefined,
            }
          : undefined
      }
    />
  );
}

function BlockState({
  block,
  label,
  children,
}: {
  block: SummaryBlock<unknown>;
  label: string;
  children: ReactNode;
}) {
  if (block.state === "denied")
    return (
      <p className="text-sm text-muted-foreground">
        Нет доступа к данным: {label.toLowerCase()}
      </p>
    );
  if (block.error)
    return (
      <Alert variant="destructive" className="min-w-0">
        <AlertTitle>
          {label}: {block.error}
        </AlertTitle>
        {block.retry ? (
          <Button
            variant="outline"
            size="sm"
            className="mt-2 justify-self-start"
            onClick={block.retry}
          >
            Повторить
          </Button>
        ) : null}
      </Alert>
    );
  if (block.state === "loading")
    return (
      <div
        role="status"
        aria-label={`Загружаются ${label.toLowerCase()}…`}
        className="flex flex-col gap-2"
      >
        <Skeleton className="h-4 w-3/4" />
        <Skeleton className="h-4 w-1/2" />
      </div>
    );
  return children;
}

function PhoneRow({ phone }: { phone: SummaryContact }) {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">(
    "idle",
  );
  async function copy() {
    try {
      await navigator.clipboard.writeText(phone.value);
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    }
  }
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="flex min-w-0 items-center gap-2">
        <Button
          variant="link"
          asChild
          className="h-auto min-h-8 min-w-0 flex-1 justify-start whitespace-normal px-0"
        >
          <a href={`tel:${phone.value}`} className="wrap-anywhere">
            {phone.label}
          </a>
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="shrink-0"
          aria-label={
            copyState === "copied"
              ? "Номер скопирован"
              : `Копировать телефон ${phone.label}`
          }
          onClick={() => void copy()}
        >
          {copyState === "copied" ? (
            <Check aria-hidden="true" />
          ) : (
            <Copy aria-hidden="true" />
          )}
        </Button>
      </div>
      <span
        className={
          copyState === "failed" ? "text-sm text-destructive" : "sr-only"
        }
        aria-live="polite"
      >
        {copyState === "failed"
          ? "Не удалось скопировать номер. Выделите и скопируйте его вручную."
          : copyState === "copied"
            ? "Номер скопирован"
            : ""}
      </span>
    </div>
  );
}

function DetailRow({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,1fr)] items-start gap-3">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 text-right tabular-nums wrap-anywhere">
        {children}
      </dd>
    </div>
  );
}

/** Presentational view also used by isolated, synthetic Storybook examples. */
export function VisitClientSummaryCard({
  clientId,
  networkId,
  timeZone,
  client,
  contacts,
  metrics,
  onClientOpen,
  onClientHistory,
  onChangeClient,
  changeClientDisabled,
  sourceClient,
  accountAction,
  editContext,
  editable = [],
  onProfileSaved,
}: {
  clientId: string;
  networkId: string;
  timeZone: string;
  client: SummaryBlock<RecordData>;
  contacts: SummaryBlock<RecordData[]>;
  metrics: SummaryBlock<RecordData | null>;
  onClientOpen?: () => void;
  onClientHistory?: () => void;
  onChangeClient?: () => void;
  changeClientDisabled?: boolean;
  sourceClient?: { onLink?: () => void };
  accountAction?: ReactNode;
  editContext?: ClientProfileContext;
  editable?: readonly ("birthDate" | "note")[];
  onProfileSaved?: (client: RecordData) => void;
}) {
  const contactValues = summaryContacts(
    contacts.value ?? [],
    networkId,
    clientId,
  );
  const name = summaryText(client.value?.full_name);
  const metric = metrics.value;
  const canOpen = client.state !== "denied";
  return (
    <div className="flex min-w-0 flex-col gap-4" aria-label="Клиент записи">
        {onChangeClient ? (
          <Button type="button" variant="ghost" size="sm" className="self-start" disabled={changeClientDisabled} onClick={onChangeClient}>
            <ChevronLeft aria-hidden="true" data-icon="inline-start" /> Сменить клиента
          </Button>
        ) : null}
        {sourceClient ? (
          <Alert>
            <AlertTitle>Карточка клиента не связана с записью</AlertTitle>
            {sourceClient.onLink ? (
              <Button
                variant="outline"
                size="sm"
                className="mt-2 justify-self-start"
                onClick={sourceClient.onLink}
              >
                Привязать клиента к записи
              </Button>
            ) : null}
          </Alert>
        ) : null}
        <BlockState block={client} label="Карточка клиента">
          <div className="flex items-center justify-between gap-3">
            <h3 className="min-w-0 font-medium wrap-anywhere">{name || "Клиент"}</h3>
            {canOpen && name ? onClientOpen ? (
              <Button type="button" variant="ghost" size="icon-sm" aria-label="Данные клиента" title="Данные клиента" onClick={onClientOpen}><UserRound aria-hidden="true" /></Button>
            ) : (
              <Button variant="ghost" size="icon-sm" asChild><Link href={`/clients/${encodeURIComponent(clientId)}`} target="_blank" aria-label="Данные клиента" title="Данные клиента"><UserRound aria-hidden="true" /></Link></Button>
            ) : null}
          </div>
        </BlockState>
        <section
          className="flex min-w-0 flex-col gap-1"
          aria-label="Контакты клиента"
        >
          <BlockState block={contacts} label="Контакты">
            <dl className="flex min-w-0 flex-col gap-2">
              <div className="min-w-0">
                <dt className="text-muted-foreground">Телефон</dt>
                <dd className="min-w-0">
                  {contactValues.phones.length
                    ? contactValues.phones.map((phone) => (
                        <PhoneRow
                          key={`${phone.recordID}:${phone.value}`}
                          phone={phone}
                        />
                      ))
                    : "Не указано"}
                </dd>
              </div>
              {contactValues.emails.length ? (
                <div className="min-w-0">
                  <dt className="text-muted-foreground">Эл. почта</dt>
                  <dd className="flex min-w-0 flex-col gap-1">
                    {contactValues.emails.map((email) => (
                      <Button
                        key={email.recordID}
                        variant="link"
                        asChild
                        className="h-auto min-h-8 min-w-0 justify-start whitespace-normal px-0"
                      >
                        <a
                          href={`mailto:${email.value}`}
                          className="wrap-anywhere"
                        >
                          {email.label}
                        </a>
                      </Button>
                    ))}
                  </dd>
                </div>
              ) : null}
            </dl>
          </BlockState>
        </section>
        {canOpen && name ? onClientHistory ? (
          <Button type="button" variant="outline" size="sm" className="self-start" onClick={onClientHistory}><History aria-hidden="true" data-icon="inline-start" /> История посещений</Button>
        ) : (
          <Button variant="outline" size="sm" asChild className="self-start"><Link href={`/clients/${encodeURIComponent(clientId)}?tab=visits`} target="_blank"><History aria-hidden="true" data-icon="inline-start" /> История посещений</Link></Button>
        ) : null}
        {client.value ? (
          <>
            <dl className="flex min-w-0 flex-col gap-3">
              <VisitClientProfileFields client={client.value} context={editContext}
                editable={editable} onSaved={onProfileSaved} />
              <DetailRow label="Баллы лояльности (справочно)">
                {summaryLoyaltyPoints(client.value.bonus_balance_minor)}
              </DetailRow>
            </dl>
          </>
        ) : null}
        <Separator />
        <section
          className="flex min-w-0 flex-col gap-3"
          aria-label="Статистика клиента по сети"
        >
          <h4 className="font-medium">Статистика по сети</h4>
          <BlockState block={metrics} label="Статистика">
            <dl className="flex min-w-0 flex-col gap-2">
              <DetailRow label="Оказанные визиты">
                {summaryCount(metric?.visits_count)}
              </DetailRow>
              <DetailRow label="Неявки">
                {summaryCount(metric?.no_show_count)}
              </DetailRow>
              <DetailRow label="Последний визит">
                {dateLabel(metric?.last_visit_at, timeZone)}
              </DetailRow>
              <DetailRow label="Продано">{money(metric?.sold_minor)}</DetailRow>
              <DetailRow label="Оплачено">
                {money(metric?.paid_minor)}
              </DetailRow>
              <DetailRow label="Долг">
                {money(metric?.outstanding_minor)}
              </DetailRow>
              <DetailRow label="Аванс">
                {money(metric?.unallocated_credit_minor)}
              </DetailRow>
            </dl>
          </BlockState>
        </section>
      {canOpen ? accountAction : null}
    </div>
  );
}
