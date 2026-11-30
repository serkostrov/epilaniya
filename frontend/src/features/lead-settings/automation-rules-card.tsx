"use client";

import { useEffect, useRef, useState } from "react";
import useSWR from "swr";
import { toast } from "sonner";
import { Plus, RefreshCw } from "lucide-react";
import { executeAction, fetcher } from "@/lib/api";
import type { RecordData } from "@/lib/types";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import {
  clearIntent,
  prepareIntent,
  persistIntent,
  readIntent,
  unknownOutcome,
  type Intent,
} from "@/features/commands/intent";
import { DataTable, type DataColumn } from "@/components/shared/data-table";
import { FilterBar } from "@/components/shared/filter-bar";
import { ErrorState, LoadingState } from "@/components/shared/async-state";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import {
  NativeSelect,
  NativeSelectOption,
} from "@/components/ui/native-select";
import {
  Card,
  CardHeader,
  CardTitle,
  CardAction,
  CardContent,
} from "@/components/ui/card";
import { AutomationRuleSheet } from "./automation-rule-sheet";
import { AutomationJournal } from "./automation-journal";
import {
  automationEffects,
  automationEvents,
  automationIntentCode,
  isAutomationSnapshot,
  pendingAutomationIntent,
  replaceAutomationRule,
  validAutomationRequest,
  type AutomationRule,
  type AutomationSnapshot,
} from "./automation-model";
import type { LeadPipeline, LeadStage } from "./lead-settings-page";

type RuleRecord = RecordData & { rule: AutomationRule };

export function AutomationRulesTable({
  rules,
  stages,
  disabled,
  onEdit,
}: {
  rules: AutomationRule[];
  stages: LeadStage[];
  disabled: boolean;
  onEdit: (rule: AutomationRule) => void;
}) {
  const records: RuleRecord[] = rules.map((rule) => ({
    recordID: rule.id,
    module: "lead_automation",
    revision: rule.version,
    rule,
  }));
  const columns: DataColumn<RuleRecord>[] = [
    {
      key: "name",
      label: "Правило",
      render: ({ rule }) => (
        <div className="flex min-w-0 flex-col gap-1">
          <span className="wrap-anywhere font-medium">{rule.name}</span>
          {rule.sourceRuleId ? (
            <span className="text-xs text-muted-foreground">
              Источник {rule.sourceRuleId}
            </span>
          ) : null}
        </div>
      ),
    },
    {
      key: "event",
      label: "Событие",
      render: ({ rule }) => automationEvents[rule.event],
    },
    {
      key: "stages",
      label: "Этапы",
      render: ({ rule }) => (
        <div className="flex flex-wrap gap-1">
          {rule.stageIds.map((id) => (
            <Badge key={id} variant="outline">
              {stages.find((stage) => stage.recordID === id)?.name ??
                `Недоступный этап ${id}`}
            </Badge>
          ))}
        </div>
      ),
    },
    {
      key: "effects",
      label: "Действия / задержка",
      render: ({ rule }) => (
        <div className="flex flex-col gap-1">
          <span>
            {rule.effects
              .map(
                (effect) =>
                  automationEffects[
                    effect.code as keyof typeof automationEffects
                  ] ?? `Сохранённое действие ${effect.code}`,
              )
              .join(", ") || "—"}
          </span>
          <span className="text-xs text-muted-foreground">
            {rule.anchor === "visit_start"
              ? "От начала визита"
              : rule.anchor === "product_expiry"
                ? "От окончания продукта"
                : "От события"}
            : {rule.anchor ? (rule.offsetMinutes ?? 0) : rule.delayMinutes} мин.
          </span>
        </div>
      ),
    },
    {
      key: "enabled",
      label: "Состояние / версия",
      render: ({ rule }) => (
        <div className="flex flex-col items-start gap-1">
          <Badge
            variant={
              rule.exclusionReason
                ? "warning"
                : rule.enabled
                  ? "success"
                  : "secondary"
            }
          >
            {rule.exclusionReason
              ? "Исключено"
              : rule.enabled
                ? "Включено"
                : "Отключено"}
          </Badge>
          {rule.exclusionReason ? (
            <span className="max-w-64 wrap-anywhere text-xs text-muted-foreground">
              {rule.exclusionReason}
            </span>
          ) : null}
          <span className="text-xs text-muted-foreground">
            Версия {rule.version}
          </span>
        </div>
      ),
    },
    {
      key: "edit",
      label: "",
      render: ({ rule }) => (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={disabled}
          onClick={() => onEdit(rule)}
          aria-label={`${rule.exclusionReason ? "Просмотреть" : "Изменить"} правило ${rule.name}`}
        >
          {rule.exclusionReason ? "Просмотреть" : "Изменить"}
        </Button>
      ),
    },
  ];
  return (
    <DataTable
      columns={columns}
      records={records}
      caption="Правила автоматизации сделок"
      emptyTitle="Правила не найдены"
      emptyDescription="Измените фильтры или добавьте правило."
    />
  );
}

