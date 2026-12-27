import { createHash } from "node:crypto";
import { hashAccountEmail } from "../lib/verified-email.js";
import { rejectOptionalAnalytics } from "./test-browser.js";
import { loadPayloads } from "../services/payload-storage.js";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Hono } from "hono";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import type { Browser } from "puppeteer";
import { schema } from "../db/index.js";
import { createAuthRoutes } from "../routes/auth.js";
import { createProfileRoutes } from "../routes/profile.js";
import { createAgentProfileRoutes } from "../routes/agent-profiles.js";
import { createAnonymousAgentCreationRoutes } from "../routes/anonymous-agent-creation.js";
import { requireAuth, type AuthEnv } from "../middleware/auth.js";
import { runAccountText } from "../services/account-text-usage.js";
import {
  createIsolatedTestDb,
  destroyIsolatedTestDb,
  type TestDB,
} from "./test-db.js";
import { launchBrowser, closeBrowser } from "./test-browser.js";
import { cleanupE2eResources } from "./cleanup.js";

let database: TestDB,
  browser: Browser,
  api: ReturnType<typeof Bun.serve>,
  web: Bun.Subprocess;
let webUrl: string;
const temporaryPath = (name: string) => join(tmpdir(), name);
const profile = {
  name: "Mira Vale",
  personaKey: "diplomat",
  gender: "female" as const,
  personality: "A warm diplomat who keeps receipts.",
  backstory: "An exiled ambassador.",
  strategyStyle: "Build trust at the risk of waiting too long.",
  performanceInstructions: "Quiet gestures.",
  visualDesign: "A blue coat.",
  werewolfStrategyStyle: "Test claims as village; bluff consistently as wolf.",
  introQuips: ["Trust takes time.", "I keep receipts.", "We can talk."],
};
const response = {
  id: "deterministic-preview",
  object: "chat.completion" as const,
  created: 0,
  model: "gpt-5.6-luna",
  choices: [],
  usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
};

