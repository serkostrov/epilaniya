import assert from "node:assert/strict";
import test from "node:test";
import { Children, createElement, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ApiError } from "@/lib/api";
import type { ActionOutcome, CursorRecordPage, RecordData } from "@/lib/types";
import {
  intentStorageKey,
  type IntentStorage,
} from "@/features/commands/intent";
import {
  activeClientCategories,
  categoryScope,
  confirmedCategoryResult,
  loadCategorySnapshot,
  validCategoryRequest,
  type CategorySnapshot,
} from "@/features/pages/client-categories-model";
import { CategorySession } from "@/features/pages/client-categories-session";
import { ClientCategoryList } from "@/features/pages/client-categories";

const context = { userId: "1", networkId: "2", clientId: "3", branchId: "4" };
const client: RecordData = {
  recordID: "3",
  module: "clients",
  network_id: "2",
  revision: 5,
  active: true,
};
const category: RecordData = {
  recordID: "6",
  module: "client_categories",
  network_id: "2",
  revision: 1,
  name: "Постоянный клиент",
  active: true,
};
const link = (id = "7", values: Record<string, unknown> = {}): RecordData => ({
  recordID: id,
  module: "client_category_links",
  network_id: "2",
  client_id: "3",
  category_id: "6",
  origin: "manual",
  revision: 1,
  ...values,
});
const request = {
  networkId: "2",
  clientId: "3",
  expectedRevision: 5,
  mode: "category_add",
  categoryId: "6",
};
const saved = (): CategorySnapshot => ({
  client: { ...client, revision: 6 },
  links: [link()],
  categories: [category],
});
const outcome = (): ActionOutcome => ({
  ok: true,
  result: { client: saved().client, link: link(), changed: true },
});
function storage(): IntentStorage {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
    removeItem: (key) => {
      values.delete(key);
    },
  };
}
function page(
  records: RecordData[],
  cursor: string | null = null,
): CursorRecordPage {
  return { records, limit: 500, hasMore: Boolean(cursor), nextCursor: cursor };
}
function reader(
  readLinks: (
    params: URLSearchParams,
  ) => CursorRecordPage | Promise<CursorRecordPage>,
  categories: RecordData[] = [category],
) {
  return async <T>(path: string): Promise<T> => {
    const url = new URL(path, "http://test");
    assert.equal(url.searchParams.get("networkId"), "2");
    if (url.pathname === "/v1/records/clients/3") return client as T;
    if (url.pathname === "/v1/records/client_category_links") {
      assert.equal(url.searchParams.get("pagination"), "cursor");
      assert.equal(url.searchParams.get("filter.client_id"), "3");
      assert.equal(url.searchParams.has("offset"), false);
      return (await readLinks(url.searchParams)) as T;
    }
    assert.equal(url.pathname, "/v1/records/client_categories");
    const ids = url.searchParams.get("ids")!.split(",");
    const records = categories.filter((row) => ids.includes(row.recordID));
    return { records, total: records.length, limit: 100, offset: 0 } as T;
  };
}
test("union preserves independent grounds while manual and imported assignments are individually manageable", () => {
  const snapshot = {
    categories: [category],
    links: [
      link(),
      link("8", { origin: "import" }),
      link("9", { origin: "rule", rule_id: "50" }),
      link("10", { revoked_at: "2026-09-28T00:00:00Z" }),
    ],
  };
  const before = activeClientCategories(snapshot);
  assert.equal(before.length, 1);
  assert.deepEqual(
    before[0].manualLinks.map((row) => row.recordID),
    ["7"],
  );
  assert.deepEqual(
    before[0].manageableLinks.map((row) => row.recordID),
    ["7", "8"],
  );
  const after = activeClientCategories({
    ...snapshot,
    links: snapshot.links.map((row) => ({
      ...row,
      revoked_at: row.origin === "manual" ? "2026-09-28T00:00:00Z" : undefined,
    })),
  });
  assert.equal(after.length, 1);
  assert.equal(after[0].manualLinks.length, 0);
  assert.deepEqual(
    after[0].manageableLinks.map((row) => row.recordID),
    ["8"],
  );
  const ruleOnly = activeClientCategories({
    ...snapshot,
    links: snapshot.links.map((row) =>
      row.origin === "rule"
        ? row
        : { ...row, revoked_at: "2026-09-28T00:00:00Z" },
    ),
  });
  assert.equal(ruleOnly.length, 1);
  assert.equal(ruleOnly[0].manageableLinks.length, 0);
  for (const groups of [before, after, ruleOnly]) {
    const markup = renderToStaticMarkup(
      createElement(ClientCategoryList, {
        groups,
        onRevoke: () => {},
        disabled: false,
      }),
    );
    assert.equal((markup.match(/data-slot="badge"/g) ?? []).length, 1);
    assert.doesNotMatch(markup, /import|rule|YCLIENTS|Источник|Архив/);
    assert.equal(markup.includes("<button"), groups !== ruleOnly);
    if (groups === after) assert.match(markup, /Снять категорию/);
  }
});

