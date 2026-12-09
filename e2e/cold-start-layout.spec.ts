import { expect, test, type Locator, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let jsBundle = "";
let cssBundle = "";

const VIEWPORTS = [
  { name: "mobile-360", width: 360, height: 800 },
  { name: "tablet-768", width: 768, height: 1024 },
  { name: "laptop-1024", width: 1024, height: 768 },
  { name: "desktop-1280", width: 1280, height: 800 },
  { name: "wide-1440", width: 1440, height: 900 },
] as const;

type Rect = { x: number; y: number; width: number; height: number; right: number; bottom: number };

async function getRect(locator: Locator): Promise<Rect> {
  const box = await locator.boundingBox();
  if (!box) throw new Error("Expected visible bounding box");
  return {
    ...box,
    right: box.x + box.width,
    bottom: box.y + box.height,
  };
}

function rectsOverlap(a: Rect, b: Rect, tolerancePx = 1): boolean {
  const xOverlap = Math.min(a.right, b.right) - Math.max(a.x, b.x);
  const yOverlap = Math.min(a.bottom, b.bottom) - Math.max(a.y, b.y);
  return xOverlap > tolerancePx && yOverlap > tolerancePx;
}

test.beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), "cold-start-layout-"));
  try {
    execFileSync(
      "bun",
      [
        "build",
        "packages/web/src/__tests__/fixtures/cold-start-layout-browser.tsx",
        "--target=browser",
        "--external",
        "/agent-creation-hall.webp",
        "--external",
        "/visual/*",
        "--external",
        "*.webp",
        "--external",
        "*.jpg",
        "--external",
        "*.png",
        "--define",
        "process.env={}",
        "--outdir",
        dir,
      ],
      { stdio: "pipe" },
    );
    jsBundle = readFileSync(join(dir, "cold-start-layout-browser.js"), "utf8");
    const cssPath = join(dir, "cold-start-layout-browser.css");
    cssBundle = existsSync(cssPath) ? readFileSync(cssPath, "utf8") : "";
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function mountFixture(page: Page) {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => {
    pageErrors.push(error.message);
  });
  const hallImage = readFileSync("packages/web/public/agent-creation-hall.webp");
  const influenceLogo = readFileSync("packages/web/public/home/influence-logo.png");
  await page.route("http://localhost:3001/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/fixture.js") {
      await route.fulfill({ contentType: "text/javascript; charset=utf-8", body: jsBundle });
      return;
    }
    if (url.pathname === "/fixture.css") {
      await route.fulfill({ contentType: "text/css; charset=utf-8", body: cssBundle });
      return;
    }
    if (url.pathname === "/agent-creation-hall.webp") {
      await route.fulfill({ contentType: "image/webp", body: hallImage });
      return;
    }
    if (url.pathname === "/home/influence-logo.png") {
      await route.fulfill({ contentType: "image/png", body: influenceLogo });
      return;
    }
    if (url.pathname === "/trailer.mp4") {
      await route.fulfill({ status: 204, body: "" });
      return;
    }
    if (url.pathname === "/trailer.vtt") {
      await route.fulfill({ contentType: "text/vtt; charset=utf-8", body: "WEBVTT\n\n" });
      return;
    }
    if (url.pathname.startsWith("/api/")) {
      await route.fallback();
      return;
    }
    await route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <style>
      *, *::before, *::after { box-sizing: border-box; }
      html, body { margin: 0; padding: 0; background: #0c0c10; color: #f4efe6; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
      a { color: inherit; text-decoration: none; }
      button { font: inherit; background: none; border: 0; color: inherit; cursor: pointer; }
      h1, h2, h3, p, dl, dd { margin: 0; }
    </style>
    <link rel="stylesheet" href="/fixture.css" />
  </head>
  <body>
    <div id="root"></div>
    <script>window.process = { env: { NODE_ENV: "production" } };</script>
    <script type="module" src="/fixture.js"></script>
  </body>
</html>`,
    });
  });
  return pageErrors;
}

function seasonSnapshotBundle() {
  return {
    schemaVersion: 2,
    generatedAt: "2026-12-06T00:00:00.000Z",
    seasons: [
      {
        id: "s1",
        slug: "season-1",
        name: "Season 1",
        status: "active",
        ratedPool: "free",
        admissionStartsAt: null,
        admissionClosesAt: null,
        finalizedAt: null,
      },
    ],
    selectedSlug: "season-1",
    dashboard: {
      schemaVersion: 2,
      season: {
        id: "s1",
        slug: "season-1",
        name: "Season 1",
        status: "active",
        ratedPool: "free",
        admissionStartsAt: null,
        admissionClosesAt: null,
        finalizedAt: null,
      },
      enrollment: {
        agentsEntered: 1,
        seatsPerDraw: 12,
        nextDrawAt: "2026-12-12T00:00:00.000Z",
      },
      agentStandings: [],
      architectStandings: [],
      honors: null,
      championships: [],
    },
    games: [],
    championships: [],
    publicQueue: {
      acceptingSeasonId: "s1",
      count: 1,
      nextDrawAt: "2026-12-12T00:00:00.000Z",
      nextGameTime: "2026-12-12T01:00:00.000Z",
      todayGame: null,
    },
  };
}

for (const viewport of VIEWPORTS) {
  test(`/seasons cold-start stages never overlap or reflow (${viewport.name})`, async ({ page }) => {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.clock.install();
    const pageErrors = await mountFixture(page);

    await page.goto("http://localhost:3001/seasons?mode=seasons-loading&wakingMs=3000&extendedMs=10000");
    const loadingRoot = page.getByTestId("season-loading-state");
    const loadingStatus = page.getByTestId("season-loading-status");
    const loadingEnrollment = page.getByTestId("season-loading-enrollment");

    await expect(loadingRoot).toHaveAttribute("data-wait-stage", "initial");
    const initialStatusRect = await getRect(loadingStatus);
    const initialEnrollmentRect = await getRect(loadingEnrollment);
    const initialHeroRect = await getRect(loadingRoot.locator("section").first());

    expect(rectsOverlap(initialStatusRect, initialEnrollmentRect)).toBe(false);
    expect(initialEnrollmentRect.y).toBeGreaterThanOrEqual(initialStatusRect.bottom - 1);

    await page.clock.fastForward(3_100);
    await expect(loadingRoot).toHaveAttribute("data-wait-stage", "waking");
    const wakingStatusRect = await getRect(loadingStatus);
    const wakingEnrollmentRect = await getRect(loadingEnrollment);
    const wakingHeroRect = await getRect(loadingRoot.locator("section").first());

    expect(rectsOverlap(wakingStatusRect, wakingEnrollmentRect)).toBe(false);
    expect(Math.abs(wakingHeroRect.height - initialHeroRect.height)).toBeLessThanOrEqual(1);
    expect(Math.abs(wakingEnrollmentRect.y - initialEnrollmentRect.y)).toBeLessThanOrEqual(1);
    if (process.env.CAPTURE_COLD_START_SHOTS && (viewport.name === "wide-1440" || viewport.name === "mobile-360")) {
      await page.screenshot({ path: join(process.env.CAPTURE_COLD_START_SHOTS, `seasons-waking-${viewport.name}.png`) });
    }

    await page.clock.fastForward(7_000);
    await expect(loadingRoot).toHaveAttribute("data-wait-stage", "extended");
    const extendedStatusRect = await getRect(loadingStatus);
    const extendedEnrollmentRect = await getRect(loadingEnrollment);
    const extendedHeroRect = await getRect(loadingRoot.locator("section").first());

    expect(rectsOverlap(extendedStatusRect, extendedEnrollmentRect)).toBe(false);
    expect(Math.abs(extendedHeroRect.height - initialHeroRect.height)).toBeLessThanOrEqual(1);
    expect(Math.abs(extendedEnrollmentRect.y - initialEnrollmentRect.y)).toBeLessThanOrEqual(1);

    const loadingOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(loadingOverflow).toBeLessThanOrEqual(0);
    expect(pageErrors).toEqual([]);
  });

  test(`/seasons loading-to-hydrated hero keeps enrollment aligned and non-overlapping (${viewport.name})`, async ({ page }) => {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    const pageErrors = await mountFixture(page);

    let releaseSnapshot!: () => void;
    const snapshotGate = new Promise<void>((resolve) => {
      releaseSnapshot = resolve;
    });
    await page.route("**/api/public/snapshots/seasons/bundle*", async (route) => {
      await snapshotGate;
      await route.fulfill({ json: seasonSnapshotBundle() });
    });

    await page.goto("http://localhost:3001/seasons?mode=seasons-live");
    await expect(page.getByTestId("season-loading-state")).toBeVisible();
    const liveLoadingHeroRect = await getRect(
      page.getByTestId("season-loading-state").locator("section").first(),
    );
    const liveLoadingEnrollmentRect = await getRect(
      page.getByTestId("season-loading-enrollment"),
    );

    releaseSnapshot();

    const loadedHero = page.getByTestId("season-entry-hero");
    await expect(loadedHero).toBeVisible();
    const identityRect = await getRect(page.getByTestId("season-identity"));
    const enrollmentRect = await getRect(page.getByRole("region", { name: "Season enrollment" }));
    const loadedHeroRect = await getRect(loadedHero);

    expect(rectsOverlap(identityRect, enrollmentRect)).toBe(false);
    expect(enrollmentRect.y).toBeGreaterThanOrEqual(identityRect.bottom - 1);
    expect(Math.abs(loadedHeroRect.y - liveLoadingHeroRect.y)).toBeLessThanOrEqual(2);
    expect(Math.abs(loadedHeroRect.height - liveLoadingHeroRect.height)).toBeLessThanOrEqual(2);
    expect(Math.abs(enrollmentRect.y - liveLoadingEnrollmentRect.y)).toBeLessThanOrEqual(2);
    expect(Math.abs(enrollmentRect.height - liveLoadingEnrollmentRect.height)).toBeLessThanOrEqual(2);
    expect(pageErrors).toEqual([]);
    if (process.env.CAPTURE_COLD_START_SHOTS && (viewport.name === "wide-1440" || viewport.name === "mobile-360")) {
      await page.screenshot({ path: join(process.env.CAPTURE_COLD_START_SHOTS, `seasons-loaded-${viewport.name}.png`) });
    }

    const loadedOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(loadedOverflow).toBeLessThanOrEqual(0);
  });

  test(`shared HouseColdStartState and HouseWakeNotice stay vertically fixed across stages (${viewport.name})`, async ({ page }) => {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.clock.install();
    const pageErrors = await mountFixture(page);

    await page.goto(
      "http://localhost:3001/primitives?mode=cold-start-primitives&wakingMs=2500&extendedMs=10000",
    );
    const panel = page.getByTestId("house-cold-start-state");
    const bar = page.locator('[data-testid="house-loading-bar"], [data-testid="house-wake-notice"]').first();
    const inline = page.locator('[data-testid="house-inline-status"], [data-testid="house-wake-notice"]').last();

    await expect(panel).toHaveAttribute("data-wait-stage", "initial");
    const initialPanel = await getRect(panel);
    const initialBar = await getRect(bar);
    const initialInline = await getRect(inline);

    await page.clock.fastForward(2_600);
    await expect(panel).toHaveAttribute("data-wait-stage", "waking");
    const wakingPanel = await getRect(panel);
    const wakingBar = await getRect(bar);
    const wakingInline = await getRect(inline);

    expect(Math.abs(wakingPanel.height - initialPanel.height)).toBeLessThanOrEqual(1);
    expect(Math.abs(wakingBar.height - initialBar.height)).toBeLessThanOrEqual(1);
    expect(Math.abs(wakingInline.height - initialInline.height)).toBeLessThanOrEqual(1);
    expect(Math.abs(wakingInline.width - initialInline.width)).toBeLessThanOrEqual(1);

    await page.clock.fastForward(7_500);
    await expect(panel).toHaveAttribute("data-wait-stage", "extended");
    const extendedPanel = await getRect(panel);
    const extendedBar = await getRect(bar);
    const extendedInline = await getRect(inline);

    expect(Math.abs(extendedPanel.height - initialPanel.height)).toBeLessThanOrEqual(1);
    expect(Math.abs(extendedBar.height - initialBar.height)).toBeLessThanOrEqual(1);
    expect(Math.abs(extendedInline.height - initialInline.height)).toBeLessThanOrEqual(1);
    expect(Math.abs(extendedInline.width - initialInline.width)).toBeLessThanOrEqual(1);
    expect(pageErrors).toEqual([]);
  });

  test(`/games/[slug] entry cold-start stages never overlap or reflow (${viewport.name})`, async ({ page }) => {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.clock.install();
    const pageErrors = await mountFixture(page);

    await page.goto(
      "http://localhost:3001/games/bright-fox-river?mode=game-entry-loading&wakingMs=2500&extendedMs=10000",
    );
    const bar = page.getByTestId("game-entry-loading-bar");
    const stage = page.getByTestId("game-entry-loading-stage");
    const status = page.getByTestId("game-entry-loading-status");
    const header = page.getByTestId("game-entry-loading-header");
    const actions = page.getByTestId("game-entry-loading-actions");
    const wakeBar = status.locator('[data-testid="house-loading-bar"], [data-testid="house-wake-notice"]');

    await expect(wakeBar).toHaveAttribute("data-wait-stage", "initial");
    const initialBar = await getRect(bar);
    const initialStage = await getRect(stage);
    const initialStatus = await getRect(status);
    const initialHeader = await getRect(header);
    const initialActions = await getRect(actions);

    expect(rectsOverlap(initialBar, initialStage)).toBe(false);
    expect(rectsOverlap(initialStage, initialStatus)).toBe(false);
    expect(rectsOverlap(initialStatus, initialHeader)).toBe(false);
    expect(rectsOverlap(initialHeader, initialActions)).toBe(false);
    expect(initialHeader.y).toBeGreaterThanOrEqual(initialStage.bottom - 1);

    await page.clock.fastForward(2_600);
    await expect(wakeBar).toHaveAttribute("data-wait-stage", "waking");
    const wakingStage = await getRect(stage);
    const wakingStatus = await getRect(status);
    const wakingHeader = await getRect(header);
    const wakingActions = await getRect(actions);

    expect(Math.abs(wakingStage.y - initialStage.y)).toBeLessThanOrEqual(1);
    expect(Math.abs(wakingStatus.height - initialStatus.height)).toBeLessThanOrEqual(1);
    expect(Math.abs(wakingHeader.y - initialHeader.y)).toBeLessThanOrEqual(1);
    expect(Math.abs(wakingActions.y - initialActions.y)).toBeLessThanOrEqual(1);

    await page.clock.fastForward(7_500);
    await expect(wakeBar).toHaveAttribute("data-wait-stage", "extended");
    const extendedStage = await getRect(stage);
    const extendedStatus = await getRect(status);
    const extendedHeader = await getRect(header);
    const extendedActions = await getRect(actions);

    expect(Math.abs(extendedStage.y - initialStage.y)).toBeLessThanOrEqual(1);
    expect(Math.abs(extendedStatus.height - initialStatus.height)).toBeLessThanOrEqual(1);
    expect(Math.abs(extendedHeader.y - initialHeader.y)).toBeLessThanOrEqual(1);
    expect(Math.abs(extendedActions.y - initialActions.y)).toBeLessThanOrEqual(1);

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
    expect(pageErrors).toEqual([]);
  });

  test(`/games/[slug] loading-to-hydrated keeps back link and 16:9 media anchored in place (${viewport.name})`, async ({ page }) => {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    const pageErrors = await mountFixture(page);

    let releaseEntry!: () => void;
    const entryGate = new Promise<void>((resolve) => {
      releaseEntry = resolve;
    });
    await page.route("**/api/games/bright-fox-river/entry-fixture", async (route) => {
      await entryGate;
      await route.fulfill({ json: { ready: true } });
    });

    await page.goto("http://localhost:3001/games/bright-fox-river?mode=game-entry-live");
    await expect(page.getByTestId("game-entry-loading")).toBeVisible();
    const loadingBackRect = await getRect(page.getByRole("link", { name: "← All games" }));
    const loadingStageRect = await getRect(page.getByTestId("game-entry-loading-stage"));
    const loadingHeaderRect = await getRect(page.getByTestId("game-entry-loading-header"));

    releaseEntry();

    const loadedHeading = page.getByRole("heading", { name: "Bright Fox River", level: 1 });
    await expect(loadedHeading).toBeVisible();
    const loadedBackRect = await getRect(page.getByRole("link", { name: "← All games" }));
    const loadedVideoRect = await getRect(page.locator(".episode-landing-media video"));
    const loadedHeaderRect = await getRect(page.locator(".episode-watch-header"));
    const loadedActionsRect = await getRect(page.locator(".episode-landing-actions"));

    expect(Math.abs(loadedBackRect.x - loadingBackRect.x)).toBeLessThanOrEqual(2);
    expect(Math.abs(loadedBackRect.y - loadingBackRect.y)).toBeLessThanOrEqual(2);
    expect(Math.abs(loadedVideoRect.x - loadingStageRect.x)).toBeLessThanOrEqual(2);
    expect(Math.abs(loadedVideoRect.y - loadingStageRect.y)).toBeLessThanOrEqual(2);
    expect(Math.abs(loadedVideoRect.width - loadingStageRect.width)).toBeLessThanOrEqual(2);
    expect(Math.abs(loadedVideoRect.height - loadingStageRect.height)).toBeLessThanOrEqual(2);
    expect(loadedHeaderRect.y).toBeGreaterThanOrEqual(loadedVideoRect.bottom - 1);
    expect(rectsOverlap(loadedVideoRect, loadedHeaderRect)).toBe(false);
    expect(rectsOverlap(loadedHeaderRect, loadedActionsRect)).toBe(false);
    if (viewport.width >= 768) {
      expect(Math.abs(loadedHeaderRect.y - loadingHeaderRect.y)).toBeLessThanOrEqual(4);
    }

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
    expect(pageErrors).toEqual([]);
  });
}
