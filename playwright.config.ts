import { defineConfig, devices, type BrowserContextOptions } from "@playwright/test";
import { existsSync } from "node:fs";

const localIdentityRun =
  process.env.PLAYWRIGHT_LOCAL_IDENTITY === "1"
  || process.env.PLAYWRIGHT_BASE_URL === undefined;
const layeredAuthRun = process.env.PLAYWRIGHT_LAYERED_AUTH;
const localFormatViewerRun = process.env.PLAYWRIGHT_FORMAT_VIEWER === "1";
const localSerialRun =
  localIdentityRun || localFormatViewerRun || layeredAuthRun === "deterministic";
const macChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const chromiumUse = {
  browserName: "chromium" as const,
  ...(existsSync(macChrome)
    ? { launchOptions: { executablePath: macChrome } }
    : {}),
};

export function buildStagingGateStorageState(
  baseURL: string,
  rawToken: string | undefined,
): Exclude<BrowserContextOptions["storageState"], string | undefined> | undefined {
  const token = rawToken?.trim();
  if (!token) return undefined;
  const parsed = new URL(baseURL);
  return {
    cookies: [
      {
        name: "house_staging_gate",
        value: token,
        domain: parsed.hostname,
        path: "/",
        expires: Math.floor(Date.now() / 1000) + 3600,
        httpOnly: true,
        secure: baseURL.startsWith("https:"),
        sameSite: "Lax",
      },
    ],
    origins: [],
  };
}

const resolvedBaseURL = process.env.PLAYWRIGHT_BASE_URL ?? "https://staging.thehouse.game";
const stagingGateStorageState = buildStagingGateStorageState(
  resolvedBaseURL,
  process.env.HOUSE_STAGING_GATE_TOKEN,
);

export default defineConfig({
  testDir: "./e2e",
  timeout: layeredAuthRun || localFormatViewerRun ? 90_000 : 30_000,
  // Cold local hydration plus the complete phase entrance can exceed five seconds.
  expect: { timeout: localFormatViewerRun ? 15_000 : 5_000 },
  fullyParallel: !localSerialRun,
  workers: localSerialRun ? 1 : undefined,
  retries: localSerialRun ? 0 : 1,
  use: {
    baseURL: resolvedBaseURL,
    ...(stagingGateStorageState ? { storageState: stagingGateStorageState } : {}),
    trace: process.env.CI ? "off" : "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: layeredAuthRun
    ? [
        {
          name: layeredAuthRun === "real-clerk"
            ? "layered-auth-real-clerk"
            : "layered-auth-deterministic",
          testMatch: /layered-authentication\.spec\.ts/,
          use: chromiumUse,
        },
      ]
    : [{ name: "chromium", use: chromiumUse },
      ...(localFormatViewerRun ? [
        {name:"webkit", use:{...devices["Desktop Safari"]}},
        {name:"webkit-mobile", use:{...devices["iPhone 13"]}},
      ] : [])],
});
