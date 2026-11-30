import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import test from "node:test";

test("Next error reporting cannot use or disclose session cookies", () => {
  const result = spawnSync(
    process.execPath,
    [
      "--experimental-test-module-mocks",
      "--conditions=react-server",
      "--import",
      "tsx",
      "tests/helpers/next-error-boundary.mjs",
    ],
    { cwd: process.cwd(), encoding: "utf8", timeout: 30000 },
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
