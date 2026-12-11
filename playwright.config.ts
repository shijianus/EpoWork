import { defineConfig } from "@playwright/test";

const installed = Boolean(process.env.EPOCANVAS_ACCEPTANCE_EXE);
const outputRoot = process.env.EPOCANVAS_ACCEPTANCE_OUTPUT || "test-results/desktop";

export default defineConfig({
  testDir: "./tests/e2e",
  testMatch: installed ? "**/packaged.spec.ts" : "**/*.spec.ts",
  testIgnore: installed
    ? []
    : [
        "**/packaged.spec.ts",
        ...(process.env.EPOCANVAS_RUN_OFFLINE_SOAK === "1" ? [] : ["**/stability.spec.ts"]),
      ],
  timeout: 90_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: Boolean(process.env.CI),
  outputDir: `${outputRoot}/artifacts`,
  reporter: [
    ["list"],
    ["html", { outputFolder: `${outputRoot}/html`, open: "never" }],
    ["json", { outputFile: `${outputRoot}/results.json` }],
    ["junit", { outputFile: `${outputRoot}/junit.xml` }],
  ],
  projects: [{ name: installed ? "installed-artifact-offline-core" : "source-offline" }],
  use: {
    actionTimeout: 15_000,
    navigationTimeout: 20_000,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
});
