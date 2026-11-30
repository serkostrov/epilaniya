/** Populate the real CRM booking catalog and schedule; keep submission closed. */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { ROOT } from "../../modules/domain/config.mjs";
import { Database } from "../../modules/domain/store.mjs";
import { Engine } from "../../modules/domain/engine.mjs";
import { loadHandlers } from "../../modules/domain/handlers.mjs";
import { createPolicyDraft } from "../../modules/domain/operations/policies.mjs";

const apply = process.argv[2] === "--apply";
if (!apply && process.argv[2] !== "--dry-run")
  throw Error("Use --dry-run or --apply");
const networkId = "515236727552475137";
const source = path.join(ROOT, ".runtime/widget-booking-20260928");
const read = (file, format) => {
  const value = JSON.parse(fs.readFileSync(path.join(source, file), "utf8"));
  if (value.format !== format || value.readOnly === false)
    throw Error(`Unexpected manifest ${file}`);
  return value;
};
const staff = read("staff-crosswalk.json", "epilaniya.widget.staff-crosswalk.v1").rows;
const services = read("service-manifest.json", "epilaniya.widget.service-manifest.v1").rows;
const shifts = read("shift-manifest.json", "epilaniya.widget.shift-manifest.v1").rows;
const branchIds = [...new Set(staff.map((row) => row.crmBranchId))].sort();
if (branchIds.length !== 4 || staff.length !== 21 || services.length !== 1101 || shifts.length !== 230)
  throw Error("Manifest coverage differs from reviewed source");
const missing = staff.filter((row) => !row.crmEmployeeId);
if (missing.length !== 1 || missing[0].sourceName !== "Диана Мунаева")
  throw Error("Unexpected missing CRM employee");
