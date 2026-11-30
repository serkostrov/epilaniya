import { requireThat } from "../errors.mjs";
import { requireBranch, requireRecord } from "../access/auth.mjs";
import { requireOperationPermission } from "../access/operation-permissions.mjs";
import { identifier } from "../store.mjs";
import { requireUnoccupiedWorkIntervals } from "./work-interval-occupancy.mjs";

/** Atomic, audited retirement of explicitly selected employee intervals. */
export async function removeWorkIntervals(tx, actor, request) {
  requireOperationPermission(actor, "work_interval");
  const allowedFields = new Set([
    "networkId",
    "mode",
    "branchId",
    "employeeId",
    "intervals",
    "reason",
  ]);
  requireThat(
    Object.keys(request).every((key) => allowedFields.has(key)),
    "INVALID_INTERVAL_FIELDS",
    "Недопустимые поля удаления интервалов",
  );
  requireBranch(actor, request.branchId);
  requireThat(
    request.employeeId && !request.resourceId,
    "INTERVAL_TARGET_REQUIRED",
    "Выберите сотрудника",
  );
  requireThat(
    Array.isArray(request.intervals) &&
      request.intervals.length > 0 &&
      request.intervals.length <= 100,
    "INTERVALS_REQUIRED",
    "Выберите от 1 до 100 интервалов",
  );
  requireThat(
    new Set(request.intervals.map((item) => item.intervalId)).size ===
      request.intervals.length,
    "DUPLICATE_INTERVAL",
    "Интервал указан повторно",
  );
  const records = [];
  for (const item of [...request.intervals].sort((a, b) =>
    String(a.intervalId).localeCompare(String(b.intervalId)),
  )) {
    requireThat(
      item &&
        typeof item === "object" &&
        Object.keys(item).every((key) =>
          ["intervalId", "expectedRevision"].includes(key),
        ) &&
        Number.isSafeInteger(item.expectedRevision) &&
        item.expectedRevision >= 1,
      "REVISION_REQUIRED",
      "Передайте версию интервала",
    );
    const old = await tx.get("work_intervals", item.intervalId, { lock: true });
    requireRecord(actor, old);
    requireThat(
      old.branch_id === request.branchId &&
        old.employee_id === request.employeeId &&
        !old.resource_id,
      "INTERVAL_TARGET_MISMATCH",
      "Интервал относится к другому сотруднику или филиалу",
      403,
    );
    requireThat(
      old.revision === item.expectedRevision,
      "REVISION_CONFLICT",
      "Расписание изменено; перечитайте текущую версию",
      409,
    );
    records.push(old);
  }
  await tx.lock(`visit-day-integrity:${tx.networkId}`);
  await tx.lock(`slot:${tx.networkId}:employee:${request.employeeId}`);
  await requireUnoccupiedWorkIntervals(tx, {
    branchId: request.branchId, employeeId: request.employeeId, ranges: records,
    message: "Сначала перенесите записи из удаляемого интервала",
  });
  const module = tx.module("work_intervals");
  for (const old of records) {
    const result = await tx.query(
      `UPDATE ${identifier(module.table)} SET deleted_at=now(),deleted_by=$1,revision=revision+1,updated_at=now(),updated_by=$1 WHERE id=$2 AND rel_module=$3 AND rel_namespace=$4 AND deleted_at IS NULL AND revision=$5`,
      [
        tx.actorId,
        old.recordID,
        String(module.moduleID),
        String(tx.registry.namespaceID),
        old.revision,
      ],
    );
    requireThat(
      result.rowCount === 1,
      "REVISION_CONFLICT",
      "Расписание изменено; перечитайте текущую версию",
      409,
    );
    await tx.audit(
      "work_intervals",
      old.recordID,
      "remove_work_interval",
      old,
      null,
      request.reason ?? "",
    );
  }
  return { removedIntervalIds: records.map((item) => item.recordID) };
}
