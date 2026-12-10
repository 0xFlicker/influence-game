import { afterAll, beforeAll, expect, test } from "bun:test";
import { chromium, type Browser, type Frame, type Page } from "@playwright/test";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { completedCurrentWerewolfFixture } from "@influence/engine/fixtures/werewolf-results";
import { schema } from "../db/index.js";
import { createIsolatedTestDb, destroyIsolatedTestDb, type TestDB } from "./test-db.js";
import { startTestServers, stopTestServers, type TestServerHandles } from "./test-server.js";
import { seedFormatAwareGameViewerFixtures } from "./format-aware-game-viewer-fixture.js";
import { cleanupE2eResources } from "./cleanup.js";
import { storeFields } from "../services/payload-storage.js";

let database: TestDB;
let servers: TestServerHandles;
let browser: Browser;

const screenshotDir = process.env.EMBED_E2E_SCREENSHOT_DIR || "/tmp/embed-replay-e2e";

beforeAll(async () => {
  mkdirSync(screenshotDir, { recursive: true });
  database = await createIsolatedTestDb();
  await seedFormatAwareGameViewerFixtures(database.db);

  // Publish House Cuts for the public completed Influence fixture (`dark-coral-horn`).
  await database.db.insert(schema.houseCutJobs).values(
    await storeFields(
      {
        gameId: "e2e-dark-coral-horn",
        audience: "public" as const,
        status: "ready" as const,
        publication: {
          version: "embed-fixture-inf",
          audience: "public" as const,
          cuts: [
            {
              id: "inf-cut-1",
              title: "The First Format Pick",
              context: "The room locks in Round 1 and sets the early stakes.",
              angle: "Early positioning sets the trajectory.",
              payoff: null,
              quotes: [],
              participants: [{ id: "p1", name: "Nova" }],
              sourceRefs: ["i:event:1"],
              replayHref: "/games/dark-coral-horn/replay/1",
            },
            {
              id: "inf-cut-2",
              title: "The Deciding Turn",
              context: "A pivotal vote resolves the opening round.",
              angle: "Lines harden across the table.",
              payoff: null,
              quotes: [],
              participants: [{ id: "p2", name: "Atlas" }],
              sourceRefs: ["i:event:5"],
              replayHref: "/games/dark-coral-horn/replay/5",
            },
          ],
        },
      },
      { publication: "json-gzip" },
    ),
  );

  // Public completed Werewolf game with published Mystery House Cuts.
  const publicWerewolfId = "public-embed-village";
  const publicEvents = await completedCurrentWerewolfFixture(publicWerewolfId);
  await database.db.insert(schema.games).values({
    id: publicWerewolfId,
    slug: publicWerewolfId,
    gameKind: "werewolf",
    status: "completed",
    startedAt: new Date().toISOString(),
    config: JSON.stringify({
      visibility: "public",
      preset: "one_wolf",
      rulesVersion: 9,
      providerManifest: [{ catalogId: "openai:gpt-6-luna" }],
    }),
  });
  await database.db
    .insert(schema.werewolfEvents)
    .values(publicEvents.map(event => ({ gameId: publicWerewolfId, sequence: event.sequence, event })));
  await database.db.insert(schema.houseCutJobs).values(
    await storeFields(
      {
        gameId: publicWerewolfId,
        audience: "mystery" as const,
        status: "ready" as const,
        publication: {
          version: "embed-fixture-ww",
          audience: "mystery" as const,
          cuts: [
            {
              id: "ww-cut-1",
              title: "First Suspicion at Dawn",
              context: "The village wakes up and starts pressing for answers.",
              angle: "Early reads separate signal from noise.",
              payoff: null,
              quotes: [],
              participants: [{ id: "w1", name: "Mara" }],
              sourceRefs: ["w:6"],
              replayHref: `/games/${publicWerewolfId}/replay?audience=mystery&cursor=6`,
            },
            {
              id: "ww-cut-2",
              title: "The Ballot Tightens",
              context: "Votes converge as the village narrows its suspects.",
              angle: "Majority pressure takes hold.",
              payoff: null,
              quotes: [],
              participants: [{ id: "w2", name: "Arden" }],
              sourceRefs: ["w:12"],
              replayHref: `/games/${publicWerewolfId}/replay?audience=mystery&cursor=12`,
            },
          ],
        },
      },
      { publication: "json-gzip" },
    ),
  );

  // Unlisted completed Werewolf game — ALLOWED by direct-slug embed routes (never listed in /embed/featured).
  const unlistedWerewolfId = "unlisted-embed-village";
  const unlistedEvents = await completedCurrentWerewolfFixture(unlistedWerewolfId);
  await database.db.insert(schema.games).values({
    id: unlistedWerewolfId,
    slug: unlistedWerewolfId,
    gameKind: "werewolf",
    status: "completed",
    startedAt: new Date().toISOString(),
    config: JSON.stringify({
      visibility: "unlisted",
      preset: "one_wolf",
      rulesVersion: 9,
      providerManifest: [{ catalogId: "openai:gpt-6-luna" }],
    }),
  });
  await database.db
    .insert(schema.werewolfEvents)
    .values(unlistedEvents.map(event => ({ gameId: unlistedWerewolfId, sequence: event.sequence, event })));

  // Hidden Werewolf game — MUST be rejected (404) by every embed route.
  await database.db.insert(schema.games).values({
    id: "hidden-embed-village",
    slug: "hidden-embed-village",
    gameKind: "werewolf",
    status: "completed",
    hiddenAt: new Date().toISOString(),
    startedAt: new Date().toISOString(),
    config: JSON.stringify({
      visibility: "public",
      preset: "one_wolf",
      rulesVersion: 9,
      providerManifest: [{ catalogId: "openai:gpt-6-luna" }],
    }),
  });

  // Waiting public Influence game — MUST render unavailable state, not replay.
  await database.db.insert(schema.games).values({
    id: "waiting-embed-game",
    slug: "waiting-embed-game",
    gameKind: "influence",
    status: "waiting",
    config: JSON.stringify({ visibility: "public" }),
  });

  servers = await startTestServers({
    databaseUrl: database.databaseUrl,
    logDirectory: "/tmp/embed-replay-browser-logs",
  });
  const macChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  browser = await chromium.launch({
    ...(existsSync(macChrome) ? { executablePath: macChrome } : {}),
  });
}, 240_000);

