import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { EncryptJWT } from "jose";
import { seal, unseal } from "../src/server/crypto";
import { allowedRoute, boundedBody } from "../src/server/transport";

const secret = randomBytes(32).toString("hex");
const audience = "epilaniya-session";

test("session encryption preserves claims without exposing plaintext and uses fresh nonces", async () => {
  const payload = {
    token: "fake-private-bearer-for-test",
    identity: { id: "123" },
  };
  const first = await seal(payload, secret, audience, 60);
  const second = await seal(payload, secret, audience, 60);
  assert.notEqual(first, second);
  assert.ok(!first.includes(payload.token));
  const result = await unseal(first, secret, audience);
  assert.equal(result.token, payload.token);
  assert.deepEqual(result.identity, payload.identity);
  assert.equal(result.iss, "epilaniya-frontend");
  assert.equal(result.aud, audience);
  assert.ok(
    typeof result.iat === "number" &&
      typeof result.exp === "number" &&
      result.exp - result.iat === 60,
  );
});

test("ciphertext tampering, another key and another cookie audience cannot authenticate", async () => {
  const encrypted = await seal({ token: "fake-token" }, secret, audience, 60);
  const parts = encrypted.split(".");
  const bytes = Buffer.from(parts[3], "base64url");
  bytes[0] ^= 1;
  parts[3] = bytes.toString("base64url");
  await assert.rejects(unseal(parts.join("."), secret, audience));
  await assert.rejects(
    unseal(encrypted, randomBytes(32).toString("hex"), audience),
  );
  await assert.rejects(unseal(encrypted, secret, "epilaniya-oauth-state"));
  await assert.rejects(unseal("not-a-cookie", secret, audience));
});

test("expired, wrong-issuer and unexpected encryption algorithm cookies fail closed", async () => {
  await assert.rejects(
    unseal(
      await seal({ token: "fake-token" }, secret, audience, -1),
      secret,
      audience,
    ),
  );
  const foreign = await new EncryptJWT({ token: "fake-token" })
    .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
    .setIssuer("another-app")
    .setAudience(audience)
    .setExpirationTime("1m")
    .encrypt(Buffer.from(secret, "hex"));
  await assert.rejects(unseal(foreign, secret, audience));
  const unexpectedAlgorithm = await new EncryptJWT({ token: "fake-token" })
    .setProtectedHeader({ alg: "dir", enc: "A128CBC-HS256" })
    .setIssuer("epilaniya-frontend")
    .setAudience(audience)
    .setExpirationTime("1m")
    .encrypt(Buffer.from(secret, "hex"));
  await assert.rejects(unseal(unexpectedAlgorithm, secret, audience));
});

test("only a complete 32-byte hex session key is accepted", async () => {
  for (const invalid of [
    "",
    "ab".repeat(31),
    "ab".repeat(33),
    "gg".repeat(32),
  ]) {
    await assert.rejects(seal({}, invalid, audience, 60), /32-byte hex key/);
  }
});

test("proxy allows only public read, record and named workflow routes", () => {
  for (const path of [
    "v1/me",
    "v1/schema",
    "v1/communication-options",
    "v1/access",
    "v1/lead-pipeline",
    "v1/leads/8000000000000000001/timeline",
    "v1/report-runs/8000000000000000001/issues",
    "v1/access/changes/8000000000000000001",
    "v1/records/clients",
    "v1/records/clients/8000000000000000001",
  ]) {
    assert.equal(allowedRoute(path.split("/"), "GET"), true, path);
  }
  for (const method of ["POST", "PATCH", "DELETE"]) {
    assert.equal(
      allowedRoute(["v1", "report-runs", "42", "issues"], method),
      false,
    );
  }
  for (const method of ["POST", "PATCH"]) {
    assert.equal(allowedRoute(["v1", "records", "clients"], method), true);
    assert.equal(
      allowedRoute(["v1", "records", "clients", "42"], method),
      true,
    );
  }
  for (let workflow = 1; workflow <= 35; workflow++) {
    assert.equal(
      allowedRoute(
        ["v1", "actions", `WF-${String(workflow).padStart(2, "0")}`],
        "POST",
      ),
      true,
    );
  }
});

