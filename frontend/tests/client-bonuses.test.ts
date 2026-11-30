import assert from "node:assert/strict";
import test from "node:test";
import { Temporal } from "@js-temporal/polyfill";
import { persistIntent, prepareIntent } from "../src/features/commands/intent";
import {
  activeBonusBalance,
  bonusExportQuery,
  bonusIntentScope,
  confirmBonusAdjustment,
  confirmBonusIssuance,
  defaultBonusExportPeriod,
  loadClientBonuses,
  makeBonusAdjustment,
  makeBonusIssuance,
  readBonusIntent,
  type BonusCard,
  type BonusEntry,
} from "../src/features/pages/client-bonuses-model";
import { allowedRoute } from "../src/server/transport";

const context = { userId: "1", actorId: "1", networkId: "10", clientId: "11" };
const card: BonusCard = {
  id: "12",
  type: "source",
  name: "Карта клиента",
  status: "active",
  sourceSystem: "yclients",
  sourceCardId: "9001",
  balanceMinor: "10001",
};
const entry: BonusEntry = {
  id: "15",
  cardId: "12",
  branchId: "13",
  kind: "debit",
  amountMinor: "-10001",
  effectiveAt: "2026-11-13T12:00:00Z",
  reason: "Согласованное списание",
  actorId: "1",
  sourceSystem: "crm",
  sourceType: "manual_debit",
  sourceReference: null,
  operationId: "22",
};

test("keeps exact balance and refuses to debit an unverified card or overdraw it", () => {
  assert.equal(
    activeBonusBalance([
      card,
      { ...card, id: "19", balanceMinor: "900719925474099300" },
      { ...card, id: "20", status: "inactive", balanceMinor: "300" },
      {
        ...card,
        id: "21",
        status: "reconciliation_required",
        balanceMinor: null,
      },
    ]),
    "900719925474109301",
  );
  const make = (amount: string, selected = card) =>
    makeBonusAdjustment(
      context,
      selected,
      "13",
      "debit",
      amount,
      " Согласованное списание ",
    );
  assert.equal(make("100,01").amountMinor, "10001");
  assert.equal(make("100,01").reason, "Согласованное списание");
  for (const amount of ["100,02", "1.001", "1 2", "0", "1e2", "-1"]) {
    assert.throws(() => make(amount), amount);
  }
  assert.throws(() =>
    make("1", {
      ...card,
      status: "reconciliation_required",
      balanceMinor: null,
    }),
  );
});

test("exports a single card for an inclusive UTC period", () => {
  const today = Temporal.PlainDate.from("2024-03-15");
  const period = defaultBonusExportPeriod(today);
  assert.deepEqual(period, { from: "2024-02-01", through: "2024-02-29" });
  assert.deepEqual(
    Object.fromEntries(
      bonusExportQuery("10", "12", period.from, period.through)!,
    ),
    { networkId: "10", cardId: "12", from: "2024-02-01", to: "2024-03-01" },
  );
  assert.equal(
    bonusExportQuery("10", "12", "2024-12-31", "2024-12-31")?.get("to"),
    "2025-01-01",
  );
  assert.equal(bonusExportQuery("10", "", period.from, period.through), null);
  assert.equal(bonusExportQuery("10", "12", period.through, period.from), null);
  assert.equal(bonusExportQuery("10", "12", period.from, "2024-02-30"), null);
});

test("does not show another client's or another card's bonus history", async () => {
  const snapshot = {
    clientId: "11",
    networkId: "10",
    canExport: true,
    cards: [card],
    editableBranchIds: ["13"],
    issuableCardTypes: [{ id: "30", name: "Новая карта", branchIds: ["13"] }],
    history: { cardId: "12", entries: [entry], nextBeforeId: "15" },
  };
  const output = await loadClientBonuses(context, "12", "17", async (path) => {
    assert.equal(
      path,
      "/v1/clients/11/bonuses?networkId=10&cardId=12&beforeId=17",
    );
    return snapshot;
  });
  assert.deepEqual(output, snapshot);
  for (const response of [
    { ...snapshot, clientId: "20" },
    { ...snapshot, networkId: "20" },
    { ...snapshot, canExport: "true" },
    {
      ...snapshot,
      issuableCardTypes: [{ id: "30", name: "Новая карта", branchIds: ["0"] }],
    },
    {
      ...snapshot,
      history: { ...snapshot.history, entries: [{ ...entry, cardId: "20" }] },
    },
    { ...snapshot, history: { ...snapshot.history, nextBeforeId: "23" } },
  ])
    await assert.rejects(() =>
      loadClientBonuses(context, "12", "17", async () => response),
    );
});

