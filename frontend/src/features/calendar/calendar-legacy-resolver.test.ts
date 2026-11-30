import test from "node:test";
import assert from "node:assert/strict";
import type { RecordData } from "@/lib/types";
import { CalendarLegacyResolver } from "./calendar-legacy-resolver";

const context = {
  networkId: "20",
  branchId: "30",
  canReadArchive: true,
  canReadVisits: true,
};
const legacy: RecordData = {
  module: "legacy_visits",
  recordID: "40",
  network_id: "20",
  branch_id: "30",
  revision: 3,
};
const visit: RecordData = {
  ...legacy,
  module: "visits",
  recordID: "50",
  source_legacy_visit_id: "40",
  revision: 1,
};
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

test("every opening reads the specific ID and uses the fresh revision", async () => {
  const paths: string[] = [];
  const resolver = new CalendarLegacyResolver(context, async (path) => {
    paths.push(path);
    return { ...legacy, revision: paths.length + 3 };
  });
  assert.deepEqual(await resolver.resolve("40", 3), {
    kind: "legacy",
    record: { ...legacy, revision: 4 },
  });
  assert.deepEqual(await resolver.resolve("40", 3), {
    kind: "legacy",
    record: { ...legacy, revision: 5 },
  });
  assert.deepEqual(paths, [
    "/v1/records/legacy_visits/40?networkId=20",
    "/v1/records/legacy_visits/40?networkId=20",
  ]);
});

test("a materialized record opens only the canonical visit with the exact backlink", async () => {
  const paths: string[] = [];
  const resolver = new CalendarLegacyResolver(context, async (path) => {
    paths.push(path);
    return paths.length === 1 ? { ...legacy, visit_id: "50" } : visit;
  });
  assert.deepEqual(await resolver.resolve("40", 3), {
    kind: "visit",
    record: visit,
  });
  assert.deepEqual(paths, [
    "/v1/records/legacy_visits/40?networkId=20",
    "/v1/records/visits/50?networkId=20",
  ]);
});

test("foreign or malformed legacy records fail closed before canonical GET", async () => {
  for (const patch of [
    { module: "visits" },
    { recordID: "41" },
    { network_id: "21" },
    { branch_id: "31" },
    { revision: 2 },
    { revision: 0 },
    { revision: 1.5 },
    { revision: "3" },
    { visit_id: "50/../../clients" },
    { visit_id: 50 },
    { visit_id: "0" },
  ]) {
    let reads = 0;
    const resolver = new CalendarLegacyResolver(context, async () => {
      reads += 1;
      return { ...legacy, visit_id: "50", ...patch } as RecordData;
    });
    assert.equal((await resolver.resolve("40", 3)).kind, "error");
    assert.equal(reads, 1);
  }
});

test("foreign or malformed canonical records never fall back to the legacy editor", async () => {
  for (const patch of [
    { module: "legacy_visits" },
    { recordID: "51" },
    { network_id: "21" },
    { branch_id: "31" },
    { source_legacy_visit_id: "41" },
    { source_legacy_visit_id: null },
    { revision: 0 },
    { revision: "1" },
  ]) {
    const resolver = new CalendarLegacyResolver(context, async (path) =>
      path.includes("/legacy_visits/")
        ? { ...legacy, visit_id: "50" }
        : ({ ...visit, ...patch } as RecordData),
    );
    assert.equal((await resolver.resolve("40", 3)).kind, "error");
  }
});

test("missing access and malformed request IDs do not issue forbidden GETs", async () => {
  let reads = 0;
  const read = async () => {
    reads += 1;
    return { ...legacy, visit_id: "50" };
  };
  assert.equal(
    (
      await new CalendarLegacyResolver(
        { ...context, canReadArchive: false },
        read,
      ).resolve("40", 3)
    ).kind,
    "error",
  );
  assert.equal(reads, 0);
  for (const id of ["", "0", "4/0", "4e1"])
    assert.equal(
      (await new CalendarLegacyResolver(context, read).resolve(id, 3)).kind,
      "error",
    );
  assert.equal(reads, 0);
  assert.equal(
    (
      await new CalendarLegacyResolver(
        { ...context, canReadVisits: false },
        read,
      ).resolve("40", 3)
    ).kind,
    "error",
  );
  assert.equal(reads, 1);
});

test("a newer clicked entity suppresses the old response and its follow-up GET", async () => {
  const old = deferred<RecordData>();
  const paths: string[] = [];
  const resolver = new CalendarLegacyResolver(context, async (path) => {
    paths.push(path);
    return path.includes("/40?") ? old.promise : { ...legacy, recordID: "41" };
  });
  const oldResult = resolver.resolve("40", 3);
  assert.deepEqual(await resolver.resolve("41", 3), {
    kind: "legacy",
    record: { ...legacy, recordID: "41" },
  });
  old.resolve({ ...legacy, visit_id: "50" });
  assert.deepEqual(await oldResult, { kind: "ignored" });
  assert.equal(paths.length, 2);
});

test("closing or selecting a different panel suppresses a late canonical response", async () => {
  const canonical = deferred<RecordData>();
  const started = deferred<void>();
  const resolver = new CalendarLegacyResolver(context, async (path) => {
    if (path.includes("/legacy_visits/")) return { ...legacy, visit_id: "50" };
    started.resolve();
    return canonical.promise;
  });
  const result = resolver.resolve("40", 3);
  await started.promise;
  resolver.cancel();
  canonical.resolve(visit);
  assert.deepEqual(await result, { kind: "ignored" });
  assert.deepEqual(await resolver.resolve("40", 3), {
    kind: "visit",
    record: visit,
  });
});

test("old committed user/network/branch/access scopes cannot publish responses or errors", async () => {
  for (const next of [
    context,
    { ...context, networkId: "21" },
    { ...context, branchId: "31" },
    { ...context, canReadArchive: false },
  ]) {
    const pending = deferred<RecordData>();
    const old = new CalendarLegacyResolver(context, () => pending.promise);
    const result = old.resolve("40", 3);
    // CalendarPage stops the old instance in layout cleanup, including user-only changes.
    old.stop();
    const fresh = new CalendarLegacyResolver(next, async () => ({
      ...legacy,
      network_id: next.networkId,
      branch_id: next.branchId,
    }));
    assert.equal(
      (await fresh.resolve("40", 3)).kind,
      next.canReadArchive ? "legacy" : "error",
    );
    pending.reject(new Error("old response"));
    assert.deepEqual(await result, { kind: "ignored" });
    assert.deepEqual(await old.resolve("40", 3), { kind: "ignored" });
  }
});

test("failed canonical read remains an error and never exposes the stale legacy form", async () => {
  const resolver = new CalendarLegacyResolver(context, async (path) => {
    if (path.includes("/legacy_visits/")) return { ...legacy, visit_id: "50" };
    throw new Error("Запись не найдена");
  });
  assert.deepEqual(await resolver.resolve("40", 3), {
    kind: "error",
    message: "Запись не найдена",
  });
});
