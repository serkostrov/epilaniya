"use client";

import { useLayoutEffect, useRef } from "react";
import { toast } from "sonner";
import {
  canonical,
  persistIntent,
  prepareIntent,
  readIntent,
  retainsUnresolvedIntent,
  settleIntent,
  type Intent,
  type IntentScope,
} from "@/features/commands/intent";
import { ApiError, executeAction } from "@/lib/api";
import type { LeadActivity } from "./lead-activity";

export function useLeadNotePin({
  scopeKey,
  userId,
  networkId,
  leadId,
  onChanged,
}: {
  scopeKey: string;
  userId: string;
  networkId: string;
  leadId: string;
  onChanged: () => Promise<unknown>;
}) {
  const activeScope = useRef<object | null>(null);
  const busy = useRef(new Set<string>());
  useLayoutEffect(() => {
    activeScope.current = {};
    return () => {
      activeScope.current = null;
    };
  }, [scopeKey]);

  return (event: LeadActivity, pinned: boolean) => {
    const generation = activeScope.current;
    if (!generation) return;
    const noteId = String(event.data.recordID);
    const expectedPinRevision = event.data.pinRevision;
    if (
      !/^[1-9]\d*$/.test(noteId) ||
      (expectedPinRevision !== null &&
        (typeof expectedPinRevision !== "string" ||
          !/^[1-9]\d*$/.test(expectedPinRevision)))
    )
      return;
    const scope: IntentScope = {
      userId,
      networkId,
      code: `WF-03:lead-note-pin:${scopeKey}:${noteId}`,
    };
    const request = {
      networkId,
      leadId,
      mode: "set_note_pin",
      noteId,
      pinned,
      expectedPinRevision,
    };

    const reportRetry = (operation: Intent) =>
      toast.error("Итог сохранения неизвестен", {
        action: {
          label: "Повторить запрос",
          onClick: () => void submit(operation),
        },
      });

    async function submit(operation: Intent) {
      if (activeScope.current !== generation || busy.current.has(scope.code))
        return;
      busy.current.add(scope.code);
      let persisted = false;
      try {
        persistIntent(sessionStorage, operation);
        persisted = true;
        const outcome = await executeAction(
          "WF-03",
          operation.request,
          operation.key,
          operation.userId,
        );
        if (outcome.ok !== true)
          throw new ApiError(
            502,
            "INVALID_RESPONSE",
            "Не удалось прочитать результат закрепления.",
          );
        settleIntent(sessionStorage, operation, "clear", true);
        if (activeScope.current === generation)
          void onChanged().catch(() => {});
      } catch (error) {
        if (activeScope.current !== generation) return;
        if (persisted && retainsUnresolvedIntent(error, true)) {
          reportRetry(operation);
          return;
        }
        if (persisted) {
          settleIntent(sessionStorage, operation, "clear", true);
          void onChanged().catch(() => {});
        }
        toast.error(
          error instanceof Error
            ? error.message
            : "Не удалось изменить закрепление",
        );
      } finally {
        busy.current.delete(scope.code);
      }
    }

    try {
      const previous = readIntent(
        sessionStorage,
        scope,
        (value) =>
          value.mode === request.mode &&
          value.networkId === networkId &&
          value.leadId === leadId &&
          value.noteId === noteId &&
          typeof value.pinned === "boolean" &&
          (value.expectedPinRevision === null ||
            (typeof value.expectedPinRevision === "string" &&
              /^[1-9]\d*$/.test(value.expectedPinRevision))),
      );
      if (
        previous?.state === "unknown" &&
        canonical(previous.request) !== canonical(request)
      ) {
        reportRetry(previous);
        return;
      }
      void submit(prepareIntent(scope, request, previous));
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : "Не удалось подготовить закрепление",
      );
    }
  };
}