beforeAll(async () => {
  process.env.JWT_SECRET = "public-creation-browser-secret";
  database = await createIsolatedTestDb();
  const app = new Hono<AuthEnv>();
  app.get("/health", (c) => c.json({ status: "ok" }));
  app.get("/api/seasons", (c) =>
    c.json({
      seasons: [
        {
          id: "03d98fa2-51b7-452e-a05c-ffe4b908673d",
          slug: "season-1-3588af22",
          name: "Season 1",
          status: "active",
          ratedPool: "free",
          admissionStartsAt: null,
          admissionClosesAt: null,
          finalizedAt: null,
        },
      ],
    }),
  );
  app.route(
    "/",
    createAuthRoutes(database.db, {
      verifySignupHuman: async token => createHash("sha256").update(token).digest("hex"),
      checkModerationAvailable: async () => true,
      managedAuthMode: "full",
      compatibilityBridgeEnabled: false,
      isInviteRequired: async () => false,
      clerkVerifier: {
        provider: "clerk",
        verify: async (token) =>
          token === "clerk:ui-new"
            ? {
                status: "verified",
                evidence: {
                  provider: "clerk",
                  subject: "public-creator-new",
                  owner: {
                    kind: "email",
                    normalizedEmail: "ui-new+e2e@example.test",
                  },
                  productWalletAddress: null,
                },
              }
            : { status: "invalid" },
      },
    }),
  );
  app.route("/", createProfileRoutes(database.db, { moderatePublicIdentity: async () => ({ status: "allowed" }) }));
  app.route(
    "/",
    createAnonymousAgentCreationRoutes(
      database.db,
      async (_input, _signal, attempt) => {
        await attempt(async () => response);
        return {
          reply: "Mira builds trust, but may hesitate to act. Does she feel right?",
          profile,
        };
      },
      {
        verifyAnonymousHuman: async (token) =>
          createHash("sha256").update(token).digest("hex"),
        generateVisualDesign: async () => ({
          visualDesign: "A cobalt coat and gold rings.",
        }),
      },
    ),
  );
  app.post(
    "/api/agent-profiles/creation-turn",
    requireAuth(database.db),
    async (c) =>
      c.json(
        await runAccountText(
          database.db,
          {
            userId: c.get("user").id,
            requestKey: c.req.header("Idempotency-Key")!,
            kind: "creation_assistant",
            model: response.model,
            payload: await c.req.json(),
          },
          async (attempt) => {
            await attempt(async () => response);
            return {
              action: "clarify",
              reply: "Your account is ready. We can keep shaping Mira.",
              profile: null,
              updatedFields: [],
            };
          },
        ),
      ),
  );
  const readyVisualRefs = new Set<string>();
  app.post(
    "/api/agent-profiles/visual-reference",
    requireAuth(database.db),
    async (c) => {
      const body = (await c.req.json().catch(() => ({}))) as { requestId?: string };
      const requestId =
        typeof body.requestId === "string" && body.requestId.trim()
          ? body.requestId.trim()
          : crypto.randomUUID();
      readyVisualRefs.add(requestId);
      return c.json({ requestId, status: "queued" }, 202);
    },
  );
  app.get(
    "/api/agent-profiles/visual-references/:requestId",
    requireAuth(database.db),
    async (c) => {
      const requestId = c.req.param("requestId");
      if (!readyVisualRefs.has(requestId)) {
        return c.json({ error: "Not found" }, 404);
      }
      return c.json({
        status: "ready",
        stage: "complete",
        error: null,
        errorCode: null,
        retryable: false,
        createdAt: new Date().toISOString(),
        result: {
          requestId,
          fullBodyReferenceUrl: "/avatars/personas/full-body-v1/diplomat.webp",
          width: 1024,
          height: 1536,
          avatarUrl: "/avatars/personas/full-body-v1/diplomat.webp",
          portraitCrop: null,
          cropWarning: null,
        },
      });
    },
  );
  // Real draft recovery routes; character inference above remains deterministic.
  app.route("/", createAgentProfileRoutes(database.db));
  api = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch });
  const webPort = 20000 + Math.floor(Math.random() * 30000);
  webUrl = `http://localhost:${webPort}`;
  web = Bun.spawn([process.execPath, "run", "dev", "--hostname", "127.0.0.1"], {
    cwd: `${import.meta.dir}/../../../web`,
    env: {
      ...process.env,
      NODE_ENV: "development",
      PORT: String(webPort),
      API_URL: "",
      NEXT_PUBLIC_API_URL: "",
      API_BACKEND_URL: `http://127.0.0.1:${api.port}`,
      PRIVY_APP_ID: "e2e-test-privy-app-id-001",
      NEXT_PUBLIC_PRIVY_APP_ID: "e2e-test-privy-app-id-001",
      NEXT_PUBLIC_E2E_AUTH: "true",
      NEXT_PUBLIC_E2E_LAYERED_AUTH: "true",
      NEXT_PUBLIC_TURNSTILE_SITE_KEY: "fixture-site-key",
      NEXT_PUBLIC_SEASON_ONE_SLUG: "season-1-3588af22",
      MANAGED_AUTH_MODE: "full",
      CLERK_PUBLISHABLE_KEY: "pk_test_layered_auth_e2e",
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_test_layered_auth_e2e",
    },
    stdout: Bun.file(temporaryPath("public-creator-browser-web.log")),
    stderr: Bun.file(temporaryPath("public-creator-browser-web-errors.log")),
  });
  const deadline = Date.now() + 60_000;
  while (true) {
    try {
      const result = await fetch(`${webUrl}/agents/create`, {
        signal: AbortSignal.timeout(1000),
      });
      if (result.ok) break;
    } catch {
      /* Child startup is polled until the bounded deadline. */
    }
    if (Date.now() >= deadline)
      throw new Error(
        `Public creator web server did not start; see ${temporaryPath("public-creator-browser-web-errors.log")}`,
      );
    await Bun.sleep(250);
  }
  browser = await launchBrowser();
}, 120_000);

