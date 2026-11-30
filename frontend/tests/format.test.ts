import test from "node:test";
import assert from "node:assert/strict";
import { dateLabel, recordLabel } from "../src/lib/format";

test("calendar dates remain unchanged across branch time zones; instants convert", () => {
  assert.equal(
    dateLabel("2026-09-12", "America/Los_Angeles"),
    dateLabel("2026-09-12", "Europe/Moscow"),
  );
  assert.match(
    dateLabel("2026-09-12T00:30:00Z", "America/Los_Angeles", true),
    /11 сент/,
  );
  assert.match(
    dateLabel("2026-09-12T00:30:00Z", "Europe/Moscow", true),
    /12 сент/,
  );
});

test("record labels choose the first nonblank name or fallback", () => {
  assert.equal(
    recordLabel({ full_name: "", name: "Демо-клиент" }),
    "Демо-клиент",
  );
  assert.equal(
    recordLabel({ full_name: "  ", name: "", title: "Демо-заявка" }),
    "Демо-заявка",
  );
  assert.equal(
    recordLabel({ full_name: null, name: undefined, code: "DEMO" }),
    "DEMO",
  );
  assert.equal(
    recordLabel({ full_name: " ", name: "", title: "\t\n", recordID: "" }),
    "—",
  );
  assert.equal(recordLabel(undefined), "—");
});

test("record labels retain zero, precedence and nonblank whitespace", () => {
  assert.equal(recordLabel({ number: 0, recordID: "123" }), "0");
  assert.equal(recordLabel({ name: false, title: "Демо-заявка" }), "false");
  assert.equal(
    recordLabel({ name: "  Непустое имя  ", title: "Второе" }),
    "  Непустое имя  ",
  );
  const record: Record<string, unknown> = {
    full_name: "Имя",
    name: "Название",
    title: "Заявка",
    number: 42,
    code: "DEMO",
    recordID: "123",
  };
  for (const [field, expected] of Object.entries(record)) {
    assert.equal(recordLabel(record), String(expected), field);
    record[field] = "";
  }
  assert.equal(recordLabel(record), "—");
});
