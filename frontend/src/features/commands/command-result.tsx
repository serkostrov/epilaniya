"use client";
import { Fragment, useState } from "react";
import useSWRInfinite from "swr/infinite";
import { Check, Copy } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Alert, AlertTitle, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { ErrorState, LoadingState } from "@/components/shared/async-state";
import { fetcher } from "@/lib/api";
import { money, recordLabel } from "@/lib/format";
import type { ActionOutcome } from "@/lib/types";
import { ReferenceLabel } from "@/features/records/reference-picker";
import { presentationResultValue } from "@/features/records/presentation";
import { choiceLabel, isMoney } from "./catalog";
import type { Draft } from "./schema-model";
import {
  continuationRequest,
  formatResultValue,
  resultLabels,
  resultMoneyContext,
} from "./result-model";

export function CommandResult({
  code,
  request,
  outcome,
  onContinue,
}: {
  code: string;
  request: Draft;
  outcome: ActionOutcome;
  onContinue: (request: Draft) => void;
}) {
  const rawResult = outcome.result ?? {},
    result = presentationResultValue(rawResult) as Draft,
    continuation = continuationRequest(code, request, rawResult),
    candidates = Array.isArray(result.candidates)
      ? (result.candidates as Draft[])
      : [];
  const networkId = String(request.networkId ?? "");
  const report = result.report as Draft | undefined;
  return (
    <div className="flex flex-col gap-5">
      <Alert>
        <Check aria-hidden />
        <AlertTitle>
          {request.mode === "preview"
            ? "Предварительный результат готов"
            : "Действие выполнено"}
        </AlertTitle>
        <AlertDescription>
          {report?.ok === false
            ? "Сверка завершена с расхождениями. Изучите обнаруженные проблемы; суммы автоматически не исправлены."
            : request.mode === "preview"
              ? "Проверьте результат. Применение потребует отдельного подтверждения."
              : "Сервер подтвердил результат операции."}
        </AlertDescription>
      </Alert>
      {outcome.operationId ? (
        <p className="text-sm text-muted-foreground">
          Операция {outcome.operationId}
        </p>
      ) : null}
      {code === "WF-28" ? (
        <ReconciliationResult
          key={`${networkId}:${String((result.run as Draft | undefined)?.recordID ?? "")}`}
          report={report}
          runId={String((result.run as Draft | undefined)?.recordID ?? "")}
          networkId={networkId}
        />
      ) : code === "WF-26" && request.mode === "scan" ? (
        <div className="flex flex-col gap-3">
          <p>Найдено групп: {candidates.length}</p>
          {candidates.map((candidate) => (
            <div
              key={String(candidate.recordID)}
              className="flex flex-col gap-3 rounded-lg border p-4"
            >
              <p>Клиенты группы</p>
              {((candidate.client_ids as string[]) ?? []).map((id) => (
                <ReferenceLabel key={id} module="clients" value={id} />
              ))}
              <Button
                type="button"
                variant="outline"
                onClick={() =>
                  onContinue({
                    networkId: request.networkId,
                    mode: "preview",
                    caseId: String(candidate.recordID),
                  })
                }
              >
                Выбрать основную карточку и проверить
              </Button>
            </div>
          ))}
        </div>
      ) : (
        <ResultValues value={result} />
      )}
      {result.previewHash ? (
        <CopyIdentifier
          label="Код проверенного результата"
          value={String(result.previewHash)}
        />
      ) : null}
      {continuation ? (
        <Button type="button" onClick={() => onContinue(continuation)}>
          {code === "WF-26"
            ? "Подготовить объединение"
            : code === "WF-27"
              ? "Подготовить применение импорта"
              : "Подготовить применение расчёта"}
        </Button>
      ) : null}
      {code !== "WF-28" ? (
        <details>
          <summary className="cursor-pointer py-2 text-sm text-muted-foreground">
            Подробности результата
          </summary>
          <pre className="max-h-80 overflow-auto rounded-lg border p-3 text-xs">
            {JSON.stringify(result, null, 2)}
          </pre>
        </details>
      ) : null}
    </div>
  );
}

type ReconciliationIssue = Draft & {
  code?: unknown;
  entity?: unknown;
  id?: unknown;
  client_id?: unknown;
  details?: unknown;
};

type ReconciliationIssuePage = {
  records: ReconciliationIssue[];
  nextCursor: string | null;
  total: number;
};

function issueCodeLabel(code: unknown) {
  const value = String(code ?? "");
  return resultLabels[value] ?? choiceLabel(value);
}

function objectEntries(value: unknown): [string, unknown][] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  return Object.entries(value as Draft);
}