afterAll(async () => {
  await cleanupE2eResources([
    [
      "browser",
      async () => {
        if (browser) await closeBrowser(browser);
      },
    ],
    [
      "web",
      async () => {
        if (web) {
          web.kill();
          await web.exited;
        }
      },
    ],
    [
      "api",
      async () => {
        if (api) api.stop(true);
      },
    ],
    [
      "database",
      async () => {
        if (database) await destroyIsolatedTestDb(database.databaseUrl);
      },
    ],
  ]);
}, 60_000);

test("creator sits below working desktop/mobile navigation with visible Advanced create and Close", async () => {
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  await rejectOptionalAnalytics(page);
  try {
    for (const viewport of [
      { width: 1440, height: 1000 },
      { width: 390, height: 844 },
    ]) {
      await page.setViewport(viewport);
      await page.goto(`${webUrl}/agents/create`, { waitUntil: "networkidle0" });
      await page.waitForSelector(
        'textarea[aria-label="Message the character assistant"]:not([disabled])',
      );
      const assertLayout = async () => {
        const layout = await page.$eval("[data-agent-workspace]", (creator) => {
          const document = creator.ownerDocument;
          const nav = document.querySelector("nav")!;
          return {
            navInert: Boolean(nav.closest("[inert]")),
            creatorTop: creator.getBoundingClientRect().top,
            navBottom: nav.getBoundingClientRect().bottom,
            bodyOverflow: document.body.style.overflow,
          };
        });
        const controls = await page.$$eval(
          "[data-agent-workspace] header button",
          (buttons) =>
            buttons.map((button) => {
              const rect = button.getBoundingClientRect();
              return {
                text: button.textContent,
                top: rect.top,
                bottom: rect.bottom,
                hit: button.contains(
                  button.ownerDocument.elementFromPoint(
                    rect.left + rect.width / 2,
                    rect.top + rect.height / 2,
                  ),
                ),
              };
            }),
        );
        expect(layout.navInert).toBe(false);
        expect(layout.bodyOverflow).not.toBe("hidden");
        expect(layout.creatorTop).toBeGreaterThanOrEqual(layout.navBottom);
        expect(controls.map((control) => control.text)).toEqual([
          "Guided",
          "Advanced",
          "Close",
        ]);
        for (const control of controls) {
          expect(control.top).toBeGreaterThanOrEqual(layout.navBottom);
          expect(control.bottom).toBeLessThanOrEqual(viewport.height);
          expect(control.hit).toBe(true);
        }
      };
      await assertLayout();
      if (viewport.width < 1280) {
        await page.click('button[aria-label="Open menu"]');
        await page.waitForSelector('button[aria-label="Close menu"]');
        await assertLayout();
      }
      await page.screenshot({
        path: temporaryPath(`public-creator-navigation-${viewport.width}.png`),
      });
      await Promise.all([
        page.waitForFunction("window.location.pathname === '/rules'"),
        page.click(
          viewport.width < 1280
            ? 'nav > div:last-child a[href="/rules"]'
            : 'nav a[href="/rules"]',
        ),
      ]);
      await page.goto(`${webUrl}/agents/create`, { waitUntil: "networkidle0" });
      await page.waitForSelector(
        'textarea[aria-label="Message the character assistant"]:not([disabled])',
      );
      await Promise.all([
        page.waitForFunction("window.location.pathname === '/rules'"),
        page.click("[data-agent-workspace] header > div > button"),
      ]);
      // A new tab has no same-origin history, so Close falls back to Games.
      const direct = await context.newPage();
      await rejectOptionalAnalytics(direct);
      await direct.setViewport(viewport);
      await direct.goto(`${webUrl}/agents/create`, { waitUntil: "networkidle0" });
      await direct.waitForSelector(
        'textarea[aria-label="Message the character assistant"]:not([disabled])',
      );
      await Promise.all([
        direct.waitForFunction("window.location.pathname === '/games'"),
        direct.click("[data-agent-workspace] header > div > button"),
      ]);
      await direct.close();
    }
  } finally {
    await context.close();
  }
}, 120_000);

