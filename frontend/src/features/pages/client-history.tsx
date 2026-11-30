"use client";

import { useState } from "react";
import dynamic from "next/dynamic";
import { RecordList } from "@/features/records/record-list";
import type { ListDefinition } from "@/features/records/catalog";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { cn } from "@/lib/utils";
import { CommunicationPanel } from "@/features/communications/communication-panel";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { EmptyState } from "@/components/shared/async-state";
import { ClientPackages } from "./client-packages";
import { canReadPackagesModule } from "./client-packages-model";
import { ClientVisitHistory } from "./client-visit-history";

const CalendarClientDetail = dynamic(
  () =>
    import("@/features/calendar/calendar-client-detail").then(
      (module) => module.CalendarClientDetail,
    ),
  { ssr: false },
);

const lists: Record<string, ListDefinition> = {
  visits: {
    module: "visits",
    title: "Визиты",
    description: "",
    columns: [
      "starts_at",
      "branch_id",
      "employee_id",
      "state_id",
      "payment_state",
    ],
    dateField: "starts_at",
  },
  sales: {
    module: "sales",
    title: "Покупки",
    description: "",
    columns: ["number", "sold_at", "branch_id", "total_minor", "state"],
    dateField: "sold_at",
  },
  payments: {
    module: "money_movements",
    title: "Платежи",
    description: "",
    columns: [
      "occurred_at",
      "kind",
      "cash_account_id",
      "amount_minor",
      "state",
    ],
    dateField: "occurred_at",
  },
  products: {
    module: "client_products",
    title: "Абонементы и сертификаты",
    description: "",
    columns: [],
  },
};

export function ClientHistory({
  clientId,
  tab,
  onTabChange,
  revision,
  onUpdated,
}: {
  clientId: string;
  tab: string;
  onTabChange: (tab: string) => void;
  revision: number;
  onUpdated: () => void;
}) {
  const { identity, networkId, branchId, schema } = useWorkspace();
  const scope = JSON.stringify([
    identity.userId,
    networkId,
    branchId,
    clientId,
    schema.actor,
    schema.permissions,
  ]);
  const [selectedClient, setSelectedClient] = useState<{
    scope: string;
    id: string;
  }>();
  const visibleLists = Object.entries(lists).filter(([key, list]) =>
    key === "products"
      ? canReadPackagesModule(schema, "client_products") ||
        canReadPackagesModule(schema, "source_package_snapshots")
      : canReadPackagesModule(schema, list.module),
  );
  const canReadCommunications = canReadPackagesModule(
    schema,
    "communication_threads",
  );
  const requestedTab = tab === "archive" ? "visits" : tab;
  const selected =
    visibleLists.some(([key]) => key === requestedTab) ||
    (canReadCommunications && requestedTab === "communications")
      ? requestedTab
      : (visibleLists[0]?.[0] ??
        (canReadCommunications ? "communications" : ""));
  if (!selected)
    return <EmptyState title="Нет доступа к истории клиента" description="" />;
  return (
    <div
      className={cn(
        "flex min-w-0 flex-col gap-5",
        selected === "communications" && "h-full min-h-0 gap-2",
      )}
    >
      <h3
        className={cn(
          "text-lg font-semibold",
          selected === "communications" &&
            "shrink-0 [@media(max-height:850px)]:sr-only",
        )}
      >
        История клиента
      </h3>
      <Tabs
        value={selected}
        onValueChange={onTabChange}
        className={selected === "communications" ? "min-h-0 flex-1" : undefined}
      >
        <TabsList className="max-w-full shrink-0 justify-start overflow-x-auto">
          {visibleLists.map(([key, list]) => (
            <TabsTrigger key={key} value={key}>
              {list.title}
            </TabsTrigger>
          ))}
          {canReadCommunications ? (
            <TabsTrigger value="communications">Коммуникации</TabsTrigger>
          ) : null}
        </TabsList>
        {canReadCommunications ? (
          <TabsContent value="communications" className="min-h-0">
            <CommunicationPanel clientId={clientId} showCallAction={false} />
          </TabsContent>
        ) : null}
        {visibleLists.map(([key, list]) => (
          <TabsContent key={key} value={key}>
            {key === "visits" ? (
              <ClientVisitHistory
                key={`${scope}:${revision}`}
                clientId={clientId}
                onUpdated={onUpdated}
                onClientOpen={(id) => {
                  if (id !== clientId) setSelectedClient({ scope, id });
                }}
              />
            ) : key === "products" ? (
              <ClientPackages
                key={`${scope}:${revision}`}
                clientId={clientId}
                onUpdated={onUpdated}
              />
            ) : (
              <RecordList
                key={`${scope}:${key}:${revision}`}
                embedded
                definition={list}
                fixedFilters={{ "filter.client_id": clientId }}
              />
            )}
          </TabsContent>
        ))}
      </Tabs>
      {selectedClient?.scope === scope ? (
        <CalendarClientDetail
          key={`${scope}:${selectedClient.id}`}
          clientId={selectedClient.id}
          onClose={() => setSelectedClient(undefined)}
        />
      ) : null}
    </div>
  );
}