function issueDetails(issue: ReconciliationIssue) {
  const hidden = new Set(["code", "entity", "id", "client_id", "details"]);
  const entries = Object.entries(issue).filter(
    ([key, value]) => !hidden.has(key) && value !== undefined,
  );
  const nested = objectEntries(issue.details).filter(
    ([key, value]) =>
      value !== undefined && !entries.some(([name]) => name === key),
  );
  return [...entries, ...nested];
}

function ReconciliationIssueItem({ issue }: { issue: ReconciliationIssue }) {
  const code = String(issue.code ?? "");
  const entity = String(issue.entity ?? "");
  const id = String(issue.id ?? "");
  const clientId = String(issue.client_id ?? "");
  const monetary = resultMoneyContext(issue);
  return (
    <article className="rounded-lg border bg-card p-3">
      <h4 className="font-medium wrap-anywhere">{issueCodeLabel(code)}</h4>
      <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
        {entity ? <span>{choiceLabel(entity)}</span> : null}
        {id ? (
          <span>
            {resultLabels.id}: {id}
          </span>
        ) : null}
        {clientId ? (
          <span>
            {resultLabels.client_id}:{" "}
            <ReferenceLabel module="clients" value={clientId} />
          </span>
        ) : null}
      </div>
      {issueDetails(issue).length ? (
        <dl className="mt-3 grid gap-x-3 gap-y-2 text-sm sm:grid-cols-2">
          {issueDetails(issue).map(([key, value]) => (
            <Fragment key={key}>
              <dt className="text-muted-foreground">
                {resultLabels[key] ?? choiceLabel(key)}
              </dt>
              <dd className="min-w-0 break-words">
                {value && typeof value === "object"
                  ? JSON.stringify(value)
                  : formatResultValue(key, value, monetary)}
              </dd>
            </Fragment>
          ))}
        </dl>
      ) : null}
    </article>
  );
}

export function ReconciliationIssues({
  networkId,
  runId,
  total,
}: {
  networkId: string;
  runId: string;
  total: number;
}) {
  const issues = useSWRInfinite<ReconciliationIssuePage>(
    (index, previous: ReconciliationIssuePage | null) => {
      if (!runId) return null;
      if (index > 0 && !previous?.nextCursor) return null;
      const query = new URLSearchParams({ networkId, limit: "50" });
      if (previous?.nextCursor) query.set("cursor", previous.nextCursor);
      return `/v1/report-runs/${encodeURIComponent(runId)}/issues?${query}`;
    },
    fetcher,
  );
  if (!runId)
    return (
      <ErrorState
        title="Расхождения недоступны"
        error="Сервер не вернул номер расчёта сверки."
      />
    );
  if (issues.error && !issues.data)
    return (
      <ErrorState
        error={issues.error.message}
        onRetry={() => void issues.mutate()}
      />
    );
  if (!issues.data) return <LoadingState label="Загружаем расхождения…" />;
  const records = issues.data.flatMap((page) => page.records);
  const nextCursor = issues.data.at(-1)?.nextCursor ?? null;
  return (
    <section
      className="flex flex-col gap-3"
      aria-labelledby={`reconciliation-issues-${runId}`}
    >
      <h3 id={`reconciliation-issues-${runId}`} className="font-medium">
        {resultLabels.issueCount}: {total}
      </h3>
      {issues.error ? (
        <ErrorState
          error={issues.error.message}
          onRetry={() => void issues.mutate()}
        />
      ) : null}
      {records.length ? (
        <div className="flex flex-col gap-2">
          {records.map((issue, index) => (
            <ReconciliationIssueItem
              key={`${String(issue.code)}:${String(issue.entity)}:${String(issue.id)}:${index}`}
              issue={issue}
            />
          ))}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">Расхождений нет.</p>
      )}
      {nextCursor ? (
        <Button
          type="button"
          variant="outline"
          className="self-start"
          disabled={issues.isValidating}
          onClick={() => void issues.setSize(issues.size + 1)}
        >
          {issues.isValidating ? "Загружаем…" : "Показать ещё"}
        </Button>
      ) : null}
    </section>
  );
}

