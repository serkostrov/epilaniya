import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { beforeEach, mock, test } from "node:test";

const config = {
  FRONTEND_ORIGIN: "https://crm.example.test",
  CORTEZA_BASE_URL: "https://auth.example.test",
  CORTEZA_PUBLIC_AUTH_URL: "https://crm.example.test/account",
  DOMAIN_BASE_URL: "https://domain.example.test",
  CORTEZA_CLIENT_ID: "fake-client-id",
  CORTEZA_CLIENT_SECRET: "fake-client-secret",
  FRONTEND_SESSION_SECRET: "01".repeat(32),
};
let stored, cookieWrites, cookieDeletes;
const jar = {
  get(name) {
    const value = stored.get(name);
    return value === undefined ? undefined : { value };
  },
  getAll() {
    return [...stored].map(([name, value]) => ({ name, value }));
  },
  set(name, value, options) {
    stored.set(name, value);
    cookieWrites.push({ name, value, options });
  },
  delete(name) {
    stored.delete(name);
    cookieDeletes.push(name);
  },
};
const requests = new AsyncLocalStorage();
mock.module("next/headers", {
  namedExports: { cookies: async () => requests.getStore() ?? jar },
});
// In-memory test double. Real PostgreSQL locking and independent processes are
// verified separately by session-registry.integration.ts.
const registryRows = new Map();
const registryLocks = new Map();
const registryCookie = "epilaniya-session-v2";
const lineageCookie = "epilaniya-login-lineage";
const defaultLineage = "L".repeat(43);
const generations = new Map();
const attempts = new Map();
const logouts = new Map();
let registryUnavailable = false;
let registrySerial = 0;
async function locked(id, fn) {
  const previous = registryLocks.get(id) ?? Promise.resolve();
  let release;
  const turn = new Promise((resolve) => {
    release = resolve;
  });
  registryLocks.set(id, turn);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (registryLocks.get(id) === turn) registryLocks.delete(id);
  }
}
mock.module("../../src/server/session-registry.ts", {
  namedExports: {
    COOKIE: registryCookie,
    AUDIENCE: "epilaniya-session-registry-v2",
    sessionDatabase: () => null,
    createSession: async (payload, maxAge) => {
      if (registryUnavailable) throw Error("registry unavailable");
      const id = String(++registrySerial).padStart(43, "A");
      registryRows.set(id, { payload, expiresAt: Date.now() + maxAge * 1000 });
      return id;
    },
    withSession: async (id, fn) => {
      if (!id || !/^[A-Za-z0-9_-]{43}$/.test(id)) return null;
      if (registryUnavailable) throw Error("registry unavailable");
      return locked(id, async () => {
        const row = registryRows.get(id);
        if (!row || row.expiresAt <= Date.now()) return null;
        const result = await fn(row.payload);
        if (result.payload && result.maxAge > 0)
          registryRows.set(id, {
            payload: result.payload,
            expiresAt: Math.min(
              row.expiresAt,
              Date.now() + result.maxAge * 1000,
            ),
          });
        return result.value;
      });
    },
    revokeSession: async (id) => {
      if (!id || !/^[A-Za-z0-9_-]{43}$/.test(id)) return;
      if (registryUnavailable) throw Error("registry unavailable");
      return locked(id, async () => {
        registryRows.delete(id);
      });
    },
  },
});
mock.module("../../src/server/oauth-lineage.ts", {
  namedExports: {
    beginAttempt: async (_pool, lineage, state) => {
      if (registryUnavailable) throw Error("registry unavailable");
      if (logouts.get(lineage)?.pending) return false;
      attempts.set(state, {
        lineage,
        generation: generations.get(lineage) ?? 0,
      });
      return true;
    },
    finishAttempt: async (_pool, lineage, state, id, payload, maxAge) => {
      if (registryUnavailable) throw Error("registry unavailable");
      const attempt = attempts.get(state);
      if (
        !attempt ||
        attempt.session ||
        attempt.lineage !== lineage ||
        attempt.generation !== (generations.get(lineage) ?? 0)
      )
        return null;
      registryRows.set(id, {
        payload: await unseal(
          payload,
          config.FRONTEND_SESSION_SECRET,
          "epilaniya-session-registry-v2",
        ),
        expiresAt: Date.now() + maxAge * 1000,
      });
      attempt.session = id;
      return String(attempt.generation);
    },
    beginLogout: async (_pool, lineage, id, native) => {
      if (registryUnavailable) throw Error("registry unavailable");
      const previous = logouts.get(lineage);
      if (previous?.id === id)
        return !previous.pending
          ? "done"
          : previous.native === native
            ? "pending"
            : "stale";
      const current = generations.get(lineage) ?? 0;
      if (
        previous?.pending ||
        ![...attempts.values()].some(
          (a) =>
            a.session === id &&
            a.lineage === lineage &&
            a.generation === current,
        )
      )
        return "stale";
      for (const attempt of attempts.values())
        if (
          attempt.lineage === lineage &&
          attempt.generation === current &&
          attempt.session
        )
          await locked(attempt.session, async () =>
            registryRows.delete(attempt.session),
          );
      generations.set(lineage, current + 1);
      logouts.set(lineage, { id, native, pending: true });
      return "pending";
    },
    finishLogout: async (_pool, lineage, id, finish) => {
      const logout = logouts.get(lineage);
      if (logout?.id !== id) return false;
      if (logout.pending) await finish();
      logout.pending = false;
      return true;
    },
  },
});
const { seal, unseal } = await import("../../src/server/crypto.ts");
const session = await import("../../src/server/session.ts");
const oauthState = await import("../../src/server/oauth-state.ts");
const login = await import("../../src/app/auth/login/route.ts");
const callback = await import("../../src/app/auth/callback/route.ts");
const logout = await import("../../src/app/account/crm-logout/route.ts");
const proxy = await import("../../src/app/api/domain/[...path]/route.ts");
const origin = config.FRONTEND_ORIGIN;
beforeEach(() => {
  Object.assign(process.env, config);
  registryRows.clear();
  attempts.clear();
  generations.clear();
  logouts.clear();
  registryLocks.clear();
  registryUnavailable = false;
  stored = new Map([[lineageCookie, defaultLineage]]);
  cookieWrites = [];
  cookieDeletes = [];
});
const context = (path) => ({
  params: Promise.resolve({ path: path.split("/") }),
});
const request = (path, options) => new Request(`${origin}${path}`, options);
function bindTestSession(id, lineage = defaultLineage) {
  attempts.set(id, {
    lineage,
    session: id,
    generation: generations.get(lineage) ?? 0,
  });
}
async function storeSession(token = "fake-session-token") {
  await session.saveSession(token, 3600);
  bindTestSession(stored.get(registryCookie));
}
async function storeState(state = "A".repeat(43)) {
  const lineage = stored.get(lineageCookie);
  const verifier = "v".repeat(64);
  await oauthState.saveOAuthState(state, verifier, lineage);
  return { state, verifier };
}
function noFetch(t) {
  return t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Unexpected outbound request in test");
  });
}