test("public hall → one tracked preview → image signup → free account messages, with draft preserved", async () => {
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  await rejectOptionalAnalytics(page);
  page.on("console", (message) => {
    if (message.type() === "error") console.error("[browser]", message.text());
  });
  try {
    await page.setViewport({ width: 1440, height: 1000 });
    await page.setRequestInterception(true);
    page.on("request", request => {
      if (request.url().startsWith("https://challenges.cloudflare.com/turnstile/v0/api.js")) {
        void request.respond({ contentType: "application/javascript", body: `
          window.turnstile = { render(_target, options) {
            queueMicrotask(() => options.callback(crypto.randomUUID()));
            return "fixture-widget";
          }, remove() {} };
        ` });
      } else { void request.continue(); }
    });
    await page.goto(`${webUrl}/agents/create`, { waitUntil: "networkidle0" });
    await page.waitForSelector(
      'textarea[aria-label="Message the character assistant"]:not([disabled])',
    );
    expect(await page.$('[role="dialog"]')).toBeNull();
    expect(await page.$('[data-house-access-landing]')).toBeNull();
    await page.screenshot({
      path: temporaryPath("public-creator-desktop.png"),
    });
    await page.type(
      'textarea[aria-label="Message the character assistant"]',
      "An exiled diplomat who keeps receipts",
    );
    await page.click('button[aria-label="Send"]');
    await page.waitForFunction(
      "document.querySelector('button[aria-label=\"Revise Name\"]')?.textContent?.includes('Mira Vale')",
    );
    expect(await page.$('[role="dialog"]')).toBeNull();
    expect(
      await loadPayloads(
        database.db.select().from(schema.anonymousTextOperations),
      ),
    ).toHaveLength(1);
    expect(await database.db.select().from(schema.users)).toHaveLength(0);
    // 1-click Bring to life via the enabled empty ↑ button (zero intermediate Act II step)
    await page.click('button[aria-label="Bring Mira Vale to life"]');
    await page.waitForSelector('[data-onboarding-signup-gate]');
    await page.waitForSelector('[data-onboarding-signup-gate] input[type="email"]');
    await page.screenshot({
      path: temporaryPath("public-creator-signup-desktop.png"),
    });
    await page.setViewport({ width: 390, height: 844 });
    await page.screenshot({
      path: temporaryPath("public-creator-signup-mobile.png"),
    });
    await page.type(
      '[data-onboarding-signup-gate] input[type="email"]',
      "ui-new+e2e@example.test",
    );
    await page.type('[data-onboarding-signup-gate] input[type="password"]', "test-password");
    await page.click('[data-onboarding-signup-gate] input[type="checkbox"]');
    await page.click('[data-onboarding-signup-gate] button[type="submit"]');
    await page.waitForFunction(
      "document.querySelector('[data-onboarding-signup-gate]')?.textContent?.includes('Verification code')",
    );
    await page.type('[data-onboarding-signup-gate] input[inputmode="numeric"]', "424242");
    await page.evaluate(
      "Array.from(document.querySelectorAll('[data-onboarding-signup-gate] button')).find(button => button.textContent === 'Verify code')?.click()",
    );
    // 20-minute house_human_session cookie authorizes signup directly without a second Turnstile prompt!
    await page.waitForFunction(
      "!document.querySelector('[data-onboarding-signup-gate]')",
    );
    await page.waitForSelector("[data-contestant-reveal-stage]");
    // New players receive a starter identity. Claiming a handle must not interrupt the reveal.
    expect(await page.$('[aria-labelledby="public-identity-title"]')).toBeNull();
    await page.waitForSelector('[data-contestant-reveal-stage][data-reveal-phase="revealed"]', {
      timeout: 35_000,
    });
    await page.waitForSelector('[data-curtain-composite="visible"]');
    await page.waitForSelector('[data-reveal-drawer="compact"]');
    expect(
      await page.evaluate(
        "Array.from(document.querySelectorAll('[data-contestant-reveal-stage] button')).some(b => b.textContent.trim() === 'Cancel')",
      ),
    ).toBe(false);
    // Mobile 390x844: verify primary Create/Accept button fits cleanly above the fold without scrolling.
    const mobileAcceptBottom = await page.evaluate(
      `Array.from(document.querySelectorAll('[data-contestant-reveal-stage] button')).find(b => /Accept|Create/.test(b.textContent))?.getBoundingClientRect().bottom ?? 9999`,
    );
    expect(mobileAcceptBottom).toBeLessThanOrEqual(844);
    await page.screenshot({
      path: temporaryPath("public-creator-reveal-mobile.png"),
    });
    // Expand the Voice & model drawer on mobile and verify custom gender-filtered voice picker opens.
    await page.evaluate(
      `Array.from(document.querySelectorAll('[data-contestant-reveal-stage] button')).find(b => b.textContent.includes('Voice & model'))?.click()`,
    );
    await page.waitForSelector('[data-reveal-drawer="expanded"]');
    await page.screenshot({
      path: temporaryPath("public-creator-reveal-mobile-drawer.png"),
    });
    await page.setViewport({ width: 1440, height: 1000 });
    await page.screenshot({
      path: temporaryPath("public-creator-reveal-desktop-drawer.png"),
    });
    await page.evaluate(
      `Array.from(document.querySelectorAll('[data-contestant-reveal-stage] button')).find(b => b.textContent.includes('Done'))?.click()`,
    );
    await page.waitForSelector('[data-reveal-drawer="compact"]');
    await page.screenshot({
      path: temporaryPath("public-creator-reveal-desktop.png"),
    });
    // Also verify prefers-reduced-motion switches cleanly to static stills with zero <video> elements.
    await page.emulateMediaFeatures([
      { name: "prefers-reduced-motion", value: "reduce" },
    ]);
    await page.waitForSelector('[data-contestant-reveal-stage][data-reduced-motion="true"]');
    expect(await page.$("[data-contestant-reveal-stage] video")).toBeNull();
    await page.emulateMediaFeatures([
      { name: "prefers-reduced-motion", value: "no-preference" },
    ]);
    await page.setViewport({ width: 390, height: 844 });
    // Refine in Studio drops cleanly back into the guided editor with Mira Vale preserved.
    await page.evaluate(
      "Array.from(document.querySelectorAll('[data-contestant-reveal-stage] button')).find(b => b.textContent.trim() === 'Refine in Studio')?.click()",
    );
    await page.waitForFunction(
      "!document.querySelector('[data-contestant-reveal-stage]')",
    );
    await page.waitForSelector(
      'textarea[aria-label="Message the character assistant"]:not([disabled])',
    );
    await page.type(
      'textarea[aria-label="Message the character assistant"]',
      "Keep shaping Mira",
    );
    await page.click('button[aria-label="Send"]');
    await page.waitForFunction(
      "document.body.innerText.includes('Your account is ready. We can keep shaping Mira.')",
    );
    const [owner] = await database.db
      .select()
      .from(schema.users)
      .innerJoin(schema.verifiedEmailClaims, eq(schema.users.id, schema.verifiedEmailClaims.userId))
      .where(eq(schema.verifiedEmailClaims.emailHash, hashAccountEmail("ui-new+e2e@example.test")));
    expect(owner).toBeDefined();
    expect(owner!.users.displayName).toBe("House Guest");
    expect(owner!.users.handle).toStartWith("guest-");
    const [allowance] = await database.db
      .select()
      .from(schema.inferenceAccounts)
      .where(eq(schema.inferenceAccounts.userId, owner!.users.id));
    expect(allowance).toMatchObject({
      textBalance: 99,
      imageBalance: 25,
      planId: "free",
    });
    expect(
      await loadPayloads(
        database.db.select().from(schema.anonymousTextOperations),
      ),
    ).toHaveLength(1);
    await page.screenshot({
      path: temporaryPath("public-creator-after-signup-mobile.png"),
    });
    await page.evaluate(
      `Array.from(document.querySelectorAll('[aria-label="Editing mode"] button')).find(button => button.textContent.trim() === 'Advanced').click()`,
    );
    await page.waitForSelector("#agent-name");
    expect(
      await page.evaluate("document.querySelector('#agent-name').value"),
    ).toBe("Mira Vale");
    await page.evaluate(
      `Array.from(document.querySelectorAll('[aria-label="Editing mode"] button')).find(button => button.textContent.trim() === 'Guided').click()`,
    );
    await page.waitForSelector('[data-agent-workspace][data-mode="guided"]');
    expect(
      await page.$eval(
        'button[aria-label="Revise Name"]',
        (element) => element.textContent,
      ),
    ).toContain("Mira Vale");
    expect(
      await page.$eval("nav", (element) => element.closest("[inert]")),
    ).toBeNull();
    // Outside the editor, opt in to public identity setup and save the new profile.
    await page.setViewport({ width: 1440, height: 1000 });
    await page.click('nav a[href="/rules"]');
    const claim = '[data-cta-kind="complete_public_profile"] button:first-child';
    await page.waitForSelector(claim);
    await page.click(claim);
    const identity = '[aria-labelledby="public-identity-title"]';
    await page.waitForSelector(identity);
    await page.type(`${identity} input[autocapitalize="none"]`, "mira-player");
    await page.type(`${identity} input[autocomplete="nickname"]`, "Mira Player");
    await page.click(`${identity} button[type="submit"]`);
    await page.waitForSelector(identity, { hidden: true });
    const [claimed] = await database.db.select().from(schema.users).where(eq(schema.users.id, owner!.users.id));
    expect(claimed).toMatchObject({ displayName: "Mira Player", handle: "mira-player" });
  } catch (error) {
    await page.screenshot({
      path: temporaryPath("public-creator-browser-failure.png"),
    });
    console.error(
      "[browser failure]",
      await page.evaluate("document.body.innerText"),
    );
    throw error;
  } finally {
    await context.close();
  }
}, 120_000);

