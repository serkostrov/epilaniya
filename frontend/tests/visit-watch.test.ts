import test from "node:test";
import assert from "node:assert/strict";
import { ApiError } from "../src/lib/api";
import {
  createVisitWatch,
  type VisitWatchRecord,
  type VisitWatchScope,
  type VisitWatchQuery,
  type VisitWatchPage,
} from "../src/features/workspace/visit-watch";

const scope: VisitWatchScope = {
  userId: "10",
  networkId: "20",
  branchId: "30",
};

function visit(
  id: number,
  createdAt = "2026-09-26T10:00:00.000Z",
  branchId = "30",
): VisitWatchRecord {
  return {
    recordID: String(id),
    createdAt,
    networkId: scope.networkId,
    branchId,
  };
}

function compareVisits(a: VisitWatchRecord, b: VisitWatchRecord) {
  const time = Date.parse(a.createdAt) - Date.parse(b.createdAt);
  if (time) return time;
  const first = BigInt(a.recordID);
  const second = BigInt(b.recordID);
  return first > second ? 1 : first < second ? -1 : 0;
}

function feed(rows: VisitWatchRecord[], expectedScope = scope) {
  return async (current: VisitWatchScope, query: VisitWatchQuery) => {
    assert.deepEqual(current, expectedScope);
    assert.equal(query.limit, query.direction === "desc" ? 1 : 500);
    const after = query.cursor
      ? (JSON.parse(
          Buffer.from(query.cursor, "base64url").toString("utf8"),
        ) as VisitWatchRecord)
      : null;
    const matching = rows
      .filter(
        (record) =>
          !query.fromCreatedAt || record.createdAt >= query.fromCreatedAt,
      )
      .sort(compareVisits);
    if (query.direction === "desc") matching.reverse();
    const remaining = after
      ? matching.filter((record) =>
          query.direction === "asc"
            ? compareVisits(record, after) > 0
            : compareVisits(record, after) < 0,
        )
      : matching;
    const records = remaining.slice(0, query.limit);
    const hasMore = remaining.length > query.limit;
    return {
      records,
      hasMore,
      nextCursor: hasMore
        ? Buffer.from(JSON.stringify(records.at(-1))).toString("base64url")
        : null,
    };
  };
}

test("first read is a baseline; later visits notify once, including a same-time ID", async () => {
  const rows = [visit(1)];
  const counts: number[] = [];
  const watch = createVisitWatch({
    scope,
    read: feed(rows),
    onNew: (n) => counts.push(n),
  });
  await watch.check();
  assert.deepEqual(counts, []);
  rows.push(visit(2));
  await watch.check();
  await watch.check();
  assert.deepEqual(counts, [1]);
  watch.stop();
});

test("pagination counts every new visit beyond one server page", async () => {
  const rows = [visit(1)];
  const counts: number[] = [];
  const watch = createVisitWatch({
    scope,
    read: feed(rows),
    onNew: (n) => counts.push(n),
  });
  await watch.check();
  rows.push(...Array.from({ length: 501 }, (_, index) => visit(index + 2)));
  await watch.check();
  assert.deepEqual(counts, [501]);
  await watch.check();
  assert.deepEqual(counts, [501]);
  watch.stop();
});

test("a late response after scope teardown cannot notify", async () => {
  const counts: number[] = [];
  let release: ((page: VisitWatchPage) => void) | undefined;
  let calls = 0;
  const watch = createVisitWatch({
    scope,
    read: async () => {
      calls += 1;
      if (calls === 1)
        return { records: [visit(1)], hasMore: false, nextCursor: null };
      return new Promise((resolve) => {
        release = resolve;
      });
    },
    onNew: (n) => counts.push(n),
  });
  await watch.check();
  const pending = watch.check();
  watch.stop();
  release?.({
    records: [visit(1), visit(2)],
    hasMore: false,
    nextCursor: null,
  });
  await pending;
  await watch.check();
  assert.deepEqual(counts, []);
  assert.equal(calls, 2);
});

