import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";

const users = JSON.parse(readFileSync("../.runtime/ci-master-users.json", "utf8"));
const fixture = JSON.parse(readFileSync("../.runtime/ci-fixture.json", "utf8"));
const master = JSON.parse(readFileSync("../.runtime/ci-master-fixture.json", "utf8"));
const first = users.find((user: { kind: string }) => user.kind === "a");
const second = users.find((user: { kind: string }) => user.kind === "b");

async function login(page: Page, user: { email: string; password: string }) {
  await page.goto("/login");
  await page.locator('input[name="email"]').fill(user.email);
  await page.locator('input[name="password"]').fill(user.password);
  await page.locator('[data-test-id="button-login"]').click();
  await page.waitForURL("**/calendar");
}
async function get(page: Page, path: string) {
  return page.evaluate(async path => {
    const response = await fetch(`/api/domain${path}`);
    return { status: response.status, body: await response.json() };
  }, path);
}

test("masters see only their own schedule and payroll", async ({ page }) => {
  await login(page, first);
  await page.goto(`/calendar?date=${master.today}`);
  await expect(page.getByRole('heading', { name: 'Моё расписание' })).toBeVisible();
  await expect(page.getByText('CI_CLIENT_OWN', { exact: true })).toBeVisible();
  await expect(page.getByText('CI_CLIENT_OTHER', { exact: true })).toHaveCount(0);
  const base = `networkId=${fixture.networkId}`;
  const payroll = await get(page, `/v1/my-payroll?${base}`);
  expect(payroll.status).toBe(200);
  expect(payroll.body.overview.rows).toHaveLength(1);
  expect(payroll.body.overview.rows[0].employeeId).toBe(master.employees[0]);
  expect(payroll.body.overview.rows[0].accruedMinor).toBe('123400');
  expect(JSON.stringify(payroll.body)).not.toContain('987600');
  const injected = await get(page, `/v1/my-payroll?${base}&employeeId=${master.employees[1]}`);
  expect(injected.status).toBe(422);
  const otherBranch = await get(page, `/v1/my-payroll?${base}&branchId=${fixture.branchB}`);
  expect(otherBranch.status).toBe(403);
  const deniedWrite = await page.evaluate(async ({ networkId, lineId }) => {
    const response = await fetch(`/api/domain/v1/records/payroll_lines/${lineId}?networkId=${networkId}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ values: { amount_minor: '1' }, expectedRevision: 1 }) });
    return { status: response.status, body: await response.json() };
  }, { networkId: fixture.networkId, lineId: master.lines[0] });
  expect(deniedWrite.status).toBe(403);
  expect(deniedWrite.body.error.code).toBe('COMMAND_REQUIRED');
  await page.getByRole('link', { name: 'Зарплата', exact: true }).first().click();
  await expect(page.getByRole('heading', { name: 'Зарплата', exact: true })).toBeVisible();
  await expect(page.getByText(/1\s*234,00\s*₽/).first()).toBeVisible();
  await expect(page.getByText(/9\s*876,00\s*₽/)).toHaveCount(0);

  await page.getByRole('button', { name: 'Выйти из аккаунта' }).first().click();
  await login(page, second);
  await page.goto(`/calendar?date=${master.today}`);
  await expect(page.getByRole('heading', { name: 'Моё расписание' })).toBeVisible();
  await expect(page.getByText('CI_CLIENT_OTHER', { exact: true })).toBeVisible();
  await expect(page.getByText('CI_CLIENT_OWN', { exact: true })).toHaveCount(0);
  const next = await get(page, `/v1/my-payroll?${base}`);
  expect(next.status).toBe(200);
  expect(next.body.overview.rows).toHaveLength(1);
  expect(next.body.overview.rows[0].employeeId).toBe(master.employees[1]);
  expect(next.body.overview.rows[0].accruedMinor).toBe('987600');
  expect(JSON.stringify(next.body)).not.toContain('123400');
});

test('master cannot read another employee payroll line directly', async ({ page }) => {
  await login(page, first);
  const result = await get(page, `/v1/records/payroll_lines/${master.lines[1]}?networkId=${fixture.networkId}`);
  expect(result.status, 'CI master payroll policy mutation sentinel').toBe(403);
});
