import type { RecordData } from "@/lib/types";

export type TaskRecord = RecordData & {
  client_id?: string | null;
  lead_id?: string | null;
  branch_id?: string | null;
  title?: string | null;
  due_at?: string | null;
  done_at?: string | null;
  assigned_to?: string | null;
};

export type TaskBucket =
  "overdue" | "today" | "later" | "no_deadline" | "completed";

export const taskBucketLabels: Record<TaskBucket, string> = {
  overdue: "Просроченные",
  today: "Сегодня",
  later: "Позже",
  no_deadline: "Без срока",
  completed: "Выполненные",
};

export const taskBuckets: TaskBucket[] = [
  "overdue",
  "today",
  "later",
  "no_deadline",
  "completed",
];

export function taskTimeZoneFor(
  task: TaskRecord | undefined,
  branches: RecordData[],
  fallback: string,
  fallbackBranchId?: string,
) {
  const branchId = String(task?.branch_id || fallbackBranchId || "");
  const timezone = branches.find(
    (branch) => branch.recordID === branchId,
  )?.timezone;
  return typeof timezone === "string" && timezone ? timezone : fallback;
}

function localDate(value: string, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(value));
  const values = Object.fromEntries(
    parts
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, part.value]),
  );
  return `${values.year}-${values.month}-${values.day}`;
}

export function isTaskDone(task: TaskRecord) {
  return Boolean(task.done_at);
}

/** Buckets are derived from the branch timezone, with completion taking precedence. */
export function taskBucket(
  task: TaskRecord,
  today: string,
  timeZone: string,
): TaskBucket {
  if (isTaskDone(task)) return "completed";
  if (!task.due_at || Number.isNaN(Date.parse(String(task.due_at))))
    return "no_deadline";
  const dueDate = localDate(String(task.due_at), timeZone);
  if (dueDate < today) return "overdue";
  if (dueDate === today) return "today";
  return "later";
}

export function groupTasks(
  records: TaskRecord[],
  today: string,
  timeZone: string,
  branches: RecordData[] = [],
) {
  const grouped: Record<TaskBucket, TaskRecord[]> = {
    overdue: [],
    today: [],
    later: [],
    no_deadline: [],
    completed: [],
  };
  for (const task of records) {
    const taskTimeZone = taskTimeZoneFor(task, branches, timeZone);
    const taskToday = branches.length
      ? localDate(new Date().toISOString(), taskTimeZone)
      : today;
    grouped[taskBucket(task, taskToday, taskTimeZone)].push(task);
  }
  return grouped;
}

export function taskTitle(task: TaskRecord) {
  const title = String(task.title ?? "").trim();
  return title || "Без названия";
}
