// Run only against a disposable database with the 0002 migration and a restricted role.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  createSession,
  revokeSession,
  withSession,
} from "../src/server/session-registry";

if (!process.env.FRONTEND_SESSION_DATABASE_URL)
  throw new Error("Disposable database required");
process.env.FRONTEND_SESSION_SECRET = "01".repeat(32);
if (process.argv[2] === "seed-restart") {
  const id = await createSession({ token: "restart" }, 120);
  await revokeSession(id);
  console.log(id);
  process.exit(0);
}
if (process.argv[2] === "check") {
  assert.equal(
    await withSession(process.argv[3], async (s) => ({ value: s.token })),
    null,
  );
  process.exit(0);
}
if (process.argv[2] === "unavailable") {
  await assert.rejects(
    withSession("A".repeat(43), async () => ({ value: true })),
  );
  await assert.rejects(revokeSession("A".repeat(43)));
  process.exit(0);
}
if (process.argv[2] === "increment") {
  await withSession(process.argv[3], async (row) => {
    await new Promise((resolve) => setTimeout(resolve, 500));
    return {
      value: true,
      payload: { count: Number(row.count) + 1 },
      maxAge: 60,
    };
  });
  process.exit(0);
}
if (process.argv[2] === "refresh") {
  await withSession(process.argv[3], async () => {
    process.stdout.write("locked\n");
    await new Promise((resolve) => setTimeout(resolve, 1200));
    return { value: true, payload: { token: "refreshed" }, maxAge: 60 };
  });
  process.exit(0);
}
const shared = await createSession({ count: 0 }, 60);
const first = spawn(
  process.execPath,
  [...process.execArgv, process.argv[1], "increment", shared],
  { env: process.env, stdio: "inherit" },
);
const second = spawn(
  process.execPath,
  [...process.execArgv, process.argv[1], "increment", shared],
  { env: process.env, stdio: "inherit" },
);
const [firstExit, secondExit] = await Promise.all([
  once(first, "exit"),
  once(second, "exit"),
]);
assert.equal(firstExit[0], 0);
assert.equal(secondExit[0], 0);
assert.equal(await withSession(shared, async (s) => ({ value: s.count })), 2);
await revokeSession(shared);
const other = await createSession({ token: "other" }, 60);
const id = await createSession({ token: "original" }, 60);
const proc = spawn(
  process.execPath,
  [...process.execArgv, process.argv[1], "refresh", id],
  { env: process.env, stdio: ["ignore", "pipe", "inherit"] },
);
const procExit = once(proc, "exit");
const [chunk] = await once(proc.stdout!, "data");
assert.match(String(chunk), /locked/);
const started = Date.now();
await revokeSession(id);
assert.ok(
  Date.now() - started >= 500,
  "logout must wait for in-flight refresh",
);
assert.equal((await procExit)[0], 0);
assert.equal(await withSession(id, async (s) => ({ value: s.token })), null);
const check = spawn(
  process.execPath,
  [...process.execArgv, process.argv[1], "check", id],
  { env: process.env, stdio: "inherit" },
);
assert.equal((await once(check, "exit"))[0], 0);
const down = spawn(
  process.execPath,
  [...process.execArgv, process.argv[1], "unavailable"],
  {
    env: {
      ...process.env,
      FRONTEND_SESSION_DATABASE_URL:
        "postgresql://invalid:invalid@127.0.0.1:1/invalid",
    },
    stdio: "inherit",
  },
);
assert.equal((await once(down, "exit"))[0], 0);
assert.equal(
  await withSession(other, async (s) => ({ value: s.token })),
  "other",
);
const fresh = await createSession({ token: "new" }, 60);
assert.equal(
  await withSession(fresh, async (s) => ({ value: s.token })),
  "new",
);
await revokeSession(other);
await revokeSession(fresh);
console.log("registry process race, replay, other session, new login: PASS");
process.exit(0);
