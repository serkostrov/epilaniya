"use client";
import { useState } from "react";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { PageHeader } from "@/components/shared/page-header";
import { EmptyState } from "@/components/shared/async-state";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { RecordList } from "@/features/records/record-list";
import { AmoLiveInbox } from "./amo-live-inbox";
import { WazzupChats } from "./wazzup-chats";
export function CommunicationsPage() {
  const { networkId, schema, identity, timeZone } = useWorkspace();
  const [tab, setTab] = useState("wazzup");
  if (
    !schema.permissions.readableModules?.includes("communication_threads") ||
    !(schema.actor.superuser || schema.actor.roles.includes("epilaniya-administrator"))
  )
    return <EmptyState title="Раздел недоступен" />;
  const canReadChats = schema.permissions.readableModules?.includes("messages");
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <PageHeader title="Переписка и звонки" />
      <Tabs value={tab} onValueChange={setTab}>
        <TabsList>
          <TabsTrigger value="wazzup">Чаты Wazzup</TabsTrigger>
          {canReadChats ? <TabsTrigger value="amocrm">Чаты amoCRM</TabsTrigger> : null}
          <TabsTrigger value="calls">Звонки</TabsTrigger>
          {schema.permissions.readableModules?.includes(
            "integration_events",
          ) ? (
            <TabsTrigger value="inbox">Входящие события</TabsTrigger>
          ) : null}
        </TabsList>
        <TabsContent value="wazzup">
          <WazzupChats key={`${identity.userId}:${networkId}`} networkId={networkId} userId={identity.userId} />
        </TabsContent>
        {canReadChats ? (
          <TabsContent value="amocrm">
            <AmoLiveInbox key={`${identity.userId}:${networkId}`} networkId={networkId} userId={identity.userId} timeZone={timeZone} />
          </TabsContent>
        ) : null}
        <TabsContent value="calls">
          <RecordList
            definition={{
              module: "calls",
              title: "Звонки",
              description: "",
              columns: [
                "started_at",
                "client_id",
                "lead_id",
                "phone_raw",
                "direction",
                "duration_seconds",
                "business_result",
              ],
              dateField: "started_at",
            }}
          />
        </TabsContent>
        <TabsContent value="inbox">
          <RecordList
            definition={{
              module: "integration_events",
              title: "Входящие события",
              description: "",
              columns: ["event_kind", "state", "error_code", "received_at"],
              statusField: "state",
            }}
            fixedFilters={{ "filter.direction": "in" }}
          />
        </TabsContent>
      </Tabs>
    </div>
  );
}
