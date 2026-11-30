"use client";

import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import useSWR from "swr";
import { cn } from "cn";
import {
  ArrowLeft,
  Check,
  Copy,
  History,
  Pencil,
  Plus,
  UserRound,
} from "lucide-react";
import type { RecordData } from "@/lib/types";
import { dateLabel, minorToDecimal, money } from "@/lib/format";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { ErrorState, LoadingState } from "@/components/shared/async-state";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Separator } from "@/components/ui/separator";
import {
  canReadClientSummaryModule,
  clientSummaryScope,
  loadSummaryClient,
  loadSummaryContacts,
  loadSummaryMetrics,
  scopedSummaryValue,
  summaryContacts,
  summaryCount,
  type ScopedSummary,
} from "@/features/visits/visit-client-summary-model";
import { ClientAccountButton } from "@/features/finance/client-account";
import { ClientPhoneDialog } from "./client-phone-dialog";
import { ClientCategories } from "./client-categories";
import { ClientProfile, ClientProfileAdditional } from "./client-profile";
import { ClientWorkspaceLayout } from "./client-card-layout";
export { ClientWorkspaceLayout } from "./client-card-layout";
import {
  canReadPackagesModule,
  clientPackageRows,
  loadClientPackages,
  packageScope,
  type ClientPackageRow,
  type PackageSnapshot,
} from "./client-packages-model";
import {
  clientLoyaltyGroups,
  clientWorkspaceTab,
} from "./client-workspace-model";

const ClientHistory = dynamic(
  () => import("./client-history").then((module) => module.ClientHistory),
  { ssr: false, loading: () => <LoadingState /> },
);

const ClientBonusesDialog = dynamic(
  () =>
    import("./client-bonuses-dialog").then(
      (module) => module.ClientBonusesDialog,
    ),
  { ssr: false },
);

const TaskSheet = dynamic(
  () =>
    import("@/features/tasks/task-sheet").then((module) => module.TaskSheet),
  { ssr: false },
);

const CommandDialog = dynamic(
  () =>
    import("@/features/commands/command-dialog").then(
      (module) => module.CommandDialog,
    ),
  { ssr: false },
);

export type ClientWorkspaceContentProps = {
  clientId: string;
  currentLeadId?: string;
  onClientRelinked?: (clientId: string) => void;
  onRelinkLockChange?: (locked: boolean) => void;
  onUpdated?: () => void;
  onBack?: () => void;
  backLabel?: string;
  initialTab?: string;
};

/** Reusable in the centered client popup or inside the existing visit workspace. */
export function ClientWorkspaceContent(props: ClientWorkspaceContentProps) {
  const { identity, networkId, branchId, schema, branches } = useWorkspace();
  if (!canReadClientSummaryModule(schema, "clients"))
    return <ErrorState error="У вашей роли нет доступа к карточке клиента." />;
  const scope = clientSummaryScope({
    userId: identity.userId,
    networkId,
    branchId,
    clientId: props.clientId,
    schema,
    allowedBranchIds: branches.map((branch) => branch.recordID),
  });
  return (
    <ScopedClientWorkspace
      key={JSON.stringify([scope, props.currentLeadId])}
      {...props}
      scope={scope}
    />
  );
}

