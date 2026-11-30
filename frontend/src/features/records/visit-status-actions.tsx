"use client";

import useSWR from "swr";
import { Button } from "@/components/ui/button";
import { fetcher, recordPath } from "@/lib/api";
import { recordLabel } from "@/lib/format";
import type { RecordData, RecordPage } from "@/lib/types";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { availableVisitTransitions } from "./visit-status";

export function VisitStatusActions({
  record,
  onSelect,
  onReschedule,
  canChangeStatus,
}: {
  record: RecordData;
  onSelect: (selection: {
    stateId: string;
    actionCode: string;
    label: string;
  }) => void;
  onReschedule?: () => void;
  canChangeStatus: boolean;
}) {
  const { networkId, schema } = useWorkspace();
  const transitions = useSWR<RecordPage>(
    canChangeStatus
      ? recordPath("lifecycle_transitions", networkId, {
          "filter.entity_kind": "visit",
          "filter.from_state_id": String(record.state_id),
          "filter.active": "true",
          limit: 500,
        })
      : null,
    fetcher,
  );
  const states = useSWR<RecordPage>(
    recordPath("lifecycle_states", networkId, { limit: 500 }),
    fetcher,
  );
  const available = availableVisitTransitions(
    record,
    transitions.data?.records ?? [],
    states.data?.records ?? [],
    schema.actor,
  );
  const currentState = states.data?.records.find(
    (state) => state.recordID === record.state_id,
  );
  const terminal = String(currentState?.is_terminal) === "true";
  return (
    <>
      {available.length ? (
        <span className="self-center text-sm font-medium">Изменить статус</span>
      ) : null}
      {available.map(({ transition, target }) => (
        <Button
          key={transition.recordID}
          variant="default"
          onClick={() =>
            onSelect({
              stateId: target.recordID,
              actionCode: String(transition.action_code),
              label: recordLabel(target),
            })
          }
        >
          {recordLabel(target)}
        </Button>
      ))}
      {onReschedule && currentState && !terminal ? (
        <Button variant="outline" onClick={onReschedule}>
          Перенести или отменить
        </Button>
      ) : null}
      {transitions.error || states.error ? (
        <Button
          variant="outline"
          onClick={() => {
            void transitions.mutate();
            void states.mutate();
          }}
        >
          Повторить загрузку статусов
        </Button>
      ) : null}
    </>
  );
}
