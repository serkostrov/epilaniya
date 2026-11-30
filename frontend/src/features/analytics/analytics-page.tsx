"use client";

import dynamic from "next/dynamic";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useId, useMemo, useState } from "react";
import useSWR from "swr";
import { CalendarDays, ExternalLink, Play } from "lucide-react";
import { api, fetcher, recordPath } from "@/lib/api";
import { dateLabel, money, minorToDecimal } from "@/lib/format";
import type {
  ModuleDefinition,
  RecordData,
  RecordPage,
  Schema,
} from "@/lib/types";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { SectionPage } from "@/features/pages/section-page";
import { RecordList } from "@/features/records/record-list";
import { RecordDetail } from "@/features/records/record-detail";
import { ReferenceLabel } from "@/features/records/reference-picker";
import { PageHeader } from "@/components/shared/page-header";
import {
  LoadingState,
  ErrorState,
  EmptyState,
} from "@/components/shared/async-state";
import { Pagination } from "@/components/shared/pagination";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  NativeSelect,
  NativeSelectOption,
} from "@/components/ui/native-select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { actionLabels } from "@/features/records/catalog";

const CommandDialog = dynamic(
  () =>
    import("@/features/commands/command-dialog").then(
      (module) => module.CommandDialog,
    ),
  { ssr: false },
);

type JsonObject = Record<string, unknown>;
type CalculationRun = RecordData & {
  kind?: unknown;
  state?: unknown;
  period_from?: unknown;
  period_to?: unknown;
  scope_json?: unknown;
  policy_versions_json?: unknown;
  result_summary_json?: unknown;
  finished_at?: unknown;
  activated_at?: unknown;
};
type AnalyticsRow = {
  channel_id?: unknown;
  branch_id?: unknown;
  value?: unknown;
  reason?: unknown;
  variables?: unknown;
  details?: unknown;
  detailsTruncated?: unknown;
  formula?: unknown;
};
type AnalyticsReport = {
  metric_id?: unknown;
  code?: unknown;
  policy_id?: unknown;
  basis?: unknown;
  rows?: unknown;
  total_minor?: unknown;
};
type Metric = RecordData & {
  code?: unknown;
  name?: unknown;
  basis?: unknown;
  period_basis?: unknown;
  dimensions_json?: unknown;
  format_json?: unknown;
};

const TOUCHPOINT_COLUMNS = [
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_content",
  "utm_term",
  "source_system",
  "client_id",
  "lead_id",
  "occurred_at",
];

const touchpointsDefinition = {
  module: "touchpoints",
  title: "Касания",
  description: "",
  columns: TOUCHPOINT_COLUMNS,
  dateField: "occurred_at",
} as const;

const basisLabels: Record<string, string> = {
  sales: "Продажи",
  cash: "Деньги",
  revenue: "Выручка",
  debt: "Долг",
};

const periodLabels: Record<string, string> = {
  cash_date: "Дата денег",
  sale_date: "Дата продажи",
  service_date: "Дата услуги",
  accrual_date: "Дата начисления",
};

function objectValue(value: unknown): JsonObject {
  if (value && typeof value === "object" && !Array.isArray(value))
    return value as JsonObject;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as JsonObject)
        : {};
    } catch {
      return {};
    }
  }
  return {};
}

