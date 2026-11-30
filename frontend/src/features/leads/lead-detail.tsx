"use client";

import { useMemo, useRef, useState } from "react";
import useSWR from "swr";
import dynamic from "next/dynamic";
import {
  CalendarPlus,
  ChevronDown,
  ChevronLeft,
  ShoppingBag,
} from "lucide-react";
import { api, ApiError, fetcher } from "@/lib/api";
import type { FieldDefinition, RecordData } from "@/lib/types";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ErrorState, LoadingState } from "@/components/shared/async-state";
import { LeadWorkspace } from "@/features/communications/lead-workspace";
import { SipoutLeadCallAction } from "@/features/communications/sipout-lead-call-action";
import { RecordValue } from "@/features/records/record-value";
import { presentationFieldValueVisibility } from "@/features/records/presentation";
import { ReferenceLabel } from "@/features/records/reference-picker";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { LeadProductPicker } from "./lead-product-picker";
import { LeadVisits } from "./lead-visits";
import type { LeadBoardTransition } from "./lead-board";

const RecordEditorDialog = dynamic(
  () =>
    import("@/features/records/record-editor").then(
      (module) => module.RecordEditor,
    ),
  { ssr: false },
);
const CalendarClientDetail = dynamic(
  () =>
    import("@/features/calendar/calendar-client-detail").then(
      (module) => module.CalendarClientDetail,
    ),
  { ssr: false },
);

type FieldProps = {
  name: string;
  label: string;
  value: unknown;
  fields: FieldDefinition[];
};

function LeadField({ name, label, value, fields }: FieldProps) {
  const field =
    fields.find((item) => item.name === name) ??
    ({ name, label, logical_type: "S" } as FieldDefinition);
  return (
    <div className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-2">
      <dt className="text-sm text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words text-sm">
        <RecordValue field={field} value={value} />
      </dd>
    </div>
  );
}

export function getLeadDetailKey(
  workspace: ReturnType<typeof useWorkspace>,
  leadId: string,
  minimumRevision?: number,
) {
  return [
    "lead-detail",
    workspace.identity.userId,
    workspace.networkId,
    workspace.branchId,
    leadId,
    minimumRevision ?? null,
    JSON.stringify([workspace.schema.actor, workspace.schema.permissions]),
  ] as const;
}

function transitionActionLabel(
  transition: LeadBoardTransition,
  matches: LeadBoardTransition[],
) {
  const name = transition.name?.trim();
  const descriptive =
    name && name !== "Перевести на этап" && name !== transition.to_state_name;
  if (matches.length === 1) return descriptive ? name : undefined;
  if (
    descriptive &&
    !matches.some(
      (other) => other !== transition && other.name?.trim() === name,
    )
  ) {
    return name;
  }
  return transition.action_code;
}

type LeadDetailProps = {
  leadId: string;
  preview?: { stageId: string; revision: number };
  portalContainer: HTMLElement;
  stages: RecordData[];
  availableTransitions: (lead: RecordData) => LeadBoardTransition[];
  onClose: () => void;
  onReturnFocus: () => void;
  onCommand: (code: string, initial: Record<string, unknown>) => void;
};