async function isolated(snapshot, action) {
  const values = new Map(snapshot);
  const changes = [];
  const requestJar = {
    get: (name) =>
      values.has(name) ? { name, value: values.get(name) } : undefined,
    getAll: () => [...values].map(([name, value]) => ({ name, value })),
    set: (name, value, options) => {
      values.set(name, value);
      changes.push({ name, value, options });
    },
    delete: (name) => {
      values.delete(name);
      changes.push({ name, delete: true });
    },
  };
  const result = await requests.run(requestJar, action);
  return { result, changes };
}
function merge(snapshot, changes) {
  const next = new Map(snapshot);
  for (const change of changes) {
    if (change.delete) next.delete(change.name);
    else next.set(change.name, change.value);
  }
  return next;
}

test("late refresh of A cannot overwrite B login", async (t) => {
  const a = await isolated(new Map(), () =>
    session.saveSession("A", 30, "race-A"),
  );
  const snapshotA = merge(new Map(), a.changes);
  let release;
  let started;
  const waiting = new Promise((resolve) => {
    started = resolve;
  });
  t.mock.method(globalThis, "fetch", async () => {
    started();
    await new Promise((resolve) => {
      release = resolve;
    });
    return Response.json({ access_token: "A-refreshed", expires_in: 3600 });
  });
  const refresh = isolated(snapshotA, () => session.activeSessionToken());
  await waiting;
  const b = await isolated(snapshotA, () =>
    session.saveSession("B", 3600, "race-B"),
  );
  release();
  const late = await refresh;
  const browser = merge(merge(snapshotA, b.changes), late.changes);
  assert.deepEqual(
    (await isolated(browser, () => session.activeSessionToken())).result,
    { kind: "ready", token: "B" },
  );
});

test("session lifetime is bounded by 30 days, provider lifetime and access-only fallback", async (t) => {
  const now = 1_800_000_000_000;
  t.mock.method(Date, "now", () => now);
  for (const [refresh, lifetime, expected] of [
    ["refresh-30", undefined, 2592000],
    ["refresh-cap", 3600, 3600],
    [undefined, undefined, 28800],
  ]) {
    await session.saveSession("access", 90000, refresh, lifetime);
    assert.equal(cookieWrites.at(-1).options.maxAge, expected);
    const row = registryRows.get(stored.get(registryCookie));
    assert.equal(row.expiresAt, now + expected * 1000);
    if (refresh) assert.equal(row.payload.sessionUntil, now + expected * 1000);
  }
});

test("refresh is shared, rotates tokens and preserves the original deadline", async (t) => {
  let now = 1_800_000_000_000;
  t.mock.method(Date, "now", () => now);
  await session.saveSession("old", 30, "refresh-shared");
  const before = registryRows.get(stored.get(registryCookie)).payload;
  const calls = t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      access_token: "new",
      refresh_token: "rotated",
      expires_in: 3600,
    }),
  );
  const results = await Promise.all([
    session.activeSessionToken(),
    session.activeSessionToken(),
  ]);
  assert.deepEqual(results, [
    { kind: "ready", token: "new" },
    { kind: "ready", token: "new" },
  ]);
  assert.equal(calls.mock.callCount(), 1);
  const after = registryRows.get(stored.get(registryCookie)).payload;
  assert.equal(after.refresh, "rotated");
  assert.equal(after.sessionUntil, before.sessionUntil);
  now = before.sessionUntil;
  assert.deepEqual(await session.activeSessionToken(), { kind: "missing" });
});