test("each neutral removal button selects its exact link, including assignments sharing a timestamp", () => {
  const links = [
    link("7", { assigned_at: "2026-09-28T00:00:00Z" }),
    link("8", { origin: "import", assigned_at: "2026-09-28T00:00:00Z" }),
    link("9", { origin: "rule", rule_id: "50" }),
    link("10", { origin: "import", rule_id: "50" }),
  ];
  const selected: string[] = [];
  const view = ClientCategoryList({
    groups: activeClientCategories({ categories: [category], links }),
    onRevoke: (row) => selected.push(row.recordID),
    disabled: false,
    timeZone: "Europe/Moscow",
  });
  const labels: string[] = [];
  function clickButtons(node: ReactNode) {
    Children.forEach(node, (child) => {
      if (
        !isValidElement<{
          children?: ReactNode;
          onClick?: () => void;
          "aria-label"?: string;
        }>(child)
      )
        return;
      if (child.props.onClick) {
        labels.push(child.props["aria-label"]!);
        child.props.onClick();
      }
      clickButtons(child.props.children);
    });
  }
  clickButtons(view);
  assert.deepEqual(selected, ["7", "8"]);
  assert.equal(new Set(labels).size, 2);
  for (const label of labels)
    assert.match(label, /Снять назначение от .*03:00/);
  assert.doesNotMatch(
    renderToStaticMarkup(view),
    /import|rule|YCLIENTS|Источник|Архив|ручное/,
  );
});
test("readonly, blocked and ambiguous manual assignments do not expose an actionable revoke", () => {
  const groups = activeClientCategories({
    categories: [category],
    links: [link()],
  });
  assert.doesNotMatch(
    renderToStaticMarkup(
      createElement(ClientCategoryList, { groups, disabled: false }),
    ),
    /<button/,
  );
  assert.match(
    renderToStaticMarkup(
      createElement(ClientCategoryList, {
        groups,
        disabled: true,
        onRevoke: () => {},
      }),
    ),
    /disabled=""/,
  );
  for (const links of [[link(), link("8")], [link("7", { rule_id: "50" })]]) {
    const markup = renderToStaticMarkup(
      createElement(ClientCategoryList, {
        groups: activeClientCategories({ categories: [category], links }),
        disabled: false,
        onRevoke: () => {},
      }),
    );
    assert.doesNotMatch(markup, /<button/);
    assert.match(markup, /Конфликт назначений/);
  }
  const conflicting = activeClientCategories({
    categories: [category],
    links: [link(), link("8"), link("9", { origin: "import" })],
  });
  const markup = renderToStaticMarkup(
    createElement(ClientCategoryList, {
      groups: conflicting,
      disabled: false,
      onRevoke: () => {},
    }),
  );
  assert.equal((markup.match(/<button/g) ?? []).length, 1);
  assert.match(markup, /Конфликт назначений/);
});
test("cursor snapshot loads more than 500 links and all category label chunks", async () => {
  const links = Array.from({ length: 1003 }, (_, i) =>
    link(String(i + 100), { category_id: String(2000 + i) }),
  );
  const categories = links.map((row) => ({
    ...category,
    recordID: String(row.category_id),
  }));
  let pages = 0;
  const snapshot = await loadCategorySnapshot(
    context,
    reader((params) => {
      pages++;
      const offset = Number(params.get("cursor") ?? 0);
      return page(
        links.slice(offset, offset + 500),
        offset + 500 < links.length ? String(offset + 500) : null,
      );
    }, categories),
  );
  assert.equal(snapshot.links.length, 1003);
  assert.equal(snapshot.categories.length, 1003);
  assert.equal(pages, 6);
});
test("repeated cursor, duplicate, foreign scope, missing labels or failed later page fail closed", async () => {
  const first = Array.from({ length: 500 }, (_, i) => link(String(i + 100)));
  const cases = [
    reader((params) =>
      params.has("cursor")
        ? page(
            first.map((row) => ({
              ...row,
              recordID: String(Number(row.recordID) + 500),
            })),
            "repeat",
          )
        : page(first, "repeat"),
    ),
    reader((params) =>
      params.has("cursor") ? page([first[0]]) : page(first, "next"),
    ),
    reader(() => page([link("7", { client_id: "8" })])),
    reader(() => page([link("7", { network_id: "8" })])),
    reader(() => page([link()]), []),
    reader((params) => {
      if (params.has("cursor")) throw new Error("offline");
      return page(first, "next");
    }),
  ];
  for (const read of cases)
    await assert.rejects(loadCategorySnapshot(context, read));
});
test("drifting multi-page snapshots never become a successful partial result", async () => {
  let generation = 0;
  const first = Array.from({ length: 500 }, (_, i) => link(String(i + 100)));
  await assert.rejects(
    loadCategorySnapshot(
      context,
      reader((params) => {
        if (!params.has("cursor")) {
          generation++;
          return page(
            first.map((row) => ({ ...row, revision: generation })),
            "next",
          );
        }
        return page([link("900")]);
      }),
    ),
    /меняются/,
  );
});
test("request and receipt validate exact client, network, mode, revision and manual ground", () => {
  assert.equal(validCategoryRequest(request, context), true);
  for (const change of [
    { clientId: "9" },
    { networkId: "9" },
    { expectedRevision: 0 },
    { mode: "edit" },
    { fullName: "x" },
    { reason: "" },
  ])
    assert.equal(
      validCategoryRequest({ ...request, ...change }, context),
      false,
    );
  assert.ok(confirmedCategoryResult(outcome(), request));
  assert.ok(
    confirmedCategoryResult(
      { ok: true, result: { client, link: link(), changed: false } },
      request,
    ),
  );
  for (const value of [
    { ...outcome(), ok: false },
    { ...outcome(), workflow: "WF-02" },
    { ok: true, result: { ...outcome().result, changed: undefined } },
    { ok: true, result: { ...outcome().result, client } },
    ...[
      { origin: "import" },
      { rule_id: "50" },
      { category_id: "8" },
      { client_id: "9" },
      { revoked_at: "today" },
    ].map((fields) => ({
      ok: true,
      result: { ...outcome().result, link: link("7", fields) },
    })),
  ])
    assert.equal(confirmedCategoryResult(value, request), null);
});
for (const status of [0, 408, 500, 502])
  test(`unknown ${status} survives remount and repeats the exact body/key`, async () => {
    const store = storage(),
      calls: unknown[] = [];
    const first = new CategorySession(
      context,
      store,
      async (code, body, key) => {
        calls.push({ code, body, key });
        throw new ApiError(status, "TEMPORARY", "Нет ответа");
      },
    );
    await first.submit(request);
    assert.equal(first.intent?.state, "unknown");
    await first.submit({ ...request, categoryId: "9" });
    assert.equal(first.intent?.state, "unknown");
    assert.equal(calls.length, 1);
    first.stop();
    const next = new CategorySession(
      context,
      store,
      async (code, body, key) => {
        calls.push({ code, body, key });
        return outcome();
      },
      async () => saved(),
    );
    assert.ok("snapshot" in (await next.submit(next.intent!.request)));
    assert.deepEqual(calls[0], calls[1]);
    assert.equal(next.intent, null);
  });