export function ReconciliationResult({
  report,
  runId,
  networkId,
}: {
  report: Draft | undefined;
  runId: string;
  networkId: string;
}) {
  const issueCount = Number(
    report?.issueCount ??
      (Array.isArray(report?.issues) ? report.issues.length : 0),
  );
  const cashBalances = Array.isArray(report?.cash_balances)
    ? report.cash_balances
    : [];
  return (
    <div className="flex flex-col gap-4">
      <section
        className="rounded-lg border bg-card p-4"
        aria-label="Итог сверки"
      >
        <dl className="grid gap-3 sm:grid-cols-2">
          <div>
            <dt className="text-sm text-muted-foreground">{resultLabels.ok}</dt>
            <dd className="font-medium">
              {report?.ok === true ? "Да" : "Нет"}
            </dd>
          </div>
          <div>
            <dt className="text-sm text-muted-foreground">
              {resultLabels.issueCount}
            </dt>
            <dd className="font-medium tabular-nums">{issueCount}</dd>
          </div>
        </dl>
        <div className="mt-4">
          <h3 className="text-sm font-medium">{resultLabels.cash_balances}</h3>
          {cashBalances.length ? (
            <ul className="mt-2 flex flex-col gap-2 text-sm">
              {cashBalances.map((balance, index) => {
                const item = balance as Draft;
                const cashAccountId = String(item.cash_account_id ?? "");
                return (
                  <li
                    key={`${cashAccountId}:${index}`}
                    className="flex flex-wrap items-baseline justify-between gap-2"
                  >
                    <span>
                      {cashAccountId ? (
                        <ReferenceLabel
                          module="cash_accounts"
                          value={cashAccountId}
                        />
                      ) : (
                        resultLabels.cash_account_id
                      )}
                    </span>
                    <span className="tabular-nums">
                      {money(item.balance_minor)}
                    </span>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="mt-2 text-sm text-muted-foreground">Нет данных</p>
          )}
        </div>
      </section>
      <ReconciliationIssues
        key={`${networkId}:${runId}`}
        networkId={networkId}
        runId={runId}
        total={issueCount}
      />
    </div>
  );
}

function ResultValues({
  value,
  depth = 0,
  monetary = false,
}: {
  value: Draft;
  depth?: number;
  monetary?: boolean;
}) {
  const moneyContext = resultMoneyContext(value, monetary);
  const entries = Object.entries(value).filter(
    ([key]) =>
      ![
        "previewHash",
        "old_policy",
        "new_policy",
        "policy_versions_json",
        "scope_json",
        "configuration_snapshot_json",
        "meta",
        "_branchIds",
      ].includes(key),
  );
  if (depth > 4) return <Badge variant="secondary">Подробности ниже</Badge>;
  return (
    <dl className="flex flex-col gap-3">
      {entries.map(([key, item]) => (
        <Fragment key={key}>
          <dt className="text-sm text-muted-foreground">
            {resultLabels[key] ??
              (/^\d+$/.test(key) ? `Модель ${key}` : key.replaceAll("_", " "))}
          </dt>
          <dd className="-mt-2 break-words">
            {item === null ? (
              "Нет данных"
            ) : Array.isArray(item) ? (
              <div className="flex flex-col gap-2">
                <span>Количество: {item.length}</span>
                {item.slice(0, 10).map((row, index) => (
                  <div key={index}>
                    {row && typeof row === "object" ? (
                      <ResultValues
                        value={row as Draft}
                        depth={depth + 1}
                        monetary={moneyContext || isMoney(key)}
                      />
                    ) : (
                      String(row)
                    )}
                  </div>
                ))}
                {item.length > 10 ? (
                  <span>Остальные значения — в подробностях</span>
                ) : null}
              </div>
            ) : item && typeof item === "object" ? (
              (item as Draft).recordID ? (
                <p>
                  {recordLabel(item as Draft)} ·{" "}
                  {choiceLabel(
                    (item as Draft).state ??
                      (item as Draft).publication_state ??
                      "",
                  )}
                </p>
              ) : (
                <ResultValues
                  value={item as Draft}
                  depth={depth + 1}
                  monetary={moneyContext || isMoney(key)}
                />
              )
            ) : (
              formatResultValue(key, item, moneyContext)
            )}
          </dd>
        </Fragment>
      ))}
    </dl>
  );
}
function CopyIdentifier({ label, value }: { label: string; value: string }) {
  const [message, setMessage] = useState("");
  return (
    <div className="flex flex-col gap-2">
      <span className="text-sm text-muted-foreground">{label}</span>
      <code className="break-all text-xs">{value}</code>
      <Button
        type="button"
        variant="outline"
        className="self-start"
        onClick={() => {
          navigator.clipboard
            .writeText(value)
            .then(() => setMessage("Скопировано"))
            .catch(() => setMessage("Выделите код и скопируйте вручную"));
        }}
      >
        <Copy data-icon="inline-start" />
        Скопировать
      </Button>
      {message ? (
        <span role="status" className="text-sm">
          {message}
        </span>
      ) : null}
    </div>
  );
}