test("transient refresh failure never forwards the business mutation", async (t) => {
  await session.saveSession("old", 30, "refresh-transient");
  const calls = t.mock.method(globalThis, "fetch", async (url) => {
    assert.equal(String(url), `${config.CORTEZA_BASE_URL}/auth/oauth2/token`);
    return new Response(null, { status: 503 });
  });
  const response = await proxy.POST(
    request("/api/domain/v1/actions/WF-01", {
      method: "POST",
      headers: { origin },
      body: "{}",
    }),
    context("v1/actions/WF-01"),
  );
  assert.equal(response.status, 503);
  assert.equal(calls.mock.callCount(), 1);
});

test("rotated provider refresh lifetime can shorten the original deadline", async (t) => {
  const now = 1_800_000_000_000;
  t.mock.method(Date, "now", () => now);
  await session.saveSession("old", 30, "refresh-shortened");
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      access_token: "new",
      refresh_token: "rotated-short",
      expires_in: 120,
      refresh_token_expires_in: 300,
    }),
  );
  assert.deepEqual(await session.activeSessionToken(), {
    kind: "ready",
    token: "new",
  });
  const after = registryRows.get(stored.get(registryCookie)).payload;
  assert.equal(after.sessionUntil, now + 300_000);
  assert.equal(
    registryRows.get(stored.get(registryCookie)).expiresAt,
    now + 300_000,
  );
});

test("a late refresh after logout cannot restore the session", async (t) => {
  const login = await isolated(new Map(), () =>
    session.saveSession("A", 30, "logout-race"),
  );
  const snapshot = merge(new Map(), login.changes);
  snapshot.set(lineageCookie, defaultLineage);
  bindTestSession(snapshot.get(registryCookie));
  let release, started;
  const waiting = new Promise((resolve) => {
    started = resolve;
  });
  t.mock.method(globalThis, "fetch", async () => {
    started();
    await new Promise((resolve) => {
      release = resolve;
    });
    return Response.json({ access_token: "A-new", expires_in: 3600 });
  });
  const refresh = isolated(snapshot, () => session.activeSessionToken());
  await waiting;
  const outPromise = isolated(snapshot, () =>
    logout.POST(
      request("/account/crm-logout", { method: "POST", headers: { origin } }),
    ),
  );
  release();
  const late = await refresh;
  const out = await outPromise;
  assert.equal(out.result.status, 303);
  assert.deepEqual(
    (await isolated(snapshot, () => session.activeSessionToken())).result,
    { kind: "missing" },
  );
  const browser = merge(merge(snapshot, out.changes), late.changes);
  assert.deepEqual(
    (await isolated(browser, () => session.activeSessionToken())).result,
    { kind: "missing" },
  );
});

test("overlapping refresh responses use their own snapshots and preserve the session", async (t) => {
  const login = await isolated(new Map(), () =>
    session.saveSession("A", 30, "overlap-race"),
  );
  const snapshot = merge(new Map(), login.changes);
  let release, started;
  const waiting = new Promise((resolve) => {
    started = resolve;
  });
  const calls = t.mock.method(globalThis, "fetch", async () => {
    started();
    await new Promise((resolve) => {
      release = resolve;
    });
    return Response.json({
      access_token: "A-new",
      refresh_token: "rotated",
      expires_in: 3600,
    });
  });
  const first = isolated(snapshot, () => session.activeSessionToken());
  await waiting;
  const second = isolated(snapshot, () => session.activeSessionToken());
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(calls.mock.callCount(), 1);
  for (const order of [
    [a, b],
    [b, a],
  ]) {
    const browser = merge(merge(snapshot, order[0].changes), order[1].changes);
    assert.deepEqual(
      (await isolated(browser, () => session.activeSessionToken())).result,
      { kind: "ready", token: "A-new" },
    );
  }
});

test("missing or forged pointer cannot select a generation payload", async () => {
  const login = await isolated(new Map(), () =>
    session.saveSession("A", 3600, "pointer-test"),
  );
  const snapshot = merge(new Map(), login.changes);
  for (const value of [
    undefined,
    "../../bad",
    "Z".repeat(22),
    "Z".repeat(1000),
  ]) {
    const browser = new Map(snapshot);
    if (value === undefined) browser.delete(registryCookie);
    else browser.set(registryCookie, value);
    assert.deepEqual(
      (await isolated(browser, () => session.activeSessionToken())).result,
      { kind: "missing" },
    );
  }
});

