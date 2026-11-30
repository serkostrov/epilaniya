import assert from "node:assert/strict";
import test from "node:test";
import { referenceIds, restrictedReferenceOptions } from "./reference-options";

test("empty allowed IDs never query or reveal unrestricted records", async () => {
  let called = false;
  const result = await restrictedReferenceOptions(
    "employees",
    "1",
    [],
    "",
    {},
    async () => {
      called = true;
      throw new Error();
    },
  );
  assert.equal(called, false);
  assert.deepEqual(result.records, []);
});
test("more than 100 allowed IDs use server search for each chunk and stable 40-item output", async () => {
  const ids = Array.from({ length: 203 }, (_, index) =>
    String(index + 1),
  ).reverse();
  const paths: string[] = [];
  const result = await restrictedReferenceOptions(
    "employees",
    "1",
    ids,
    "Анна",
    { "filter.status": "active" },
    async (path) => {
      paths.push(path);
      const params = new URLSearchParams(path.split("?")[1]),
        chunk = params.get("ids")!.split(",");
      assert.ok(chunk.length <= 100);
      assert.equal(params.get("q"), "Анна");
      assert.equal(params.get("filter.status"), "active");
      return {
        records: chunk
          .slice(0, 40)
          .map((recordID) => ({ recordID, module: "employees", revision: 1 })),
        total: chunk.length,
        offset: 0,
        limit: 40,
      };
    },
  );
  assert.equal(paths.length, 3);
  assert.equal(result.total, 203);
  assert.deepEqual(
    result.records.map((row) => row.recordID),
    Array.from({ length: 40 }, (_, index) => String(index + 1)),
  );
});
test("a failed chunk or nonmember response cannot produce partial options", async () => {
  const ids = Array.from({ length: 101 }, (_, index) => String(index + 1));
  let calls = 0;
  await assert.rejects(
    restrictedReferenceOptions("employees", "1", ids, "", {}, async () => {
      if (calls++) throw new Error("offline");
      return {
        records: [{ recordID: "1", module: "employees", revision: 1 }],
        total: 1,
        offset: 0,
        limit: 40,
      };
    }),
    /offline/,
  );
  await assert.rejects(
    restrictedReferenceOptions("employees", "1", ["1"], "", {}, async () => ({
      records: [{ recordID: "2", module: "employees", revision: 1 }],
      total: 1,
      offset: 0,
      limit: 40,
    })),
    /Не удалось проверить/,
  );
});
test("IDs are deduplicated and numerically sorted without precision loss", () => {
  assert.deepEqual(referenceIds(["10", "2", "10", "9007199254740993"]), [
    "2",
    "10",
    "9007199254740993",
  ]);
  assert.throws(() => referenceIds(["bad"]));
});