function ScopedClientWorkspace({
  clientId,
  currentLeadId,
  onClientRelinked,
  onRelinkLockChange,
  onUpdated,
  onBack,
  backLabel = "К записи",
  initialTab,
  scope,
}: ClientWorkspaceContentProps & { scope: string }) {
  const router = useRouter();
  const [linkLocked, setLinkLocked] = useState(false);
  const { identity, networkId, branchId, schema, timeZone } = useWorkspace();
  const taskContext = useMemo(
    () => ({ clientId, ...(branchId ? { branchId } : {}) }),
    [clientId, branchId],
  );
  const canReadContacts = canReadClientSummaryModule(schema, "client_contacts");
  const canReadMetrics = canReadClientSummaryModule(schema, "client_metrics");
  const packageContext = {
    userId: identity.userId,
    networkId,
    branchId,
    clientId,
    timeZone,
    schema,
  };
  const loyaltyScope = packageScope(packageContext);
  const canReadPackages =
    canReadPackagesModule(schema, "client_products") ||
    canReadPackagesModule(schema, "source_package_snapshots");
  const client = useSWR<ScopedSummary<RecordData>>(
    ["client-workspace-client", scope],
    async () => ({
      scope,
      value: await loadSummaryClient(networkId, clientId),
    }),
    { keepPreviousData: false },
  );
  const contacts = useSWR<ScopedSummary<RecordData[]>>(
    canReadContacts ? ["client-workspace-contacts", scope] : null,
    async () => ({
      scope,
      value: await loadSummaryContacts(networkId, clientId),
    }),
    { keepPreviousData: false },
  );
  const metrics = useSWR<ScopedSummary<RecordData | null>>(
    canReadMetrics ? ["client-workspace-metrics", scope] : null,
    async () => ({
      scope,
      value: await loadSummaryMetrics(networkId, clientId),
    }),
    { keepPreviousData: false },
  );
  // The detailed package tab shares this exact cache with the compact loyalty section.
  const packages = useSWR<PackageSnapshot>(
    canReadPackages ? ["client-packages", loyaltyScope] : null,
    () => loadClientPackages(packageContext),
    { keepPreviousData: false },
  );
  const [tab, setTab] = useState(() => clientWorkspaceTab(initialTab));
  const [historyMounted, setHistoryMounted] = useState(
    () => clientWorkspaceTab(initialTab) !== "overview",
  );
  const [code, setCode] = useState("");
  const [taskOpen, setTaskOpen] = useState(false);
  const [bonusesOpen, setBonusesOpen] = useState(false);
  const [phoneContact, setPhoneContact] = useState<RecordData>();
  const [financeRevision, setFinanceRevision] = useState(0);
  const active = useRef(false);
  useLayoutEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  useEffect(() => {
    const next = clientWorkspaceTab(initialTab);
    setTab(next);
    if (next !== "overview") setHistoryMounted(true);
  }, [initialTab]);
  const record = scopedSummaryValue(client.data, scope);
  const currentContacts = contacts.error
    ? undefined
    : scopedSummaryValue(contacts.data, scope);
  const metric = metrics.error
    ? undefined
    : scopedSummaryValue(metrics.data, scope);
  if (client.error)
    return (
      <ErrorState
        error={client.error.message}
        onRetry={() => void client.mutate()}
      />
    );
  if (!record) return <LoadingState />;
  let rows: ReturnType<typeof clientLoyaltyGroups> | undefined;
  let loyaltyError = packages.error?.message ?? "";
  if (packages.data?.scope === loyaltyScope && !loyaltyError) {
    try {
      rows = clientLoyaltyGroups(
        clientPackageRows(packages.data, packageContext),
        packages.data,
      );
    } catch (failure) {
      loyaltyError =
        failure instanceof Error
          ? failure.message
          : "Не удалось прочитать остатки.";
    }
  }
  const canEdit = schema.permissions.actions.includes("WF-01");
  const inHistory = tab !== "overview";
  const inConversation =
    tab === "communications" &&
    canReadClientSummaryModule(schema, "communication_threads");
  function changeTab(next: string) {
    setTab(next);
    if (next !== "overview") setHistoryMounted(true);
  }
  function updated(fresh?: RecordData) {
    if (!active.current) return;
    if (fresh)
      void client.mutate({ scope, value: fresh }, { revalidate: false });
    else void client.mutate();
    void contacts.mutate();
    void metrics.mutate();
    void packages.mutate();
    setFinanceRevision((value) => value + 1);
    onUpdated?.();
  }
  const sidebar = (
    <ClientWorkspaceSidebar
      client={record}
      contacts={currentContacts ?? []}
      networkId={networkId}
      timeZone={timeZone}
      metrics={{
        value: metric,
        state: !canReadMetrics
          ? "denied"
          : metrics.error
            ? "error"
            : metric === undefined
              ? "loading"
              : "ready",
        error: metrics.error?.message,
        onRetry: () => void metrics.mutate(),
      }}
      contactsState={
        !canReadContacts
          ? "denied"
          : contacts.error
            ? "error"
            : currentContacts === undefined
              ? "loading"
              : "ready"
      }
      onContactsRetry={() => void contacts.mutate()}
      loyalty={{
        value: rows,
        state: !canReadPackages
          ? "denied"
          : loyaltyError
            ? "error"
            : !rows
              ? "loading"
              : "ready",
        error: loyaltyError,
        onRetry: () => void packages.mutate(),
      }}
      onHistory={() => changeTab("visits")}
      onProfile={() => changeTab("overview")}
      onLoyalty={() => changeTab("products")}
      onBonuses={() => setBonusesOpen(true)}
      onPhoneEdit={canEdit && !linkLocked ? setPhoneContact : undefined}
    />
  );
  return (
    <div
      data-client-conversation={inConversation || undefined}
      className={cn(
        "flex h-full min-h-0 min-w-0 flex-col gap-4 overflow-hidden",
        inConversation && "[@media(max-height:850px)]:gap-2",
      )}
    >
      <div
        className={cn(
          "flex shrink-0 flex-wrap items-center justify-between gap-3",
          inConversation &&
            "[@media(max-height:850px)]:flex-nowrap [@media(max-height:850px)]:overflow-x-auto",
        )}
      >
        <div
          className={cn(
            "flex flex-wrap gap-2",
            inConversation &&
              "[@media(max-height:850px)]:shrink-0 [@media(max-height:850px)]:flex-nowrap",
          )}
        >
          {onBack ? (
            <Button variant="ghost" onClick={onBack} disabled={linkLocked}>
              <ArrowLeft aria-hidden="true" data-icon="inline-start" />
              {backLabel}
            </Button>
          ) : null}
          {inHistory ? (
            <Button variant="outline" onClick={() => changeTab("overview")}>
              <ArrowLeft aria-hidden="true" data-icon="inline-start" />
              Данные клиента
            </Button>
          ) : null}
        </div>
        <div
          className={cn(
            "flex flex-wrap gap-2",
            inConversation &&
              "[@media(max-height:850px)]:shrink-0 [@media(max-height:850px)]:flex-nowrap",
          )}
        >
          {schema.permissions.actions.includes("WF-04") ? (
            <Button size="sm" onClick={() => setCode("WF-04")}>
              <Plus aria-hidden="true" data-icon="inline-start" />
              Записать на визит
            </Button>
          ) : null}
          {schema.permissions.actions.includes("WF-13") ? (
            <Button
              variant="outline"
              size="sm"
              disabled={linkLocked}
              onClick={() => setTaskOpen(true)}
            >
              Создать задачу
            </Button>
          ) : null}
          {schema.permissions.actions.includes("WF-08") ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => setCode("WF-08")}
            >
              Продажа и оплата
            </Button>
          ) : null}
          <ClientAccountButton
            clientId={clientId}
            onSuccess={() => updated()}
          />
          {schema.permissions.actions.includes("WF-18") &&
          canReadClientSummaryModule(schema, "communication_threads") ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => changeTab("communications")}
            >
              Написать клиенту
            </Button>
          ) : null}
        </div>
      </div>
      <ClientWorkspaceLayout
        sidebar={sidebar}
        layout={inConversation ? "conversation" : undefined}
      >
        <div className="min-h-0 flex-1 overflow-hidden">
          <div
            className={cn(
              "flex h-full min-h-0 items-stretch transition-transform duration-300 ease-out motion-reduce:transition-none",
              inHistory && "-translate-x-full",
            )}
          >
            <section
              className="h-full min-h-0 min-w-0 w-full shrink-0"
              inert={inHistory}
              aria-hidden={inHistory}
            >
              <ClientProfile
                client={record}
                currentLeadId={currentLeadId}
                onRelinkLockChange={(value) => {
                  setLinkLocked(value);
                  onRelinkLockChange?.(value);
                }}
                onRelinked={(result, openTarget) => {
                  updated();
                  if (openTarget) {
                    if (onClientRelinked)
                      onClientRelinked(result.targetClientId);
                    else router.push(`/clients/${result.targetClientId}`);
                  }
                }}
                contacts={currentContacts}
                onSaved={updated}
                onPhoneEdit={
                  canEdit && !linkLocked ? setPhoneContact : undefined
                }
                onCancel={onBack}
              >
                <ClientCategories clientId={clientId} onSaved={updated} />
              </ClientProfile>
            </section>
            <section
              className={cn(
                "grid h-full min-h-0 min-w-0 w-full shrink-0 gap-6 overflow-y-auto overscroll-contain @2xl:grid-cols-[minmax(0,1.6fr)_minmax(13rem,1fr)] @2xl:grid-rows-[minmax(0,1fr)] @2xl:overflow-hidden",
                inConversation && "grid-rows-[minmax(0,1fr)] overflow-hidden",
              )}
              inert={!inHistory}
              aria-hidden={!inHistory}
            >
              <div
                className={cn(
                  "min-h-0 min-w-0 overscroll-contain @2xl:pr-2",
                  inConversation ? "overflow-hidden" : "@2xl:overflow-y-auto",
                )}
              >
                {historyMounted ? (
                  <ClientHistory
                    clientId={clientId}
                    tab={tab}
                    onTabChange={changeTab}
                    revision={financeRevision}
                    onUpdated={() => updated()}
                  />
                ) : null}
              </div>
              <aside
                className={cn(
                  "flex min-h-0 min-w-0 flex-col gap-6 overscroll-contain @2xl:overflow-y-auto @2xl:border-l @2xl:pl-6 @2xl:pr-2",
                  inConversation && "@max-2xl:hidden",
                )}
              >
                <section
                  className="flex min-w-0 flex-col gap-3"
                  aria-label="Комментарий к клиенту"
                >
                  <h3 className="font-semibold">Комментарий к клиенту</h3>
                  <p className="whitespace-pre-wrap wrap-anywhere text-sm">
                    {String(record.note ?? "") || "Комментарий не добавлен"}
                  </p>
                </section>
                <ClientProfileAdditional client={record} />
              </aside>
            </section>
          </div>
        </div>
      </ClientWorkspaceLayout>
      {phoneContact && canEdit ? (
        <ClientPhoneDialog
          key={`${scope}:${phoneContact.recordID}`}
          client={record}
          contact={phoneContact}
          onClose={() => setPhoneContact(undefined)}
          onSuccess={() => updated()}
        />
      ) : null}
      {bonusesOpen ? (
        <ClientBonusesDialog
          clientId={clientId}
          clientName={String(record.full_name ?? "")}
          onClose={() => setBonusesOpen(false)}
        />
      ) : null}
      {taskOpen && schema.permissions.actions.includes("WF-13") ? (
        <TaskSheet
          key={`${scope}:client-task`}
          open
          context={taskContext}
          onOpenChange={setTaskOpen}
          onChanged={() => updated()}
        />
      ) : null}
      {code ? (
        <CommandDialog
          key={`${scope}:${code}`}
          code={code}
          open
          initial={{
            clientId,
            ...(code === "WF-08" && record.first_source_id
              ? { sourceId: String(record.first_source_id) }
              : {}),
          }}
          onOpenChange={(open) => {
            if (!open) setCode("");
          }}
          onSuccess={() => updated()}
        />
      ) : null}
    </div>
  );
}

