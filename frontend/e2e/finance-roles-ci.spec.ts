import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";

const users = JSON.parse(readFileSync("../.runtime/ci-finance-users.json", "utf8"));
const fixture = JSON.parse(readFileSync("../.runtime/ci-fixture.json", "utf8"));
const finance = JSON.parse(readFileSync("../.runtime/ci-finance.json", "utf8"));
const manager = users.find((user: { kind: string }) => user.kind === "manager");
const owner = users.find((user: { kind: string }) => user.kind === "owner");

async function login(page: Page, user: { email: string; password: string }) {
  await page.goto("/login");
  await page.locator('input[name="email"]').fill(user.email);
  await page.locator('input[name="password"]').fill(user.password);
  await page.locator('[data-test-id="button-login"]').click();
  await page.waitForURL("**/calendar");
  await expect(page.getByRole("navigation", { name: "Основная навигация" }).first()).toBeVisible();
}

async function get(page: Page, path: string) {
  return page.evaluate(async path => {
    const response = await fetch(`/api/domain${path}`);
    return { status: response.status, body: await response.json() };
  }, path);
}

test("manager writes a channel, owner reads both branch balances and cannot write", async ({ page }) => {
  await login(page, manager);
  await page.goto('/channels');
  await page.getByRole('button', { name: 'Добавить', exact: true }).click();
  const editor = page.getByRole('dialog', { name: 'Добавить запись' });
  await editor.getByLabel(/^Код/).fill('CI_CHANNEL');
  await editor.getByLabel(/^Название/).fill('CI synthetic channel');
  const savedResponse = page.waitForResponse(response => response.url().includes('/api/domain/v1/records/channels') && response.request().method() === 'POST');
  await editor.getByRole('button', { name: 'Сохранить' }).click();
  const saved = await savedResponse;
  expect(saved.status()).toBe(201);
  const channel = await saved.json();
  const channelRead = await get(page, `/v1/records/channels/${channel.recordID}?networkId=${fixture.networkId}`);
  expect(channelRead.status).toBe(200);
  expect(channelRead.body.code).toBe('CI_CHANNEL');
  const allowed = await get(page, `/v1/records/cash_accounts/${finance.accounts[0]}?networkId=${fixture.networkId}`);
  expect(allowed.status).toBe(200);
  expect(allowed.body).not.toHaveProperty('opening_balance_minor');
  const other = await get(page, `/v1/records/cash_accounts/${finance.accounts[1]}?networkId=${fixture.networkId}`);
  expect(other.status).toBe(404);
  await page.goto('/finance');
  await expect(page.getByRole('heading', { name: 'Финансы', exact: true })).toBeVisible();
  await expect(page.getByText('Общий остаток', { exact: true })).toHaveCount(0);

  await page.getByRole('button', { name: 'Выйти из аккаунта' }).first().click();
  await login(page, owner);
  await page.goto('/finance');
  await expect(page.getByText('Общий остаток', { exact: true })).toBeVisible();
  await expect(page.getByText('Общий остаток', { exact: true }).locator('..').locator('dd')).toHaveText(/579,00\s*₽/);
  const cash = await get(page, `/v1/finance/cash?networkId=${fixture.networkId}`);
  expect(cash.status).toBe(200);
  expect(cash.body.total_minor).toBe('57900');
  expect(cash.body.accounts.map((account: { accountId: string }) => account.accountId).sort()).toEqual([...finance.accounts].sort());
  const denied = await page.evaluate(async networkId => {
    const response = await fetch(`/api/domain/v1/records/channels?networkId=${networkId}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ values: { code: 'CI_DENIED_WRITE', name: 'CI denied', is_direct: false, is_unknown: false, active: true } }) });
    return { status: response.status, body: await response.json() };
  }, fixture.networkId);
  expect(denied.status).toBe(403);
  expect(denied.body.error.code).toBe('ROLE_FORBIDDEN');
  await page.goto('/channels');
  await expect(page.getByRole('button', { name: 'Добавить', exact: true })).toHaveCount(0);
});

test('manager cannot read owner finance summary', async ({ page }) => {
  await login(page, manager);
  const result = await get(page, `/v1/finance/cash?networkId=${fixture.networkId}`);
  expect(result.status, 'CI owner membership mutation sentinel').toBe(403);
  expect(result.body.error.code).toBe('FINANCE_OVERVIEW_FORBIDDEN');
  const schema = await get(page, `/v1/schema?networkId=${fixture.networkId}`);
  expect(schema.status).toBe(200);
  expect(schema.body.permissions.actions).not.toContain('WF-33');
});
