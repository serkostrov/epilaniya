import assert from "node:assert/strict";
import test from "node:test";
import { validLeadNoteRequest } from "./lead-note-composer";

const context = { networkId: "10", leadId: "42" };

test("accepts an internal note request for the fixed lead", () => {
  assert.equal(
    validLeadNoteRequest(
      { networkId: "10", mode: "add_note", leadId: "42", text: "Позвонить" },
      context,
    ),
    true,
  );
});

test("rejects a note request with a foreign lead or extra field", () => {
  assert.equal(
    validLeadNoteRequest(
      {
        networkId: "10",
        mode: "add_note",
        leadId: "43",
        text: "Позвонить",
      },
      context,
    ),
    false,
  );
  assert.equal(
    validLeadNoteRequest(
      {
        networkId: "10",
        mode: "add_note",
        leadId: "42",
        text: "Позвонить",
        operationKey: "foreign",
      },
      context,
    ),
    false,
  );
});
