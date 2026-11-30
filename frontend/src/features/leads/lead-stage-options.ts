"use client";

import useSWR from "swr";
import { api } from "@/lib/api";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import type { LeadBoardTransition } from "./lead-board";

export type LeadStageOptions = {
  bySource: Record<string, LeadBoardTransition[]>;
};

export function useLeadStageOptions() {
  const workspace = useWorkspace();
  const enabled = workspace.schema.permissions.actions.includes("WF-03");
  const key = enabled
    ? ([
        "lead-stage-options",
        workspace.identity.userId,
        workspace.networkId,
        workspace.branchId,
        JSON.stringify([workspace.schema.actor, workspace.schema.permissions]),
      ] as const)
    : null;
  return useSWR<LeadStageOptions>(key, () =>
    api<LeadStageOptions>(
      `/v1/lead-stage-options?${new URLSearchParams({ networkId: workspace.networkId })}`,
    ),
  );
}
