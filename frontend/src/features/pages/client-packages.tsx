"use client";

import { useState } from "react";
import useSWR from "swr";
import { DataTable, type DataColumn } from "@/components/shared/data-table";
import { Button } from "@/components/ui/button";
import { ClientAccountDialog } from "@/features/finance/client-account";
import { Pagination } from "@/components/shared/pagination";
import { StatusBadge, type StatusTone } from "@/components/shared/status-badge";
import { dateLabel, money } from "@/lib/format";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { ErrorState, LoadingState } from "@/components/shared/async-state";
import { ClientProductsPanel } from "./client-products";
import { PackageSaleDialog } from "./client-package-sale-dialog";
import type { ClientTemplateKind } from "./client-package-sale-model";
export { PackageSaleDialog } from "./client-package-sale-dialog";
import {
  canReadPackagesModule,
  clientPackageRows,
  loadClientPackages,
  packageScope,
  type ClientPackageRow,
  type PackageSnapshot,
} from "./client-packages-model";

const tone = (state: string): StatusTone =>
  state === "active"
    ? "success"
    : state === "frozen" ||
        state === "pending_source" ||
        state === "not_activated"
      ? "warning"
      : "neutral";

export function ClientPackageTable({
  rows,
  timeZone,
  onSaleOpen,
}: {
  onSaleOpen?: (saleId: string) => void;
  rows: ClientPackageRow[];
  timeZone: string;
}) {
  const columns: DataColumn<ClientPackageRow>[] = [
    { key: "number", label: "Номер" },
    {
      key: "title",
      label: "Абонемент",
      render: (row) => <span className="wrap-anywhere">{row.title}</span>,
    },
    {
      key: "purchaseDate",
      label: "Дата покупки",
      render: (row) => dateLabel(row.purchaseDate, timeZone),
    },
    { key: "purchaseBranch", label: "Филиал покупки" },
    {
      key: "expiry",
      label: "Действует до",
      render: (row) =>
        row.expiry ? dateLabel(row.expiry, timeZone) : row.expiryPending || "—",
    },
    {
      key: "status",
      label: "Статус",
      render: (row) => (
        <StatusBadge label={row.status} tone={tone(row.state)} />
      ),
    },
    {
      key: "balances",
      label: "Остаток",
      render: (row) =>
        row.balancesUnavailable ? (
          "Нет доступа"
        ) : row.balances.length ? (
          <div className="flex min-w-0 flex-col gap-2 tabular-nums">
            {row.balances.map((balance, index) => (
              <span key={index} className="wrap-anywhere">
                {balance.label}:{" "}
                {balance.amountMinor !== undefined
                  ? money(balance.amountMinor)
                  : balance.quantity}
                {row.sourceBalance ? " (по источнику)" : ""}
              </span>
            ))}
          </div>
        ) : (
          "—"
        ),
    },
  ];
  if (onSaleOpen)
    columns.push({
      key: "saleId",
      label: "Исходная продажа",
      render: (row) =>
        row.saleId ? (
          <Button
            variant="link"
            size="sm"
            onClick={() => onSaleOpen(row.saleId!)}
          >
            Продажа № {row.saleId}
          </Button>
        ) : (
          "—"
        ),
    });
  return (
    <DataTable
      columns={columns}
      records={rows}
      caption="Абонементы клиента"
      emptyTitle="Абонементов и сертификатов нет"
      emptyDescription=""
    />
  );
}

export function ClientPackages({
  clientId,
  onUpdated,
}: {
  clientId: string;
  onUpdated: () => void;
}) {
  const { identity, networkId, branchId, timeZone, schema } = useWorkspace();
  const context = {
    userId: identity.userId,
    networkId,
    branchId,
    clientId,
    timeZone,
    schema,
  };
  const scope = packageScope(context);
  const canRead =
    canReadPackagesModule(schema, "client_products") ||
    canReadPackagesModule(schema, "source_package_snapshots");
  const result = useSWR<PackageSnapshot>(
    canRead ? ["client-packages", scope] : null,
    () => loadClientPackages(context),
    { keepPreviousData: false },
  );
  const [accountSale, setAccountSale] = useState<{
    scope: string;
    saleId: string;
  } | null>(null);
  const [pagination, setPagination] = useState({ scope, offset: 0 });
  const [sale, setSale] = useState<{
    scope: string;
    kind: ClientTemplateKind;
  } | null>(null);
  if (!canRead) return null;
  if (result.error)
    return (
      <ErrorState
        error={result.error.message}
        onRetry={() => void result.mutate()}
      />
    );
  if (!result.data || result.data.scope !== scope) return <LoadingState />;
  let rows: ClientPackageRow[];
  try {
    rows = clientPackageRows(result.data, context);
  } catch (error) {
    return (
      <ErrorState
        error={
          error instanceof Error
            ? error.message
            : "Не удалось прочитать остатки абонементов."
        }
        onRetry={() => void result.mutate()}
      />
    );
  }
  const offset =
    pagination.scope === scope && pagination.offset < rows.length
      ? pagination.offset
      : 0;
  return (
    <div className="flex min-w-0 flex-col gap-6">
      {schema.permissions.actions.includes("WF-08") ? (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" onClick={() => setSale({ scope, kind: "package" })}>
            Продать абонемент
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => setSale({ scope, kind: "certificate" })}
          >
            Продать сертификат
          </Button>
        </div>
      ) : null}
      {sale?.scope === scope ? (
        <PackageSaleDialog
          clientId={clientId}
          kind={sale.kind}
          onClose={() => setSale(null)}
          onSuccess={() => {
            void result.mutate();
            onUpdated();
          }}
        />
      ) : null}
      {accountSale?.scope === scope ? (
        <ClientAccountDialog
          clientId={clientId}
          selectedSaleId={accountSale.saleId}
          onClose={() => setAccountSale(null)}
          onSuccess={() => {
            void result.mutate();
            onUpdated();
          }}
        />
      ) : null}
      <div className="flex min-w-0 flex-col gap-4">
        <ClientPackageTable
          rows={rows.slice(offset, offset + 25)}
          timeZone={timeZone}
          onSaleOpen={
            schema.permissions.actions.includes("WF-09")
              ? (saleId) => setAccountSale({ scope, saleId })
              : undefined
          }
        />
        {rows.length ? (
          <Pagination
            total={rows.length}
            offset={offset}
            limit={25}
            onChange={(next) => setPagination({ scope, offset: next })}
          />
        ) : null}
      </div>
      {canReadPackagesModule(schema, "client_products") &&
      result.data.products.length ? (
        <ClientProductsPanel
          key={scope}
          clientId={clientId}
          onUpdated={() => {
            void result.mutate();
            onUpdated();
          }}
        />
      ) : null}
    </div>
  );
}