function arrayValue(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function textValue(value: unknown, fallback = "—") {
  return value === undefined || value === null || value === ""
    ? fallback
    : String(value);
}

function runLabel(run: CalculationRun) {
  const kind = run.kind === "analytics" ? "Аналитика" : "Атрибуция";
  const period = `${textValue(run.period_from)} — ${textValue(run.period_to)}`;
  return `${kind} · ${period} · ${textValue(run.recordID)}`;
}

function stateLabel(value: unknown) {
  return (
    (
      {
        succeeded: "Готов",
        running: "Выполняется",
        queued: "В очереди",
        failed: "Ошибка",
        cancelled: "Отменён",
      } as Record<string, string>
    )[String(value)] ?? textValue(value)
  );
}

function stateTone(
  value: unknown,
): "success" | "danger" | "warning" | "neutral" {
  if (value === "succeeded") return "success";
  if (value === "failed") return "danger";
  if (value === "running" || value === "queued") return "warning";
  return "neutral";
}

function factLabel(entity: unknown, id: unknown) {
  return `${textValue(entity)} · ${textValue(id)}`;
}

function readableModule(
  schema: Schema,
  handle: unknown,
): ModuleDefinition | undefined {
  const value = String(handle ?? "");
  const module = schema.modules.find((item) => item.handle === value);
  if (
    !module ||
    (schema.permissions.readableModules &&
      !schema.permissions.readableModules.includes(module.handle))
  )
    return undefined;
  return module;
}

function FactButton({
  entity,
  id,
  schema,
  onOpen,
}: {
  entity: unknown;
  id: unknown;
  schema: Schema;
  onOpen: (fact: { module: ModuleDefinition; id: string }) => void;
}) {
  const sourceId = String(id ?? "");
  const module = readableModule(schema, entity);
  if (!sourceId || !module) return <span>{factLabel(entity, id)}</span>;
  return (
    <Button
      type="button"
      size="sm"
      variant="link"
      className="h-auto min-h-0 p-0 text-left font-normal"
      onClick={() => onOpen({ module, id: sourceId })}
    >
      <ReferenceLabel module={module.handle} value={sourceId} />
      <ExternalLink className="size-3" aria-hidden="true" />
    </Button>
  );
}

function FactDrilldown({
  fact,
  onClose,
}: {
  fact: { module: ModuleDefinition; id: string } | undefined;
  onClose: () => void;
}) {
  const { networkId } = useWorkspace();
  const result = useSWR<RecordData>(
    fact
      ? `/v1/records/${encodeURIComponent(fact.module.handle)}/${encodeURIComponent(fact.id)}?networkId=${networkId}`
      : null,
    fetcher,
  );
  if (!fact) return null;
  if (result.error)
    return (
      <div className="rounded-xl border bg-card p-4">
        <ErrorState
          title="Не удалось открыть исходный факт"
          error={result.error.message}
          onRetry={() => void result.mutate()}
        />
        <Button
          className="mt-3"
          type="button"
          variant="outline"
          onClick={onClose}
        >
          Закрыть
        </Button>
      </div>
    );
  if (!result.data) return <LoadingState label="Загружаем исходный факт…" />;
  return (
    <RecordDetail
      module={fact.module}
      record={result.data}
      onClose={onClose}
      onRefresh={() => void result.mutate()}
    />
  );
}

function metricFormat(metric: Metric | undefined): JsonObject {
  return objectValue(metric?.format_json);
}

function formatMetricValue(value: unknown, metric: Metric | undefined) {
  if (value === null || value === undefined || value === "")
    return "Неизвестно";
  const format = metricFormat(metric);
  const unit = String(
    format.unit ??
      format.kind ??
      format.type ??
      format.value_unit ??
      format.style ??
      format.format ??
      "",
  ).toLowerCase();
  const suffix = format.suffix ? ` ${String(format.suffix)}` : "";
  if (
    ["money", "currency", "rub", "rubles"].some((item) => unit.includes(item))
  )
    return money(value);
  if (unit.includes("bps")) return `${String(value)} б.п.`;
  if (["percent", "percentage"].some((item) => unit.includes(item)))
    return `${String(value)} %`;
  if (["count", "integer", "number"].some((item) => unit.includes(item))) {
    const raw = String(value);
    if (/^-?\d+$/.test(raw))
      return `${Number(raw).toLocaleString("ru-RU")}${suffix}`;
  }
  return `${String(value)}${suffix}`;
}

function unknownReason(reason: unknown) {
  if (reason === "MISSING_COST_DATA") return "Нет данных о расходах";
  if (reason === "ZERO_DENOMINATOR") return "Нулевой знаменатель";
  return textValue(reason, "Неизвестно");
}

function RunPicker({
  kind,
  selected,
  onSelect,
  refreshToken = 0,
}: {
  kind: "attribution" | "analytics";
  selected: CalculationRun | undefined;
  onSelect: (run: CalculationRun | undefined) => void;
  refreshToken?: number;
}) {
  const { networkId, schema } = useWorkspace();
  const [search, setSearch] = useState("");
  const [settledSearch, setSettledSearch] = useState("");
  const [offset, setOffset] = useState(0);
  const searchId = useId();
  useEffect(() => {
    const timeout = setTimeout(() => {
      setSettledSearch(search);
      setOffset(0);
    }, 250);
    return () => clearTimeout(timeout);
  }, [search]);
  const readable =
    schema.modules.some((module) => module.handle === "calculation_runs") &&
    (!schema.permissions.readableModules ||
      schema.permissions.readableModules.includes("calculation_runs"));
  const result = useSWR<RecordPage>(
    readable
      ? recordPath("calculation_runs", networkId, {
          "filter.kind": kind,
          q: settledSearch,
          sort: "finished_at",
          direction: "desc",
          limit: 20,
          offset,
        })
      : null,
    fetcher,
  );
  useEffect(() => {
    if (!refreshToken) return;
    void result.mutate().then((next) => {
      const first = next?.records?.[0] as CalculationRun | undefined;
      if (first) onSelect(first);
    });
  }, [refreshToken, result.mutate, onSelect]);
  const records = (result.data?.records ?? []) as CalculationRun[];
  useEffect(() => {
    if (!records.length) {
      if (selected) onSelect(undefined);
      return;
    }
    if (!selected || !records.some((run) => run.recordID === selected.recordID))
      onSelect(records[0]);
  }, [records, selected, onSelect]);

  if (!readable)
    return (
      <EmptyState
        title="Расчёты недоступны"
        description="У вашей учётной записи нет доступа к журналу расчётов."
      />
    );
  if (result.error)
    return (
      <ErrorState
        error={result.error.message}
        onRetry={() => void result.mutate()}
      />
    );

  return (
    <div className="flex flex-wrap items-end gap-2">
      <div className="min-w-52 flex-1">
        <label className="mb-1 block text-xs font-medium" htmlFor={searchId}>
          Поиск расчёта
        </label>
        <Input
          id={searchId}
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder="ID расчёта"
          type="search"
        />
      </div>
      <div className="min-w-64 flex-[2]">
        <label
          className="mb-1 block text-xs font-medium"
          htmlFor={`${searchId}-select`}
        >
          Сохранённый расчёт
        </label>
        <NativeSelect
          id={`${searchId}-select`}
          value={selected?.recordID ?? ""}
          onChange={(event) =>
            onSelect(records.find((run) => run.recordID === event.target.value))
          }
          disabled={result.isLoading || !records.length}
          size="sm"
        >
          {!records.length ? (
            <NativeSelectOption value="">Расчётов нет</NativeSelectOption>
          ) : null}
          {records.map((run) => (
            <NativeSelectOption key={run.recordID} value={run.recordID}>
              {runLabel(run)}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>
      <Pagination
        total={result.data?.total ?? 0}
        offset={offset}
        limit={20}
        onChange={setOffset}
      />
    </div>
  );
}

function RunMeta({ run }: { run: CalculationRun }) {
  const { timeZone } = useWorkspace();
  const scope = objectValue(run.scope_json);
  const summary = objectValue(run.result_summary_json);
  const reports = arrayValue(summary.reports) as AnalyticsReport[];
  const basis = String(scope.basis ?? reports[0]?.basis ?? "");
  const snapshots = objectValue(run.policy_versions_json);
  const policies = objectValue(snapshots.attribution ?? snapshots);
  const policyIds = scope.policyId
    ? [String(scope.policyId)]
    : Object.keys(policies);
  const policyNames = policyIds.map((id) => {
    const policy = objectValue(policies[id]);
    return `${String(policy.name ?? policy.policy_key ?? id)}${policy.version ? ` · v${String(policy.version)}` : ""}`;
  });
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted-foreground">
      <span className="inline-flex items-center gap-1.5">
        <CalendarDays className="size-4" aria-hidden="true" />
        {textValue(run.period_from)} — {textValue(run.period_to)}
      </span>
      <Badge variant={stateTone(run.state)}>{stateLabel(run.state)}</Badge>
      {basis ? <span>Основание: {basisLabels[basis] ?? basis}</span> : null}
      {policyIds.length ? <span>Модель: {policyNames.join(", ")}</span> : null}
      {run.finished_at ? (
        <span>Завершён: {dateLabel(run.finished_at, timeZone, true)}</span>
      ) : null}
      {summary.data_as_of ? (
        <span>Срез: {dateLabel(summary.data_as_of, timeZone, true)}</span>
      ) : null}
    </div>
  );
}

function AttributionEntries({ run }: { run: CalculationRun | undefined }) {
  const { networkId, timeZone, schema } = useWorkspace();
  const [offset, setOffset] = useState(0);
  const [fact, setFact] = useState<{
    module: ModuleDefinition;
    id: string;
  }>();
  const readable =
    schema.modules.some((module) => module.handle === "attribution_entries") &&
    (!schema.permissions.readableModules ||
      schema.permissions.readableModules.includes("attribution_entries"));
  const result = useSWR<RecordPage>(
    readable && run
      ? recordPath("attribution_entries", networkId, {
          "filter.calculation_run_id": run.recordID,
          sort: "occurred_at",
          direction: "desc",
          limit: 50,
          offset,
        })
      : null,
    fetcher,
  );
  useEffect(() => setOffset(0), [run?.recordID]);
  if (!run) return <EmptyState title="Выберите расчёт атрибуции" />;
  if (!readable)
    return (
      <EmptyState
        title="Источники атрибуции недоступны"
        description="У вашей учётной записи нет доступа к детализации."
      />
    );
  if (result.error)
    return (
      <ErrorState
        error={result.error.message}
        onRetry={() => void result.mutate()}
      />
    );
  if (!result.data && result.isLoading)
    return <LoadingState label="Загружаем источники атрибуции…" />;
  const entries = result.data?.records ?? [];
  if (!entries.length)
    return <EmptyState title="В этом расчёте нет источников" />;
  return (
    <div className="overflow-hidden rounded-xl border bg-card">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Клиент</TableHead>
            <TableHead>Источник</TableHead>
            <TableHead>Исходный факт</TableHead>
            <TableHead>Модель</TableHead>
            <TableHead>Доля</TableHead>
            <TableHead>Сумма</TableHead>
            <TableHead>Дата</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {entries.map((entry) => {
            const clientId = entry.client_id ? String(entry.client_id) : "";
            const channelId = entry.channel_id ? String(entry.channel_id) : "";
            const sourceId = String(entry.source_record_id ?? "");
            return (
              <TableRow key={entry.recordID}>
                <TableCell>
                  {clientId ? (
                    <Link
                      className="underline-offset-4 hover:underline"
                      href={`/clients/${clientId}`}
                    >
                      <ReferenceLabel module="clients" value={clientId} />
                    </Link>
                  ) : (
                    "—"
                  )}
                </TableCell>
                <TableCell>
                  {channelId ? (
                    <FactButton
                      entity="channels"
                      id={channelId}
                      schema={schema}
                      onOpen={setFact}
                    />
                  ) : (
                    "—"
                  )}
                </TableCell>
                <TableCell>
                  {sourceId ? (
                    <FactButton
                      entity={entry.source_entity}
                      id={sourceId}
                      schema={schema}
                      onOpen={setFact}
                    />
                  ) : (
                    factLabel(entry.source_entity, sourceId)
                  )}
                </TableCell>
                <TableCell>
                  {entry.policy_id ? (
                    <ReferenceLabel
                      module="attribution_policies"
                      value={entry.policy_id}
                    />
                  ) : (
                    "—"
                  )}
                </TableCell>
                <TableCell>
                  {minorToDecimal(entry.weight_bps).replace(".", ",")}%
                </TableCell>
                <TableCell>{money(entry.amount_minor)}</TableCell>
                <TableCell>
                  {dateLabel(entry.occurred_at, timeZone, true)}
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
      <Pagination
        inset
        total={result.data?.total ?? 0}
        offset={offset}
        limit={50}
        onChange={setOffset}
      />
      <FactDrilldown fact={fact} onClose={() => setFact(undefined)} />
    </div>
  );
}

function AnalyticsReports({ run }: { run: CalculationRun | undefined }) {
  const { networkId, schema } = useWorkspace();
  const [fact, setFact] = useState<{
    module: ModuleDefinition;
    id: string;
  }>();
  const summary = objectValue(run?.result_summary_json);
  const reports = arrayValue(summary.reports) as AnalyticsReport[];
  const metricIds = [
    ...new Set(
      reports.map((report) => String(report.metric_id ?? "")).filter(Boolean),
    ),
  ];
  const readable =
    schema.modules.some((module) => module.handle === "analytics_metrics") &&
    (!schema.permissions.readableModules ||
      schema.permissions.readableModules.includes("analytics_metrics"));
  const metricQuery =
    readable && metricIds.length
      ? `analytics-metrics:${networkId}:${metricIds.join(",")}`
      : null;
  const metrics = useSWR<RecordPage>(metricQuery, async () => {
    const chunks = Array.from(
      { length: Math.ceil(metricIds.length / 100) },
      (_, index) => metricIds.slice(index * 100, (index + 1) * 100),
    );
    const pages = await Promise.all(
      chunks.map((ids) =>
        api<RecordPage>(
          recordPath("analytics_metrics", networkId, {
            ids: ids.join(","),
            limit: ids.length,
          }),
        ),
      ),
    );
    return {
      records: pages.flatMap((page) => page.records),
      total: pages.reduce((total, page) => total + page.total, 0),
      offset: 0,
      limit: metricIds.length,
    };
  });
  const metricsById = useMemo(
    () =>
      new Map(
        (metrics.data?.records ?? []).map((metric) => [
          metric.recordID,
          metric as Metric,
        ]),
      ),
    [metrics.data?.records],
  );
  if (!run) return <EmptyState title="Выберите расчёт аналитики" />;
  if (!reports.length) return <EmptyState title="В расчёте нет отчётов" />;
  if (metrics.error)
    return (
      <ErrorState
        error={metrics.error.message}
        onRetry={() => void metrics.mutate()}
      />
    );
  return (
    <div className="flex flex-col gap-4">
      <RunMeta run={run} />
      {reports.map((report, reportIndex) => {
        const metric = metricsById.get(String(report.metric_id ?? ""));
        const rows = arrayValue(report.rows) as AnalyticsRow[];
        return (
          <Card key={`${String(report.metric_id)}-${reportIndex}`} size="sm">
            <CardHeader>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <CardTitle>
                  {textValue(metric?.name ?? report.code ?? report.metric_id)}
                </CardTitle>
                <div className="flex flex-wrap items-center gap-2">
                  {report.code ? (
                    <Badge variant="outline">{String(report.code)}</Badge>
                  ) : null}
                  {report.basis ? (
                    <Badge variant="secondary">
                      {basisLabels[String(report.basis)] ??
                        String(report.basis)}
                    </Badge>
                  ) : null}
                  {report.policy_id ? (
                    <Badge variant="outline">
                      Модель:{" "}
                      <ReferenceLabel
                        module="attribution_policies"
                        value={report.policy_id}
                      />
                    </Badge>
                  ) : null}
                  {metric?.period_basis ? (
                    <Badge variant="outline">
                      {periodLabels[String(metric.period_basis)] ??
                        String(metric.period_basis)}
                    </Badge>
                  ) : null}
                  {report.total_minor !== undefined ? (
                    <Badge variant="outline">
                      {basisLabels[String(report.basis)] ?? "Финансовая основа"}{" "}
                      по модели: {money(report.total_minor)}
                    </Badge>
                  ) : null}
                </div>
              </div>
            </CardHeader>
            <CardContent>
              {!rows.length ? (
                <p className="text-sm text-muted-foreground">
                  Нет строк по выбранному периоду.
                </p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Канал</TableHead>
                      <TableHead>Филиал</TableHead>
                      <TableHead>Значение</TableHead>
                      <TableHead>Основание</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {rows.map((row, rowIndex) => {
                      const details = objectValue(row.details);
                      const facts = arrayValue(details.facts) as JsonObject[];
                      return (
                        <TableRow
                          key={`${String(row.channel_id)}-${String(row.branch_id)}-${rowIndex}`}
                        >
                          <TableCell>
                            {row.channel_id ? (
                              <FactButton
                                entity="channels"
                                id={row.channel_id}
                                schema={schema}
                                onOpen={setFact}
                              />
                            ) : (
                              "Неизвестный канал"
                            )}
                          </TableCell>
                          <TableCell>
                            {row.branch_id ? (
                              <ReferenceLabel
                                module="branches"
                                value={row.branch_id}
                              />
                            ) : (
                              "Все филиалы"
                            )}
                          </TableCell>
                          <TableCell>
                            {row.value === null || row.value === undefined ? (
                              <span className="text-muted-foreground">
                                Неизвестно
                              </span>
                            ) : (
                              <span className="tabular-nums">
                                {formatMetricValue(row.value, metric)}
                              </span>
                            )}
                          </TableCell>
                          <TableCell>
                            <div className="flex max-w-xl flex-col gap-1">
                              {row.reason ? (
                                <Badge className="w-fit" variant="warning">
                                  {unknownReason(row.reason)}
                                </Badge>
                              ) : null}
                              {facts.length ? (
                                <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
                                  {facts.slice(0, 8).map((fact, factIndex) => {
                                    return (
                                      <FactButton
                                        key={`${String(fact.entity)}-${String(fact.id)}-${factIndex}`}
                                        entity={fact.entity}
                                        id={fact.id}
                                        schema={schema}
                                        onOpen={setFact}
                                      />
                                    );
                                  })}
                                </div>
                              ) : null}
                              {row.detailsTruncated === true ? (
                                <span className="text-xs text-muted-foreground">
                                  Первые 100 оснований каждого типа
                                </span>
                              ) : null}
                            </div>
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>
        );
      })}
      {metrics.isLoading ? (
        <p className="text-sm text-muted-foreground">
          Загружаем форматы показателей…
        </p>
      ) : null}
      <FactDrilldown fact={fact} onClose={() => setFact(undefined)} />
    </div>
  );
}

function AttributionAnalytics() {
  const { branchId, schema } = useWorkspace();
  const [tab, setTab] = useState("attribution");
  const [attributionRun, setAttributionRun] = useState<CalculationRun>();
  const [analyticsRun, setAnalyticsRun] = useState<CalculationRun>();
  const [action, setAction] = useState("");
  const [refreshToken, setRefreshToken] = useState(0);
  const canRunAttribution = schema.permissions.actions.includes("WF-32");
  const canRunAnalytics = schema.permissions.actions.includes("WF-33");
  const initialPeriod = attributionRun
    ? {
        periodFrom: String(attributionRun.period_from ?? ""),
        periodTo: String(attributionRun.period_to ?? ""),
      }
    : analyticsRun
      ? {
          periodFrom: String(analyticsRun.period_from ?? ""),
          periodTo: String(analyticsRun.period_to ?? ""),
        }
      : {};
  return (
    <div className="flex flex-col gap-4">
      <PageHeader title="Атрибуция и аналитика">
        <div className="flex flex-wrap gap-2">
          {canRunAttribution ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() => setAction("WF-32")}
            >
              <Play data-icon="inline-start" />
              {actionLabels["WF-32"]}
            </Button>
          ) : null}
          {canRunAnalytics ? (
            <Button size="sm" onClick={() => setAction("WF-33")}>
              <Play data-icon="inline-start" />
              {actionLabels["WF-33"]}
            </Button>
          ) : null}
        </div>
      </PageHeader>
      <Tabs value={tab} onValueChange={setTab}>
        <TabsList>
          <TabsTrigger value="attribution">Атрибуция</TabsTrigger>
          <TabsTrigger value="analytics">Результаты</TabsTrigger>
        </TabsList>
        <TabsContent value="attribution" className="flex flex-col gap-3">
          <RunPicker
            kind="attribution"
            selected={attributionRun}
            onSelect={setAttributionRun}
            refreshToken={refreshToken}
          />
          {attributionRun ? <RunMeta run={attributionRun} /> : null}
          <AttributionEntries run={attributionRun} />
        </TabsContent>
        <TabsContent value="analytics" className="flex flex-col gap-3">
          <RunPicker
            kind="analytics"
            selected={analyticsRun}
            onSelect={setAnalyticsRun}
            refreshToken={refreshToken}
          />
          <AnalyticsReports run={analyticsRun} />
        </TabsContent>
      </Tabs>
      {action ? (
        <CommandDialog
          code={action}
          open
          onOpenChange={(open) => {
            if (!open) setAction("");
          }}
          initial={{
            ...initialPeriod,
            ...(branchId ? { branchIds: [branchId] } : {}),
            ...(action === "WF-33" && attributionRun
              ? { attributionRunId: attributionRun.recordID }
              : {}),
          }}
          onSuccess={() => {
            setAction("");
            setRefreshToken((value) => value + 1);
          }}
        />
      ) : null}
    </div>
  );
}

export function AnalyticsPage() {
  const params = useSearchParams();
  const pathname = usePathname();
  const router = useRouter();
  const [tab, setTab] = useState(params.get("tab") ?? "sources");
  useEffect(() => {
    const next = params.get("tab");
    if (next && ["sources", "reports", "touchpoints"].includes(next))
      setTab(next);
  }, [params]);
  const setPageTab = (value: string) => {
    setTab(value);
    router.replace(`${pathname}?tab=${value}`, { scroll: false });
  };
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <Tabs value={tab} onValueChange={setPageTab}>
        <TabsList>
          <TabsTrigger value="sources">Источники</TabsTrigger>
          <TabsTrigger value="reports">Атрибуция и аналитика</TabsTrigger>
          <TabsTrigger value="touchpoints">Касания</TabsTrigger>
        </TabsList>
        <TabsContent value="sources">
          <SectionPage section="channels" />
        </TabsContent>
        <TabsContent value="reports">
          <AttributionAnalytics />
        </TabsContent>
        <TabsContent value="touchpoints">
          <RecordList definition={touchpointsDefinition} />
        </TabsContent>
      </Tabs>
    </div>
  );
}