test("generation payloads require both matching encryption audience and generation claim", async () => {
  const original = "O".repeat(22),
    other = "X".repeat(22);
  const originalName = `epilaniya-session-payload-${original}`;
  const otherName = `epilaniya-session-payload-${other}`;
  const encrypted = await seal(
    { token: "A", generation: original },
    config.FRONTEND_SESSION_SECRET,
    originalName,
    60,
  );
  await assert.rejects(
    unseal(encrypted, config.FRONTEND_SESSION_SECRET, otherName),
  );
  const browser = new Map([
    [session.SESSION_GENERATION_COOKIE, other],
    [otherName, encrypted],
  ]);
  assert.deepEqual(
    (await isolated(browser, () => session.activeSessionToken())).result,
    { kind: "missing" },
  );
  browser.set(
    otherName,
    await seal(
      { token: "A", generation: original },
      config.FRONTEND_SESSION_SECRET,
      otherName,
      60,
    ),
  );
  assert.deepEqual(
    (await isolated(browser, () => session.activeSessionToken())).result,
    { kind: "missing" },
  );
});

test("legacy static sessions require reauthentication and cannot overwrite a new login", async (t) => {
  for (const hasGeneration of [false, true]) {
    const generation = "L".repeat(22);
    const legacy = await seal(
      {
        token: "old",
        refresh: `legacy-${hasGeneration}`,
        accessExpiresAt: Date.now(),
        sessionUntil: Date.now() + 3600_000,
        ...(hasGeneration ? { generation } : {}),
      },
      config.FRONTEND_SESSION_SECRET,
      session.SESSION_COOKIE,
      3600,
    );
    const snapshot = new Map([[session.SESSION_COOKIE, legacy]]);
    if (hasGeneration)
      snapshot.set(session.SESSION_GENERATION_COOKIE, generation);
    const calls = noFetch(t);
    const rejected = await isolated(snapshot, () =>
      session.activeSessionToken(),
    );
    assert.deepEqual(rejected.result, { kind: "missing" });
    assert.equal(rejected.changes.length, 0);
    assert.equal(calls.mock.callCount(), 0);
    const loginB = await isolated(snapshot, () =>
      session.saveSession("B", 3600, "legacy-race-B"),
    );
    const browser = merge(merge(snapshot, loginB.changes), rejected.changes);
    assert.deepEqual(
      (await isolated(browser, () => session.activeSessionToken())).result,
      { kind: "ready", token: "B" },
    );
    t.mock.restoreAll();
  }
});

test("login uses encrypted short-lived state and S256 PKCE, without putting verifier in the URL", async (t) => {
  const calls = noFetch(t);
  const response = await login.GET(request("/auth/login"));
  const target = new URL(response.headers.get("location"));
  assert.equal(target.origin, origin);
  assert.equal(target.pathname, "/account/oauth2/authorize");
  assert.equal(
    target.searchParams.get("redirect_uri"),
    `${origin}/auth/callback`,
  );
  assert.equal(target.searchParams.get("response_type"), "code");
  assert.equal(target.searchParams.get("code_challenge_method"), "S256");
  const saved = await session.readEncryptedCookie(
    oauthState.oauthStateCookie(target.searchParams.get("state")),
  );
  assert.match(saved.state, /^[a-zA-Z0-9_-]{43}$/);
  assert.match(saved.verifier, /^[a-zA-Z0-9_-]{64}$/);
  assert.equal(target.searchParams.get("state"), saved.state);
  assert.equal(
    target.searchParams.get("code_challenge"),
    createHash("sha256").update(saved.verifier).digest("base64url"),
  );
  assert.ok(!target.href.includes(saved.verifier));
  assert.deepEqual(cookieWrites[0].options, {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/",
    maxAge: 600,
  });
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(calls.mock.callCount(), 0);
});

test("login reports missing configuration without creating cookies or calling a provider", async (t) => {
  const calls = noFetch(t);
  process.env.CORTEZA_CLIENT_SECRET = "";
  const response = await login.GET(request("/auth/login"));
  assert.equal(
    response.headers.get("location"),
    `${origin}/login?error=configuration`,
  );
  assert.equal(cookieWrites.length, 0);
  assert.equal(calls.mock.callCount(), 0);
});

test("login canonicalizes the host before writing any state cookie", async (t) => {
  const calls = noFetch(t);
  const response = await login.GET(
    new Request(
      "https://alias.example.test/auth/login?next=https://evil.example",
    ),
  );
  assert.equal(response.headers.get("location"), `${origin}/auth/login`);
  assert.equal(cookieWrites.length, 0);
  assert.equal(calls.mock.callCount(), 0);
  const normalizedRequest = new Request("http://localhost/auth/login", {
    headers: { host: new URL(origin).host },
  });
  const canonical = await login.GET(normalizedRequest);
  assert.equal(new URL(canonical.headers.get("location")).origin, origin);
  assert.equal(cookieWrites.length, 1);
});

test("overlapping logins retain independent state and reject unrelated callbacks without consuming either", async (t) => {
  const calls = noFetch(t);
  const first = new URL(
    (await login.GET(request("/auth/login"))).headers.get("location"),
  ).searchParams.get("state");
  const second = new URL(
    (await login.GET(request("/auth/login"))).headers.get("location"),
  ).searchParams.get("state");
  assert.notEqual(first, second);
  await callback.GET(
    request(`/auth/callback?state=${"Z".repeat(43)}&code=invalid`),
  );
  await callback.GET(request("/auth/callback?state=malformed&code=invalid"));
  const savedFirst = await oauthState.consumeOAuthState(first);
  const savedSecond = await oauthState.consumeOAuthState(second);
  assert.equal(savedFirst.state, first);
  assert.equal(savedSecond.state, second);
  assert.notEqual(savedFirst.verifier, savedSecond.verifier);
  assert.equal(await oauthState.consumeOAuthState(first), null);
  assert.equal(await oauthState.consumeOAuthState(second), null);
  assert.equal(calls.mock.callCount(), 0);
});

