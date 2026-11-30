import assert from "node:assert/strict";
import test from "node:test";
import {
  calendarBranchKey,
  readCalendarBranch,
  saveCalendarBranch,
} from "../src/features/workspace/branch-preference";

test("saved journal branch is isolated by user and network and validated against access", () => {
  const entries = new Map<string, string>();
  const removed: string[] = [];
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      localStorage: {
        getItem: (key: string) => entries.get(key) ?? null,
        setItem: (key: string, value: string) => entries.set(key, value),
        removeItem: (key: string) => {
          removed.push(key);
          entries.delete(key);
        },
      },
    },
  });
  saveCalendarBranch("alice", "network-1", "branch-2");
  assert.equal(
    readCalendarBranch("alice", "network-1", ["branch-1", "branch-2"]),
    "branch-2",
  );
  assert.equal(
    readCalendarBranch("bob", "network-1", ["branch-1", "branch-2"]),
    "",
  );
  assert.equal(
    readCalendarBranch("alice", "network-2", ["branch-1", "branch-2"]),
    "",
  );
  assert.equal(readCalendarBranch("alice", "network-1", ["branch-1"]), "");
  assert.deepEqual(removed, [calendarBranchKey("alice", "network-1")]);
});

test("storage denial does not block the journal", () => {
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      get localStorage() {
        throw new Error("denied");
      },
    },
  });
  assert.equal(readCalendarBranch("alice", "network-1", ["branch-1"]), null);
  assert.doesNotThrow(() =>
    saveCalendarBranch("alice", "network-1", "branch-1"),
  );
});
