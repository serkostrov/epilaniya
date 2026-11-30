/** Reconcile the named employee's future shifts with the supplied YCLIENTS PDF. */
import fs from "node:fs";
import { createHash } from "node:crypto";
import { Database } from "../../modules/domain/store.mjs";
import { Engine } from "../../modules/domain/engine.mjs";
import { loadHandlers } from "../../modules/domain/handlers.mjs";

const mode = process.argv[2];
const planPath = process.argv[3];
const pdfPath = process.argv[4];
if (!["--dry-run", "--apply"].includes(mode) || !planPath || !pdfPath)
  throw new Error("Use --dry-run|--apply plan.json schedule.pdf");
const plan = JSON.parse(fs.readFileSync(planPath, "utf8"));
if (
  plan.format !== "epilaniya.dzer-yaver-shifts.2026-09-29" ||
  plan.networkId !== "515236727552475137" ||
  plan.branchId !== "8000000000000001344" ||
  plan.employeeId !== "8000000000000168776" ||
  plan.updates?.length !== 2 ||
  plan.creates?.length !== 8 ||
  createHash("sha256").update(fs.readFileSync(pdfPath)).digest("hex") !== plan.sourcePdfSha256
)
  throw new Error("Shift plan or source PDF differs from reviewed data");

const iso = (value) => new Date(value).toISOString();
const same = (row, desired) =>
  row.kind === "work" && row.starts_at === iso(desired.startsAt) && row.ends_at === iso(desired.endsAt);
const db = new Database();
try {
  const admin = await db.transaction(async (tx) => {
    const users = await tx.query(
      "SELECT id::text AS id FROM users WHERE email=$1 AND deleted_at IS NULL",
      ["admin@epilaniya.local"],
    );
    if (users.rowCount !== 1) throw new Error("Migration operator unavailable");
    return users.rows[0].id;
  });
  const preflight = await db.transaction(async (tx) => {
    const network = await tx.get("networks", plan.networkId);
    const branch = await tx.get("branches", plan.branchId);
    const employee = await tx.get("employees", plan.employeeId);
    if (network.name !== "Эпилания" || !branch.active || employee.status !== "active")
      throw new Error("Target network, branch or employee changed");
    const intervals = await tx.list("work_intervals", {
      where: { branch_id: plan.branchId, employee_id: plan.employeeId }, limit: 1000,
    });
    const actions = [];
    for (const desired of plan.updates) {
      const newRows = intervals.filter((row) => same(row, desired));
      const oldRows = intervals.filter((row) => same(row, {
        startsAt: desired.oldStartsAt, endsAt: desired.oldEndsAt,
      }));
      if (newRows.length === 1 && oldRows.length === 0) continue;
      if (newRows.length !== 0 || oldRows.length !== 1)
        throw new Error(`Unexpected existing shift on ${desired.date}`);
      const old = oldRows[0];
      const bookings = await tx.query(
        "SELECT 1 FROM epilaniya_slot_locks WHERE network_id=$1 AND resource_key=$2 AND tstzrange(starts_at,ends_at,'[)') && tstzrange($3,$4,'[)') LIMIT 1",
        [plan.networkId, `employee:${plan.employeeId}`, old.starts_at, old.ends_at],
      );
      if (bookings.rowCount) throw new Error(`Booked shift needs manual review: ${desired.date}`);
      actions.push({ type: "update", recordId: old.recordID, revision: old.revision, desired });
    }
    for (const desired of plan.creates) {
      const sameDay = intervals.filter((row) =>
        row.kind === "work" && row.starts_at.slice(0, 10) === iso(desired.startsAt).slice(0, 10),
      );
      if (sameDay.length === 1 && same(sameDay[0], desired)) continue;
      if (sameDay.length) throw new Error(`Unexpected existing shift on ${desired.date}`);
      actions.push({ type: "create", desired });
    }
    return actions;
  }, { networkId: plan.networkId, actorId: admin });
  console.log(JSON.stringify({ mode, sourcePdfSha256: plan.sourcePdfSha256, actions: preflight.map(({ type, desired }) => ({ type, date: desired.date })) }));
  if (mode === "--apply") {
    const engine = new Engine(db, await loadHandlers());
    for (const action of preflight) {
      const { desired } = action;
      const request = {
        networkId: plan.networkId,
        mode: "work_interval",
        branchId: plan.branchId,
        employeeId: plan.employeeId,
        startsAt: iso(desired.startsAt),
        endsAt: iso(desired.endsAt),
        kind: "work",
        note: "График YCLIENTS, выгрузка 29.09.2026",
        ...(action.type === "update"
          ? { intervalId: action.recordId, expectedRevision: action.revision }
          : {}),
      };
      const key = `dzer-yaver-20260929-${createHash("sha256").update(JSON.stringify(request)).digest("hex")}`;
      const result = await engine.execute("WF-04", admin, request, key);
      if (!result.body.ok) throw new Error(`WF-04 failed on ${desired.date}: ${result.body.error?.code}`);
      console.log(JSON.stringify({ applied: action.type, date: desired.date, operationId: result.body.operationId ?? null }));
    }
  }
} finally {
  await db.close();
}