test("pending OAuth cookies stay bounded and logout removes every unfinished attempt", async (t) => {
  noFetch(t);
  await storeSession();
  stored.set("unrelated", "unchanged");
  for (let i = 0; i < 12; i++) await login.GET(request("/auth/login"));
  const pending = () =>
    [...stored.keys()].filter((name) => name.startsWith(session.STATE_COOKIE));
  assert.equal(pending().length, 8);
  await logout.POST(
    request("/account/crm-logout", { method: "POST", headers: { origin } }),
  );
  assert.equal(pending().length, 0);
  assert.equal(stored.has(session.SESSION_COOKIE), false);
  assert.equal(stored.has(registryCookie), true);
  assert.deepEqual(await session.activeSessionToken(), { kind: "missing" });
  assert.equal(stored.get("unrelated"), "unchanged");
});

test("legacy in-progress login can finish once without consuming a different pending attempt", async () => {
  const state = "L".repeat(43);
  stored.set(
    session.STATE_COOKIE,
    await seal(
      { state, verifier: "v".repeat(64) },
      config.FRONTEND_SESSION_SECRET,
      session.STATE_COOKIE,
      600,
    ),
  );
  assert.equal(await oauthState.consumeOAuthState("M".repeat(43)), null);
  assert.equal(stored.has(session.STATE_COOKIE), true);
  assert.equal((await oauthState.consumeOAuthState(state)).state, state);
  assert.equal(stored.has(session.STATE_COOKIE), false);
  assert.equal(await oauthState.consumeOAuthState(state), null);
});

test("callback missing, mismatched, expired or tampered state is consumed and rejected before exchange", async (t) => {
  const calls = noFetch(t);
  const name = oauthState.oauthStateCookie("A".repeat(43));
  const cookies = [
    undefined,
    await seal(
      { state: "B".repeat(43), verifier: "v".repeat(64) },
      config.FRONTEND_SESSION_SECRET,
      name,
      60,
    ),
    await seal(
      { state: "A".repeat(43), verifier: "v".repeat(64) },
      config.FRONTEND_SESSION_SECRET,
      name,
      -1,
    ),
    "tampered-cookie",
  ];
  for (const value of cookies) {
    if (value) stored.set(name, value);
    const response = await callback.GET(
      request(`/auth/callback?state=${"A".repeat(43)}&code=fake-code`),
    );
    assert.equal(
      response.headers.get("location"),
      `${origin}/login?error=expired`,
    );
    assert.equal(stored.has(name), false);
    assert.equal(stored.has(session.SESSION_COOKIE), false);
    assert.equal(stored.has(registryCookie), false);
  }
  assert.equal(calls.mock.callCount(), 0);
});

test("non-ASCII callback state with equal character count is rejected cleanly", async (t) => {
  const calls = noFetch(t);
  await storeState();
  const response = await callback.GET(
    request(
      `/auth/callback?state=${encodeURIComponent("Я".repeat(43))}&code=fake-code`,
    ),
  );
  assert.equal(
    response.headers.get("location"),
    `${origin}/login?error=expired`,
  );
  assert.equal(calls.mock.callCount(), 0);
});

test("callback exchanges code with original PKCE, verifies domain identity and keeps bearer only in encrypted cookie", async (t) => {
  const saved = await storeState();
  const calls = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(init.redirect, "error");
    assert.equal(init.cache, "no-store");
    if (String(url) === `${config.CORTEZA_BASE_URL}/auth/oauth2/token`) {
      const body = new URLSearchParams(init.body);
      assert.equal(body.get("code_verifier"), saved.verifier);
      assert.equal(body.get("grant_type"), "authorization_code");
      assert.equal(body.get("redirect_uri"), `${origin}/auth/callback`);
      assert.equal(body.get("code"), "fake-code");
      assert.equal(
        init.headers.Authorization,
        `Basic ${Buffer.from("fake-client-id:fake-client-secret").toString("base64")}`,
      );
      return Response.json({
        access_token: "fake-exchanged-private-token",
        expires_in: 90000,
      });
    }
    assert.equal(String(url), `${config.DOMAIN_BASE_URL}/v1/me`);
    assert.equal(
      init.headers.Authorization,
      "Bearer fake-exchanged-private-token",
    );
    return Response.json({ userId: "123", networks: ["1"] });
  });
  const response = await callback.GET(
    request(
      `/auth/callback?state=${saved.state}&code=fake-code&next=https://evil.example`,
    ),
  );
  assert.equal(response.headers.get("location"), `${origin}/calendar`);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(stored.has(oauthState.oauthStateCookie(saved.state)), false);
  const opaque = await session.currentSessionId();
  assert.ok(!opaque.includes("fake-exchanged-private-token"));
  assert.equal(
    registryRows.get(opaque).payload.token,
    "fake-exchanged-private-token",
  );
  assert.equal(cookieWrites.at(-1).options.maxAge, 8 * 3600);
  assert.equal(calls.mock.callCount(), 2);
  const replay = await callback.GET(
    request(`/auth/callback?state=${saved.state}&code=fake-code`),
  );
  assert.equal(replay.headers.get("location"), `${origin}/login?error=expired`);
  assert.equal(calls.mock.callCount(), 2);
});

