"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { api, executeAction } from "@/lib/api";
import type { JsonSchema, RecordData } from "@/lib/types";
import {
  persistIntent,
  prepareIntent,
  readIntent,
  retainsUnresolvedIntent,
  settleIntent,
  type Intent,
  type IntentScope,
} from "@/features/commands/intent";
import {
  validStoredRequest,
  type Draft,
} from "@/features/commands/schema-model";
import { bookingQuantityUnits } from "@/features/commands/booking-duration-model";
import { loadEditVisitItems } from "./edit-items-model";

type Mode = "change_client" | "edit_retail";
type Options = {
  userId: string;
  networkId: string;
  record: RecordData;
  mode: Mode;
  schema: JsonSchema;
  onSaved: (record: RecordData) => void;
};

export function useVisitInlineCommand({
  userId,
  networkId,
  record,
  mode,
  schema,
  onSaved,
}: Options) {
  const recordId = record.recordID,
    branchId = String(record.branch_id);
  const scope: IntentScope = {
    userId,
    networkId,
    code: `WF-05:inline:${mode}:${branchId}:${recordId}`,
  };
  const [intent, setIntent] = useState<Intent | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [unavailable, setUnavailable] = useState(false);
  const current = useRef(false),
    busy = useRef(false);
  const valid = (request: Draft) =>
    request.mode === mode &&
    request.visitId === recordId &&
    request.branchId === branchId &&
    request.networkId === networkId &&
    validStoredRequest(schema, request);
  useLayoutEffect(() => {
    current.current = true;
    try {
      setIntent(readIntent(sessionStorage, scope, valid));
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "Не удалось загрузить сохранённый запрос.",
      );
      setUnavailable(true);
    }
    return () => {
      current.current = false;
    };
    // The caller keys this editor by actor, branch, visit, and permissions.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const unknown = intent?.state === "unknown";
  async function save(values: Draft) {
    if (!current.current || busy.current || unavailable) return;
    const request = unknown
      ? intent.request
      : {
          ...values,
          networkId,
          branchId,
          visitId: recordId,
          mode,
          expectedRevision: record.revision,
        };
    if (!valid(request)) {
      setError("Проверьте поля перед сохранением.");
      return;
    }
    let operation: Intent | undefined;
    let received = false;
    try {
      operation = prepareIntent(scope, request, intent);
      persistIntent(sessionStorage, operation);
      setIntent(operation);
      busy.current = true;
      setPending(true);
      setError("");
      const result = await executeAction(
        "WF-05",
        request,
        operation.key,
        userId,
      );
      received = true;
      if (!current.current) return;
      const matches = (fresh: RecordData | undefined) =>
        fresh?.module === "visits" &&
        fresh.recordID === recordId &&
        fresh.network_id === networkId &&
        fresh.branch_id === branchId &&
        Number.isSafeInteger(fresh.revision) &&
        fresh.revision > Number(request.expectedRevision) &&
        (mode !== "change_client" || fresh.client_id === request.clientId);
      if (!result.ok || !matches(result.result?.visit as RecordData))
        throw new Error(
          "Сервер не подтвердил изменение. Повторите сохранение.",
        );
      const path = `/v1/records/visits/${recordId}?networkId=${networkId}`;
      const fresh = await api<RecordData>(path);
      if (!matches(fresh))
        throw new Error(
          "Не удалось подтвердить изменение. Повторите сохранение.",
        );
      if (mode === "edit_retail") {
        const rows = (await loadEditVisitItems(networkId, recordId)).filter(
          (row) => row.retail_item_id,
        );
        const items = request.retailItems as Draft[];
        const after = await api<RecordData>(path);
        if (
          !matches(after) ||
          after.revision !== fresh.revision ||
          rows.length !== items.length ||
          rows.some(
            (row, i) =>
              row.retail_item_id !== items[i].retailItemId ||
              bookingQuantityUnits(row.quantity) !==
                bookingQuantityUnits(items[i].quantity) ||
              String(row.discount_bps ?? "0") !==
                String(items[i].discountBps ?? "0"),
          )
        )
          throw new Error(
            "Не удалось подтвердить товары записи. Повторите сохранение.",
          );
      }
      if (!settleIntent(sessionStorage, operation, "clear", current.current))
        return;
      setIntent(null);
      onSaved(fresh);
    } catch (failure) {
      if (!current.current) return;
      if (operation && !retainsUnresolvedIntent(failure, unknown, received)) {
        if (
          settleIntent(sessionStorage, operation, "rejected", current.current)
        )
          setIntent({ ...operation, state: "rejected" });
      }
      setError(
        failure instanceof Error
          ? failure.message
          : "Не удалось сохранить запись.",
      );
    } finally {
      busy.current = false;
      if (current.current) setPending(false);
    }
  }
  return { intent, error, pending, unknown, unavailable, save };
}
