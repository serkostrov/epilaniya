"use client";

import { useState } from "react";
import useSWR from "swr";
import { ErrorState, LoadingState } from "@/components/shared/async-state";
import { Pagination } from "@/components/shared/pagination";
import { StatusBadge, type StatusTone } from "@/components/shared/status-badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { visitProductClientId } from "./visit-product-context";
import {
  canReadPackagesModule,
  clientPackageRows,
  sourceBalanceLabel,
  loadClientPackages,
  packageScope,
  type ClientPackageRow,
  type PackageSnapshot,
} from "@/features/pages/client-packages-model";
import { dateLabel, money } from "@/lib/format";
import type { RecordData } from "@/lib/types";
import {
  certificateProducts,
  visitCertificateRows,
} from "./visit-certificate-model";

const currentStates = new Set([
  "active",
  "frozen",
  "pending_source",
  "not_activated",
]);
const tone = (state: string): StatusTone =>
  state === "active"
    ? "success"
    : currentStates.has(state)
      ? "warning"
      : "neutral";

type VisitProductProps = {
  record: RecordData;
  refreshVersion?: number;
};
type VisitProductSnapshot = PackageSnapshot & { readScope: string };

export function VisitPackageCards({
  rows,
  timeZone,
}: {
  rows: ClientPackageRow[];
  timeZone: string;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {rows.map((row) => (
        <Card key={row.recordID} size="sm" className="min-w-0">
          <CardHeader>
            <CardTitle className="wrap-anywhere">{row.title}</CardTitle>
            <div className="flex flex-wrap items-center gap-2">
              <span className="min-w-0 wrap-anywhere text-muted-foreground">
                № {row.number}
              </span>
              <StatusBadge label={row.status} tone={tone(row.state)} />
            </div>
          </CardHeader>
          <CardContent className="flex min-w-0 flex-col gap-3">
            <dl className="flex min-w-0 flex-col gap-2 text-sm">
              <div className="flex flex-wrap justify-between gap-x-4 gap-y-1">
                <dt className="text-muted-foreground">Действует до</dt>
                <dd className="min-w-0 wrap-anywhere">
                  {row.expiry
                    ? dateLabel(row.expiry, timeZone)
                    : row.expiryPending || "—"}
                </dd>
              </div>
              <div className="flex min-w-0 flex-col gap-1">
                <dt className="text-muted-foreground">
                  {row.sourceBalance ? sourceBalanceLabel(row, timeZone) : "Остаток"}
                </dt>
                <dd className="flex min-w-0 flex-col gap-1 tabular-nums">
                  {row.balancesUnavailable
                    ? "Нет доступа"
                    : row.balances.length
                      ? row.balances.map((balance, index) => (
                          <span key={index} className="wrap-anywhere">
                            {balance.label}:{" "}
                            {balance.amountMinor !== undefined
                              ? money(balance.amountMinor)
                              : balance.quantity}
                          </span>
                        ))
                      : "—"}
                  {row.sourceBalance ? <span className="text-muted-foreground">Актуальный остаток недоступен</span> : null}
                </dd>
              </div>
            </dl>
          </CardContent>
        </Card>
      ))}
    </div>
  );
}