test("a retry retains the original adjustment and only its exact receipt is accepted", () => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
  };
  const request = makeBonusAdjustment(
    context,
    card,
    "13",
    "debit",
    "100,01",
    entry.reason,
  );
  const scope = bonusIntentScope(context);
  const first = prepareIntent(scope, request, null, "operation-1");
  persistIntent(storage, first);
  const restored = readBonusIntent(storage, context);
  assert.deepEqual(restored, first);
  assert.equal(readBonusIntent(storage, { ...context, clientId: "18" }), null);
  assert.equal(readBonusIntent(storage, { ...context, actorId: "18" }), null);
  assert.equal(
    prepareIntent(scope, request, restored, "operation-2").key,
    first.key,
  );
  assert.throws(() =>
    prepareIntent(scope, { ...request, branchId: "18" }, restored),
  );
  assert.throws(() =>
    prepareIntent(scope, { ...request, cardId: "18" }, restored),
  );

  const result = (saved = entry, operationId = "22") => ({
    ok: true,
    workflow: "WF-01",
    operationId,
    result: { entry: saved, card: { ...card, balanceMinor: "0" } },
  });
  assert.deepEqual(confirmBonusAdjustment(result(), request, context), entry);
  for (const mismatch of [
    { ...entry, actorId: "18" },
    { ...entry, branchId: "18" },
    { ...entry, cardId: "18" },
    { ...entry, amountMinor: "10001" },
    { ...entry, reason: "Другая причина" },
    { ...entry, operationId: "18" },
  ])
    assert.throws(() =>
      confirmBonusAdjustment(result(mismatch), request, context),
    );
});

test("issuance uses an available type and only settles a matching issue receipt", () => {
  const type = { id: "30", name: "Новая карта", branchIds: ["13"] };
  const request = makeBonusIssuance(context, type, "13", " Выпуск по запросу ");
  assert.throws(() => makeBonusIssuance(context, type, "14", request.reason));
  assert.throws(() => makeBonusIssuance(context, type, "13", "  "));
  assert.deepEqual(request, {
    mode: "bonus_issue",
    networkId: "10",
    clientId: "11",
    branchId: "13",
    cardTypeId: "30",
    reason: "Выпуск по запросу",
  });
  const issuedCard = {
    ...card,
    name: type.name,
    sourceSystem: "crm",
    sourceCardId: null,
    sourceCardTypeId: type.id,
    balanceMinor: "0",
  };
  const issue = {
    clientId: request.clientId,
    branchId: request.branchId,
    cardTypeId: request.cardTypeId,
    actorId: context.actorId,
    operationId: "22",
    reason: request.reason,
  };
  const outcome = {
    ok: true,
    workflow: "WF-01",
    operationId: "22",
    result: { card: issuedCard, issue },
  };
  assert.deepEqual(confirmBonusIssuance(outcome, request, context), issuedCard);
  for (const mismatch of [
    { ...issue, clientId: "14" },
    { ...issue, branchId: "14" },
    { ...issue, cardTypeId: "14" },
    { ...issue, actorId: "14" },
    { ...issue, operationId: "14" },
    { ...issue, reason: "Другая причина" },
  ])
    assert.throws(() =>
      confirmBonusIssuance(
        { ...outcome, result: { card: issuedCard, issue: mismatch } },
        request,
        context,
      ),
    );
  assert.throws(() =>
    confirmBonusIssuance(
      {
        ...outcome,
        result: { card: { ...issuedCard, sourceCardTypeId: "14" }, issue },
      },
      request,
      context,
    ),
  );
});

test("the frontend proxy exposes only the exact bonus read path", () => {
  const path = ["v1", "clients", "11", "bonuses"];
  assert.equal(allowedRoute(path, "GET"), true);
  for (const method of ["POST", "PATCH", "PUT", "DELETE"])
    assert.equal(allowedRoute(path, method), false);
  assert.equal(allowedRoute([...path, "12"], "GET"), false);
  assert.equal(allowedRoute(["v1", "clients", "0", "bonuses"], "GET"), false);
});