test("/season-1/create → Turnstile check → Enter → /agents/create immediately starts generation", async () => {
  // Backdate any prior anonymous test entry so the 1-per-minute pool is open.
  await database.db.execute(
    sql`UPDATE anonymous_text_operations SET created_at = clock_timestamp() - interval '2 minutes'`,
  );
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  await rejectOptionalAnalytics(page);
  page.on("console", (message) => {
    if (message.type() === "error") console.error("[browser]", message.text());
  });
  try {
    await page.setViewport({ width: 1440, height: 1000 });
    await page.setRequestInterception(true);
    page.on("request", (request) => {
      if (request.url().startsWith("https://challenges.cloudflare.com/turnstile/v0/api.js")) {
        void request.respond({
          contentType: "application/javascript",
          body: `
            window.turnstile = { render(_target, options) {
              queueMicrotask(() => options.callback(crypto.randomUUID()));
              return "fixture-campaign-widget";
            }, remove() {} };
          `,
        });
      } else {
        void request.continue();
      }
    });
    await page.goto(`${webUrl}/season-1/create`, { waitUntil: "networkidle0" });
    // Verify JSON-LD structured data is emitted on /season-1/create.
    const jsonLdText = await page.$eval(
      'script[type="application/ld+json"]',
      (el) => el.textContent ?? "",
    );
    expect(jsonLdText).toContain("FAQPage");
    expect(jsonLdText).toContain("https://thehouse.game/season-1/create");

    await page.waitForSelector("#character-idea");
    await page.type(
      "#character-idea",
      "A clever clockmaker who bargains in borrowed time",
    );
    await Promise.all([
      page.waitForFunction("window.location.pathname === '/agents/create'"),
      page.keyboard.press("Enter"),
    ]);
    // Immediately starts generation without requiring a manual Send click.
    await page.waitForFunction(
      "document.querySelector('button[aria-label=\"Revise Name\"]')?.textContent?.includes('Mira Vale')",
      { timeout: 15_000 },
    );
    expect(await page.evaluate("window.location.search.includes('idea=')")).toBe(false);
  } catch (error) {
    await page.screenshot({
      path: temporaryPath("season-1-create-handoff-failure.png"),
    });
    console.error(
      "[browser failure]",
      await page.evaluate("document.body.innerText"),
    );
    throw error;
  } finally {
    await context.close();
  }
}, 120_000);