test("failed identity check never grants a frontend session or exposes upstream diagnostics", async (t) => {
  const saved = await storeState();
  t.mock.method(globalThis, "fetch", async (url) =>
    String(url).endsWith("/token")
      ? Response.json({ access_token: "fake-rejected-token" })
      : Response.json({ error: "fake-sensitive-diagnostic" }, { status: 403 }),
  );
  const response = await callback.GET(
    request(`/auth/callback?state=${saved.state}&code=fake-code`),
  );
  assert.equal(
    response.headers.get("location"),
    `${origin}/login?error=authentication`,
  );
  assert.equal(stored.has(session.SESSION_COOKIE), false);
  assert.equal(stored.has(registryCookie), false);
  assert.equal(stored.has(oauthState.oauthStateCookie(saved.state)), false);
});

test("encrypted cookies cannot cross purposes and origins are checked exactly for writes/logout", async () => {
  await storeSession();
  stored.set(session.STATE_COOKIE, stored.get(registryCookie));
  assert.equal(await session.readEncryptedCookie(session.STATE_COOKIE), null);
  for (const headers of [
    {},
    { origin: "null" },
    { origin: "https://evil.example" },
    { origin: `${origin}.evil.example` },
    { origin, "sec-fetch-site": "cross-site" },
  ]) {
    const response = await logout.POST(
      request("/account/crm-logout", { method: "POST", headers }),
    );
    assert.equal(response.status, 403);
    assert.equal(stored.has(registryCookie), true);
  }
  const response = await logout.POST(
    request("/account/crm-logout", {
      method: "POST",
      headers: { origin, "sec-fetch-site": "same-origin" },
    }),
  );
  assert.equal(response.status, 303);
  const location = new URL(response.headers.get("location"));
  assert.equal(location.origin, origin);
  assert.equal(location.pathname, "/login");
  assert.equal(location.search, "");
  assert.equal(stored.has(session.SESSION_COOKIE), false);
  assert.equal(stored.has(registryCookie), true);
  assert.deepEqual(await session.activeSessionToken(), { kind: "missing" });
  assert.equal(stored.has(session.STATE_COOKIE), false);
});

test("BFF blocks private routes and cross-origin writes before forwarding, and requires an encrypted session", async (t) => {
  const calls = noFetch(t);
  assert.equal(
    (
      await proxy.GET(
        request("/api/domain/internal/workflows/WF-01"),
        context("internal/workflows/WF-01"),
      )
    ).status,
    404,
  );
  assert.equal(
    (await proxy.GET(request("/api/domain/v1/me"), context("v1/me"))).status,
    401,
  );
  await storeSession();
  const foreign = await proxy.POST(
    request("/api/domain/v1/actions/WF-01", {
      method: "POST",
      headers: { origin: "https://evil.example" },
      body: "{}",
    }),
    context("v1/actions/WF-01"),
  );
  assert.equal(foreign.status, 403);
  assert.equal(calls.mock.callCount(), 0);
});

test("BFF uses fixed upstream origin and session bearer, preserves query/body/key and never follows redirects", async (t) => {
  await storeSession();
  const input = JSON.stringify({
    operationKey: "stable-test-key",
    request: { networkId: "1", fullName: "TEST" },
  });
  const calls = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(new URL(url).origin, config.DOMAIN_BASE_URL);
    assert.equal(init.headers.Authorization, "Bearer fake-session-token");
    assert.equal(init.headers.Cookie, undefined);
    assert.equal(init.redirect, "error");
    assert.equal(init.cache, "no-store");
    if (init.method === "GET")
      assert.equal(new URL(url).searchParams.get("q"), "Тест");
    else assert.equal(init.body, input);
    return Response.json({ ok: true });
  });
  const get = await proxy.GET(
    request("/api/domain/v1/records/clients?networkId=1&q=Тест", {
      headers: { authorization: "Bearer fake-attacker-token" },
    }),
    context("v1/records/clients"),
  );
  assert.equal(get.status, 200);
  assert.equal(get.headers.get("cache-control"), "no-store");
  const post = await proxy.POST(
    request("/api/domain/v1/actions/WF-01", {
      method: "POST",
      headers: { origin, authorization: "Bearer fake-attacker-token" },
      body: input,
    }),
    context("v1/actions/WF-01"),
  );
  assert.equal(post.status, 200);
  assert.equal(calls.mock.callCount(), 2);
});

test("BFF oversized input returns 413 without an upstream mutation", async (t) => {
  await storeSession();
  const calls = noFetch(t);
  const response = await proxy.POST(
    request("/api/domain/v1/actions/WF-01", {
      method: "POST",
      headers: { origin },
      body: "x".repeat(1048577),
    }),
    context("v1/actions/WF-01"),
  );
  assert.equal(response.status, 413);
  assert.equal((await response.json()).error.code, "REQUEST_TOO_LARGE");
  assert.equal(calls.mock.callCount(), 0);
});