for (const status of [0, 408, 429, 500, 502, 503]) {
  test(`a temporary ${status} first-page failure catches up from the last successful poll once`, async () => {
    const rows = [visit(1)];
    const counts: number[] = [];
    const normal = feed(rows);
    const queries: VisitWatchQuery[] = [];
    let fail = false;
    const watch = createVisitWatch({
      scope,
      read: async (current, query) => {
        queries.push(query);
        if (fail)
          throw new ApiError(status, "TEMPORARY_FAILURE", "unavailable");
        return normal(current, query);
      },
      onNew: (n) => counts.push(n),
    });
    await watch.check();
    rows.push(visit(2));
    await watch.check();
    assert.deepEqual(counts, [1]);

    rows.push(visit(3));
    fail = true;
    await watch.check();
    await watch.check();
    assert.deepEqual(counts, [1]);
    fail = false;
    rows.push(visit(4));
    await watch.check();
    await watch.check();
    assert.deepEqual(counts, [1, 2]);
    assert.ok(queries.slice(1).every((query) => query.direction === "asc"));
    rows.push(visit(5));
    await watch.check();
    assert.deepEqual(counts, [1, 2, 1]);
    watch.stop();
  });
}

test("a failed initial snapshot remains an unannounced baseline after recovery", async () => {
  const rows = [visit(1)];
  const normal = feed(rows);
  const counts: number[] = [];
  const directions: string[] = [];
  let failures = 2;
  const watch = createVisitWatch({
    scope,
    read: async (current, query) => {
      directions.push(query.direction);
      if (failures-- > 0) throw new ApiError(503, "UNAVAILABLE", "unavailable");
      return normal(current, query);
    },
    onNew: (count) => counts.push(count),
  });
  await watch.check();
  rows.push(visit(2));
  await watch.check();
  rows.push(visit(3));
  await watch.check();
  assert.deepEqual(counts, []);
  assert.deepEqual(directions, ["desc", "desc", "desc"]);
  rows.push(visit(4));
  await watch.check();
  assert.deepEqual(counts, [1]);
  watch.stop();
});

for (const status of [0, 503]) {
  test(`a temporary ${status} later-page failure discards partial counts and retries every unread visit`, async () => {
    const rows = [visit(1)];
    const normal = feed(rows);
    const counts: number[] = [];
    const queries: VisitWatchQuery[] = [];
    let failLaterPage = true;
    const watch = createVisitWatch({
      scope,
      read: async (current, query) => {
        queries.push(query);
        if (query.cursor && failLaterPage)
          throw new ApiError(status, "TEMPORARY_FAILURE", "unavailable");
        return normal(current, query);
      },
      onNew: (count) => counts.push(count),
    });
    await watch.check();
    rows.push(...Array.from({ length: 501 }, (_, index) => visit(index + 2)));
    await watch.check();
    assert.equal(queries.length, 3);
    assert.deepEqual(counts, []);

    rows.push(visit(503));
    failLaterPage = false;
    await watch.check();
    assert.equal(queries[3].direction, "asc");
    assert.equal(queries[3].cursor, undefined);
    assert.equal(queries[3].fromCreatedAt, rows[0].createdAt);
    assert.deepEqual(counts, [502]);
    await watch.check();
    assert.deepEqual(counts, [502]);
    watch.stop();
  });
}

for (const status of [401, 403]) {
  test(`lost access (${status}) clears history before a new successful baseline`, async () => {
    const rows = [visit(1)];
    const normal = feed(rows);
    const counts: number[] = [];
    let denied = false;
    const watch = createVisitWatch({
      scope,
      read: async (current, query) => {
        if (denied) throw new ApiError(status, "ACCESS_DENIED", "denied");
        return normal(current, query);
      },
      onNew: (count) => counts.push(count),
    });
    await watch.check();
    rows.push(visit(2));
    denied = true;
    await watch.check();
    denied = false;
    rows.push(visit(3));
    await watch.check();
    assert.deepEqual(counts, []);
    rows.push(visit(4));
    await watch.check();
    assert.deepEqual(counts, [1]);
    watch.stop();
  });
}

test("a response containing another branch fails closed", async () => {
  const counts: number[] = [];
  let wrong = true;
  const watch = createVisitWatch({
    scope,
    read: async () => ({
      records: [wrong ? visit(1, undefined, "99") : visit(2)],
      hasMore: false,
      nextCursor: null,
    }),
    onNew: (n) => counts.push(n),
  });
  await watch.check();
  wrong = false;
  await watch.check();
  assert.deepEqual(counts, []);
  watch.stop();
});