type DataBlock<T> = {
  state: "ready" | "loading" | "error" | "denied";
  value?: T;
  error?: string;
  onRetry?: () => void;
};
type Loyalty = ReturnType<typeof clientLoyaltyGroups>;
export type ClientWorkspaceSidebarProps = {
  client: RecordData;
  contacts: RecordData[];
  networkId: string;
  timeZone: string;
  metrics: DataBlock<RecordData | null>;
  loyalty: DataBlock<Loyalty>;
  contactsState: DataBlock<never>["state"];
  onContactsRetry?: () => void;
  onHistory: () => void;
  onProfile: () => void;
  onLoyalty: () => void;
  onBonuses?: () => void;
  onPhoneEdit?: (contact: RecordData) => void;
};

export function ClientWorkspaceSidebar({
  client,
  contacts,
  networkId,
  timeZone,
  metrics,
  loyalty,
  contactsState,
  onContactsRetry,
  onHistory,
  onProfile,
  onLoyalty,
  onBonuses,
  onPhoneEdit,
}: ClientWorkspaceSidebarProps) {
  const values = summaryContacts(contacts, networkId, client.recordID);
  const label = String(client.full_name ?? "").trim() || "Имя не указано";
  const extra = (
    <>
      <Separator />
      <WorkspaceStatistics block={metrics} timeZone={timeZone} />
      <Separator />
      <WorkspaceLoyalty
        block={loyalty}
        client={client}
        timeZone={timeZone}
        onOpen={onLoyalty}
        onBonuses={onBonuses}
      />
    </>
  );
  return (
    <Card className="min-w-0" size="sm">
      <CardHeader>
        <div className="flex min-w-0 items-center gap-3">
          <Avatar className="size-11 shrink-0">
            <AvatarFallback>
              <UserRound aria-hidden="true" />
            </AvatarFallback>
          </Avatar>
          <CardTitle className="min-w-0">
            <h3 className="wrap-anywhere">{label}</h3>
          </CardTitle>
        </div>
      </CardHeader>
      <CardContent className="flex min-w-0 flex-col gap-4">
        <WorkspaceBlock
          block={{ state: contactsState, onRetry: onContactsRetry }}
        >
          <div className="flex min-w-0 flex-col gap-2">
            {values.phones.map((phone) => (
              <WorkspacePhone
                key={phone.recordID}
                value={phone.value}
                label={phone.label}
                onEdit={
                  onPhoneEdit
                    ? () => {
                        const contact = contacts.find(
                          (value) => value.recordID === phone.recordID,
                        );
                        if (contact) onPhoneEdit(contact);
                      }
                    : undefined
                }
              />
            ))}
            {values.emails.map((email) => (
              <a
                key={email.recordID}
                href={`mailto:${email.value}`}
                className="min-w-0 wrap-anywhere text-sm underline-offset-4 hover:underline focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {email.label}
              </a>
            ))}
            {!values.phones.length ? (
              <p className="text-sm text-muted-foreground">Телефон не указан</p>
            ) : null}
          </div>
        </WorkspaceBlock>
        <div className="grid gap-2 sm:grid-cols-2 @4xl:grid-cols-1">
          <Button variant="outline" onClick={onProfile}>
            <UserRound aria-hidden="true" data-icon="inline-start" />
            Данные клиента
          </Button>
          <Button variant="outline" onClick={onHistory}>
            <History aria-hidden="true" data-icon="inline-start" />
            История посещений
          </Button>
        </div>
        <div className="hidden flex-col gap-4 @4xl:flex">{extra}</div>
        <details className="@4xl:hidden">
          <summary className="cursor-pointer rounded-sm py-2 font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            Статистика и лояльность
          </summary>
          <div className="flex min-w-0 flex-col gap-4 pt-3">{extra}</div>
        </details>
      </CardContent>
    </Card>
  );
}

