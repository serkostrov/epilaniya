"use client";

import { useId, useLayoutEffect, useRef, useState } from "react";
import type { RecordData } from "@/lib/types";
import { Button } from "@/components/ui/button";
import { Field, FieldLabel } from "@/components/ui/field";
import { Card, CardContent } from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ErrorState } from "@/components/shared/async-state";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import {
  LeadProductSession,
  selectionContextKey,
  type ProductSelectionContext,
  type ProductOption,
} from "./lead-product-model";

export function LeadProductPicker({
  lead,
  onSaved,
}: {
  lead: RecordData;
  onSaved: () => void;
}) {
  const workspace = useWorkspace();
  const permissions = workspace.schema.permissions;
  const supported =
    permissions.actions.includes("WF-03") &&
    permissions.readableModules?.includes("client_products") &&
    workspace.schema.modules
      .find((m) => m.handle === "leads")
      ?.fields.some((f) => f.name === "selected_product_id") &&
    workspace.schema.workflows.some(
      (flow) =>
        flow.code === "WF-03" &&
        JSON.stringify(flow.inputSchema).includes('"select_product"'),
    );
  if (
    !supported ||
    lead.network_id !== workspace.networkId ||
    !workspace.branches.some((b) => b.recordID === lead.branch_id) ||
    !lead.client_id
  )
    return (
      <p className="text-sm text-muted-foreground">Абонементы недоступны</p>
    );
  const context: ProductSelectionContext = {
    userId: workspace.identity.userId,
    networkId: workspace.networkId,
    leadId: lead.recordID,
    clientId: String(lead.client_id),
    branchId: String(lead.branch_id),
    workspaceBranchId: workspace.branchId,
    accessKey: JSON.stringify([
      workspace.schema.actor,
      permissions.actions,
      permissions.readableModules,
    ]),
  };
  return (
    <SelectionContent
      key={selectionContextKey(context)}
      context={context}
      lead={lead}
      canReadUnits={Boolean(
        permissions.readableModules?.includes("client_product_units"),
      )}
      onSaved={onSaved}
    />
  );
}
function SelectionContent({
  context,
  lead,
  canReadUnits,
  onSaved,
}: {
  context: ProductSelectionContext;
  lead: RecordData;
  canReadUnits: boolean;
  onSaved: () => void;
}) {
  const id = useId();
  const session = useRef<LeadProductSession | null>(null);
  const [confirmed, setConfirmed] = useState<RecordData | null>(null);
  const currentLead =
    confirmed && confirmed.revision >= lead.revision ? confirmed : lead;
  const [options, setOptions] = useState<ProductOption[]>([]);
  const [chosen, setChosen] = useState(
    String(currentLead.selected_product_id ?? ""),
  );
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [unknown, setUnknown] = useState(false);
  const [error, setError] = useState<string>();
  const [attention, setAttention] = useState<string>();
  const mounted = useRef(false);
  const latestSaved = useRef(onSaved);
  latestSaved.current = onSaved;
  async function load() {
    if (!session.current) return;
    setLoading(true);
    setError(undefined);
    try {
      const page = await session.current.page(canReadUnits);
      if (!mounted.current || !page) return;
      setOptions((old) => [...old, ...page.options]);
      setHasMore(page.hasMore);
    } catch (e) {
      if (mounted.current)
        setError(
          e instanceof Error ? e.message : "Не удалось загрузить абонементы",
        );
    } finally {
      if (mounted.current) setLoading(false);
    }
  }
  useLayoutEffect(() => {
    mounted.current = true;
    try {
      session.current = new LeadProductSession(context, sessionStorage);
      setUnknown(session.current.plan?.state === "unknown");
      if (session.current.plan?.state === "unknown")
        setChosen(session.current.plan.request.clientProductId ?? "");
      void load();
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "Не удалось восстановить выбор",
      );
      setLoading(false);
    }
    return () => {
      mounted.current = false;
      session.current?.stop();
    };
    // This instance is keyed by the full actor/network/lead/client/branch/access context.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useLayoutEffect(() => {
    if (!unknown && !busy)
      setChosen(String(currentLead.selected_product_id ?? ""));
  }, [currentLead.selected_product_id, unknown, busy]);
  async function save(productId: string | null, retry = false) {
    if (!session.current || busy) return;
    setBusy(true);
    setError(undefined);
    setAttention(undefined);
    try {
      const result = retry
        ? await session.current.retry()
        : await session.current.save(currentLead, productId);
      if (!mounted.current || !result) return;
      setConfirmed(result.lead);
      setUnknown(false);
      setChosen(String(result.lead.selected_product_id ?? ""));
      if (
        (result.attention as { requiresAttention?: boolean })?.requiresAttention
      )
        setAttention(
          "Выбор сохранён. Автоматизация требует проверки в журнале.",
        );
      latestSaved.current();
    } catch (e) {
      if (mounted.current) {
        setUnknown(session.current.plan?.state === "unknown");
        setError(e instanceof Error ? e.message : "Не удалось сохранить выбор");
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  }
  const disabled = busy || loading || unknown || !session.current;
  return (
    <Card className="shrink-0">
      <CardContent className="space-y-3 pt-6">
        <Field>
          <FieldLabel htmlFor={id}>Абонемент сделки</FieldLabel>
          <Select value={chosen} onValueChange={setChosen} disabled={disabled}>
            <SelectTrigger id={id} className="w-full min-w-0">
              <SelectValue placeholder="Выберите абонемент">
                {options.find((o) => o.record.recordID === chosen)?.label ??
                  (chosen ? "Выбранный абонемент" : undefined)}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {options.map((option) => (
                  <SelectItem
                    key={option.record.recordID}
                    value={option.record.recordID}
                  >
                    {option.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </Field>
        {hasMore ? (
          <Button
            type="button"
            variant="outline"
            disabled={busy || loading || unknown}
            onClick={() => void load()}
          >
            Ещё абонементы
          </Button>
        ) : null}
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            disabled={
              disabled ||
              !chosen ||
              chosen === String(currentLead.selected_product_id ?? "")
            }
            onClick={() => void save(chosen)}
          >
            Сохранить
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={disabled || !currentLead.selected_product_id}
            onClick={() => void save(null)}
          >
            Снять выбор
          </Button>
          {unknown ? (
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => void save(null, true)}
            >
              Повторить исходный выбор
            </Button>
          ) : null}
        </div>
        {error ? (
          <ErrorState
            title="Выбор не подтверждён"
            error={error}
            onRetry={
              !unknown && session.current
                ? () => {
                    latestSaved.current();
                    void load();
                  }
                : undefined
            }
          />
        ) : null}
        {attention ? (
          <p role="status" className="text-sm text-muted-foreground">
            {attention}
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}