const eligible = services.filter(
  (row) => row.activeCrmOffer && row.onlineInYclients && row.futureShifts > 0,
);
const employeeFor = (row, newId) => row.crmEmployeeId ?? (row.sourceStaffId === missing[0].sourceStaffId ? newId : null);
const skillKey = (employeeId, branchId, serviceId) => `${employeeId}:${branchId}:${serviceId}`;
const shiftKey = (row) => `${row.crmBranchId}:${row.sourceStaffId}:${row.startsAt}:${row.endsAt}`;
const db = new Database();
try {
  const admin = await db.transaction(async (tx) => {
    const q = await tx.query("SELECT id::text AS id FROM users WHERE email=$1 AND deleted_at IS NULL", ["admin@epilaniya.local"]);
    if (q.rowCount !== 1) throw Error("Migration operator unavailable");
    return q.rows[0].id;
  });
  const snapshot = await db.transaction(async (tx) => {
    const network = await tx.get("networks", networkId);
    if (network.name !== "Эпилания") throw Error("Unexpected target network");
    const [branches, employees, assignments, skills, offers, activeServices, intervals, policies, links, channels, positions] = await Promise.all([
      tx.list("branches", { limit: 100 }),
      tx.list("employees", { limit: 1000 }),
      tx.list("employee_branches", { limit: 1000 }),
      tx.list("employee_services", { limit: 5000 }),
      tx.list("service_offers", { limit: 1000 }),
      tx.list("services", { limit: 1000 }),
      tx.list("work_intervals", { limit: 1000 }),
      tx.list("booking_policies", { limit: 100 }),
      tx.list("booking_links", { limit: 100 }),
      tx.list("channels", { limit: 100 }),
      tx.list("positions", { limit: 100 }),
    ]);
    if (!branchIds.every((id) => branches.some((b) => b.recordID === id && b.active)))
      throw Error("Branch map does not match active CRM branches");
    if (!positions.some((p) => p.name === "Мастер")) throw Error("Master position missing");
    const sameName = employees.filter((e) => e.full_name === missing[0].sourceName);
    if (sameName.length > 1 || (sameName[0] && (
      sameName[0].position_id !== positions.find((p) => p.name === "Мастер").recordID ||
      sameName[0].status !== "active"
    ))) throw Error("Missing employee has a conflicting CRM card");
    const validOffers = new Set(offers.filter((o) => o.active).map((o) => `${o.branch_id}:${o.service_id}:${o.recordID}`));
    const validServices = new Set(activeServices.filter((s) => s.active).map((s) => s.recordID));
    for (const row of eligible) {
      if (!validOffers.has(`${row.crmBranchId}:${row.crmServiceId}:${row.crmOfferId}`) || !validServices.has(row.crmServiceId))
        throw Error("Manifest offer changed in CRM");
      if (row.crmEmployeeId && !employees.some((e) => e.recordID === row.crmEmployeeId && e.status === "active"))
        throw Error("Manifest employee changed in CRM");
    }
    const sourceBranchForOld = new Map();
    for (const row of services.filter((r) => r.crmEmployeeId && r.activeCrmOffer)) {
      const key = `${row.crmEmployeeId}:${row.crmServiceId}`;
      const old = sourceBranchForOld.get(key) ?? new Set();
      old.add(row.crmBranchId);
      sourceBranchForOld.set(key, old);
    }
    for (const old of skills) {
      if (old.branch_id) continue;
      const assigned = new Set(assignments.filter((a) => a.employee_id === old.employee_id).map((a) => a.branch_id));
      const options = [...(sourceBranchForOld.get(`${old.employee_id}:${old.service_id}`) ?? [])].filter((id) => assigned.has(id));
      if (options.length !== 1) throw Error("Existing skill has no unique assigned source branch");
    }
    return { branches, employees, assignments, skills, offers, intervals, policies, links, channels, positions, dianaId: sameName[0]?.recordID, oldUnscoped: skills.filter((s) => !s.branch_id).length };
  }, { networkId, actorId: admin });
  const mappedPairs = new Set(eligible.map((row) => `${row.crmBranchId}:${row.sourceStaffId}`));
  const plannedShifts = shifts.filter((row) => row.onlineInYclients && mappedPairs.has(`${row.crmBranchId}:${row.sourceStaffId}`));
  const report = {
    dryRun: !apply,
    networkId,
    branches: branchIds.length,
    existingUnscopedSkills: snapshot.oldUnscoped,
    eligibleSkills: eligible.length,
    eligibleBranchStaff: mappedPairs.size,
    shiftCommands: plannedShifts.length,
    existingIntervals: snapshot.intervals.length,
    submissionEnabled: false,
  };
  if (!apply) {
    console.log(JSON.stringify(report));
    process.exit(0);
  }
  if (!fs.existsSync(path.join(source, "database-backup.marker")))
    throw Error("Create and verify a database backup before applying");

  // First create the missing CRM employee and update ordinary configuration rows.
  const configured = await db.transaction(async (tx) => {
    const master = snapshot.positions.find((p) => p.name === "Мастер");
    const diana = snapshot.dianaId ? await tx.get("employees", snapshot.dianaId) : await tx.create("employees", {
      full_name: missing[0].sourceName,
      position_id: master.recordID,
      status: "active",
      sales_specialization: "master",
    }, { audit: true });
    const desiredSkills = new Map();
    for (const row of eligible) {
      const employeeId = employeeFor(row, diana.recordID);
      if (!employeeId) throw Error("Eligible skill has no CRM employee");
      desiredSkills.set(skillKey(employeeId, row.crmBranchId, row.crmServiceId), {
        employee_id: employeeId,
        branch_id: row.crmBranchId,
        service_id: row.crmServiceId,
        active: true,
      });
    }
    const assignments = await tx.list("employee_branches", { limit: 1000 });
    for (const key of mappedPairs) {
      const [branchId, sourceStaffId] = key.split(":");
      const sourceStaff = staff.find((row) => row.crmBranchId === branchId && row.sourceStaffId === sourceStaffId);
      const employeeId = employeeFor(sourceStaff, diana.recordID);
      const current = assignments.filter((a) => a.employee_id === employeeId && a.branch_id === branchId);
      if (current.length > 1) throw Error("Multiple branch assignments require review");
      if (current.length === 0) await tx.create("employee_branches", {
        employee_id: employeeId, branch_id: branchId, valid_from: "2026-09-28",
        can_receive_visits: true, active: true,
      }, { audit: true });
      else if (!current[0].can_receive_visits || !current[0].active) {
        if (current[0].valid_from > "2026-09-28" || (current[0].valid_to && current[0].valid_to < "2026-10-31"))
          throw Error("Branch assignment has conflicting validity");
        await tx.update("employee_branches", current[0].recordID,
          { can_receive_visits: true, active: true },
          { expectedRevision: current[0].revision, audit: true });
      }
    }
    const oldSkills = await tx.list("employee_services", { limit: 5000 });
    const sourceBranches = new Map();
    for (const row of services.filter((r) => r.crmEmployeeId && r.activeCrmOffer)) {
      const key = `${row.crmEmployeeId}:${row.crmServiceId}`;
      const value = sourceBranches.get(key) ?? new Set();
      value.add(row.crmBranchId);
      sourceBranches.set(key, value);
    }
    for (const old of oldSkills) if (!old.branch_id) {
      const assigned = new Set(assignments.filter((a) => a.employee_id === old.employee_id).map((a) => a.branch_id));
      const matches = [...(sourceBranches.get(`${old.employee_id}:${old.service_id}`) ?? [])].filter((id) => assigned.has(id));
      if (matches.length !== 1) throw Error("Existing skill branch changed during apply");
      const branchId = matches[0];
      await tx.update("employee_services", old.recordID, { branch_id: branchId },
        { expectedRevision: old.revision, audit: true });
    }
    const index = await tx.query("SELECT indexdef FROM pg_indexes WHERE indexname='epi_uq_employee_services_0'");
    if (index.rowCount !== 1) throw Error("Employee service uniqueness index missing");
    const moduleId = String(tx.registry.modules.employee_services.moduleID);
    if (!/^\d+$/.test(moduleId) || !index.rows[0].indexdef.includes(moduleId))
      throw Error("Employee service uniqueness index targets another module");
    if (!index.rows[0].indexdef.includes("'branch_id'")) {
      if (!index.rows[0].indexdef.includes("'employee_id'") || !index.rows[0].indexdef.includes("'service_id'"))
        throw Error("Employee service uniqueness index changed");
      await tx.query("DROP INDEX epi_uq_employee_services_0");
      await tx.query(`CREATE UNIQUE INDEX epi_uq_employee_services_0 ON compose_record
        ((("values"->'employee_id'->>0)), (("values"->'branch_id'->>0)), (("values"->'service_id'->>0)))
        WHERE deleted_at IS NULL AND rel_module=${moduleId}`);
    }
    const keyed = new Map((await tx.list("employee_services", { limit: 5000 }))
      .map((row) => [skillKey(row.employee_id, row.branch_id, row.service_id), row]));
    for (const [key, value] of desiredSkills) {
      const current = keyed.get(key);
      if (!current) await tx.create("employee_services", value, { audit: true });
      else if (!current.active) await tx.update("employee_services", current.recordID,
        { active: true }, { expectedRevision: current.revision, audit: true });
    }
    const wantedOffers = new Set(eligible.map((row) => row.crmOfferId));
    for (const offer of snapshot.offers) if (wantedOffers.has(offer.recordID) && !offer.online_available)
      await tx.update("service_offers", offer.recordID, { online_available: true },
        { expectedRevision: offer.revision, audit: true });
    const key = "crm-widget-preview-20260928";
    const oldPolicy = snapshot.policies.filter((p) => p.policy_key === key);
    if (oldPolicy.length > 1) throw Error("Duplicate preview policy");
    const policy = oldPolicy[0] ?? await createPolicyDraft(tx, "booking_policies", {
      policy_key: key, name: "Онлайн-запись CRM", branch_ids: branchIds,
      effective_from: "2026-09-28T00:00:00Z", slot_step_minutes: "15",
      booking_horizon_days: "34", minimum_notice_minutes: "0", hold_minutes: "5",
      cancel_cutoff_minutes: "0", reschedule_cutoff_minutes: "0",
      confirmation_required: false, sum_service_duration_default: true,
      non_summed_duration_rule_json: { mode: "max" },
    });
    return { dianaId: diana.recordID, policyId: policy.recordID, policyState: policy.publication_state };
  }, { networkId, actorId: admin });

  const engine = new Engine(db, await loadHandlers());
  if (configured.policyState !== "published") {
    const published = await engine.execute("WF-24", admin,
      { networkId, module: "booking_policies", recordId: configured.policyId },
      "widget-preview-policy-20260928");
    if (!published.body.ok) throw Error(`Policy publish failed: ${published.body.error?.code}`);
  }
  let createdShifts = 0;
  for (const row of plannedShifts) {
    const employeeId = employeeFor(row, configured.dianaId);
    const exists = await db.transaction(async (tx) => (await tx.list("work_intervals", {
      where: { branch_id: row.crmBranchId, employee_id: employeeId }, limit: 1000,
    })).some((x) => x.kind === "work" && x.starts_at === new Date(row.startsAt).toISOString() && x.ends_at === new Date(row.endsAt).toISOString()),
    { networkId, actorId: admin });
    if (exists) continue;
    const request = {
      networkId, mode: "work_interval", branchId: row.crmBranchId,
      employeeId, startsAt: new Date(row.startsAt).toISOString(),
      endsAt: new Date(row.endsAt).toISOString(), kind: "work",
      note: "Перенесено из подтверждённого графика на 28.09.2026",
    };
    const key = `widget-shift-${createHash("sha256").update(shiftKey(row)).digest("hex")}`;
    const result = await engine.execute("WF-04", admin, request, key);
    if (!result.body.ok) throw Error(`Shift command failed: ${result.body.error?.code}`);
    createdShifts++;
  }
  const publication = await db.transaction(async (tx) => {
    const sourceRows = await tx.list("channels", { where: { code: "CRM_WIDGET" }, limit: 2 });
    if (sourceRows.length > 1) throw Error("Duplicate widget channel");
    const channel = sourceRows[0] ?? await tx.create("channels", {
      code: "CRM_WIDGET", name: "Виджет CRM", group_name: "Онлайн-запись",
      is_direct: false, is_unknown: false, active: true,
    }, { audit: true });
    const serviceIds = [...new Set(eligible.map((row) => row.crmServiceId))].sort();
    const widget = {
      published: true, title: "Эпилания", branchIds, serviceIds,
      origins: ["https://epilaniya.ru", "https://crm.epilaniya.ru"],
      frameOrigin: "https://crm.epilaniya.ru", testMode: false,
      legalReady: false, consents: [],
    };
    const links = await tx.list("booking_links", { where: { slug: "epilaniya-demo" }, limit: 2 });
    if (links.length > 1) throw Error("Duplicate real widget link");
    const link = links[0] ?? await tx.create("booking_links", {
      slug: "epilaniya-demo", name: "Онлайн-запись CRM",
      channel_id: channel.recordID, booking_policy_id: configured.policyId,
      active: true, form_config_json: { widget },
    }, { audit: true });
    if (links[0] && (link.channel_id !== channel.recordID || link.booking_policy_id !== configured.policyId))
      throw Error("Existing real widget link differs");
    return { linkId: link.recordID, channelId: channel.recordID, services: serviceIds.length };
  }, { networkId, actorId: admin });
  console.log(JSON.stringify({ ...report, dryRun: false, createdShifts, ...publication }));
} finally {
  await db.close();
}