test("BFF uncertain mutation results remain explicit and transient auth failures do not become logout", async (t) => {
  await storeSession();
  const calls = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("fake-sensitive-network-diagnostic");
  });
  const response = await proxy.POST(
    request("/api/domain/v1/actions/WF-01", {
      method: "POST",
      headers: { origin },
      body: "{}",
    }),
    context("v1/actions/WF-01"),
  );
  assert.equal(response.status, 502);
  const body = await response.json();
  assert.equal(body.error.code, "UPSTREAM_UNAVAILABLE");
  assert.match(body.error.message, /результат операции пока неизвестен/i);
  assert.ok(!JSON.stringify(body).includes("fake-sensitive"));
  calls.mock.mockImplementation(async () =>
    Response.json(
      { error: { code: "AUTH_TEMPORARILY_UNAVAILABLE" } },
      { status: 503 },
    ),
  );
  const transient = await proxy.GET(
    request("/api/domain/v1/me"),
    context("v1/me"),
  );
  assert.equal(transient.status, 503);
  assert.equal(
    (await transient.json()).error.code,
    "AUTH_TEMPORARILY_UNAVAILABLE",
  );
  assert.equal(stored.has(registryCookie), true);
});

test("registry outage blocks access and does not confirm logout", async (t) => {
  await storeSession();
  registryUnavailable = true;
  const calls = noFetch(t);
  const response = await proxy.GET(
    request("/api/domain/v1/me"),
    context("v1/me"),
  );
  assert.equal(response.status, 503);
  const out = await logout.POST(
    request("/account/crm-logout", { method: "POST", headers: { origin } }),
  );
  assert.equal(out.status, 303);
  assert.equal(
    new URL(out.headers.get("location")).searchParams.get("error"),
    "logout",
  );
  assert.equal(stored.has(registryCookie), true);
  assert.equal(calls.mock.callCount(), 0);
});

test("replayed logged-out cookie is rejected and a separate session survives", async () => {
  const a = await isolated(new Map(), () => session.saveSession("A", 3600));
  const b = await isolated(new Map(), () => session.saveSession("B", 3600));
  const snapshotA = merge(new Map(), a.changes),
    snapshotB = merge(new Map(), b.changes);
  snapshotA.set(lineageCookie, defaultLineage);
  bindTestSession(snapshotA.get(registryCookie));
  const out = await isolated(snapshotA, () =>
    logout.POST(
      request("/account/crm-logout", { method: "POST", headers: { origin } }),
    ),
  );
  assert.equal(out.result.status, 303);
  assert.deepEqual(
    (await isolated(snapshotA, () => session.activeSessionToken())).result,
    { kind: "missing" },
  );
  assert.deepEqual(
    (await isolated(snapshotB, () => session.activeSessionToken())).result,
    { kind: "ready", token: "B" },
  );
});

test("independent sessions never reuse another session's refresh response", async (t) => {
  const a = await isolated(new Map(), () =>
    session.saveSession("old-A", 30, "same-fake-refresh"),
  );
  const b = await isolated(new Map(), () =>
    session.saveSession("old-B", 30, "same-fake-refresh"),
  );
  let serial = 0;
  const calls = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ access_token: `new-${++serial}`, expires_in: 3600 }),
  );
  const first = await isolated(merge(new Map(), a.changes), () =>
    session.activeSessionToken(),
  );
  const second = await isolated(merge(new Map(), b.changes), () =>
    session.activeSessionToken(),
  );
  assert.equal(first.result.token, "new-1");
  assert.equal(second.result.token, "new-2");
  assert.equal(calls.mock.callCount(), 2);
});

test("late logout response cannot erase a new callback session in either response order", async (t) => {
  await storeSession("A");
  const snapshot = new Map(stored);
  t.mock.method(globalThis, "fetch", async (url) =>
    String(url).endsWith("/auth/oauth2/token")
      ? Response.json({ access_token: "B", expires_in: 3600 })
      : Response.json({ userId: "123" }),
  );
  const out = await isolated(snapshot, () =>
    logout.POST(
      request("/account/crm-logout", { method: "POST", headers: { origin } }),
    ),
  );
  const next = await isolated(snapshot, () =>
    login.GET(request("/auth/login")),
  );
  const state = new URL(next.result.headers.get("location")).searchParams.get(
    "state",
  );
  const callbackB = await isolated(merge(snapshot, next.changes), () =>
    callback.GET(request(`/auth/callback?state=${state}&code=fake-code`)),
  );
  assert.equal(out.result.status, 303);
  assert.equal(callbackB.result.headers.get("location"), `${origin}/calendar`);
  assert.equal(
    out.changes.some((change) => change.name === registryCookie),
    false,
  );
  assert.deepEqual(
    (await isolated(snapshot, () => session.activeSessionToken())).result,
    { kind: "missing" },
  );
  for (const order of [
    [out, callbackB],
    [callbackB, out],
  ]) {
    const browser = merge(merge(snapshot, order[0].changes), order[1].changes);
    assert.deepEqual(
      (await isolated(browser, () => session.activeSessionToken())).result,
      { kind: "ready", token: "B" },
    );
  }
});