test("a different user, network and branch starts with its own baseline", async () => {
  const nextScope: VisitWatchScope = {
    userId: "11",
    networkId: "21",
    branchId: "31",
  };
  const rows: VisitWatchRecord[] = [
    {
      recordID: "50",
      createdAt: "2026-09-26T11:00:00.000Z",
      networkId: nextScope.networkId,
      branchId: nextScope.branchId,
    },
  ];
  const counts: number[] = [];
  const watch = createVisitWatch({
    scope: nextScope,
    read: feed(rows, nextScope),
    onNew: (count) => counts.push(count),
  });
  await watch.check();
  assert.deepEqual(counts, []);
  rows.push({
    ...rows[0],
    recordID: "51",
  });
  await watch.check();
  assert.deepEqual(counts, [1]);
  watch.stop();
});

for (const [change, replacement] of [
  ["user", { ...scope, userId: "11" }],
  ["network", { ...scope, networkId: "21" }],
  ["branch", { ...scope, branchId: "31" }],
  ["logout and login", { ...scope }],
] as const) {
  test(`a pending recovery cannot transfer events across ${change}`, async () => {
    const oldCounts: number[] = [];
    const newCounts: number[] = [];
    let release: ((page: VisitWatchPage) => void) | undefined;
    let recoverySignal: AbortSignal | undefined;
    let calls = 0;
    const watch = createVisitWatch({
      scope,
      read: async (_current, _query, signal) => {
        calls += 1;
        if (calls === 1)
          return { records: [visit(1)], hasMore: false, nextCursor: null };
        if (calls === 2) throw new ApiError(0, "NETWORK_ERROR", "offline");
        recoverySignal = signal;
        return new Promise((resolve) => {
          release = resolve;
        });
      },
      onNew: (count) => oldCounts.push(count),
    });
    await watch.check();
    await watch.check();
    const recovery = watch.check();
    watch.stop();
    assert.equal(recoverySignal?.aborted, true);

    const rows: VisitWatchRecord[] = [
      {
        ...visit(100),
        networkId: replacement.networkId,
        branchId: replacement.branchId,
      },
    ];
    const replacementWatch = createVisitWatch({
      scope: replacement,
      read: feed(rows, replacement),
      onNew: (count) => newCounts.push(count),
    });
    await replacementWatch.check();
    release?.({
      records: [visit(1), visit(2), visit(3)],
      hasMore: false,
      nextCursor: null,
    });
    await recovery;
    await watch.check();
    assert.equal(calls, 3);
    assert.deepEqual(oldCounts, []);
    assert.deepEqual(newCounts, []);

    rows.push({ ...rows[0], recordID: "101" });
    await replacementWatch.check();
    await replacementWatch.check();
    assert.deepEqual(newCounts, [1]);
    replacementWatch.stop();
  });
}

test("an invalid cursor page discards partial counts and re-baselines", async () => {
  const rows = [visit(1)];
  const normal = feed(rows);
  const counts: number[] = [];
  let badPage = false;
  const watch = createVisitWatch({
    scope,
    read: async (current, query) => {
      if (badPage) {
        badPage = false;
        return {
          records: [visit(2)],
          hasMore: true,
          nextCursor: null,
        };
      }
      return normal(current, query);
    },
    onNew: (count) => counts.push(count),
  });
  await watch.check();
  rows.push(visit(2));
  badPage = true;
  await watch.check();
  assert.deepEqual(counts, []);
  await watch.check();
  assert.deepEqual(counts, []);
  rows.push(visit(3));
  await watch.check();
  assert.deepEqual(counts, [1]);
  watch.stop();
});

test("a cursor cycle fails closed without announcing partial pages", async () => {
  const counts: number[] = [];
  let calls = 0;
  const watch = createVisitWatch({
    scope,
    read: async (_current, query) => {
      calls += 1;
      if (calls === 1)
        return { records: [visit(1)], hasMore: false, nextCursor: null };
      assert.equal(query.cursor, calls === 2 ? undefined : "loop");
      return { records: [visit(2)], hasMore: true, nextCursor: "loop" };
    },
    onNew: (count) => counts.push(count),
  });
  await watch.check();
  await watch.check();
  assert.deepEqual(counts, []);
  assert.equal(calls, 3);
  watch.stop();
});
