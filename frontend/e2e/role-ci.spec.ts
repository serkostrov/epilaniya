import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";

const identity = JSON.parse(readFileSync("../.runtime/ci-role.json", "utf8"));
const fixture = JSON.parse(readFileSync("../.runtime/ci-fixture.json", "utf8"));

test("native login and branch-scoped reads", async ({ page }) => {
  const withoutSession = await page.request.get(`/api/domain/v1/records/branches/${fixture.branchA}?networkId=${fixture.networkId}`);
  expect(withoutSession.status()).toBe(401);

  await page.goto("/login");
  await page.locator('input[name="email"]').fill(identity.email);
  await page.locator('input[name="password"]').fill(identity.password);
  await page.locator('[data-test-id="button-login"]').click();
  await page.waitForURL("**/calendar");
  await expect(page.getByRole("navigation", { name: "Основная навигация" }).first()).toBeVisible();

  const result = await page.evaluate(async ({ networkId, branchA, branchB }) => {
    const request = async (branch: string) => {
      const response = await fetch(`/api/domain/v1/records/branches/${branch}?networkId=${networkId}`);
      return { status: response.status, body: await response.json() };
    };
    return { allowed: await request(branchA), denied: await request(branchB) };
  }, fixture);
  expect(result.allowed.status).toBe(200);
  expect(result.allowed.body.recordID).toBe(fixture.branchA);
  expect(result.denied.status, "CI role denial mutation sentinel").toBe(404);
});