afterAll(async () => {
  await cleanupE2eResources([
    ["browser", async () => { if (browser) await browser.close(); }],
    ["servers", async () => { if (servers) await stopTestServers(servers); }],
    ["database", async () => { if (database) await destroyIsolatedTestDb(database.databaseUrl); }],
  ]);
}, 60_000);

async function mountHostIframe(page: Page, embedPath: string, width: number, height: number) {
  await page.setViewportSize({ width, height });
  await page.route("**/__embed-host", route =>
    route.fulfill({
      status: 200,
      contentType: "text/html",
      body: `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#111;}</style></head><body>
<script>
window.__embedMessages = [];
window.addEventListener("message", (event) => { window.__embedMessages.push({ origin: event.origin, data: event.data }); });
</script>
<iframe id="house-embed" title="The House Replay" width="${width}" height="${height}" style="display:block;width:${width}px;height:${height}px;border:0" sandbox="allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox" allow="fullscreen" src="${embedPath}"></iframe>
</body></html>`,
    }),
  );
  await page.goto(`${servers.webUrl}/__embed-host`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#house-embed");
  const frame = await (await page.$("#house-embed"))!.contentFrame();
  if (!frame) throw new Error("Missing embed iframe");
  return frame;
}

async function assertEmbedGeometry(frame: Frame, width: number) {
  const metrics = await frame.evaluate(`(() => {
    const expectedWidth = ${width};
    const docOverflow = document.documentElement.scrollWidth > expectedWidth + 1;
    const topBar = document.querySelector("[data-embed-topbar]");
    const transport = document.querySelector("[data-watch-transport]");
    const stage = document.querySelector("[data-embed-stage]");
    const topBarOverflow = topBar ? topBar.scrollWidth > topBar.getBoundingClientRect().width + 1 : false;
    const transportOverflow = transport ? transport.scrollWidth > transport.getBoundingClientRect().width + 1 : false;

    const smallButtons = [];
    const checkButtons = [
      ...(transport ? Array.from(transport.querySelectorAll("button")) : []),
      ...(topBar ? Array.from(topBar.querySelectorAll("button, a")) : []),
    ];
    for (const el of checkButtons) {
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      if (rect.width < 39.5 || rect.height < 39.5) {
        smallButtons.push({
          label: el.getAttribute("aria-label") || (el.textContent || "").trim() || el.tagName,
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        });
      }
    }

    // Verify zero scrollable containers inside the embed replay root (including when the Cuts overlay is open),
    // and verify the Cuts overlay is mounted outside data-embed-stage.
    const root = document.querySelector('[data-embed-root="replay"]');
    const cutsOverlay = document.querySelector("[data-embed-cuts-overlay]");
    const cutsInsideStage = Boolean(stage && cutsOverlay && stage.contains(cutsOverlay));
    const scrollableStageNodes = [];
    if (root) {
      for (const el of Array.from(root.querySelectorAll("*"))) {
        if (el.closest("[data-replay-controls]")) continue;
        const style = getComputedStyle(el);
        if (
          style.overflowY === "auto" ||
          style.overflowY === "scroll" ||
          style.overflowX === "auto" ||
          style.overflowX === "scroll"
        ) {
          scrollableStageNodes.push(el.tagName + "." + el.className);
        }
      }
    }

    // Verify theater-style movie playback only: no WatchShell, no CastRail/character list, no strategy inspector.
    const hasWatchShellChrome = Boolean(
      document.querySelector('[data-testid="match-watch-shell"]')
      || document.querySelector("[data-watch-mobile-cast]")
      || document.querySelector('[data-testid="match-watch-count-alive"]'),
    );

    return {
      docWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
      docOverflow,
      topBarOverflow,
      transportOverflow,
      smallButtons,
      cutsInsideStage,
      scrollableStageNodes,
      hasWatchShellChrome,
    };
  })()`) as {
    docWidth: number;
    clientWidth: number;
    docOverflow: boolean;
    topBarOverflow: boolean;
    transportOverflow: boolean;
    smallButtons: Array<{ label: string; width: number; height: number }>;
    cutsInsideStage: boolean;
    scrollableStageNodes: string[];
    hasWatchShellChrome: boolean;
  };

  expect(metrics.docOverflow).toBe(false);
  expect(metrics.topBarOverflow).toBe(false);
  expect(metrics.transportOverflow).toBe(false);
  expect(metrics.smallButtons).toEqual([]);
  expect(metrics.cutsInsideStage).toBe(false);
  expect(metrics.scrollableStageNodes).toEqual([]);
  expect(metrics.hasWatchShellChrome).toBe(false);
}

test("strict framing, robots, and access-control HTTP headers on embed vs normal routes", async () => {
  // Dedicated embed replay routes (Influence + Werewolf) and featured showcase
  for (const path of [
    "/embed/games/dark-coral-horn/replay",
    "/embed/games/public-embed-village/replay",
    "/embed/featured",
  ]) {
    const res = await fetch(`${servers.webUrl}${path}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-frame-options")).toBeNull();
    expect(res.headers.get("content-security-policy")).toBe(
      "frame-ancestors 'self' https://www.flick.ing https://flick.ing http://localhost:3000 http://127.0.0.1:3000",
    );
    expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(res.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
    const html = await res.text();
    expect(html).toContain('name="robots" content="noindex, nofollow"');
  }

  // Normal routes MUST remain blocked from framing
  for (const blockedPath of [
    "/",
    "/games/dark-coral-horn",
    "/games/dark-coral-horn/replay",
    "/admin",
  ]) {
    const res = await fetch(`${servers.webUrl}${blockedPath}`, { redirect: "manual" });
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
  }

  // Dedicated MCP embed routes serve broad frame-ancestors * for ephemeral sandbox hosts
  for (const mcpPath of [
    "/embed/mcp/games/dark-coral-horn/replay",
    "/embed/mcp/games/unlisted-embed-village/replay",
    "/embed/mcp/featured",
  ]) {
    const res = await fetch(`${servers.webUrl}${mcpPath}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-frame-options")).toBeNull();
    expect(res.headers.get("content-security-policy")).toBe("frame-ancestors *");
    expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(res.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
  }

  // Unlisted games are playable by direct slug on /embed/games/[slug]/replay too
  const unlistedRes = await fetch(`${servers.webUrl}/embed/games/unlisted-embed-village/replay`);
  expect(unlistedRes.status).toBe(200);

  // Hidden & unknown slugs MUST return 404 compact unavailable state inside embed (never leak!)
  for (const deniedPath of [
    "/embed/games/hidden-embed-village/replay",
    "/embed/mcp/games/hidden-embed-village/replay",
    "/embed/games/definitely-unknown-slug/replay",
    "/embed/mcp/games/definitely-unknown-slug/replay",
  ]) {
    const res = await fetch(`${servers.webUrl}${deniedPath}`);
    expect(res.status).toBe(404);
    expect(res.headers.get("x-frame-options")).toBeNull();
    expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    const html = await res.text();
    expect(html).toContain("Replay unavailable");
    expect(html).not.toContain("Sign in");
  }

  // Incomplete public game renders clean unavailable state without auth prompts
  const waitingRes = await fetch(`${servers.webUrl}/embed/games/waiting-embed-game/replay`);
  expect(waitingRes.status).toBe(200);
  const waitingHtml = await waitingRes.text();
  expect(waitingHtml).toContain("Replay not ready yet");
  expect(waitingHtml).not.toContain("Sign in");
}, 120_000);

for (const scenario of [
  {
    name: "Influence",
    slug: "dark-coral-horn",
    gameKind: "influence",
    cutId: "inf-cut-2",
    cutTitle: "The Deciding Turn",
    expectedCanonicalBase: "/games/dark-coral-horn/replay",
  },
  {
    name: "Werewolf",
    slug: "public-embed-village",
    gameKind: "werewolf",
    cutId: "ww-cut-2",
    cutTitle: "The Ballot Tightens",
    expectedCanonicalBase: "/games/public-embed-village/replay?audience=mystery",
  },
] as const) {
  test(`${scenario.name} embed renders cleanly at 375x640 and 860x560 with zero storage/auth, working scrub/cuts, and postMessage sync`, async () => {
    const page = await browser.newPage();
    const pageErrors: string[] = [];
    const requests: Array<{ url: string; method: string; auth?: string }> = [];

    page.on("pageerror", err => pageErrors.push(String(err)));
    page.on("request", req => {
      requests.push({
        url: req.url(),
        method: req.method(),
        auth: req.headers().authorization,
      });
    });

    // Enforce cookie-free / storage-free environment inside the iframe.
    await page.addInitScript({
      content: `
        Object.defineProperty(Storage.prototype, "getItem", { value: () => { throw Error("Storage disabled"); } });
        Object.defineProperty(Storage.prototype, "setItem", { value: () => { throw Error("Storage disabled"); } });
      `,
    });

    try {
      // 1) Compact portrait phone viewport (Pocket OS: 375x640, light theme)
      const phoneFrame = await mountHostIframe(
        page,
        `/embed/games/${scenario.slug}/replay?theme=light&view=compact`,
        375,
        640,
      );

      await phoneFrame.waitForSelector('input[aria-label="Replay position"]:not([disabled])', { timeout: 60_000 });
      await page.waitForFunction("window.__embedMessages.some(m => m.data && m.data.type === 'thehouse:embed:ready')", { timeout: 30_000 });

      const readyMsg = await page.evaluate(
        "window.__embedMessages.find(m => m.data && m.data.type === 'thehouse:embed:ready').data",
      ) as { type: string; slug: string; gameKind: string; title: string; canonicalUrl: string };
      expect(readyMsg.type).toBe("thehouse:embed:ready");
      expect(readyMsg.slug).toBe(scenario.slug);
      expect(readyMsg.gameKind).toBe(scenario.gameKind);
      expect(readyMsg.canonicalUrl).toContain(scenario.expectedCanonicalBase);

      // Audio MUST start muted (zero autoplay on load).
      const muteBtn = phoneFrame.locator('button[aria-label="Unmute audio"]');
      expect(await muteBtn.count()).toBe(1);
      expect(await muteBtn.getAttribute("aria-pressed")).toBe("true");

      // Zero mutating Share button in read-only embed.
      expect(await phoneFrame.locator('button[aria-label="Share this moment"]').count()).toBe(0);

      // Geometry, overflow, touch targets, and no scrollable stage at 375x640.
      await assertEmbedGeometry(phoneFrame, 375);

      await page.screenshot({ path: join(screenshotDir, `${scenario.gameKind}-375x640-light.png`) });

      // Live postMessage config sync (switch light -> dark, muted -> true)
      await page.evaluate(`(() => {
        const iframe = document.getElementById("house-embed");
        iframe.contentWindow.postMessage(
          { type: "thehouse:embed:config", theme: "dark", muted: true },
          window.location.origin,
        );
      })()`);
      await phoneFrame.waitForFunction(
        'document.querySelector("[data-embed-root]")?.getAttribute("data-embed-theme") === "dark"',
      );

      // Open House Cuts switcher, assert geometry + zero scroll containers while open, capture screenshot, then jump to Cut 2
      await phoneFrame.click('button[aria-label^="House Cuts"]');
      await phoneFrame.waitForSelector('div[role="dialog"][aria-label="House Cuts moments"]');
      await assertEmbedGeometry(phoneFrame, 375);
      await page.screenshot({ path: join(screenshotDir, `${scenario.gameKind}-375x640-dark-cuts.png`) });
      await phoneFrame.click(`button[data-embed-cut-id="${scenario.cutId}"]`);
      await phoneFrame.waitForFunction('!document.querySelector(\'div[role="dialog"][aria-label="House Cuts moments"]\')');

      // Pause & step controls work cleanly
      const pauseBtn = phoneFrame.locator('button[aria-label="Pause replay"]');
      if (await pauseBtn.count()) {
        await pauseBtn.click();
        await phoneFrame.waitForSelector('button[aria-label="Play replay"]');
      }
      const nextBtn = phoneFrame.locator('button[aria-label="Next scene"]');
      if (await nextBtn.isEnabled()) {
        await nextBtn.click();
      }
      // Scrub to 0 and verify scrubber responds
      const scrubber = phoneFrame.locator('input[aria-label="Replay position"]');
      await scrubber.press("Home");
      await phoneFrame.waitForFunction('document.querySelector(\'input[aria-label="Replay position"]\')?.value === "0"');

      // 2) Desktop portfolio card viewport (860x560, dark theme, deep-linked directly to cut)
      const desktopFrame = await mountHostIframe(
        page,
        `/embed/games/${scenario.slug}/replay?cut=${scenario.cutId}&theme=dark`,
        860,
        560,
      );
      await desktopFrame.waitForSelector('input[aria-label="Replay position"]:not([disabled])', { timeout: 60_000 });
      await assertEmbedGeometry(desktopFrame, 860);
      await page.screenshot({ path: join(screenshotDir, `${scenario.gameKind}-860x560-dark.png`) });

      // Strictly zero auth, analytics, or mutating API calls
      expect(requests.filter(r => r.url.includes("/api/") && r.auth !== undefined)).toEqual([]);
      expect(requests.filter(r => r.url.includes("/api/") && r.method !== "GET" && r.method !== "HEAD")).toEqual([]);
      expect(requests.filter(r => /clerk|privy|\/api\/auth|posthog|farcaster/.test(r.url))).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await page.close();
    }
  }, 150_000);
}

test("/embed/featured showcase lists public Influence + Werewolf matches and launches replays inline", async () => {
  const page = await browser.newPage();
  const pageErrors: string[] = [];
  page.on("pageerror", err => pageErrors.push(String(err)));

  try {
    const frame = await mountHostIframe(
      page,
      "/embed/featured?slugs=dark-coral-horn,public-embed-village,unlisted-embed-village&theme=light&view=compact",
      375,
      640,
    );
    await frame.waitForSelector('[data-embed-root="featured"]', { timeout: 30_000 });
    const bodyText = await frame.evaluate("document.body.innerText") as string;
    expect(bodyText).toContain("The First Format Pick");
    expect(bodyText).toContain("First Suspicion at Dawn");
    expect(bodyText).not.toContain("unlisted-embed-village");

    // Zero horizontal overflow at 375x640
    const overflow = await frame.evaluate("document.documentElement.scrollWidth > 376") as boolean;
    expect(overflow).toBe(false);
    await page.screenshot({ path: join(screenshotDir, "featured-375x640-light.png") });

    // Launch a House Cut inline inside the same iframe
    await frame.click('button:has-text("The First Format Pick")');
    await frame.waitForSelector('[data-embed-root="replay"]', { timeout: 30_000 });
    await frame.waitForSelector('input[aria-label="Replay position"]:not([disabled])', { timeout: 60_000 });
    expect(pageErrors).toEqual([]);
  } finally {
    await page.close();
  }
}, 120_000);

test("Werewolf embed shows loading copy instead of End of available conversation while watch assets load", async () => {
  const page = await browser.newPage();
  const pageErrors: string[] = [];
  page.on("pageerror", err => pageErrors.push(String(err)));

  let releaseWatch!: () => void;
  const watchGate = new Promise<void>(resolve => {
    releaseWatch = resolve;
  });
  let watchIntercepted = false;

  await page.route("**/api/werewolf/public-embed-village/watch*", async route => {
    watchIntercepted = true;
    await watchGate;
    await route.continue();
  });

  try {
    const frame = await mountHostIframe(
      page,
      "/embed/games/public-embed-village/replay?cut=ww-cut-2&theme=dark",
      860,
      560,
    );

    await frame.waitForSelector("[data-werewolf-stage]", { timeout: 30_000 });
    await frame.waitForFunction('document.body.innerText.includes("Preparing the village…")', undefined, {
      timeout: 15_000,
    });
    const loadingText = await frame.evaluate("document.body.innerText") as string;
    expect(watchIntercepted).toBe(true);
    expect(loadingText).toContain("Preparing the village…");
    expect(loadingText).not.toContain("End of available conversation");
    expect(await frame.locator('p[role="status"]:has-text("Preparing…")').count()).toBe(0);
    await assertEmbedGeometry(frame, 860);

    releaseWatch();
    await frame.waitForSelector('input[aria-label="Replay position"]:not([disabled])', { timeout: 60_000 });
    await page.waitForFunction("window.__embedMessages.some(m => m.data && m.data.type === 'thehouse:embed:ready')", {
      timeout: 30_000,
    });
    const loadedText = await frame.evaluate("document.body.innerText") as string;
    expect(loadedText).not.toContain("End of available conversation");
    expect(pageErrors).toEqual([]);
  } finally {
    releaseWatch();
    await page.close();
  }
}, 120_000);