export function VisitPackages({
  record,
  refreshVersion = 0,
}: VisitProductProps) {
  return (
    <VisitProductSection
      record={record}
      refreshVersion={refreshVersion}
      kind="package"
    />
  );
}
export function VisitCertificates({
  record,
  refreshVersion = 0,
}: VisitProductProps) {
  return (
    <VisitProductSection
      record={record}
      refreshVersion={refreshVersion}
      kind="certificate"
    />
  );
}
function VisitProductSection({
  record,
  refreshVersion,
  kind,
}: {
  record: RecordData;
  refreshVersion: number;
  kind: "package" | "certificate";
}) {
  const { identity, networkId, branchId, timeZone, schema, branches } =
    useWorkspace();
  const clientId = visitProductClientId(record, networkId, branchId, branches.map((branch) => branch.recordID));
  const context = {
    userId: identity.userId,
    networkId,
    branchId,
    clientId,
    timeZone,
    schema,
  };
  const scope = JSON.stringify([
    packageScope(context),
    record.module,
    record.recordID,
    record.branch_id,
    refreshVersion,
  ]);
  const canRead =
    canReadPackagesModule(schema, "client_products") ||
    (kind === "package" &&
      canReadPackagesModule(schema, "source_package_snapshots"));
  const validVisitScope = Boolean(clientId);
  const enabled = canRead && Boolean(clientId) && validVisitScope;
  const result = useSWR<VisitProductSnapshot>(
    enabled ? ["visit-client-packages", scope] : null,
    async () => ({ ...(await loadClientPackages(context)), readScope: scope }),
    { keepPreviousData: false },
  );
  const [pagination, setPagination] = useState({
    scope,
    current: 0,
    history: 0,
  });
  if (!canRead || !clientId || !validVisitScope) return null;
  const snapshot = result.data?.readScope === scope ? result.data : undefined;
  let rows: ClientPackageRow[] = [],
    error: string = "";
  try {
    if (snapshot) {
      if (kind === "certificate")
        rows = visitCertificateRows(snapshot, context);
      else {
        const certificates = new Set(
          certificateProducts(snapshot).map((product) => product.recordID),
        );
        rows = clientPackageRows(
          {
            ...snapshot,
            products: snapshot.products.filter(
              (product) => !certificates.has(product.recordID),
            ),
            units: snapshot.units.filter(
              (unit) => !certificates.has(String(unit.client_product_id)),
            ),
          },
          context,
        );
      }
    }
  } catch (failure) {
    error =
      failure instanceof Error
        ? failure.message
        : "Не удалось прочитать остатки абонементов";
  }
  const current = rows.filter((row) => currentStates.has(row.state));
  const history = rows.filter((row) => !currentStates.has(row.state));
  const offset = (kind: "current" | "history", count: number) =>
    pagination.scope === scope && pagination[kind] < count
      ? pagination[kind]
      : 0;
  const page = (kind: "current" | "history", entries: ClientPackageRow[]) => (
    <div className="flex min-w-0 flex-col gap-3">
      <VisitPackageCards
        rows={entries.slice(
          offset(kind, entries.length),
          offset(kind, entries.length) + 25,
        )}
        timeZone={timeZone}
      />
      {entries.length > 25 ? (
        <Pagination
          total={entries.length}
          limit={25}
          offset={offset(kind, entries.length)}
          onChange={(next) =>
            setPagination((old) => ({
              scope,
              current: old.scope === scope ? old.current : 0,
              history: old.scope === scope ? old.history : 0,
              [kind]: next,
            }))
          }
        />
      ) : null}
    </div>
  );
  return (
    <section
      aria-label={kind === "certificate" ? "Сертификаты" : "Абонементы"}
      className="flex min-w-0 flex-col gap-3"
    >
      <h3 className="font-semibold">
        {kind === "certificate" ? "Сертификаты" : "Абонементы"}
      </h3>
      {result.error || error ? (
        <ErrorState
          error={error || result.error.message}
          onRetry={() => void result.mutate()}
        />
      ) : !snapshot || snapshot.scope !== packageScope(context) ? (
        <LoadingState />
      ) : (
        <>
          {current.length ? (
            page("current", current)
          ) : (
            <p className="text-muted-foreground">
              {kind === "certificate"
                ? "Действующих сертификатов нет"
                : "Действующих абонементов нет"}
            </p>
          )}
          {history.length ? (
            <details className="min-w-0">
              <summary className="cursor-pointer font-medium">
                {kind === "certificate"
                  ? "История сертификатов"
                  : "История абонементов"}{" "}
                · {history.length}
              </summary>
              <div className="mt-3 min-w-0">{page("history", history)}</div>
            </details>
          ) : null}
        </>
      )}
    </section>
  );
}
