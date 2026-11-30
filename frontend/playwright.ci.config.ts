import { defineConfig } from "@playwright/test";

if (process.env.GITHUB_ACTIONS !== "true" || !process.env.RUNNER_TEMP)
  throw new Error("The CI suite requires an isolated GitHub Actions runner");

export default defineConfig({
  testDir: "./e2e",
  testMatch: ["role-ci.spec.ts", "command-ci.spec.ts", "finance-roles-ci.spec.ts", "master-ci.spec.ts", "network-ci.spec.ts"],
  workers: 1,
  retries: 0,
  timeout: 60_000,
  reporter: "list",
  outputDir: `${process.env.RUNNER_TEMP}/role-e2e-results`,
  use: {
    baseURL: "http://127.0.0.1:18084",
    trace: "off",
    screenshot: "off",
    video: "off",
  },
});
