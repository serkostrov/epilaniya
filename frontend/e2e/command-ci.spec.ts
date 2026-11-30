import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";

const users = JSON.parse(readFileSync("../.runtime/ci-command-users.json", "utf8"));
const fixture = JSON.parse(readFileSync("../.runtime/ci-fixture.json", "utf8"));
const writer = users.find((user: { kind: string }) => user.kind === "writer");
const reader = users.find((user: { kind: string }) => user.kind === "reader");

async function login(page: Page, user: { email: string; password: string }) {
  await page.goto("/login");
  await page.locator('input[name="email"]').fill(user.email);
  await page.locator('input[name="password"]').fill(user.password);
  await page.locator('[data-test-id="button-login"]').click();
  await page.waitForURL("**/calendar");
  await expect(page.getByRole("navigation", { name: "Основная навигация" }).first()).toBeVisible();
}

test("UI creates a client, rejects WF-29 and switches user", async ({ page }) => {
  await login(page, writer);
  await page.getByRole("link", { name: "Клиенты", exact: true }).first().click();
  await page.getByRole("button", { name: "Добавить клиента" }).click();
  const dialog = page.getByRole("dialog", { name: "Новый клиент" });
  await dialog.getByLabel("Фамилия", { exact: true }).fill("Синтетический");
  await dialog.getByLabel("Имя", { exact: true }).fill("Клиент");
  await dialog.getByLabel("Телефон", { exact: true }).fill("79990000001");
  const responsePromise = page.waitForResponse(response => response.url().includes("/api/domain/v1/actions/WF-01") && response.request().method() === "POST");
  await dialog.getByRole("button", { name: "Создать клиента" }).click();
  const response = await responsePromise;
  expect(response.status()).toBe(200);
  const outcome = await response.json();
  expect(outcome.ok).toBe(true);
  const clientId = String(outcome.result.client.recordID);
  expect(clientId).toMatch(/^\d+$/);
  const readback = await page.evaluate(async ({ clientId, networkId }) => {
    const result = await fetch(`/api/domain/v1/records/clients/${clientId}?networkId=${networkId}`);
    return { status: result.status, body: await result.json() };
  }, { clientId, networkId: fixture.networkId });
  expect(readback.status).toBe(200);
  expect(readback.body.recordID).toBe(clientId);
  expect(readback.body.last_name).toBe("Синтетический");

  const operationKey = randomUUID();
  const denied = await page.evaluate(async ({ networkId, actorId, operationKey }) => {
    const response = await fetch('/api/domain/v1/actions/WF-29', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ operationKey, expectedActorId: actorId, request: { networkId, mode: 'access_role_save', name: 'CI_DENIED_ROLE', description: '', permissions: { readableModules: [], editableModules: [], operations: [], allBranches: false, ownEmployeeOnly: false, allEmployees: false } } }),
    });
    return { status: response.status, body: await response.json() };
  }, { networkId: fixture.networkId, actorId: writer.userId, operationKey });
  expect(denied.status).toBe(403);
  expect(denied.body.error.code).toBe("ROLE_FORBIDDEN");
  writeFileSync("../.runtime/ci-denied-command.json", JSON.stringify({ operationKey }), { mode: 0o600 });

  await page.getByRole("button", { name: "Выйти из аккаунта" }).first().click();
  await login(page, reader);
  const switched = await page.evaluate(async ({ networkId, clientId }) => {
    const me = await fetch('/api/domain/v1/me');
    const client = await fetch(`/api/domain/v1/records/clients/${clientId}?networkId=${networkId}`);
    return { identity: await me.json(), clientStatus: client.status };
  }, { networkId: fixture.networkId, clientId });
  expect(switched.identity.userId).toBe(reader.userId);
  expect(switched.identity.userId).not.toBe(writer.userId);
  expect(switched.clientStatus).toBe(403);
  await expect(page.getByRole("link", { name: "Клиенты", exact: true })).toHaveCount(0);
});

test("reader cannot execute WF-01", async ({ page }) => {
  await login(page, reader);
  const status = await page.evaluate(async ({ networkId, actorId }) => {
    const response = await fetch('/api/domain/v1/actions/WF-01', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ operationKey: crypto.randomUUID(), expectedActorId: actorId, request: { networkId, fullName: 'CI negative control client' } }),
    });
    return response.status;
  }, { networkId: fixture.networkId, actorId: reader.userId });
  expect(status, "CI native grant mutation sentinel").toBe(403);
});