test("success requires independent readback and malformed/denied readback retains unknown", async () => {
  for (const read of [
    async () => {
      throw new ApiError(403, "ROLE_FORBIDDEN", "Нет доступа");
    },
    async () => ({ ...saved(), links: [] }),
    async () => ({ ...saved(), client }),
  ]) {
    const session = new CategorySession(
      context,
      storage(),
      async () => outcome(),
      read,
    );
    assert.ok("error" in (await session.submit(request)));
    assert.equal(session.intent?.state, "unknown");
  }
  const malformed = new CategorySession(context, storage(), async () => ({
    ok: true,
    result: {},
  }));
  await malformed.submit(request);
  assert.equal(malformed.intent?.state, "unknown");
});
test("revoke uses both versions and confirms no-op without a parent revision bump", async () => {
  const body = {
    networkId: "2",
    clientId: "3",
    expectedRevision: 5,
    mode: "category_revoke",
    linkId: "7",
    expectedLinkRevision: 2,
  };
  const revoked = link("7", {
    revision: 2,
    revoked_at: "2026-09-28T00:00:00Z",
  });
  const session = new CategorySession(
    context,
    storage(),
    async (_, received) => {
      assert.deepEqual(received, body);
      return { ok: true, result: { client, link: revoked, changed: false } };
    },
    async () => ({
      client,
      links: [revoked, link("8", { origin: "rule" })],
      categories: [category],
    }),
  );
  const result = await session.submit(body);
  assert.ok("snapshot" in result);
  assert.equal(activeClientCategories(result.snapshot).length, 1);
});
test("import revoke survives unknown remount with the same selected link, body and key", async () => {
  const body = {
    networkId: "2",
    clientId: "3",
    expectedRevision: 5,
    mode: "category_revoke",
    linkId: "8",
    expectedLinkRevision: 1,
  };
  const revoked = link("8", {
    origin: "import",
    revision: 2,
    assigned_at: "2026-01-01T00:00:00Z",
    revoked_at: "2026-09-28T00:00:00Z",
  });
  const receipt = {
    ok: true,
    result: {
      client: { ...client, revision: 6 },
      link: revoked,
      changed: true,
    },
  };
  const store = storage(),
    calls: unknown[] = [];
  const first = new CategorySession(
    context,
    store,
    async (code, request, key) => {
      calls.push({ code, request, key });
      throw new ApiError(502, "TEMPORARY", "Нет ответа");
    },
  );
  await first.submit(body);
  assert.equal(first.intent?.state, "unknown");
  await first.submit({ ...body, linkId: "7" });
  assert.equal(calls.length, 1);
  first.stop();
  const next = new CategorySession(
    context,
    store,
    async (code, request, key) => {
      calls.push({ code, request, key });
      return receipt;
    },
    async () => ({
      client: receipt.result.client,
      links: [link(), revoked, link("9", { origin: "rule", rule_id: "50" })],
      categories: [category],
    }),
  );
  const result = await next.submit(next.intent!.request);
  assert.ok("snapshot" in result);
  assert.deepEqual(calls[0], calls[1]);
  assert.equal(next.intent, null);
  assert.deepEqual(
    activeClientCategories(result.snapshot)[0].manageableLinks.map(
      (row) => row.recordID,
    ),
    ["7"],
  );
  for (const origin of ["manual", "import"])
    assert.ok(
      confirmedCategoryResult(
        {
          ...receipt,
          result: { ...receipt.result, link: { ...revoked, origin } },
        },
        body,
      ),
    );
  for (const fields of [
    { origin: "rule" },
    { rule_id: "50" },
    { origin: "other" },
    { recordID: "7" },
    { revision: 1 },
  ])
    assert.equal(
      confirmedCategoryResult(
        {
          ...receipt,
          result: { ...receipt.result, link: { ...revoked, ...fields } },
        },
        body,
      ),
      null,
    );
  for (const fields of [{ origin: "manual" }, { rule_id: "50" }]) {
    const malformed = new CategorySession(
      context,
      storage(),
      async () => receipt,
      async () => ({
        client: receipt.result.client,
        links: [{ ...revoked, ...fields }],
        categories: [category],
      }),
    );
    assert.ok("error" in (await malformed.submit(body)));
    assert.equal(malformed.intent?.state, "unknown");
  }
});
test("revision conflict is definitive; auth/replay failures after unknown remain unresolved", async () => {
  const conflict = new CategorySession(context, storage(), async () => {
    throw new ApiError(409, "REVISION_CONFLICT", "Обновите запись");
  });
  const result = await conflict.submit(request);
  assert.ok("conflict" in result && result.conflict);
  assert.equal(conflict.intent?.state, "rejected");
  for (const code of [
    "ROLE_FORBIDDEN",
    "BRANCH_FORBIDDEN",
    "NETWORK_FORBIDDEN",
    "IDEMPOTENCY_CONFLICT",
  ]) {
    let calls = 0;
    const session = new CategorySession(context, storage(), async () => {
      if (++calls === 1) throw new ApiError(0, "NETWORK_ERROR", "Нет ответа");
      throw new ApiError(403, code, "Нет доступа");
    });
    await session.submit(request);
    await session.submit(request);
    assert.equal(session.intent?.state, "unknown");
  }
  const denied = new CategorySession(context, storage(), async () => {
    throw new ApiError(403, "ROLE_FORBIDDEN", "Нет доступа");
  });
  await denied.submit(request);
  assert.equal(denied.intent?.state, "rejected");
});
test("late execution/readback never changes another context or clears its saved operation", async () => {
  for (const phase of ["execute", "read"]) {
    const store = storage();
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const session = new CategorySession(
      context,
      store,
      async () => {
        if (phase === "execute") await wait;
        return outcome();
      },
      async () => {
        await wait;
        return saved();
      },
    );
    const pending = session.submit(request);
    await Promise.resolve();
    assert.deepEqual(await session.submit(request), { ignored: true });
    session.stop();
    release();
    assert.deepEqual(await pending, { ignored: true });
    assert.ok(store.getItem(intentStorageKey(categoryScope(context))));
    for (const changed of [
      { userId: "9" },
      { networkId: "9" },
      { clientId: "9" },
    ]) {
      assert.equal(
        new CategorySession({ ...context, ...changed }, store).intent,
        null,
      );
    }
  }
});
test("calendar and full client cards restore one unresolved operation while a disposed branch session stays inactive", async () => {
  const store = storage(),
    calls: unknown[] = [];
  const calendar = new CategorySession(context, store, async (_, body, key) => {
    calls.push({ body, key });
    throw new ApiError(0, "NETWORK_ERROR", "Нет ответа");
  });
  await calendar.submit(request);
  calendar.stop();
  const full = new CategorySession(
    { ...context, branchId: "" },
    store,
    async (_, body, key) => {
      calls.push({ body, key });
      return outcome();
    },
    async () => saved(),
  );
  assert.equal(full.intent?.state, "unknown");
  assert.ok("snapshot" in (await full.submit(full.intent!.request)));
  assert.deepEqual(calls[0], calls[1]);
  assert.deepEqual(await calendar.submit(request), { ignored: true });
});
test("corrupted persisted intent and unavailable storage fail before dispatch", async () => {
  const store = storage();
  store.setItem(intentStorageKey(categoryScope(context)), "bad-json");
  assert.throws(
    () => new CategorySession(context, store),
    /Не удалось прочитать/,
  );
  let calls = 0;
  const session = new CategorySession(
    context,
    {
      ...storage(),
      setItem() {
        throw new Error("full");
      },
    },
    async () => {
      calls++;
      return outcome();
    },
  );
  assert.ok("error" in (await session.submit(request)));
  assert.equal(calls, 0);
});
test("explicit reload can renew a known rejection but never clears an unknown operation", async () => {
  const keys: string[] = [];
  const session = new CategorySession(
    context,
    storage(),
    async (_, __, key) => {
      keys.push(key);
      if (keys.length === 1)
        throw new ApiError(409, "CATEGORY_INACTIVE", "Отключена");
      return outcome();
    },
    async () => saved(),
  );
  await session.submit(request);
  session.resetRejected();
  assert.ok("snapshot" in (await session.submit(request)));
  assert.notEqual(keys[0], keys[1]);
  const unknown = new CategorySession(context, storage(), async () => {
    throw new ApiError(0, "NETWORK_ERROR", "Нет ответа");
  });
  await unknown.submit(request);
  const original = unknown.intent;
  unknown.resetRejected();
  assert.equal(unknown.intent, original);
});