function ScopedLeadDetail({
  leadId,
  preview,
  portalContainer,
  stages,
  availableTransitions,
  onClose,
  onReturnFocus,
  onCommand,
}: LeadDetailProps) {
  const workspace = useWorkspace();
  const [edit, setEdit] = useState(false);
  const [clientId, setClientId] = useState("");
  const clientTriggerRef = useRef<HTMLButtonElement>(null);
  const [editRefreshing, setEditRefreshing] = useState(false);
  const [editError, setEditError] = useState<string>();
  const [sourceOpen, setSourceOpen] = useState(false);
  const [productsVisited, setProductsVisited] = useState(false);
  const latest = useSWR<RecordData>(
    getLeadDetailKey(workspace, leadId, preview?.revision),
    async () => {
      const fresh = await api<RecordData>(
        `/v1/records/leads/${leadId}?networkId=${workspace.networkId}`,
      );
      if (
        fresh.module !== "leads" ||
        fresh.recordID !== leadId ||
        fresh.network_id !== workspace.networkId ||
        (fresh.branch_id &&
          !workspace.branches.some(
            (branch) => branch.recordID === fresh.branch_id,
          ))
      )
        throw new ApiError(403, "LEAD_SCOPE", "Нет доступа к сделке");
      if (preview && fresh.revision < preview.revision)
        throw new Error("Сервер вернул устаревшую версию сделки");
      return fresh;
    },
    { keepPreviousData: false },
  );
  const accessLost =
    (latest.error instanceof ApiError &&
      [401, 403, 404].includes(latest.error.status)) ||
    (latest.data?.branch_id &&
      !workspace.branches.some(
        (branch) => branch.recordID === latest.data?.branch_id,
      ));
  const lead = accessLost ? undefined : latest.data;
  const clientOpen = Boolean(lead && clientId);
  const loadError =
    !lead &&
    (latest.error?.message ?? (accessLost ? "Нет доступа к сделке" : ""));
  const module = workspace.schema.modules.find(
    (item) => item.handle === "leads",
  );
  const touchpoint = useSWR<RecordData>(
    sourceOpen && lead?.touchpoint_id
      ? `/v1/records/touchpoints/${String(lead.touchpoint_id)}?networkId=${workspace.networkId}`
      : null,
    fetcher,
  );
  const stageId = loadError
    ? undefined
    : lead
      ? lead.stage_id
      : preview?.stageId;
  const stage = stages.find((item) => item.recordID === String(stageId));
  const stageName =
    stageId || lead
      ? String(stage?.name ?? stage?.code ?? stageId ?? "Этап не указан")
      : "";
  const actionCodes = workspace.schema.permissions.actions;
  const transitionsByTarget = new Map<string, LeadBoardTransition[]>();
  for (const transition of lead ? availableTransitions(lead) : []) {
    const matches = transitionsByTarget.get(transition.to_state_id) ?? [];
    matches.push(transition);
    transitionsByTarget.set(transition.to_state_id, matches);
  }
  const pipelineStage =
    stage ?? stages.find((item) => transitionsByTarget.has(item.recordID));
  const pipelineStages = pipelineStage
    ? stages.filter(
        (item) =>
          (item.pipeline_code ?? "default") ===
          (pipelineStage.pipeline_code ?? "default"),
      )
    : [];
  const fields = module?.fields ?? [];
  const canEdit = Boolean(
    module && workspace.schema.permissions.editableModules.includes("leads"),
  );
  async function openEditor() {
    if (editRefreshing) return;
    setEditError(undefined);
    setEditRefreshing(true);
    try {
      const fresh = await latest.mutate();
      if (!fresh?.recordID) {
        throw new Error("Сервер не вернул актуальную сделку");
      }
      setEdit(true);
    } catch (error) {
      setEditError(
        error instanceof Error
          ? error.message
          : "Не удалось загрузить актуальную сделку",
      );
    } finally {
      setEditRefreshing(false);
    }
  }
  const commandInitial = useMemo(
    () => ({
      clientId: String(lead?.client_id ?? ""),
      leadId,
      ...(lead?.branch_id ? { branchId: String(lead.branch_id) } : {}),
      ...(lead?.source_id ? { sourceId: String(lead.source_id) } : {}),
      ...(lead?.preferred_service_id
        ? {
            items: [
              {
                serviceId: String(lead.preferred_service_id),
                quantity: "1",
              },
            ],
          }
        : {}),
    }),
    [lead, leadId],
  );
  const saleInitial = useMemo(
    () => ({
      ...commandInitial,
      ...(lead?.preferred_service_id
        ? {
            items: [
              {
                kind: "service",
                serviceId: String(lead.preferred_service_id),
                quantity: "1",
              },
            ],
          }
        : {}),
    }),
    [commandInitial, lead?.preferred_service_id],
  );
  return (
    <>
      <Sheet
        open
        modal={false}
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
      >
        <SheetContent
          side="right"
          portalContainer={portalContainer}
          data-lead-panel
          aria-describedby={undefined}
          showCloseButton={false}
          className="left-(--shell-sidebar-width) gap-0 overflow-hidden overscroll-contain p-0 duration-150 data-[side=right]:w-auto data-[side=right]:sm:max-w-none motion-reduce:animate-none"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            onReturnFocus();
          }}
          onEscapeKeyDown={(event) => {
            if (clientOpen) {
              event.preventDefault();
              setClientId("");
            } else if (lead && edit) event.preventDefault();
          }}
          onInteractOutside={(event) => event.preventDefault()}
        >
          <div
            hidden={clientOpen}
            inert={clientOpen}
            aria-hidden={clientOpen}
            className="grid min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain lg:grid-cols-[minmax(18rem,1fr)_minmax(0,2fr)] lg:overflow-hidden"
          >
            <aside
              aria-label="Данные сделки"
              className="flex min-h-0 min-w-0 flex-col border-b bg-card lg:border-r lg:border-b-0"
            >
              <SheetHeader className="shrink-0 gap-2 bg-foreground px-4 py-4 text-background">
                <div className="flex min-w-0 items-center gap-2">
                  <SheetClose asChild>
                    <Button
                      type="button"
                      variant="outline"
                      size="icon"
                      className="shrink-0 text-foreground"
                      aria-label="Закрыть"
                      title="Назад к сделкам"
                    >
                      <ChevronLeft aria-hidden="true" />
                    </Button>
                  </SheetClose>
                  <SheetTitle className="text-lg wrap-anywhere text-background">
                    Сделка №{leadId}
                  </SheetTitle>
                </div>
                {pipelineStage ? (
                  <p className="text-xs text-background/80">
                    {String(pipelineStage.pipeline_name ?? "База клиентов")}
                  </p>
                ) : null}
                {lead && transitionsByTarget.size ? (
                  <DropdownMenu modal={false}>
                    <DropdownMenuTrigger asChild>
                      <Button
                        type="button"
                        variant="outline"
                        className="h-auto min-h-9 w-full min-w-0 justify-between text-left whitespace-normal text-foreground"
                        aria-label={`Этап сделки «${stageName}»`}
                      >
                        <span className="min-w-0 wrap-anywhere">
                          {stageName}
                        </span>
                        <ChevronDown
                          data-icon="inline-end"
                          aria-hidden="true"
                        />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent>
                      <DropdownMenuGroup>
                        {pipelineStages.flatMap((item) => {
                          const matches =
                            transitionsByTarget.get(String(item.recordID)) ??
                            [];
                          const current =
                            String(item.recordID) === String(stageId);
                          const targetName = String(
                            item.name ?? item.code ?? item.recordID,
                          );
                          if (current || !matches.length) {
                            return [
                              <DropdownMenuItem key={item.recordID} disabled>
                                {targetName}
                                {current ? " ✓" : ""}
                              </DropdownMenuItem>,
                            ];
                          }
                          return matches.map((transition) => {
                            const actionLabel = transitionActionLabel(
                              transition,
                              matches,
                            );
                            return (
                              <DropdownMenuItem
                                key={`${transition.recordID}:${transition.action_code}`}
                                className="min-h-9 items-start px-2 py-2"
                                onSelect={() =>
                                  onCommand("WF-03", {
                                    leadId,
                                    stateId: String(transition.to_state_id),
                                    actionCode: String(
                                      transition.action_code ?? "",
                                    ),
                                    expectedRevision: lead.revision,
                                  })
                                }
                              >
                                <span className="min-w-0 wrap-anywhere">
                                  <span className="block">{targetName}</span>
                                  {actionLabel ? (
                                    <span className="block text-xs text-muted-foreground">
                                      {actionLabel}
                                    </span>
                                  ) : null}
                                </span>
                              </DropdownMenuItem>
                            );
                          });
                        })}
                      </DropdownMenuGroup>
                    </DropdownMenuContent>
                  </DropdownMenu>
                ) : stageName ? (
                  <p className="text-sm font-medium wrap-anywhere">
                    {stageName}
                  </p>
                ) : null}
                {pipelineStages.length > 1 ? (
                  <div className="flex gap-1" aria-hidden="true">
                    {pipelineStages.map((item) => (
                      <span
                        key={item.recordID}
                        className={
                          item.recordID === stage?.recordID
                            ? "h-1 flex-1 rounded-full bg-sidebar-primary"
                            : "h-1 flex-1 rounded-full bg-background/25"
                        }
                      />
                    ))}
                  </div>
                ) : null}
              </SheetHeader>
              {lead ? (
                <Tabs
                  defaultValue="details"
                  onValueChange={(value) => {
                    if (value === "products") setProductsVisited(true);
                  }}
                  className="min-w-0 gap-0 lg:min-h-0 lg:flex-1"
                >
                  <div className="shrink-0 border-b px-3 py-2">
                    <TabsList aria-label="Разделы сделки">
                      <TabsTrigger value="details">Основное</TabsTrigger>
                      <TabsTrigger value="visits">Визиты</TabsTrigger>
                      <TabsTrigger value="products">Абонементы</TabsTrigger>
                    </TabsList>
                  </div>
                  <TabsContent
                    value="details"
                    className="flex min-w-0 flex-col gap-4 px-4 py-4 data-[state=inactive]:hidden lg:min-h-0 lg:overflow-y-auto lg:overscroll-contain"
                  >
                    <dl className="flex flex-col gap-3">
                      <div className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-2">
                        <dt className="text-sm text-muted-foreground">
                          Клиент
                        </dt>
                        <dd className="min-w-0">
                          {lead.client_id ? (
                            <Button
                              ref={clientTriggerRef}
                              type="button"
                              variant="link"
                              className="h-auto max-w-full justify-start p-0 text-left whitespace-normal"
                              onClick={() =>
                                setClientId(String(lead.client_id))
                              }
                              disabled={editRefreshing}
                            >
                              <span className="min-w-0 wrap-anywhere">
                                <ReferenceLabel
                                  module="clients"
                                  value={lead.client_id}
                                />
                              </span>
                            </Button>
                          ) : (
                            <span className="text-sm text-muted-foreground">
                              Клиент не указан
                            </span>
                          )}
                        </dd>
                      </div>
                      {[
                        "responsible_employee_id",
                        "branch_id",
                        "source_id",
                        "origin",
                        "preferred_service_id",
                        "preferred_at",
                        "next_contact_at",
                        "closed_at",
                      ].map((name) => {
                        const field = fields.find((item) => item.name === name);
                        return field &&
                          (name === "responsible_employee_id" ||
                            presentationFieldValueVisibility(
                              name,
                              lead[name],
                            )) ? (
                          <LeadField
                            key={name}
                            name={name}
                            label={field.label}
                            value={lead[name]}
                            fields={fields}
                          />
                        ) : null;
                      })}
                      {lead.source_system === "amocrm" &&
                      fields.some(
                        (field) => field.name === "source_planned_budget_minor",
                      ) ? (
                        <LeadField
                          name="source_planned_budget_minor"
                          label="Плановый бюджет сделки"
                          value={lead.source_planned_budget_minor}
                          fields={fields}
                        />
                      ) : null}
                      <LeadField
                        name="note"
                        label="Комментарий"
                        value={lead.note}
                        fields={fields}
                      />
                    </dl>
                    <div className="flex min-w-0 flex-wrap items-center gap-2 [&_[data-slot=badge]]:max-w-full [&_[data-slot=badge]]:whitespace-normal">
                      {canEdit ? (
                        <Button
                          type="button"
                          variant="outline"
                          onClick={() => void openEditor()}
                          disabled={editRefreshing}
                        >
                          {editRefreshing ? "Загрузка…" : "Редактировать"}
                        </Button>
                      ) : null}
                      <SipoutLeadCallAction
                        leadId={String(lead.recordID)}
                        clientId={String(lead.client_id ?? "")}
                      />
                      {actionCodes.includes("WF-08") ? (
                        <Button
                          type="button"
                          variant="outline"
                          onClick={() => onCommand("WF-08", saleInitial)}
                        >
                          <ShoppingBag data-icon="inline-start" />
                          Продажа и оплата
                        </Button>
                      ) : null}
                    </div>
                    {editError ? (
                      <ErrorState
                        title="Не удалось открыть редактор"
                        error={editError}
                        onRetry={() => void openEditor()}
                      />
                    ) : null}
                    <details
                      className="border-t pt-3"
                      onToggle={(event) =>
                        setSourceOpen(event.currentTarget.open)
                      }
                    >
                      <summary className="w-fit cursor-pointer font-medium">
                        Источник и UTM
                      </summary>
                      <div className="mt-3">
                        {touchpoint.error ? (
                          <ErrorState
                            error={touchpoint.error.message}
                            onRetry={() => void touchpoint.mutate()}
                          />
                        ) : touchpoint.data ? (
                          <dl className="flex flex-col gap-3">
                            {[
                              ["raw_source", "Источник как получен"],
                              ["utm_source", "UTM source"],
                              ["utm_medium", "UTM medium"],
                              ["utm_campaign", "UTM campaign"],
                              ["utm_content", "UTM content"],
                              ["utm_term", "UTM term"],
                            ].map(([name, label]) => (
                              <div
                                key={name}
                                className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-2"
                              >
                                <dt className="text-muted-foreground">
                                  {label}
                                </dt>
                                <dd className="min-w-0 wrap-anywhere">
                                  {String(touchpoint.data?.[name] ?? "—")}
                                </dd>
                              </div>
                            ))}
                          </dl>
                        ) : (
                          <span className="text-muted-foreground">
                            {lead.touchpoint_id
                              ? "Загрузка…"
                              : "Касание не указано"}
                          </span>
                        )}
                      </div>
                    </details>
                  </TabsContent>
                  <TabsContent
                    value="visits"
                    className="flex min-w-0 flex-col items-start gap-4 px-4 py-4 data-[state=inactive]:hidden lg:min-h-0 lg:overflow-y-auto lg:overscroll-contain"
                  >
                    <dl>
                      <LeadVisits lead={lead} />
                    </dl>
                    {actionCodes.includes("WF-04") ? (
                      <Button
                        type="button"
                        onClick={() =>
                          onCommand("WF-04", {
                            ...commandInitial,
                            expectedLeadRevision: lead.revision,
                          })
                        }
                      >
                        <CalendarPlus data-icon="inline-start" />
                        Создать визит
                      </Button>
                    ) : null}
                  </TabsContent>
                  <TabsContent
                    value="products"
                    forceMount
                    className="min-w-0 px-4 py-4 data-[state=inactive]:hidden lg:min-h-0 lg:overflow-y-auto lg:overscroll-contain"
                  >
                    {productsVisited ? (
                      <LeadProductPicker
                        lead={lead}
                        onSaved={() => void latest.mutate()}
                      />
                    ) : null}
                  </TabsContent>
                </Tabs>
              ) : loadError ? (
                <div className="p-4">
                  <ErrorState
                    title="Не удалось открыть сделку"
                    error={loadError}
                    onRetry={() => void latest.mutate()}
                  />
                </div>
              ) : (
                <LoadingState label="Загрузка сделки" />
              )}
            </aside>
            {!loadError ? (
              <LeadWorkspace
                leadId={leadId}
                lead={lead}
                onChanged={() => void latest.mutate()}
              />
            ) : null}
          </div>
        </SheetContent>
      </Sheet>
      {lead && clientId ? (
        <CalendarClientDetail
          clientId={clientId}
          currentLeadId={lead.recordID}
          onClientRelinked={setClientId}
          onClose={() => setClientId("")}
          onBack={() => setClientId("")}
          backLabel="К сделке"
          onReturnFocus={() => {
            requestAnimationFrame(() =>
              clientTriggerRef.current?.focus({ preventScroll: true }),
            );
          }}
          onRefresh={() => void latest.mutate()}
        />
      ) : null}
      {lead && module && edit ? (
        <RecordEditorDialog
          module={module}
          current={lead}
          open={edit}
          onOpenChange={setEdit}
          onSuccess={() => void latest.mutate()}
        />
      ) : null}
    </>
  );
}

export function LeadDetail(props: LeadDetailProps) {
  const workspace = useWorkspace();
  return (
    <ScopedLeadDetail
      key={JSON.stringify(getLeadDetailKey(workspace, props.leadId))}
      {...props}
    />
  );
}
