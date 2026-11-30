"use client";

import { useState } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/shared/page-header";
import { Field, FieldLabel } from "@/components/ui/field";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ReferencePicker } from "@/features/records/reference-picker";
import { RecordList } from "@/features/records/record-list";
import { lists } from "@/features/records/catalog";
import { useWorkspace } from "@/features/workspace/workspace-provider";
const CommandDialog = dynamic(
  () =>
    import("@/features/commands/command-dialog").then(
      (module) => module.CommandDialog,
    ),
  { ssr: false },
);

export function FinanceOperations() {
  const { identity, networkId, branchId } = useWorkspace();
  return (
    <ScopedFinanceOperations
      key={`${identity.userId}:${networkId}:${branchId}`}
    />
  );
}
function ScopedFinanceOperations() {
  const { schema } = useWorkspace();
  const [clientId, setClientId] = useState("");
  const [action, setAction] = useState("");
  const [revision, setRevision] = useState(0);
  const definitions = [
    { ...lists.finance, title: "Оплаты" },
    {
      module: "sales",
      title: "Продажи",
      description: "",
      columns: ["number", "sold_at", "total_minor", "state"],
      branchField: "branch_id",
      dateField: "sold_at",
      actions: ["WF-11"],
    },
    { ...lists.debts, title: "Долги" },
  ].filter((definition) =>
    schema.permissions.readableModules?.includes(definition.module),
  );
  return (
    <div className="flex flex-col gap-5">
      <PageHeader title="Финансы">
        {[
          ["WF-08", "Продажа и оплата"],
          ["WF-09", "Принять оплату"],
        ]
          .filter(([code]) => schema.permissions.actions.includes(code))
          .map(([code, label]) => (
            <Button
              key={code}
              variant="outline"
              onClick={() => setAction(code)}
            >
              {label}
            </Button>
          ))}
      </PageHeader>
      <Field>
        <FieldLabel htmlFor="finance-client">Клиент</FieldLabel>
        <ReferencePicker
          id="finance-client"
          module="clients"
          value={clientId}
          onChange={setClientId}
          label="Клиент"
        />
      </Field>
      {clientId ? (
        <>
          <Button variant="outline" asChild>
            <Link href={`/clients/${clientId}`}>Карточка клиента</Link>
          </Button>
          {definitions.length ? (
            <Tabs key={clientId} defaultValue={definitions[0].module}>
              <TabsList>
                {definitions.map((definition) => (
                  <TabsTrigger
                    key={definition.module}
                    value={definition.module}
                  >
                    {definition.title}
                  </TabsTrigger>
                ))}
              </TabsList>
              {definitions.map((definition) => (
                <TabsContent key={definition.module} value={definition.module}>
                  <RecordList
                    key={`${clientId}:${revision}:${definition.module}`}
                    embedded
                    definition={definition}
                    fixedFilters={{ "filter.client_id": clientId }}
                  />
                </TabsContent>
              ))}
            </Tabs>
          ) : null}
        </>
      ) : null}
      {action ? (
        <CommandDialog
          code={action}
          open
          initial={clientId ? { clientId } : {}}
          onOpenChange={(open) => {
            if (!open) setAction("");
          }}
          onSuccess={() => setRevision((value) => value + 1)}
        />
      ) : null}
    </div>
  );
}