function WorkspaceBlock({
  block,
  children,
}: {
  block: DataBlock<unknown>;
  children: ReactNode;
}) {
  if (block.state === "denied")
    return (
      <p className="text-sm text-muted-foreground">Нет доступа к данным</p>
    );
  if (block.state === "error")
    return (
      <ErrorState
        error={block.error || "Не удалось загрузить данные."}
        onRetry={block.onRetry}
      />
    );
  if (block.state === "loading") return <LoadingState />;
  return children;
}

function WorkspaceStatistics({
  block,
  timeZone,
}: {
  block: DataBlock<RecordData | null>;
  timeZone: string;
}) {
  const metric = block.value;
  return (
    <section
      className="flex min-w-0 flex-col gap-3"
      aria-label="Статистика клиента по сети"
    >
      <h4 className="font-semibold">Статистика по сети</h4>
      <WorkspaceBlock block={block}>
        <dl className="grid min-w-0 grid-cols-2 gap-x-4 gap-y-4">
          {[
            [
              "Последний визит",
              dateLabel(metric?.last_visit_at, timeZone, true),
            ],
            ["Оказанные визиты", summaryCount(metric?.visits_count)],
            ["Неявки", summaryCount(metric?.no_show_count)],
            ["Продано", money(metric?.sold_minor)],
            ["Оплачено", money(metric?.paid_minor)],
            ["Долг", money(metric?.outstanding_minor)],
            ["Аванс", money(metric?.unallocated_credit_minor)],
            ["Просрочено", money(metric?.overdue_minor)],
          ].map(([name, value]) => (
            <div key={name} className="min-w-0">
              <dt className="text-xs text-muted-foreground">{name}</dt>
              <dd className="mt-1 wrap-anywhere text-sm tabular-nums">
                {value}
              </dd>
            </div>
          ))}
        </dl>
        <dl className="flex min-w-0 flex-col gap-1">
          <dt className="text-xs text-muted-foreground">Данные на</dt>
          <dd className="text-sm tabular-nums">
            {dateLabel(metric?.data_as_of, timeZone, true)}
          </dd>
        </dl>
      </WorkspaceBlock>
    </section>
  );
}

