import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveThreadBranch } from "./communication-branch";
import type { MessageConnection } from "./message-options";

const channel: MessageConnection = {
  recordID: "telegram-connection",
  name: "Telegram",
  channels: ["telegram"],
  operations: ["message.send"],
  configured: true,
};
const entry = (branchId: string, connections: MessageConnection[] = []) => ({
  branchId,
  connections,
});

test("выбирает единственный филиал подключения диалога", () => {
  assert.deepEqual(
    resolveThreadBranch(
      [entry("a"), entry("b", [channel]), entry("c")],
      channel.recordID,
      "telegram",
    ),
    { branchId: "b" },
  );
});

test("при нескольких доступных филиалах выбирает устойчивый технический контекст", () => {
  assert.deepEqual(
    resolveThreadBranch(
      [entry("b", [channel]), entry("a", [channel])],
      channel.recordID,
      "telegram",
    ),
    { branchId: "a" },
  );
});

test("отклоняет другой канал, отключённое подключение и отсутствие отправки", () => {
  for (const connection of [
    { ...channel, channels: ["whatsapp"] },
    { ...channel, configured: false },
    { ...channel, operations: ["call.start"] },
    { ...channel, recordID: "other" },
  ])
    assert.deepEqual(
      resolveThreadBranch(
        [entry("a", [connection])],
        channel.recordID,
        "telegram",
      ),
      { branchId: null },
    );
});
