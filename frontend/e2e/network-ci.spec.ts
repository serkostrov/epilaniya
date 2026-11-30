import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
const user = JSON.parse(readFileSync("../.runtime/ci-network-user.json", "utf8"));
const fixture = JSON.parse(readFileSync("../.runtime/ci-fixture.json", "utf8"));
const network = JSON.parse(readFileSync("../.runtime/ci-network-fixture.json", "utf8"));
async function login(page: Page) {
  await page.goto('/login');
  await page.locator('input[name="email"]').fill(user.email);
  await page.locator('input[name="password"]').fill(user.password);
  await page.locator('[data-test-id="button-login"]').click();
  await page.waitForURL('**/calendar');
}
async function get(page: Page, path: string) {
  return page.evaluate(async path => {
    const response = await fetch(`/api/domain${path}`);
    return { status: response.status, body: await response.json() };
  }, path);
}

test('network and branch scope on the normal workspace', async ({ page }) => {
  await login(page);
  await expect(page.getByRole('navigation', { name: 'Основная навигация' }).first()).toBeVisible();
  const me = await get(page, '/v1/me');
  expect(me.status).toBe(200);
  expect(me.body.networks).toEqual([fixture.networkId]);
  const own = await get(page, `/v1/records/work_intervals/${network.own}?networkId=${fixture.networkId}`);
  expect(own.status).toBe(200);
  expect(own.body.recordID).toBe(network.own);
  const branch = await get(page, `/v1/records/work_intervals/${network.otherBranch}?networkId=${fixture.networkId}`);
  expect(branch.status).toBe(404);
  const maskedNetwork = await get(page, `/v1/records/work_intervals/${network.otherNetwork}?networkId=${fixture.networkId}`);
  expect(maskedNetwork.status).toBe(404);
  const list = await get(page, `/v1/records/work_intervals?networkId=${fixture.networkId}&limit=100`);
  expect(list.status).toBe(200);
  const ids = list.body.records.map((record: { recordID: string }) => record.recordID);
  expect(ids).toContain(network.own);
  expect(ids).not.toContain(network.otherBranch);
  expect(ids).not.toContain(network.otherNetwork);
});

test('user cannot access another network', async ({ page }) => {
  await login(page);
  const result = await get(page, `/v1/records/work_intervals/${network.otherNetwork}?networkId=${network.networkId}`);
  expect(result.status, 'CI domain network mutation sentinel').toBe(403);
  expect(result.body.error.code).toBe('NETWORK_FORBIDDEN');
});