function WorkspaceLoyalty({
  block,
  client,
  timeZone,
  onOpen,
  onBonuses,
}: {
  block: DataBlock<Loyalty>;
  client: RecordData;
  timeZone: string;
  onOpen: () => void;
  onBonuses?: () => void;
}) {
  return (
    <section
      className="flex min-w-0 flex-col gap-4"
      aria-label="Лояльность клиента"
    >
      <h4 className="font-semibold">Лояльность</h4>
      <dl>
        <div>
          <dt className="text-xs text-muted-foreground">Личная скидка</dt>
          <dd className="mt-1 text-sm tabular-nums">
            {minorToDecimal(client.personal_discount_bps)
              ? `${minorToDecimal(client.personal_discount_bps).replace(".", ",")}%`
              : "—"}
          </dd>
        </div>
      </dl>
      {onBonuses ? (
        <Button variant="outline" size="sm" onClick={onBonuses}>
          Бонусы
        </Button>
      ) : null}
      <WorkspaceBlock block={block}>
        <LoyaltyRows
          title="Абонементы"
          rows={block.value?.packages ?? []}
          timeZone={timeZone}
        />
        <LoyaltyRows
          title="Сертификаты"
          rows={block.value?.certificates ?? []}
          timeZone={timeZone}
        />
        {block.value?.other.length ? (
          <LoyaltyRows
            title="Другие продукты"
            rows={block.value.other}
            timeZone={timeZone}
          />
        ) : null}
        <Button variant="outline" size="sm" className="w-full" onClick={onOpen}>
          Все абонементы и сертификаты
        </Button>
      </WorkspaceBlock>
    </section>
  );
}