test("callback already in flight at logout cannot establish a new session", async (t) => {
  await storeSession("A");
  const saved = await storeState();
  const snapshot = new Map(stored);
  let release, started;
  const waiting = new Promise((resolve) => {
    started = resolve;
  });
  t.mock.method(globalThis, "fetch", async (url) => {
    if (String(url).endsWith("/auth/oauth2/token")) {
      started();
      await new Promise((resolve) => {
        release = resolve;
      });
      return Response.json({ access_token: "B", expires_in: 3600 });
    }
    return Response.json({ userId: "123" });
  });
  const pending = isolated(snapshot, () =>
    callback.GET(request(`/auth/callback?state=${saved.state}&code=fake-code`)),
  );
  await waiting;
  const out = await isolated(snapshot, () =>
    logout.POST(
      request("/account/crm-logout", { method: "POST", headers: { origin } }),
    ),
  );
  assert.equal(out.result.status, 303);
  assert.deepEqual(
    (await isolated(snapshot, () => session.activeSessionToken())).result,
    { kind: "missing" },
  );
  release();
  const completed = await pending;
  assert.notEqual(
    completed.result.headers.get("location"),
    `${origin}/calendar`,
  );
  const browser = merge(merge(snapshot, out.changes), completed.changes);
  assert.deepEqual(
    (await isolated(browser, () => session.activeSessionToken())).result,
    { kind: "missing" },
  );
  assert.deepEqual(
    (await isolated(snapshot, () => session.activeSessionToken())).result,
    { kind: "missing" },
  );
  const late = await isolated(merge(snapshot, out.changes), () =>
    callback.GET(request(`/auth/callback?state=${saved.state}&code=fake-code`)),
  );
  assert.equal(
    late.result.headers.get("location"),
    `${origin}/login?error=expired`,
  );
});

test("native logout failure keeps access revoked, blocks new login, and retries the same native session", async (t) => {
  await storeSession("A");
  stored.set("epilaniya-corteza-session", "synthetic-A");
  const snapshot = new Map(stored);
  let nativeAttempts = 0;
  const calls = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(String(url), `${config.CORTEZA_BASE_URL}/auth/logout`);
    assert.equal(init.headers.Cookie, "epilaniya-corteza-session=synthetic-A");
    assert.equal(init.redirect, "error");
    if (++nativeAttempts === 1) throw new Error("native timeout");
    return new Response(null, {
      headers: {
        "Set-Cookie": "epilaniya-corteza-session=; Path=/account; Max-Age=0",
      },
    });
  });
  const post = () =>
    logout.POST(
      request("/account/crm-logout", {
        method: "POST",
        headers: { origin },
      }),
    );
  const failed = await isolated(snapshot, post);
  assert.equal(
    failed.result.headers.get("location"),
    `${origin}/login?error=logout`,
  );
  assert.deepEqual(
    (await isolated(snapshot, () => session.activeSessionToken())).result,
    { kind: "missing" },
  );
  const blocked = await isolated(snapshot, () =>
    login.GET(request("/auth/login")),
  );
  assert.equal(
    blocked.result.headers.get("location"),
    `${origin}/login?error=logout`,
  );
  const changed = new Map(snapshot).set(
    "epilaniya-corteza-session",
    "synthetic-B",
  );
  await isolated(changed, post);
  assert.equal(calls.mock.callCount(), 1);
  const retried = await isolated(snapshot, post);
  assert.equal(retried.result.headers.get("location"), `${origin}/login`);
  assert.equal(retried.result.headers.has("set-cookie"), false);
  await isolated(snapshot, post);
  assert.equal(calls.mock.callCount(), 2);
});

test("completed callback from a previous generation cannot replace a new login cookie", async (t) => {
  await storeSession("A");
  const old = await storeState();
  const original = new Map(stored);
  t.mock.method(globalThis, "fetch", async (url, init) =>
    String(url).endsWith("/auth/oauth2/token")
      ? Response.json({
          access_token: new URLSearchParams(init.body).get("code"),
          expires_in: 3600,
        })
      : Response.json({ userId: "123" }),
  );
  const oldCallback = await isolated(original, () =>
    callback.GET(request(`/auth/callback?state=${old.state}&code=old`)),
  );
  const out = await isolated(original, () =>
    logout.POST(
      request("/account/crm-logout", {
        method: "POST",
        headers: { origin },
      }),
    ),
  );
  assert.equal(out.result.headers.get("location"), `${origin}/login`);
  const next = await isolated(original, () =>
    login.GET(request("/auth/login")),
  );
  const state = new URL(next.result.headers.get("location")).searchParams.get(
    "state",
  );
  const newCallback = await isolated(merge(original, next.changes), () =>
    callback.GET(request(`/auth/callback?state=${state}&code=new`)),
  );
  for (const order of [
    [oldCallback, newCallback],
    [newCallback, oldCallback],
  ]) {
    const jar = merge(merge(original, order[0].changes), order[1].changes);
    assert.deepEqual(
      (await isolated(jar, () => session.activeSessionToken())).result,
      { kind: "ready", token: "new" },
    );
  }
});
