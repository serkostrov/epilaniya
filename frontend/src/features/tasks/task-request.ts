import { Temporal } from "@js-temporal/polyfill";
import type { RecordData } from "@/lib/types";
import type { TaskRecord } from "./task-utils";

export type TaskDraft = {
  title: string;
  dueAt: string;
  assignedTo: string;
  assigneeEmployeeId: string;
  done: boolean;
  leadId: string;
  clientId: string;
  // Undefined means the operator has not chosen; null is an explicit network task.
  branchId?: string | null;
};

export type TaskRequest = Record<string, unknown> & {
  networkId: string;
  mode: "task_save";
};

export type TaskRequestContext = {
  leadId?: string;
  clientId?: string;
  branchId?: string;
};

export type TaskWorkspaceContext = {
  networkId: string;
  timeZone: string;
};

export function taskAssigneeBranches(
  branches: RecordData[],
  assignments: RecordData[],
  employeeId: string,
  now = Temporal.Now.instant(),
) {
  return branches.filter((branch) => {
    if (typeof branch.timezone !== "string") return false;
    const day = now
      .toZonedDateTimeISO(branch.timezone)
      .toPlainDate()
      .toString();
    return assignments.some(
      (row) =>
        row.employee_id === employeeId &&
        row.branch_id === branch.recordID &&
        (row.active === true || row.active === "true") &&
        typeof row.valid_from === "string" &&
        row.valid_from <= day &&
        (!row.valid_to || String(row.valid_to) >= day),
    );
  });
}

export function toLocalDateTime(value: unknown, timeZone: string) {
  if (!value || Number.isNaN(Date.parse(String(value)))) return "";
  try {
    return Temporal.Instant.from(String(value))
      .toZonedDateTimeISO(timeZone)
      .toPlainDateTime()
      .toString({ smallestUnit: "minute" });
  } catch {
    return "";
  }
}

export function toInstant(value: string, timeZone: string) {
  if (!value) return null;
  try {
    return Temporal.PlainDateTime.from(value)
      .toZonedDateTime(timeZone, { disambiguation: "reject" })
      .toInstant()
      .toString();
  } catch {
    return undefined;
  }
}

export function draftFromTask(
  task: TaskRecord | undefined,
  context: TaskRequestContext | undefined,
  timeZone: string,
): TaskDraft {
  return {
    title: task?.title ? String(task.title) : "",
    dueAt: toLocalDateTime(task?.due_at, timeZone),
    assignedTo: task?.assigned_to ? String(task.assigned_to) : "",
    assigneeEmployeeId: "",
    done: Boolean(task?.done_at),
    leadId: String(task?.lead_id ?? context?.leadId ?? ""),
    clientId: String(task?.client_id ?? context?.clientId ?? ""),
    branchId: task ? undefined : context?.branchId || undefined,
  };
}

/** Build the only payload accepted by the task sheet's WF-13 operation. */
export function buildTaskRequest(
  draft: TaskDraft,
  task: TaskRecord | undefined,
  baseline: TaskRecord | undefined,
  workspace: TaskWorkspaceContext,
): { request?: TaskRequest; errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  const title = draft.title.trim();
  if (!title) errors.title = "Укажите название задачи";
  if (!task && !draft.leadId.trim() && !draft.clientId.trim())
    errors.relation = "Укажите сделку или клиента";
  if (
    !task &&
    !draft.leadId.trim() &&
    !draft.branchId &&
    draft.branchId !== null
  )
    errors.branchId = "Выберите филиал или всю сеть";
  const dueAt = toInstant(draft.dueAt, workspace.timeZone);
  if (draft.dueAt && dueAt === undefined)
    errors.dueAt = "Укажите корректные дату и время";
  if (Object.keys(errors).length) return { errors };

  const request: TaskRequest = {
    networkId: workspace.networkId,
    mode: "task_save",
  };
  if (task) {
    request.taskId = String(task.recordID);
    request.expectedRevision = Number(baseline?.revision ?? task.revision);
    const current = baseline ?? task;
    if (!current.lead_id && !current.branch_id && draft.branchId)
      request.branchId = draft.branchId;
    request.title = title;
    request.dueAt =
      draft.dueAt &&
      draft.dueAt === toLocalDateTime(current.due_at, workspace.timeZone)
        ? current.due_at
        : dueAt;
    request.assignedTo = draft.assignedTo.trim() || null;
    request.done = draft.done;
  } else {
    if (draft.leadId.trim()) request.leadId = draft.leadId.trim();
    else if (draft.clientId.trim()) request.clientId = draft.clientId.trim();
    if (!draft.leadId.trim() && draft.branchId)
      request.branchId = draft.branchId;
    request.title = title;
    request.dueAt = dueAt ?? null;
    request.assignedTo = draft.assignedTo.trim() || null;
  }
  return { request, errors };
}
