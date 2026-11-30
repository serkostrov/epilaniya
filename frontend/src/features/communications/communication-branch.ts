import type { MessageConnection } from "./message-options";

type BranchOptions = { branchId: string; connections: MessageConnection[] };

export function resolveThreadBranch(
  candidates: BranchOptions[],
  connectionId: string,
  channel: string,
): { branchId: string } | { branchId: null } {
  const matches = candidates.filter(({ connections }) =>
    connections.some(
      (connection) =>
        connection.recordID === connectionId &&
        connection.configured &&
        connection.operations.includes("message.send") &&
        connection.channels.includes(channel),
    ),
  );
  const authorizedBranches = matches.map(({ branchId }) => branchId).sort();
  return { branchId: authorizedBranches[0] ?? null };
}