function LoyaltyRows({
  title,
  rows,
  timeZone,
}: {
  title: string;
  rows: ClientPackageRow[];
  timeZone: string;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <h5 className="font-medium">{title}</h5>
      {!rows.length ? (
        <p className="text-sm text-muted-foreground">Не найдены</p>
      ) : (
        <ul className="flex min-w-0 flex-col gap-3">
          {rows.slice(0, 5).map((row) => (
            <li
              key={row.recordID}
              className="flex min-w-0 flex-col gap-1 text-sm"
            >
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="font-medium wrap-anywhere">
                  № {row.number}
                </span>
                <Badge variant="secondary">{row.status}</Badge>
              </div>
              <span className="wrap-anywhere">{row.title}</span>
              {row.balancesUnavailable ? (
                <span className="text-muted-foreground">
                  Остаток недоступен
                </span>
              ) : (
                row.balances.map((balance, index) => (
                  <span key={index} className="wrap-anywhere tabular-nums">
                    {balance.label}:{" "}
                    {balance.amountMinor !== undefined
                      ? money(balance.amountMinor)
                      : balance.quantity}
                    {row.sourceBalance ? " (по источнику)" : ""}
                  </span>
                ))
              )}
              {row.expiry || row.expiryPending ? (
                <span className="text-muted-foreground">
                  {row.expiry
                    ? `До ${dateLabel(row.expiry, timeZone)}`
                    : row.expiryPending}
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function WorkspacePhone({
  value,
  label,
  onEdit,
}: {
  value: string;
  label: string;
  onEdit?: () => void;
}) {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">(
    "idle",
  );
  const alive = useRef(false);
  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      if (alive.current) setCopyState("copied");
    } catch {
      if (alive.current) setCopyState("failed");
    }
  }
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="flex min-w-0 items-center gap-1">
        <a
          href={`tel:${value}`}
          className="min-w-0 flex-1 wrap-anywhere text-sm underline-offset-4 hover:underline focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {label}
        </a>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Копировать телефон"
          onClick={() => void copy()}
        >
          {copyState === "copied" ? (
            <Check aria-hidden="true" />
          ) : (
            <Copy aria-hidden="true" />
          )}
        </Button>
        {onEdit ? (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Изменить телефон"
            onClick={onEdit}
          >
            <Pencil aria-hidden="true" />
          </Button>
        ) : null}
      </div>
      <span
        aria-live="polite"
        className={cn(
          "sr-only",
          copyState === "failed" && "not-sr-only text-sm text-destructive",
        )}
      >
        {copyState === "copied"
          ? "Телефон скопирован"
          : copyState === "failed"
            ? "Не удалось скопировать телефон. Выделите номер и скопируйте вручную."
            : ""}
      </span>
    </div>
  );
}