function ruleTiming(rule: AutomationRule) {
  const event = automationEvents[rule.event];
  const delay = rule.delayMinutes
    ? `задержка ${rule.delayMinutes} мин`
    : "сразу";
  if (!rule.anchor) return `${event} · ${delay}`;
  const anchor =
    rule.anchor === "visit_start" ? "начало визита" : "окончание продукта";
  const offset = rule.offsetMinutes ?? 0;
  return `${event} · ${anchor} ${offset >= 0 ? "+" : "−"}${Math.abs(offset)} мин${rule.delayMinutes ? ` · ${delay}` : ""}`;
}

function AutomationBoard({
  stages,
  rules,
  disabled,
  onEdit,
  onAdd,
}: {
  stages: LeadStage[];
  rules: AutomationRule[];
  disabled: boolean;
  onEdit: (rule: AutomationRule) => void;
  onAdd: (stageId: string) => void;
}) {
  return (
    <div
      role="region"
      aria-label="Этапы воронки"
      tabIndex={0}
      className="min-w-0 overflow-x-auto rounded-xl pb-2 focus-visible:outline-2 focus-visible:outline-ring"
    >
      <div className="flex w-max min-w-full items-start gap-3">
        {stages.map((stage) => {
          const stageRules = rules.filter(
            (rule) => stage.recordID && rule.stageIds.includes(stage.recordID),
          );
          return (
            <section
              key={stage.recordID}
              aria-label={stage.name}
              className="flex w-64 shrink-0 flex-col gap-2 rounded-xl border bg-muted/35 p-2"
            >
              <div className="flex min-h-10 items-center gap-2 px-1">
                <h3 className="text-sm font-medium">
                  {stage.name}
                  {stage.active ? "" : " · отключён"}
                </h3>
                <Badge variant="secondary">{stageRules.length}</Badge>
              </div>
              {stageRules.map((rule) => (
                <Card size="sm" key={rule.id} className="gap-2">
                  <CardHeader className="gap-2">
                    <CardTitle>
                      <Button
                        type="button"
                        variant="ghost"
                        disabled={disabled}
                        className="h-auto w-full justify-start px-0 text-left whitespace-normal"
                        onClick={() => onEdit(rule)}
                      >
                        {rule.name}
                      </Button>
                    </CardTitle>
                    <div className="flex flex-wrap gap-1">
                      <Badge
                        variant={
                          rule.exclusionReason
                            ? "warning"
                            : rule.enabled
                              ? "success"
                              : "secondary"
                        }
                      >
                        {rule.exclusionReason
                          ? "Исключено"
                          : rule.enabled
                            ? "Включено"
                            : "Отключено"}
                      </Badge>
                      {Object.keys(rule.predicate).length > 0 && (
                        <Badge variant="outline">С условиями</Badge>
                      )}
                      {rule.stageIds.length > 1 && (
                        <Badge variant="secondary">Несколько этапов</Badge>
                      )}
                    </div>
                    {rule.exclusionReason && (
                      <p className="wrap-anywhere text-xs text-muted-foreground">
                        {rule.exclusionReason}
                      </p>
                    )}
                  </CardHeader>
                  <CardContent className="flex flex-col gap-2">
                    <p className="text-xs text-muted-foreground">
                      {ruleTiming(rule)}
                    </p>
                    <ol className="flex list-decimal flex-col gap-1 ps-5 text-sm">
                      {rule.effects.map((effect, index) => (
                        <li key={index}>
                          {automationEffects[
                            effect.code as keyof typeof automationEffects
                          ] ?? `Сохранённое действие ${effect.code}`}
                        </li>
                      ))}
                    </ol>
                  </CardContent>
                </Card>
              ))}
              <Button
                type="button"
                variant="ghost"
                className="justify-start"
                disabled={disabled || !stage.recordID}
                aria-label={`Добавить правило на этап «${stage.name}»`}
                onClick={() => stage.recordID && onAdd(stage.recordID)}
              >
                <Plus data-icon="inline-start" />
                Добавить правило
              </Button>
            </section>
          );
        })}
      </div>
    </div>
  );
}

export function AutomationRulesCard() {
  const workspace = useWorkspace();
  return (
    <AutomationRulesSession
      key={`${workspace.identity.userId}:${workspace.networkId}:${workspace.branchId}`}
    />
  );
}

