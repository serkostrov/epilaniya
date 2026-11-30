"use client";

import { useEffect, useRef, useState } from "react";
import useSWR from "swr";
import { api, recordPath } from "@/lib/api";
import { recordLabel } from "@/lib/format";
import type { RecordData, RecordPage } from "@/lib/types";
import { Button } from "@/components/ui/button";
import { readIntent } from "@/features/commands/intent";
import { CommandDialog } from "@/features/commands/command-dialog";
import { availableVisitCancellations } from "./visit-status";
import { useWorkspace } from "@/features/workspace/workspace-provider";

type Choice = { stateId: string; actionCode: string; label: string };

export function VisitCancellation({
  record,
  disabled,
  nonTerminal,
  onSuccess,
}: {
  record: RecordData;
  disabled: boolean;
  nonTerminal: boolean;
  onSuccess: () => void;
}) {
  const { identity, networkId, branchId, schema } = useWorkspace();
  const [selecting, setSelecting] = useState(false);
  const [checking, setChecking] = useState(false);
  const active = useRef(false);
  const busy = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const [choice, setChoice] = useState<Choice | null>(null);
  const [recovery, setRecovery] = useState<Choice | null>(null);
  function readRecovery() {
    try {
      const intent = readIntent(sessionStorage, {
        userId: identity.userId,
        networkId,
        code: "WF-05",
      });
      const request = intent?.request;
      setRecovery(
        intent?.state === "unknown" &&
          request?.mode === "cancel" &&
          request.visitId === record.recordID &&
          typeof request.stateId === "string" &&
          request.actionCode === "cancel"
          ? { stateId: request.stateId, actionCode: "cancel", label: "" }
          : null,
      );
    } catch {
      setRecovery(null);
    }
  }
  useEffect(() => {
    readRecovery();
  }, [identity.userId, networkId, record.recordID]);
  const scope = JSON.stringify([
    identity.userId,
    networkId,
    branchId,
    record.recordID,
    record.branch_id,
    schema.actor,
    schema.permissions,
  ]);
  const readable = ["lifecycle_states", "lifecycle_transitions"].every(
    (handle) =>
      schema.modules.some((m) => m.handle === handle) &&
      (!schema.permissions.readableModules ||
        schema.permissions.readableModules.includes(handle)),
  );
  const options = useSWR(
    readable ? ["visit-cancel-options", scope] : null,
    async () => {
      const read = async (module: string) => {
        const page = await api<RecordPage>(
          recordPath(module, networkId, {
            "filter.entity_kind": "visit",
            limit: 500,
          }),
        );
        if (
          !Array.isArray(page.records) ||
          page.total !== page.records.length ||
          page.records.some(
            (row) => row.module !== module || row.network_id !== networkId,
          )
        )
          throw new Error("Не удалось подтвердить варианты отмены");
        return page.records;
      };
      const [states, transitions] = await Promise.all([
        read("lifecycle_states"),
        read("lifecycle_transitions"),
      ]);
      return { states, transitions };
    },
    { keepPreviousData: false, revalidateOnFocus: false },
  );
  const choicesFor = (data: typeof options.data) =>
    data
      ? availableVisitCancellations(
          record,
          data.transitions,
          data.states,
          schema.actor,
        ).map(({ target }) => ({
          stateId: target.recordID,
          actionCode: "cancel" as const,
          label: recordLabel(target),
        }))
      : [];
  const choices = choicesFor(options.data);
  if (!nonTerminal && !recovery) return null;
  return (
    <>
      <Button
        variant="outline"
        disabled={
          disabled ||
          checking ||
          (!recovery &&
            (!options.data ||
              Boolean(options.error) ||
              options.isValidating ||
              choices.length === 0))
        }
        onClick={async () => {
          if (busy.current) return;
          if (recovery) {
            setChoice(recovery);
            return;
          }
          busy.current = true;
          setChecking(true);
          try {
            const fresh = choicesFor(await options.mutate());
            if (!active.current || !fresh?.length) return;
            if (fresh.length === 1) setChoice(fresh[0]);
            else setSelecting(true);
          } catch {
            // The failed read remains visible through options.error.
          } finally {
            busy.current = false;
            if (active.current) setChecking(false);
          }
        }}
      >
        {recovery ? "Проверить отмену записи" : "Отменить запись"}
      </Button>
      {options.error ? (
        <Button variant="outline" onClick={() => void options.mutate()}>
          Повторить загрузку вариантов отмены
        </Button>
      ) : null}
      {selecting ? (
        <div role="group" aria-label="Выберите состояние отмены">
          <span>Выберите состояние отмены</span>
          {choices.map((item) => (
            <Button
              key={item.stateId}
              variant="outline"
              onClick={() => {
                setSelecting(false);
                setChoice(item);
              }}
            >
              {item.label}
            </Button>
          ))}
        </div>
      ) : null}
      {choice ? (
        <CommandDialog
          code="WF-05"
          open
          fixedVisitCancellation
          requiresReason
          initial={{
            networkId,
            visitId: record.recordID,
            expectedRevision: record.revision,
            mode: "cancel",
            stateId: choice.stateId,
            actionCode: choice.actionCode,
          }}
          titleOverride="Отменить запись"
          onOpenChange={(open) => {
            if (!open) {
              setChoice(null);
              readRecovery();
            }
          }}
          onSuccess={onSuccess}
        />
      ) : null}
    </>
  );
}