test("native/internal endpoints, traversal, malformed IDs and unapproved methods stay blocked", () => {
  const blocked = [
    "internal/workflows/WF-01",
    "api/compose/namespace/1",
    "auth/oauth2/token",
    "health",
    "v1/records/clients/../../internal/workflows/WF-01",
    "v1/records/clients/%2e%2e",
    "v1/records/clients/%252e%252e",
    "v1/records/clients/%2f42",
    "v1/records/clients/42/extra",
    "v1/records/clients/-1",
    "v1/records/clients/1.5",
    "v1/records/clients/1e3",
    "v1/records/clients/0x2a",
    "v1/records/clients/1?other=2",
    "v1/records/clients/1#fragment",
    "v1/records/clients/1\\..",
    "//evil.example/v1/me",
    "https://evil.example/v1/me",
    "v1//me",
    "v1/records/Clients",
    "v1/records/clients/",
    "v1/actions/WF-00",
    "v1/actions/WF-36",
    "v1/actions/WF-1",
    "v1/actions/WF-001",
  ];
  for (const path of blocked)
    for (const method of ["GET", "POST", "PATCH"]) {
      assert.equal(
        allowedRoute(path.split("/"), method),
        false,
        `${method} ${path}`,
      );
    }
  for (const method of [
    "PUT",
    "DELETE",
    "HEAD",
    "OPTIONS",
    "TRACE",
    "CONNECT",
    "get",
  ]) {
    assert.equal(
      allowedRoute(["v1", "records", "clients", "42"], method),
      false,
      method,
    );
  }
  assert.equal(allowedRoute(["v1", "actions", "WF-01"], "GET"), false);
  assert.equal(allowedRoute(["v1", "me"], "POST"), false);
  assert.equal(allowedRoute([], "GET"), false);
  assert.equal(allowedRoute(["v1", "access"], "POST"), false);
  assert.equal(
    allowedRoute(["v1", "access", "changes", "invalid"], "GET"),
    false,
  );
  assert.equal(allowedRoute(["v1", "communication-options"], "POST"), false);
  assert.equal(allowedRoute(["v1", "lead-pipeline"], "POST"), false);
  assert.equal(
    allowedRoute(["v1", "leads", "invalid", "timeline"], "GET"),
    false,
  );
  assert.equal(
    allowedRoute(["public", "booking", "demo", "book"], "POST"),
    false,
  );
});

function streamingRequest(
  stream: ReadableStream<Uint8Array>,
  headers?: HeadersInit,
) {
  return new Request("http://frontend.example.test/api", {
    method: "POST",
    body: stream,
    headers,
    duplex: "half",
  } as RequestInit & { duplex: "half" });
}
test("body bound counts bytes and decodes UTF-8 split across chunks at the exact limit", async () => {
  const text = '{"name":"Анна"}';
  const bytes = Buffer.from(text);
  const request = streamingRequest(
    new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.subarray(0, 10));
        controller.enqueue(bytes.subarray(10));
        controller.close();
      },
    }),
  );
  assert.equal(await boundedBody(request, bytes.byteLength), text);
  assert.equal(request.body?.locked, false);
  assert.equal(
    await boundedBody(
      new Request("http://frontend.example.test/api", { method: "POST" }),
    ),
    "",
  );
});

test("advertised oversized body is rejected before a reader is acquired", async () => {
  const request = streamingRequest(
    new ReadableStream({
      start(controller) {
        controller.close();
      },
    }),
    { "content-length": "21" },
  );
  await assert.rejects(boundedBody(request, 20), /REQUEST_TOO_LARGE/);
  assert.equal(request.body?.locked, false);
});

test("streaming overflow cancels input despite missing or understated content length", async () => {
  for (const headers of [undefined, { "content-length": "1" }]) {
    let cancelled = false;
    const request = streamingRequest(
      new ReadableStream({
        pull(controller) {
          controller.enqueue(new Uint8Array(4));
        },
        cancel() {
          cancelled = true;
        },
      }),
      headers,
    );
    await assert.rejects(boundedBody(request, 7), /REQUEST_TOO_LARGE/);
    assert.equal(cancelled, true);
    assert.equal(request.body?.locked, false);
  }
});

test("overflow stays REQUEST_TOO_LARGE even when input cancellation fails", async () => {
  const request = streamingRequest(
    new ReadableStream({
      pull(controller) {
        controller.enqueue(new Uint8Array(8));
      },
      cancel() {
        throw new Error("test stream cancellation failed");
      },
    }),
  );
  await assert.rejects(boundedBody(request, 7), /REQUEST_TOO_LARGE/);
  assert.equal(request.body?.locked, false);
});

test("OAuth and BFF route handlers enforce cookies, state, PKCE and proxy boundaries", () => {
  // These are actual route handlers with isolated cookie/fetch adapters. The
  // react-server condition enables server-only imports without a live Next VM.
  const frontend = fileURLToPath(new URL("..", import.meta.url));
  const environment = { ...process.env };
  // A nested runner must not inherit its parent's binary IPC reporter mode.
  delete environment.NODE_TEST_CONTEXT;
  const result = spawnSync(
    process.execPath,
    [
      "--experimental-test-module-mocks",
      "--conditions=react-server",
      "--import",
      "tsx",
      "--test",
      "--test-reporter=tap",
      "tests/helpers/auth-routes.mjs",
    ],
    {
      cwd: frontend,
      env: environment,
      encoding: "utf8",
      timeout: 30000,
    },
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(
    result.stdout,
    /# tests 32\b/,
    "The route test harness must execute every case, not only load the file",
  );
});

test("visit history proxy is read-only and accepts only a numeric visit path", () => {
  assert.equal(allowedRoute("v1/visits/123/history".split("/"), "GET"), true);
  for (const method of ["POST", "PATCH", "PUT", "DELETE"])
    assert.equal(
      allowedRoute("v1/visits/123/history".split("/"), method),
      false,
    );
  for (const path of [
    "v1/visits/x/history",
    "v1/visits/123/history/raw",
    "v1/visits/123/history/",
    "v1/visits/123/audit",
  ])
    assert.equal(allowedRoute(path.split("/"), "GET"), false);
});