function AutomationRulesSession() {
  const workspace = useWorkspace();
  const canManage = workspace.schema.permissions.actions.includes("WF-24");
  const key = `/v1/lead-pipeline?networkId=${encodeURIComponent(workspace.networkId)}`;
  const data = useSWR<LeadPipeline>(canManage ? key : null, fetcher);
  const scope = {
    userId: workspace.identity.userId,
    networkId: workspace.networkId,
    code: automationIntentCode(workspace.branchId),
  };
  const [editor, setEditor] = useState<{
    rule: AutomationRule;
    version: string;
  }>();
  const [pipelineCode, setPipelineCode] = useState("");
  const [intent, setIntent] = useState<Intent | null>(null);
  const [storageError, setStorageError] = useState("");
  const [storageReady, setStorageReady] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [filters, setFilters] = useState<Record<string, string>>({
    q: "",
    event: "",
    enabled: "",
  });
  const alive = useRef(false);
  const sending = useRef(false);
  useEffect(() => {
    alive.current = true;
    try {
      setIntent(readIntent(sessionStorage, scope, validAutomationRequest));
      setStorageReady(true);
    } catch (failure) {
      setStorageError(
        failure instanceof Error
          ? failure.message
          : "Безопасный повтор недоступен.",
      );
    }
    return () => {
      alive.current = false;
    };
    // This session is keyed by user, network, and branch, including the persisted intent scope.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const snapshot = isAutomationSnapshot(data.data?.automation)
    ? data.data.automation
    : undefined;
  const unknown = intent?.state === "unknown";
  const disabled =
    !canManage || busy || !!unknown || !storageReady || !!storageError;
  const filtered =
    snapshot?.rules.filter(
      (rule) =>
        (!filters.q ||
          `${rule.name} ${rule.sourceRuleId}`
            .toLocaleLowerCase("ru")
            .includes(filters.q.toLocaleLowerCase("ru"))) &&
        (!filters.event || rule.event === filters.event) &&
        (!filters.enabled ||
          (filters.enabled === "excluded"
            ? !!rule.exclusionReason
            : filters.enabled === "on"
              ? rule.enabled && !rule.exclusionReason
              : !rule.enabled && !rule.exclusionReason)),
    ) ?? [];
  const pipelines = Array.from(
    new Map(
      (data.data?.stages ?? []).map((stage) => [
        stage.pipelineCode ?? "default",
        stage.pipelineName ?? "База клиентов",
      ]),
    ).entries(),
  );
  const selectedPipeline = pipelines.some(([code]) => code === pipelineCode)
    ? pipelineCode
    : (pipelines[0]?.[0] ?? "");
  const pipelineStages = (data.data?.stages ?? []).filter(
    (stage) => (stage.pipelineCode ?? "default") === selectedPipeline,
  );
  function open(rule?: AutomationRule, stageId?: string) {
    if (disabled || !snapshot) return;
    setError("");
    setEditor({
      version: snapshot.version,
      rule: rule
        ? structuredClone(rule)
        : {
            id: `rule-${crypto.randomUUID()}`,
            name: "",
            event: "stage_entered",
            stageIds: stageId ? [stageId] : [],
            predicate: {},
            delayMinutes: 0,
            effects: [],
            enabled: false,
            version: 1,
          },
    });
  }
  async function send(rule?: AutomationRule) {
    if (
      !canManage ||
      sending.current ||
      !storageReady ||
      storageError ||
      (!snapshot && !unknown)
    )
      return;
    let operation: Intent | null = null;
    if (rule && editor && !unknown)
      setEditor({ ...editor, rule: structuredClone(rule) });
    sending.current = true;
    setBusy(true);
    setError("");
    try {
      const request =
        unknown && intent
          ? intent.request
          : {
              networkId: workspace.networkId,
              mode: "lead_automation_rules",
              expectedVersion: editor?.version ?? "",
              rules:
                rule && editor
                  ? replaceAutomationRule(snapshot!, rule, editor.version)
                  : [],
            };
      if (!validAutomationRequest(request) || (!unknown && (!rule || !editor)))
        throw new Error(
          "Не удалось подготовить правило. Откройте актуальную версию.",
        );
      operation = prepareIntent(
        scope,
        request,
        pendingAutomationIntent(intent),
      );
      persistIntent(sessionStorage, operation);
      setIntent(operation);
      const result = await executeAction(
        "WF-24",
        operation.request,
        operation.key,
      );
      const saved = result.result?.automationRules;
      if (!result.ok || !isAutomationSnapshot(saved))
        throw new Error(
          "Сервер не подтвердил сохранение правил. Повторите исходную операцию.",
        );
      clearIntent(sessionStorage, scope);
      if (!alive.current) return;
      setIntent(null);
      setEditor(undefined);
      await data.mutate(
        (current) => (current ? { ...current, automation: saved } : current),
        false,
      );
      if (alive.current) {
        toast.success("Правило сохранено");
        void data.mutate();
      }
    } catch (failure) {
      if (operation && !unknownOutcome(failure)) {
        const rejected = { ...operation, state: "rejected" as const };
        try {
          persistIntent(sessionStorage, rejected);
          if (alive.current) setIntent(rejected);
        } catch (storageFailure) {
          if (alive.current)
            setStorageError(
              storageFailure instanceof Error
                ? storageFailure.message
                : "Не удалось сохранить результат операции.",
            );
        }
      }
      if (alive.current)
        setError(
          failure instanceof Error
            ? failure.message
            : "Не удалось сохранить правило.",
        );
    } finally {
      sending.current = false;
      if (alive.current) setBusy(false);
    }
  }
  return (
    <>
      <Card>
        <CardHeader className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle>Автоматизации</CardTitle>
          <CardAction>
            <div className="flex gap-2">
              <Button
                type="button"
                variant="outline"
                size="icon-sm"
                aria-label="Обновить автоматизации"
                disabled={busy}
                onClick={() => void data.mutate()}
              >
                <RefreshCw aria-hidden />
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={disabled || !snapshot}
                onClick={() => open()}
              >
                <Plus aria-hidden data-icon="inline-start" />
                Добавить автоматизацию
              </Button>
            </div>
          </CardAction>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {storageError ? (
            <Alert variant="destructive">
              <AlertTitle>Безопасный повтор недоступен</AlertTitle>
              <AlertDescription>{storageError}</AlertDescription>
            </Alert>
          ) : null}
          {unknown ? (
            <Alert>
              <AlertTitle>Итог сохранения неизвестен</AlertTitle>
              <AlertDescription className="flex flex-col items-start gap-2">
                Повтор отправит исходный набор правил в прежнем контексте с тем
                же ключом операции.
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy || !!storageError}
                  onClick={() => void send()}
                >
                  Повторить исходный запрос
                </Button>
              </AlertDescription>
            </Alert>
          ) : null}
          {error && (!editor || unknown) ? (
            <Alert variant="destructive" role="alert">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : null}
          {data.error ? (
            <ErrorState
              error={String(data.error.message ?? data.error)}
              onRetry={() => void data.mutate()}
            />
          ) : !data.data ? (
            <LoadingState />
          ) : !snapshot ? (
            <ErrorState
              error="Сервер не предоставил конфигурацию автоматизаций. Обновите данные после установки domain-модуля."
              onRetry={() => void data.mutate()}
            />
          ) : (
            <>
              <FilterBar
                fields={[
                  {
                    id: "q",
                    type: "text",
                    label: "Поиск правила",
                    placeholder: "Название или источник…",
                  },
                  {
                    id: "event",
                    type: "select",
                    label: "Событие",
                    options: Object.entries(automationEvents).map(
                      ([value, label]) => ({ value, label }),
                    ),
                  },
                  {
                    id: "enabled",
                    type: "select",
                    label: "Состояние",
                    options: [
                      { value: "on", label: "Включено" },
                      { value: "off", label: "Отключено" },
                      { value: "excluded", label: "Исключено" },
                    ],
                  },
                ]}
                value={filters}
                onChange={setFilters}
              />
              {pipelines.length > 0 && (
                <>
                  <label
                    htmlFor="automation-pipeline"
                    className="text-sm font-medium"
                  >
                    Воронка
                  </label>
                  <NativeSelect
                    id="automation-pipeline"
                    value={selectedPipeline}
                    onChange={(event) => setPipelineCode(event.target.value)}
                  >
                    {pipelines.map(([code, name]) => (
                      <NativeSelectOption key={code} value={code}>
                        {name}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                  <AutomationBoard
                    stages={pipelineStages}
                    rules={filtered}
                    disabled={disabled}
                    onEdit={open}
                    onAdd={(stageId) => open(undefined, stageId)}
                  />
                </>
              )}
              <details>
                <summary className="cursor-pointer text-sm font-medium">
                  Все правила
                </summary>
                <div className="pt-3">
                  <AutomationRulesTable
                    rules={filtered}
                    stages={data.data.stages}
                    disabled={disabled}
                    onEdit={open}
                  />
                </div>
              </details>
              <Badge variant="outline" className="self-start">
                Версия набора {snapshot.version.slice(0, 12)}
              </Badge>
            </>
          )}
        </CardContent>
      </Card>
      <AutomationJournal />
      {editor && data.data && (!unknown || busy) ? (
        <AutomationRuleSheet
          key={`${editor.rule.id}:${editor.version}`}
          initial={editor.rule}
          activationAllowed={snapshot?.activationAllowed === true}
          stages={data.data.stages}
          roles={data.data.roles}
          version={editor.version}
          busy={busy}
          error={error}
          onClose={() => {
            if (!busy) setEditor(undefined);
          }}
          onSave={(rule) => void send(rule)}
        />
      ) : null}
    </>
  );
}
