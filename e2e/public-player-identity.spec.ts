import { expect, test, type Browser, type BrowserContext, type BrowserContextOptions, type Page } from "@playwright/test";
import { ALL_AGENT_CREATION_TRAITS } from "../packages/engine/src/agent-creation-traits";
import type { GameDetail, GamePlayer, SavedAgent } from "../packages/web/src/lib/api";
import type { ProductionLibraryGame, ProductionLibraryPage } from "../packages/web/src/lib/production-studio";
import {
  startLocalHarness,
  stopLocalHarness,
  type LocalHarnessProcess,
} from "./local-harness";

const LOCAL_IDENTITY_RUN =
  process.env.PLAYWRIGHT_LOCAL_IDENTITY === "1"
  || process.env.PLAYWRIGHT_BASE_URL === undefined;
const PRIVATE_SENTINEL = "PRIVATE_E2E_PROFILE_SENTINEL";

interface IdentityFixture {
  handle: string;
  publicId: string;
  walletAddress: string;
  completeJwt: string;
  requiredJwt: string;
  noQueueJwt: string;
  deferrableJwt: string;
  collisionJwt: string;
}

interface LocalIdentityHarness {
  apiUrl: string;
  webUrl: string;
  fixture: IdentityFixture;
}

test.describe("local public player identity", () => {
  test.skip(
    !LOCAL_IDENTITY_RUN,
    "Set PLAYWRIGHT_LOCAL_IDENTITY=1 to run the isolated local identity story.",
  );
  test.describe.configure({ mode: "serial", retries: 0 });

  let harnessProcess: LocalHarnessProcess;
  let servers: LocalIdentityHarness;
  let fixture: IdentityFixture;

  test.beforeAll(async () => {
    test.setTimeout(120_000);
    const started = await startLocalIdentityHarness();
    harnessProcess = started.process;
    servers = started.harness;
    fixture = servers.fixture;
  });

  test.afterAll(async () => {
    test.setTimeout(60_000);
    if (harnessProcess) await stopLocalIdentityHarness(harnessProcess);
  });

  test("public Games loads Privy only after the user selects it", async ({ browser }) => {
    test.setTimeout(90_000);
    const context = await identityContext(browser);
    const page = await context.newPage();
    const release = Promise.withResolvers<void>();
    const isPrivyRuntime = (url: URL) => url.pathname.includes("/_next/static/chunks/") && /privy-runtime.*\.js$/.test(url.pathname);
    let privyRequests = 0;
    try {
      await page.route(isPrivyRuntime, async route => {
        privyRequests++;
        await release.promise;
        await route.abort();
      });
      await page.goto(`${servers.webUrl}/games`, { waitUntil: "networkidle" });
      await expect(page.getByLabel("Search games", { exact: true })).toBeVisible();
      expect(privyRequests).toBe(0);
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Influence authentication" });
      await expect(dialog).toBeVisible();
      expect(privyRequests).toBe(0);
      await dialog.getByRole("button", { name: "Continue with Privy", exact: true }).click();
      await expect(dialog.getByText("Opening Privy…", { exact: true })).toBeVisible();
      await expect.poll(() => privyRequests).toBeGreaterThan(0);
      release.resolve();
      await expect(dialog.getByText("Could not continue with Privy. Try again.", { exact: true })).toBeVisible({ timeout: 10_000 });
    } finally {
      release.resolve();
      await page.unrouteAll({ behavior: "wait" });
      await context.close();
    }
  });

  test("signed-out game joins create a character before signup", async ({ browser }) => {
    test.setTimeout(120_000);
    for (const gameKind of ["influence", "werewolf"] as const) {
      const context = await identityContext(browser);
      const page = await context.newPage();
      const id = `public-join-${gameKind}`;
      const character = { name: "Mira Vale", personaKey: "diplomat", gender: "female", personality: "A warm diplomat who keeps receipts.",
        backstory: "An exiled ambassador.", strategyStyle: "Build trust.", performanceInstructions: "Quiet gestures.", visualDesign: "Blue coat.", werewolfStrategyStyle: "Test claims as village; bluff consistently as wolf.", introQuips: ["One", "Two", "Three"] };
      const privateRequests: string[] = [];
      let previews = 0;
      try {
        page.on("request", request => {
          const path = new URL(request.url()).pathname;
          if (path === "/api/agent-profiles" || path.endsWith("/join")) privateRequests.push(path);
        });
        await page.route(`**/api/game-entries/${id}`, route => route.fulfill({ json: { id, slug: id, gameKind } }));
        const game = { id, slug: id, gameKind, status: "waiting", playerCount: 4, players: [], modelLabel: "Standard", visibility: "public", started: false, preset: "classic", currentRound: 0, maxRounds: 11, currentPhase: "INIT", gameKernel: "classic", createdAt: new Date().toISOString() };
        await page.route(`**/api/games/${id}`, route => route.fulfill({ json: game }));
        await page.route(`**/api/werewolf/${id}/lobby`, route => route.fulfill({ json: game }));
        await page.route(`**/api/games/${id}/episode`, route => route.fulfill({ status: 404, json: { error: "No episode yet" } }));
        await page.route("**/api/agent-profiles/anonymous/visual-design", route =>
          route.fulfill({ json: { visualDesign: "Blue coat and gold rings." } }),
        );
        await page.route("**/api/agent-profiles/anonymous", route => {
          if (route.request().method() === "POST") {
            previews++;
            return route.fulfill({
              json: {
                reply: "Mira builds trust at the risk of waiting too long. Does she feel right?",
                profile: character,
                usage: { used: true, count: 3, limit: 3, remaining: 0 },
              },
            });
          }
          return route.fulfill({ json: { used: false, count: 0, limit: 3, remaining: 3, humanSessionValid: false } });
        });
        await page.goto(`${servers.webUrl}/games/${id}`);
        await expect(page.getByRole("link", { name: "Create agent", exact: true })).toHaveAttribute("href", `/agents/create?flow=join_game&gameId=${id}`);
        await page.getByRole("button", { name: "Join with an agent" }).click();
        await expect(page).toHaveURL(`${servers.webUrl}/agents/create?flow=join_game&gameId=${id}`, { timeout: 30_000 });
        const signup = page.getByRole("dialog", { name: "Influence authentication" });
        await expect(signup).toHaveCount(0);
        const composer = page.getByLabel("Message the character assistant", { exact: true });
        await composer.fill("An exiled diplomat who keeps receipts");
        await page.getByRole("button", { name: "Send", exact: true }).click();
        await expect(page.getByRole("button", { name: "Revise Name", exact: true })).toContainText("Mira Vale");
        await expect(signup).toHaveCount(0);
        await page.getByRole("button", { name: "Bring Mira Vale to life", exact: true }).click();
        const gate = page.getByRole("region", { name: "Create account to generate artwork", exact: true });
        await expect(gate).toBeVisible();
        await expect(gate).toContainText("Bring Mira Vale into The House");
        await gate.getByRole("button", { name: "← Back to visual tags", exact: true }).click();
        await expect(gate).toHaveCount(0);
        await expect(page.getByRole("button", { name: "Revise Name", exact: true })).toContainText("Mira Vale");
        await composer.fill("A blue coat and gold rings");
        await page.getByRole("button", { name: "Send", exact: true }).click();
        await expect(signup).toBeVisible();
        await expect(signup).toContainText("Bring your character to life");
        await expect(signup).toContainText("Your draft stays right here.");
        await signup.getByRole("button", { name: "Close authentication" }).click();
        await expect(composer).toHaveValue("A blue coat and gold rings");
        await expect(page.getByRole("button", { name: "Revise Name", exact: true })).toContainText("Mira Vale");
        await expect(page).toHaveURL(`${servers.webUrl}/agents/create?flow=join_game&gameId=${id}`);
        expect(previews).toBe(1);
        expect(privateRequests).toEqual([]);
      } finally {
        await context.close();
      }
    }
  });

  test("game pre-show opens creation, reveals the cast, refreshes seats and enters live play", async ({ browser }) => {
    test.setTimeout(180_000);
    const player = (name: string, personaKey: string, profileHref?: string): GamePlayer => ({
      id: name.toLowerCase(), name, persona: PRIVATE_SENTINEL, personaKey,
      status: "alive", shielded: false,
      currentAgent: { name, avatarUrl: `/avatars/personas/${personaKey}.png`, profileHref, role: { key: "strategic", label: "Strategist" }, competition: { gamesPlayed: 7, wins: 3, winRate: 3 / 7 } },
    });
    for (const width of [1440, 390]) {
      const context = await identityContext(browser, { viewport: { width, height: width === 390 ? 844 : 1100 }, hasTouch: width === 390, isMobile: width === 390 });
      const page = await context.newPage();
      let game: GameDetail = { id: "preshow-fixture", slug: "preshow-fixture", status: "waiting", gameKernel: "classic", playerCount: 4, players: [], currentRound: 0, maxRounds: 11, currentPhase: "INIT", modelLabel: "Standard", visibility: "public", createdAt: new Date().toISOString() };
      let failRefresh = false;
      let joinedProfile: string | null = null;
      try {
        await page.route("**/api/game-entries/preshow-fixture", route => route.fulfill({ json: { id: "preshow-fixture", slug: "preshow-fixture", gameKind: "influence" } }));
        await page.route("**/api/games/preshow-fixture", route => failRefresh ? route.fulfill({ status: 503, json: { error: "Refresh temporarily unavailable" } }) : route.fulfill({ json: game }));
        await page.route("**/api/games/preshow-fixture/episode", route => route.fulfill({ status: 404, json: { error: "No episode yet" } }));
        await page.route("**/api/agent-profiles", async route => {
          const response = await route.fetch();
          const agents = await response.json() as SavedAgent[];
          await route.fulfill({ response, json: agents.filter(agent => agent.name === "Vesper E2E") });
        });
        await page.route("**/api/games/preshow-fixture/join", async route => {
          joinedProfile = route.request().postDataJSON().agentProfileId;
          const entrant = player("Vesper E2E", "observer");
          game = { ...game, players: [...game.players, { ...entrant, currentAgent: { ...entrant.currentAgent!, owner: { publicId: fixture.publicId, handle: fixture.handle, displayName: "E2E Flick" } } }] };
          await route.fulfill({ json: { status: "joined" } });
        });
        await page.route("**/api/games/preshow-fixture/visual", route => route.fulfill({ json: { enabled: false, status: null, portraits: {}, fullBodies: {}, scenes: [] } }));
        await page.routeWebSocket(/\/ws\/games\/preshow-fixture(?:\?.*)?$/, () => {});
        await page.goto(`${servers.webUrl}/games/preshow-fixture`, { waitUntil: "networkidle" });
        const preShow = page.getByRole("region", { name: "Game pre-show" });
        await expect(preShow.getByText("The first seat is yours.")).toBeVisible();
        await expect(page.getByRole("link", { name: "The House", exact: true })).toHaveCount(1);
        if (width === 390) await page.getByRole("button", { name: "Open menu" }).click();
        const create = page.getByRole("link", { name: "Create agent", exact: true });
        await expect(create).toHaveAttribute("href", "/agents/create?flow=join_game&gameId=preshow-fixture");
        await expect(preShow.getByText("The first seat is yours.")).toBeVisible();
        await expect(preShow.getByText("4 seats open", { exact: true })).toBeVisible();
        await expect(page.getByText("Waiting for the next move…", { exact: true })).toHaveCount(0);
        await page.screenshot({ path: `/tmp/game-pre-show-empty-${width}.png`, fullPage: true });
        await create.click();
        // A cold Next route compilation can consume the default five-second wait.
        await expect(page).toHaveURL(/\/agents\/create\?flow=join_game&gameId=preshow-fixture$/, { timeout: 30_000 });
        await expect(page.getByText("Your character starts here.")).toBeVisible();

        await page.evaluate(token => localStorage.setItem("influence_session", token), fixture.completeJwt);
        await page.goto(`${servers.webUrl}/games/preshow-fixture`, { waitUntil: "networkidle" });
        game = { ...game, players: [player("Mira Vale", "social", "/agents/mira-profile"), player("Atlas", "strategic"), player("Vera", "deceptive")] };
        await expect(preShow.locator('a[href="/agents/mira-profile"]')).toBeVisible({ timeout: 12_000 });
        await expect(preShow.getByText("1 seat open", { exact: true })).toBeVisible();
        await expect(preShow).not.toContainText(PRIVATE_SENTINEL);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await page.screenshot({ path: `/tmp/game-pre-show-cast-${width}.png`, fullPage: true });
        await preShow.getByRole("button", { name: "Meet Atlas", exact: true }).click();
        const portrait = page.getByRole("dialog", { name: "Meet Atlas", exact: true });
        await expect(portrait).toBeVisible();
        await expect(portrait).toContainText("3 wins / 7 games");
        await portrait.getByRole("button", { name: "Close portrait" }).click();
        await expect(portrait).toHaveCount(0);
        await expect(preShow.getByRole("button", { name: "Meet Atlas", exact: true })).toBeFocused();

        failRefresh = true;
        await expect(preShow.getByRole("alert")).toContainText("Cast refresh failed", { timeout: 12_000 });
        await expect(preShow.getByRole("button", { name: "Meet Atlas", exact: true })).toBeVisible();
        failRefresh = false;
        await preShow.getByRole("button", { name: "Try again" }).click();
        await expect(preShow.getByRole("alert")).toHaveCount(0);

        await preShow.getByRole("button", { name: /Your agent, in the spotlight/ }).click();
        const joinDialog = page.getByRole("dialog", { name: "Who will you send in?" });
        await expect(joinDialog).toContainText("4-player · Standard");
        await expect(joinDialog.getByRole("radio", { name: "Vesper E2E" })).toBeChecked();
        await joinDialog.getByRole("button", { name: "Join with Vesper E2E", exact: true }).click();
        await expect(preShow.getByText("Your agent is in. Stay for the opening move.")).toBeVisible();
        expect(joinedProfile).toBeTruthy();
        await expect(page).toHaveURL(`${servers.webUrl}/games/preshow-fixture`);
        await expect(preShow.getByText("Cast complete", { exact: true })).toBeVisible({ timeout: 12_000 });
        if (width === 390) await page.getByRole("button", { name: "Open menu" }).click();
        await expect(create).toHaveAttribute("href", "/agents/create");
        await expect(preShow.getByRole("button", { name: "Join with an agent" })).toHaveCount(0);

        game = { ...game, status: "in_progress", currentRound: 1, currentPhase: "LOBBY" };
        // The first /games/[slug]/replay navigation can include a cold dev-server compile.
        await expect(page).toHaveURL(`${servers.webUrl}/games/preshow-fixture/replay`, { timeout: 30_000 });
        await expect(page.getByTestId("match-watch-shell")).toBeVisible({ timeout: 12_000 });
        await expect(preShow).toHaveCount(0);
        await expect(page.getByTestId("house-cta-dock")).toHaveCount(0);
        await expect(page.getByTestId("house-cta-dock-clearance")).toHaveCount(0);
      } finally { await page.unrouteAll({ behavior: "wait" }); await context.close(); }
    }
  });

  test("pre-show operator controls respect permissions and execute game actions", async ({ browser }) => {
    test.setTimeout(120_000);
    for (const width of [1440, 390]) {
      const context = await identityContext(browser, { viewport: { width, height: 900 } });
      await context.addInitScript(token => localStorage.setItem("influence_session", token), fixture.completeJwt);
      const page = await context.newPage();
      let permissions: string[] = [];
      let roles = ["player"];
      let full = false;
      let fail = true;
      const actions: string[] = [];
      const player: GamePlayer = { id: "cast", name: "Mira", persona: "Social", personaKey: "social", status: "alive", shielded: false };
      try {
        await routeAuthAccountOverride(page, () => ({ permissions, roles }));
        await page.route("**/api/game-entries/control-fixture", route => route.fulfill({ json: { id: "control-fixture", slug: "control-fixture", gameKind: "influence" } }));
        await page.route("**/api/games/control-fixture", route => route.fulfill({ json: { id: "control-fixture", slug: "control-fixture", status: "waiting", playerCount: 1, players: full ? [player] : [], currentRound: 0, maxRounds: 10, currentPhase: "INIT", modelLabel: "Standard", visibility: "public", createdAt: "2026-09-26" } }));
        await page.route("**/api/games/control-fixture/episode", route => route.fulfill({ status: 404, json: { error: "Not ready" } }));
        for (const action of ["start", "stop", "hide"]) await page.route(`**/api/games/control-fixture/${action}`, route => { actions.push(action); return route.fulfill(fail ? { status: 409, json: { error: "Please try again" } } : { json: { status: "ok" } }); });
        await page.goto(`${servers.webUrl}/games/control-fixture`, { waitUntil: "networkidle" });
        await expect(page.getByRole("button", { name: "Start", exact: true })).toHaveCount(0);
        permissions = ["start_game", "stop_game", "hide_game"];
        await page.reload({ waitUntil: "networkidle" });
        const start = page.getByRole("button", { name: "Start", exact: true });
        await expect(start).toHaveCount(0);
        roles = ["gamer"];
        await page.reload({ waitUntil: "networkidle" });
        await expect(start).toBeDisabled();
        full = true;
        await page.reload({ waitUntil: "networkidle" });
        await expect(start).toBeEnabled();
        await expect(page.getByText("1/1 joined · Ready to start")).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await page.screenshot({ path: `/tmp/pre-show-controls-${width}.png`, fullPage: true });
        await start.click();
        await expect(page.getByRole("region", { name: "Game pre-show" }).getByRole("alert")).toContainText("Please try again");
        fail = false;
        await start.click();
        await expect(start).toBeEnabled();
        await page.getByRole("button", { name: "Stop", exact: true }).click();
        await expect(start).toBeEnabled();
        await page.getByRole("button", { name: "Hide", exact: true }).click();
        expect(actions).toEqual(["start", "start", "stop"]);
        await page.getByRole("button", { name: "Cancel", exact: true }).click();
        await page.getByRole("button", { name: "Hide", exact: true }).click();
        // The first /games navigation can include a cold development-server compile.
        await Promise.all([
          page.waitForURL(`${servers.webUrl}/games`),
          page.getByRole("button", { name: "Confirm hide", exact: true }).click(),
        ]);
        await expect(page).toHaveURL(`${servers.webUrl}/games`);
        expect(actions).toEqual(["start", "start", "stop", "hide"]);
      } finally { await page.unrouteAll({ behavior: "wait" }); await context.close(); }
    }
  });

  test("Influence operators can remove a waiting cast member", async ({ browser }) => {
    test.setTimeout(120_000);
    const id = "cast-remove-fixture";
    const player: GamePlayer = { id: "mira", name: "Mira", persona: "Social", personaKey: "social", status: "alive", shielded: false };
    for (const width of [1440, 390]) {
      const context = await identityContext(browser, { viewport: { width, height: 900 }, hasTouch: width === 390, isMobile: width === 390 });
      await context.addInitScript(token => localStorage.setItem("influence_session", token), fixture.completeJwt);
      const page = await context.newPage();
      let roles = ["player"];
      let game: GameDetail = { id, slug: id, status: "waiting", playerCount: 1, players: [player], currentRound: 0, maxRounds: 10, currentPhase: "INIT", modelLabel: "Standard", visibility: "public", createdAt: "2026-09-26" };
      let attempts = 0;
      try {
        await routeAuthAccountOverride(page, () => ({ roles }));
        await page.route(`**/api/game-entries/${id}`, route => route.fulfill({ json: { id, slug: id, gameKind: "influence" } }));
        await page.route(`**/api/games/${id}`, route => route.fulfill({ json: game }));
        await page.route(`**/api/games/${id}/episode`, route => route.fulfill({ status: 404, json: { error: "Not ready" } }));
        await page.route(`**/api/games/${id}/seats/${player.id}`, route => {
          expect(route.request().method()).toBe("DELETE");
          attempts++;
          if (attempts === 1) return route.fulfill({ status: 409, json: { error: "Could not remove Mira. Try again." } });
          game = { ...game, players: [] };
          return route.fulfill({ json: { removed: true } });
        });
        await page.goto(`${servers.webUrl}/games/${id}`, { waitUntil: "networkidle" });
        const remove = page.getByRole("button", { name: "Remove Mira from cast" });
        await expect(page.getByRole("button", { name: "Meet Mira" })).toBeVisible();
        await expect(remove).toHaveCount(0);

        roles = ["admin"];
        game = { ...game, castLocked: true };
        await page.reload({ waitUntil: "networkidle" });
        await expect(remove).toHaveCount(0);

        game = { ...game, castLocked: false };
        await page.reload({ waitUntil: "networkidle" });
        await expect(remove).toBeVisible();
        await page.getByRole("region", { name: "Meet the cast" }).screenshot({ path: `/tmp/influence-cast-remove-${width}.png` });
        if (width === 390) await remove.tap();
        else {
          await remove.focus();
          await remove.press("Enter");
        }
        await expect(page.getByRole("region", { name: "Game pre-show" }).getByRole("alert")).toContainText("Could not remove Mira. Try again.");
        await expect(remove).toBeEnabled();
        await remove.click();
        await expect(page.getByRole("button", { name: "Meet Mira" })).toHaveCount(0);
        await expect(page.getByText("1 seat open", { exact: true })).toBeVisible();
        await expect(page.getByRole("button", { name: "Join with an agent" })).toBeVisible();
        expect(attempts).toBe(2);
      } finally { await page.unrouteAll({ behavior: "wait" }); await context.close(); }
    }
  });

  test("agent selector supports reuse, retries, empty-agent creation and owned-seat roles", async ({ browser }) => {
    test.setTimeout(180_000);
    const savedAgent = (id: string, name: string, personaKey: SavedAgent["personaKey"]): SavedAgent => ({ id, name, personaKey, avatarUrl: "https://example.com/fixture-avatar.png", fullBodyReferenceUrl: "https://example.com/fixture-full-body.png", backstory: null, personality: "Fixture", strategyStyle: null, gamesPlayed: 3, gamesWon: 1, createdAt: "2026-09-01", updatedAt: "2026-09-01" });
    for (const width of [1440, 390]) {
      const context = await identityContext(browser, { viewport: { width, height: width === 390 ? 844 : 1100 }, hasTouch: width === 390, isMobile: width === 390 });
      await context.addInitScript(token => localStorage.setItem("influence_session", token), fixture.completeJwt);
      const page = await context.newPage();
      const owner = { publicId: fixture.publicId, handle: fixture.handle, displayName: "E2E Flick" };
      let roles: string[] = [];
      let agents = [savedAgent("mira", "Mira Vale", "social"), savedAgent("vesper", "Vesper Han", "observer"), ...Array.from({ length: 6 }, (_, i) => savedAgent(`cast-${i}`, `Competitor ${i + 1}`, "strategic"))];
      let game: GameDetail = { id: "selector-fixture", slug: "selector-fixture", status: "waiting", gameKernel: "classic", playerCount: 10, players: [{ id: "house", name: "Atlas", persona: "Fixture", personaKey: "diplomat", status: "alive", shielded: false }], currentRound: 0, maxRounds: 11, currentPhase: "INIT", modelLabel: "Standard", visibility: "public", createdAt: new Date().toISOString() };
      let listFails = true;
      let joinFails = true;
      let releaseJoin: () => void = () => {};
      const joinCanComplete = new Promise<void>(resolve => { releaseJoin = resolve; });
      const attempts: string[] = [];
      const selector = page.getByRole("dialog", { name: "Who will you send in?" });
      const spotlight = page.getByRole("button", { name: /Your agent, in the spotlight/ });
      try {
        await routeAuthAccountOverride(page, () => ({ roles }));
        await page.route("**/api/agent-profiles", route => listFails ? route.fulfill({ status: 503, json: { error: "Please retry" } }) : route.fulfill({ json: agents }));
        await page.route("**/api/game-entries/selector-fixture", route => route.fulfill({ json: { id: "selector-fixture", slug: "selector-fixture", gameKind: "influence" } }));
        await page.route("**/api/games/selector-fixture", route => route.fulfill({ json: game }));
        await page.route("**/api/games/selector-fixture/episode", route => route.fulfill({ status: 404, json: { error: "Not ready" } }));
        await page.route("**/api/games/selector-fixture/join", async route => {
          attempts.push(route.request().postDataJSON().agentProfileId);
          if (joinFails) { await route.fulfill({ status: 409, json: { error: "The cast changed. Try again." } }); return; }
          await joinCanComplete;
          game = { ...game, players: [...game.players, { id: "owned-seat", name: "Vesper Han", persona: "Fixture", personaKey: "observer", status: "alive", shielded: false, currentAgent: { name: "Vesper Han", avatarUrl: null, role: { key: "observer", label: "Observer" }, competition: { gamesPlayed: 3, wins: 1, winRate: 1 / 3 }, owner } }] };
          await route.fulfill({ json: { status: "joined" } });
        });
        await page.goto(`${servers.webUrl}/games/selector-fixture`, { waitUntil: "networkidle" });
        await spotlight.click();
        await expect(selector.getByRole("alert")).toContainText("Request failed (HTTP 503).");
        await expect(selector.getByText("Please retry", { exact: false })).toHaveCount(0);
        listFails = false;
        await selector.getByRole("button", { name: "Try again" }).click();
        await expect(selector.getByRole("radio")).toHaveCount(8);
        await expect(selector.getByRole("radio", { checked: true })).toHaveCount(0);
        await expect(selector.getByRole("button", { name: "Join game", exact: true })).toBeDisabled();
        await expect(selector.locator("button button")).toHaveCount(0);
        const closeSelector = selector.getByRole("button", { name: "Close agent selector" });
        await closeSelector.focus();
        await page.getByRole("link", { name: "← All games" }).focus();
        await expect(closeSelector).toBeFocused();
        // Native dialogs allow a Tab stop in browser chrome; underlying page
        // controls must remain inert throughout keyboard traversal.
        for (let i = 0; i < 8; i++) { await page.keyboard.press("Tab"); expect(await page.evaluate(() => document.activeElement === document.body || !!document.activeElement?.closest("dialog.agent-selector"))).toBe(true); }
        await selector.getByRole("searchbox", { name: "Search your agents" }).fill("observer");
        await expect(selector.getByRole("radio")).toHaveCount(1);
        await selector.getByRole("radio", { name: "Vesper Han", exact: true }).check();
        await selector.getByRole("searchbox").fill("nobody");
        await expect(selector.getByText("No agents match “nobody”.")).toBeVisible();
        await selector.getByRole("searchbox").press("Enter");
        expect(attempts).toHaveLength(0);
        await selector.getByRole("button", { name: "Clear search" }).click();
        await expect(selector.getByRole("radio", { name: "Vesper Han", exact: true })).toBeChecked();
        expect(await selector.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
        await page.screenshot({ path: `/tmp/agent-selector-${width}.png`, fullPage: true });
        await selector.getByRole("button", { name: "Join with Vesper Han", exact: true }).click();
        await expect(selector.getByRole("alert")).toContainText("The cast changed");
        await expect(selector.getByRole("radio", { name: "Vesper Han", exact: true })).toBeChecked();
        joinFails = false;
        await selector.getByRole("button", { name: "Join with Vesper Han", exact: true }).click();
        await expect(selector.getByText("Joining game", { exact: false })).toBeVisible();
        releaseJoin();
        await expect(selector).toHaveCount(0);
        await expect(page.getByText("Your agent is in. Stay for the opening move.")).toBeVisible();
        await expect(spotlight).toHaveCount(0);
        expect(attempts).toEqual(["vesper", "vesper"]);
        if (width === 390) await page.getByRole("button", { name: "Open menu" }).click();
        await expect(page.getByRole("link", { name: "Create agent", exact: true })).toHaveAttribute("href", "/agents/create");

        for (const role of ["player", "moderator", "admin", "sysop", "producer"]) {
          roles = [role];
          await page.reload({ waitUntil: "networkidle" });
          if (["admin", "sysop", "producer"].includes(role)) await expect(spotlight).toBeVisible();
          else await expect(spotlight).toHaveCount(0);
        }
        game = { ...game, seasonId: "rated-season" };
        await page.reload({ waitUntil: "networkidle" });
        await expect(spotlight).toHaveCount(0);

        game = { ...game, seasonId: undefined, players: game.players.slice(0, 1) };
        await page.reload({ waitUntil: "networkidle" });
        await spotlight.click();
        await selector.getByRole("button", { name: "Close agent selector" }).click();
        await expect(spotlight).toBeFocused();
        await spotlight.click();
        await page.keyboard.press("Escape");
        await expect(selector).toHaveCount(0);
        await expect(spotlight).toBeFocused();
        await spotlight.click();
        await selector.getByRole("button", { name: "Create new agent" }).click();
        // A cold Next route compilation can consume the default five-second wait.
        await expect(page).toHaveURL(/\/agents\/create\?flow=join_game&gameId=selector-fixture$/, { timeout: 30_000 });
        agents = [];
        await page.goto(`${servers.webUrl}/games/selector-fixture`, { waitUntil: "networkidle" });
        await spotlight.click();
        await expect(page).toHaveURL(/\/agents\/create\?flow=join_game&gameId=selector-fixture$/);
      } finally { releaseJoin(); await page.unrouteAll({ behavior: "wait" }); await context.close(); }
    }
  });

  test("search results follow Open, active season, Werewolf, Influence order", async ({ browser }) => {
    test.setTimeout(120_000);
    const activeSeason = { id: "active-season", slug: "current-season", name: "Current Season", status: "active", ratedPool: "free", admissionStartsAt: null, admissionClosesAt: null, finalizedAt: null };
    const oldSeason = { ...activeSeason, id: "old-season", slug: "old-season", name: "Old Season", status: "final" };
    const closingSeason = { ...activeSeason, id: "closing-season", slug: "closing-season", name: "Closing Season", status: "closing" };
    const base = { status: "completed", playerCount: 8, alivePlayers: 1, modelLabel: "Standard", visibility: "public", createdAt: new Date().toISOString() };
    const games = [
      { ...base, id: "open", slug: "open", status: "waiting", season: activeSeason },
      { ...base, id: "season", slug: "season", season: activeSeason },
      { ...base, id: "old", slug: "old", season: oldSeason },
      { ...base, id: "closing", slug: "closing", season: closingSeason },
      { ...base, id: "public", slug: "public" },
    ];
    const wolves = [
      { ...base, id: "wolf-open", slug: "wolf-open", status: "waiting", gameKind: "werewolf", joinedPlayers: 1 },
      { ...base, id: "wolf", slug: "wolf", gameKind: "werewolf", joinedPlayers: 8 },
    ];
    for (const width of [1440, 390]) {
      const context = await identityContext(browser, { viewport: { width, height: 1000 } });
      const page = await context.newPage();
      let active = true;
      try {
        await page.route("**/api/games", route => route.fulfill({ json: games }));
        await page.route("**/api/werewolf-search", route => route.fulfill({ json: wolves }));
        await page.route("**/api/seasons", route => route.fulfill({ json: { schemaVersion: 1, seasons: [oldSeason, closingSeason, { ...activeSeason, status: active ? "active" : "final" }] } }));
        await page.goto(`${servers.webUrl}/games`, { waitUntil: "networkidle" });
        await page.getByLabel("Search games", { exact: true }).fill(" ");
        await expect(page.locator(".episode-shelf-heading h2")).toHaveText(["Open", "Active season", "Werewolf", "Influence"]);
        await expect(page.locator(".episode-card")).toHaveCount(7);
        const season = page.getByRole("region", { name: "Active season", exact: true });
        await expect(season.locator("article")).toHaveCount(1);
        await expect(season.getByRole("link", { name: "View all" })).toHaveAttribute("href", "/games/season/current-season");
        await expect(page.getByRole("region", { name: "Influence", exact: true }).locator("article")).toHaveCount(3);
        await page.getByLabel("Game type", { exact: true }).selectOption("werewolf");
        await expect(page.locator(".episode-shelf-heading h2")).toHaveText(["Open", "Werewolf"]);
        await page.getByLabel("Game type", { exact: true }).selectOption("influence");
        await expect(page.locator(".episode-shelf-heading h2")).toHaveText(["Open", "Active season", "Influence"]);
        active = false;
        await page.reload({ waitUntil: "networkidle" });
        await page.getByLabel("Search games", { exact: true }).fill(" ");
        await expect(page.locator(".episode-shelf-heading h2")).toHaveText(["Open", "Werewolf", "Influence"]);
        await expect(page.getByRole("region", { name: "Influence", exact: true }).locator("article")).toHaveCount(4);
        await page.goto(`${servers.webUrl}/games/type/influence`, { waitUntil: "networkidle" });
        await page.getByLabel("Search games", { exact: true }).fill(" ");
        await expect(page.locator(".episode-shelf-heading h2")).toHaveText(["Influence"]);
        await expect(page.locator(".episode-card")).toHaveCount(5);
      } finally { await context.close(); }
    }
  });

  test("paged library cards share visible authorized controls and separate Fill AI from Start", async ({ browser }) => {
    test.setTimeout(120_000);
    for (const width of [1440, 390]) {
      const context = await identityContext(browser, { viewport: { width, height: 1000 } });
      await context.addInitScript((token) => {
        if (!localStorage.getItem("influence_session")) {
          localStorage.setItem("influence_session", token);
        }
      }, withJwtClaims(fixture.completeJwt, { roles: ["gamer"], perms: [] }));
      const page = await context.newPage();
      let permissions: string[] = [];
      const full = new Set<string>();
      const actions: string[] = [];
      const base = { status: "waiting", playerCount: 6, modelLabel: "Standard", visibility: "public", createdAt: new Date().toISOString() };
      try {
        await routeAuthAccountOverride(page, () => ({ roles: ["gamer"], permissions }));
        await page.route(/\/api\/public-games\/page(?:\?.*)?$/, route => {
          const query = new URL(route.request().url()).searchParams;
          const items = query.get("status") === "waiting" ? [
            { kind: "influence", game: { ...base, id: "card-influence", slug: "card-influence", alivePlayers: full.has("influence") ? 6 : 1 } },
            { kind: "werewolf", game: { ...base, id: "card-werewolf", slug: "card-werewolf", gameKind: "werewolf", joinedPlayers: full.has("werewolf") ? 6 : 1 } },
          ] : [];
          return route.fulfill({ json: { items, nextCursor: null } });
        });
        for (const kind of ["influence", "werewolf"]) for (const action of ["fill", "start", "stop", "hide"]) {
          const path = kind === "werewolf" && action === "hide"
            ? "/api/admin/werewolf/card-werewolf/visibility"
            : `/api/${kind === "werewolf" ? "werewolf" : "games"}/card-${kind}/${action}`;
          await page.route(`**${path}`, route => {
            expect(route.request().method()).toBe(action === "hide" ? "PATCH" : "POST");
            if (kind === "werewolf" && action === "hide") expect(route.request().postDataJSON()).toEqual({ hidden: true });
            actions.push(`${kind}:${action}`);
            if (action === "fill") full.add(kind);
            return route.fulfill({ json: kind === "werewolf" && action === "hide" ? { hidden: true } : { status: "ok" } });
          });
        }
        await page.goto(`${servers.webUrl}/games`, { waitUntil: "networkidle" });
        await page.getByLabel("Game category", { exact: true }).selectOption("custom");
        await expect(page.locator(".episode-card")).toHaveCount(2);
        await expect(page.locator(".episode-management")).toHaveCount(0);
        permissions = ["start_game", "fill_game", "stop_game", "hide_game"];
        await page.evaluate(
          (token) => localStorage.setItem("influence_session", token),
          withJwtClaims(fixture.completeJwt, { roles: ["gamer"], perms: permissions }),
        );
        await page.reload({ waitUntil: "networkidle" });
        await page.getByLabel("Game category", { exact: true }).selectOption("custom");
        for (const kind of ["werewolf", "influence"]) {
          const card = page.locator(`.episode-card[data-game-kind="${kind}"]`);
          await expect(card.locator(".episode-management button")).toHaveText(["Start", "Fill AI", "Stop", "Hide"]);
          await expect(card.getByRole("button", { name: "Start", exact: true })).toBeDisabled();
          await card.getByRole("button", { name: "Fill AI", exact: true }).click();
          await expect(card).toContainText("6/6 joined");
          await expect(card.getByRole("button", { name: "Fill AI", exact: true })).toHaveCount(0);
          expect(actions).not.toContain(`${kind}:start`);
          const beforeStart = await card.elementHandle();
          expect(beforeStart).not.toBeNull();
          await card.getByRole("button", { name: "Start", exact: true }).click();
          await expect.poll(() => actions.includes(`${kind}:start`)).toBe(true);
          await beforeStart!.waitForElementState("hidden");
          const beforeStop = await card.elementHandle();
          expect(beforeStop).not.toBeNull();
          await card.getByRole("button", { name: "Stop", exact: true }).click();
          await expect.poll(() => actions.includes(`${kind}:stop`)).toBe(true);
          await beforeStop!.waitForElementState("hidden");
          await card.getByRole("button", { name: "Hide", exact: true }).click();
          const dialog = page.getByRole("dialog", { name: "Hide game", exact: true });
          await dialog.getByRole("button", { name: "Hide", exact: true }).click();
          await expect.poll(() => actions.includes(`${kind}:hide`)).toBe(true);
        }
        await page.screenshot({ path: `/tmp/shared-game-controls-${width}.png`, fullPage: true });
      } finally { await context.close(); }
    }
  });

  test("both game cards share casting presentation and cycle four-person cast frames without controls", async ({ browser }) => {
    test.setTimeout(120_000);
    const cast = Array.from({ length: 9 }, (_, i) => ({ id: `cast-${i}`, name: `Cast ${i + 1}`, avatarUrl: null, personaKey: "strategic" }));
    const episode = { title: "Open Influence", description: "Meet everyone", episodeNumber: null, cast, coverUrl: null, status: "ready", locked: false, revision: 1, frameOrder: [] };
    const influence = { id: "open-influence", slug: "open-influence", visibility: "public", status: "waiting", playerCount: 10, alivePlayers: 9, modelLabel: "Standard", createdAt: new Date().toISOString(), episode };
    const werewolf = { id: "open-werewolf", slug: "open-werewolf", gameKind: "werewolf", status: "waiting", playerCount: 10, joinedPlayers: 9, modelLabel: "Standard", createdAt: new Date().toISOString(), episode: { ...episode, title: "Open Werewolf" } };
    for (const touch of [false, true]) {
      const context = await identityContext(browser, { viewport: touch ? { width: 390, height: 844 } : { width: 1440, height: 1000 }, hasTouch: touch, isMobile: touch, reducedMotion: "no-preference" });
      const page = await context.newPage();
      let open = true;
      await page.clock.install();
      try {
        await page.route("**/api/games", route => route.fulfill({ json: [{ ...influence, status: open ? "waiting" : "completed" }] }));
        await page.route("**/api/werewolf-search", route => route.fulfill({ json: [{ ...werewolf, status: open ? "waiting" : "completed" }] }));
        await page.route("**/api/games/open-influence/episode", route => route.fulfill({ json: {
          episode, media: { status: "not_requested" }, frames: [
            { id: "scene", kind: "scene", label: "Inside the House" },
            ...[0, 4, 8].map(offset => ({ id: `cast:${offset}`, kind: "cast", label: "Meet the cast", players: cast.slice(offset, offset + 4) })),
          ],
        } }));
        await page.goto(`${servers.webUrl}/games`, { waitUntil: "networkidle" });
        await page.getByLabel("Search games", { exact: true }).fill(" ");
        const shelf = page.getByRole("region", { name: "Open", exact: true });
        await expect(shelf).toBeVisible();
        await expect(page.locator(".episode-shelf").first()).toHaveAttribute("aria-label", "Open");
        await expect(page.locator(".episode-card")).toHaveCount(2);
        for (const title of ["Open Influence", "Open Werewolf"]) {
          const card = shelf.locator("article").filter({ has: page.getByRole("heading", { name: title, exact: true }) });
          await card.scrollIntoViewIfNeeded();
          if (touch) await page.clock.runFor(250);
          else await card.locator(".episode-artwork").hover();
          const visible = card.locator(".episode-frame.is-visible");
          await expect(card.locator(".episode-artwork")).toHaveClass(/is-playing/);
          await expect(visible).toContainText("Meet the cast");
          await expect(visible).toContainText("Cast 1");
          await expect(visible.locator(".episode-cast > div")).toHaveCount(4);
          await expect(card.getByText("Casting open", { exact: true })).toBeVisible();
          const logo = card.getByRole("img", { name: title === "Open Influence" ? "Influence" : "Werewolf", exact: true });
          await expect(logo).toBeVisible();
          await expect.poll(() => logo.evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
          await expect(card.locator(".episode-meta")).toContainText("9/10 joined");
          await expect(card.getByRole("link", { name: "Join game", exact: true })).toBeVisible();
          const scene = visible.locator(".episode-scene");
          await expect.poll(() => scene.evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
          await expect(card.getByRole("button")).toHaveCount(0);
          await expect(card.locator('img[src="/logo.png"]')).toHaveCount(0);
          await expect.poll(async () => { await page.clock.runFor(500); return visible.textContent(); }, { timeout: 10_000 }).toContain("Cast 5");
          await expect(visible.locator(".episode-cast > div")).toHaveCount(4);
          await expect.poll(async () => { await page.clock.runFor(500); return visible.textContent(); }, { timeout: 10_000 }).toContain("Cast 9");
          await expect(visible.locator(".episode-cast > div")).toHaveCount(1);
          await expect.poll(async () => { await page.clock.runFor(500); return visible.textContent(); }, { timeout: 10_000 }).toContain("Cast 1");
          if (!touch) {
            await page.mouse.move(0, 0);
            await expect(card.locator(".episode-artwork")).not.toHaveClass(/is-playing/);
            await page.clock.runFor(12600);
            await expect(visible).toContainText("Cast 1");
          }
          await expect(page).toHaveURL(`${servers.webUrl}/games`);
        }
        await page.emulateMedia({ reducedMotion: "reduce" });
        await expect.poll(() => page.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches)).toBe(true);
        await page.clock.runFor(100);
        const currentFrame = await shelf.locator(".episode-frame.is-visible").last().getAttribute("data-frame-id");
        await page.clock.runFor(12600);
        await expect(shelf.locator(".episode-frame.is-visible").last()).toHaveAttribute("data-frame-id", currentFrame!);
        await page.screenshot({ path: `/tmp/shared-game-cards-${touch ? "mobile" : "desktop"}.png`, fullPage: true });
        await page.getByLabel("Game type", { exact: true }).selectOption("werewolf");
        await expect(shelf.locator("article")).toHaveCount(1);
        await page.getByLabel("Search games").fill("absent-cast");
        await expect(shelf).toHaveCount(0);
        open = false;
        await page.reload({ waitUntil: "networkidle" });
        await page.getByLabel("Search games", { exact: true }).fill(" ");
        await expect(page.getByRole("region", { name: "Open", exact: true })).toHaveCount(0);
        await expect(page.locator(".episode-card")).toHaveCount(2);
      } finally { await context.close(); }
    }
  });

  test("Games links to the Open collection, which pages only near the end", async ({ browser }) => {
    test.setTimeout(90_000);
    const context = await identityContext(browser, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const page = await context.newPage();
    const cursors: string[] = [];
    const entry = (index: number) => ({
      kind: "influence",
      game: { id: `scroll-game-${index}`, slug: `scroll-game-${index}`, status: "waiting", playerCount: 4,
        alivePlayers: 1, modelLabel: "Standard", visibility: "public", createdAt: "2026-11-24" },
    });
    try {
      await page.route(url => url.pathname === "/api/public-games/page", route => {
        const params = new URL(route.request().url()).searchParams;
        if (params.get("status") !== "waiting") return route.fulfill({ json: { items: [], nextCursor: null } });
        const cursor = params.get("cursor");
        if (cursor) cursors.push(cursor);
        const count = params.has("limit") ? 8 : 10;
        return route.fulfill({ json: cursor
          ? { items: [entry(11)], nextCursor: null }
          : { items: Array.from({ length: count }, (_, index) => entry(index + 1)), nextCursor: "next-open" } });
      });
      await page.goto(`${servers.webUrl}/games`, { waitUntil: "networkidle" });
      const gameType = page.getByRole("main").getByRole("combobox", { name: "Game type", exact: true });
      await gameType.selectOption("influence");
      const shelf = page.getByRole("region", { name: "Open", exact: true });
      await expect(shelf.getByRole("heading", { name: "scroll-game-1", exact: true })).toBeVisible();
      await expect(page.getByText(/games can change|refresh games|load more/i)).toHaveCount(0);
      await expect(shelf.getByTestId("episode-card")).toHaveCount(8);
      expect(cursors).toEqual([]);
      await shelf.getByRole("link", { name: "View all", exact: true }).click();
      // The isolated Next dev server compiles this route on its first visit.
      await expect(page).toHaveURL(/\/games\/status\/open$/, { timeout: 30_000 });
      await gameType.selectOption("influence");
      await expect(page.getByTestId("episode-card")).toHaveCount(10);
      expect(cursors).toEqual([]);
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      await expect(page.getByRole("heading", { name: "scroll-game-11", exact: true })).toBeVisible();
      await expect(page.getByTestId("episode-card")).toHaveCount(11);
      expect(cursors).toEqual(["next-open"]);
    } finally {
      await context.close();
    }
  });

  test("Games, lobby and Details show skeletons while their data is pending", async ({ browser }) => {
    test.setTimeout(90_000);
    const context = await identityContext(browser, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const page = await context.newPage();
    const library = Promise.withResolvers<void>();
    const navigation = Promise.withResolvers<void>();
    const lobby = Promise.withResolvers<void>();
    const retry = Promise.withResolvers<void>();
    const results = Promise.withResolvers<void>();
    const slug = "loading-lobby";
    const resultSlug = "loading-results";
    const base = { playerCount: 4, players: [], modelLabel: "Standard", visibility: "public", currentRound: 0, maxRounds: 10, currentPhase: "INIT", gameKernel: "classic", createdAt: "2026-11-24" };
    const waiting = { ...base, id: slug, slug, status: "waiting", alivePlayers: 0 };
    const completed = { ...base, id: resultSlug, slug: resultSlug, status: "completed", alivePlayers: 1 };
    let episodeReads = 0;
    let holdLibrary = false;
    let retryingLobby = false;
    try {
      await page.route(url => url.pathname === "/api/public-games/page" && url.searchParams.get("kind") === "influence" && url.searchParams.get("collection") === "all" && url.searchParams.get("status") === "nonwaiting", async route => {
        if (holdLibrary) await library.promise;
        await route.fulfill({ json: { items: [{ kind: "influence", game: completed }], nextCursor: null } });
      });
      await page.route("**/api/games", route => route.fulfill({ json: [waiting, completed] }));
      await page.route("**/api/werewolf-search", route => route.fulfill({ json: [] }));
      await page.route(`**/api/game-entries/${slug}`, route => route.fulfill({ json: { id: slug, slug, gameKind: "influence" } }));
      await page.route(`**/api/games/${slug}`, async route => {
        if (!retryingLobby) {
          await lobby.promise;
          await route.fulfill({ status: 503, contentType: "text/html", body: "<html><body>Upstream unavailable</body></html>" });
        } else {
          await retry.promise;
          await route.fulfill({ json: waiting });
        }
      });
      await page.route(`**/api/games/${slug}/episode`, route => {
        episodeReads++;
        return route.fulfill({ status: 404, json: { error: "No episode yet" } });
      });
      await page.route(`**/api/game-entries/${resultSlug}`, route => route.fulfill({ json: { id: resultSlug, slug: resultSlug, gameKind: "influence" } }));
      await page.route(`**/api/games/${resultSlug}`, route => route.fulfill({ json: completed }));
      await page.route(`**/api/games/${resultSlug}/alliances`, route => route.fulfill({ status: 503, json: { error: "Unavailable" } }));
      await page.route(`**/api/games/${resultSlug}/results`, async route => {
        await results.promise;
        await route.fulfill({ status: 503, json: { error: "Results unavailable" } });
      });

      await page.goto(`${servers.webUrl}/games`, { waitUntil: "networkidle" });
      const category = page.getByRole("main").getByRole("combobox", { name: "Game category", exact: true });
      await category.selectOption("custom");
      holdLibrary = true;
      await category.selectOption("all");
      const librarySkeleton = page.getByRole("status", { name: "Loading Influence games", exact: true });
      await expect(librarySkeleton).toBeVisible();
      await expect(librarySkeleton.locator(".episode-skeleton").first()).toBeVisible();
      library.resolve();
      await expect(page.getByRole("region", { name: "Influence shelf", exact: true }).getByRole("heading", { name: resultSlug, exact: true })).toBeVisible();
      await expect(librarySkeleton).toHaveCount(0);

      await page.getByLabel("Search games", { exact: true }).fill(" ");
      const waitingCard = page.getByTestId("episode-card").filter({ has: page.getByRole("heading", { name: slug, exact: true }) });
      await page.route(url => url.pathname === `/games/${slug}`, async route => {
        await navigation.promise;
        await route.continue();
      });
      await waitingCard.getByRole("heading", { name: slug, exact: true }).tap();
      await expect(waitingCard.getByRole("status").filter({ hasText: "Opening game…" })).toBeVisible({ timeout: 1000 });
      navigation.resolve();
      const lobbySkeleton = page.getByRole("status", { name: "Loading game", exact: true });
      await expect(lobbySkeleton).toBeVisible({ timeout: 20_000 });
      await expect(page.getByRole("link", { name: "← All games" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Join with an agent" })).toHaveCount(0);
      lobby.resolve();
      await expect(page.getByRole("main").getByRole("alert").getByRole("heading", { name: "Could not open this game", exact: true })).toBeVisible();
      await expect(page.getByText("Upstream unavailable", { exact: false })).toHaveCount(0);
      retryingLobby = true;
      await page.getByRole("button", { name: "Try again", exact: true }).tap();
      await expect(lobbySkeleton).toBeVisible();
      retry.resolve();
      await expect(page.getByRole("region", { name: "Game pre-show" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Join with an agent" })).toBeEnabled();
      expect(episodeReads).toBe(0);

      await page.getByRole("link", { name: "← All games" }).click();
      await page.getByLabel("Search games", { exact: true }).fill(" ");
      const completedCard = page.getByTestId("episode-card").filter({ has: page.getByRole("heading", { name: resultSlug, exact: true }) });
      await completedCard.getByRole("link", { name: "Details", exact: true }).tap();
      await expect(page.getByRole("status", { name: "Loading results", exact: true })).toBeVisible({ timeout: 20_000 });
      results.resolve();
      await expect(page.getByText("Request failed (HTTP 503).", { exact: true })).toBeVisible();
      await expect(page.getByText("Results unavailable", { exact: true })).toHaveCount(0);
      await expect(page.getByRole("status", { name: "Loading results", exact: true })).toHaveCount(0);
    } finally {
      library.resolve();
      navigation.resolve();
      lobby.resolve();
      retry.resolve();
      results.resolve();
      await page.unrouteAll({ behavior: "wait" });
      await context.close();
    }
  });

  test("episode cards open the game page from the body on desktop and touch", async ({ browser }) => {
    test.setTimeout(90_000);
    const game = { id: "episode-fixture", slug: "quiet-sage-room", status: "completed", playerCount: 4, players: [], currentRound: 5, maxRounds: 5, currentPhase: "DONE", alivePlayers: 1, eliminatedPlayers: 3, phaseTimeRemaining: null, modelLabel: "Standard", visibility: "public", createdAt: new Date().toISOString(), season: { id: "s0", name: "Season 0", slug: "season-0" }, episode: { title: "Good Company", description: "Four strangers. Four different ideas about trust.", episodeNumber: 42, cast: [{ id: "mira", name: "Mira", avatarUrl: null, personaKey: "strategic" }], coverUrl: null, status: "ready", locked: false, revision: 1, frameOrder: [] } };
    const preview = { episode: game.episode, frames: [{ id: "house", kind: "house", label: "A word from the House", text: game.episode.description }], media: { schemaVersion: 1, mediaType: "house_highlights_trailer", status: "ready", renderVersion: 1, durationSeconds: 12, publishedAt: "2026-11-29T12:34:56.000Z", preview: { title: game.episode.title, description: game.episode.description }, video: { url: `${servers.webUrl}/episode-fixture.mp4`, contentType: "video/mp4", width: 1920, height: 1080 }, poster: { url: `${servers.webUrl}/house-highlights/generated/alliance-formation.jpg`, altText: "The House", contentType: "image/jpeg" }, captions: { url: `${servers.webUrl}/episode-fixture.vtt`, contentType: "text/vtt", language: "en", label: "English" }, manifest: { url: "", contentType: "application/json" } } };
    for (const touch of [false, true]) {
      const context = await identityContext(browser, { viewport: touch ? { width: 390, height: 844 } : { width: 1440, height: 1000 }, hasTouch: touch, isMobile: touch });
      const page = await context.newPage();
      try {
        await page.addInitScript(() => {
          Object.defineProperty(HTMLMediaElement.prototype, "play", { configurable: true, value() { this.dataset.playCalled = "true"; return (this.dataset.allowPlay === "true" || document.body.dataset.allowEpisodePlay === "true") ? Promise.resolve() : Promise.reject(new DOMException("Blocked by test policy", "NotAllowedError")); } });
          Object.defineProperty(HTMLMediaElement.prototype, "pause", { configurable: true, value() {} });
        });
        await page.route("**/episode-fixture.mp4", route => route.fulfill({ path: "e2e/fixtures/episode-trailer.mp4", contentType: "video/mp4" }));
        await page.route("**/episode-fixture.vtt", route => route.fulfill({ body: "WEBVTT\n\n", contentType: "text/vtt" }));
        await page.route("**/api/games", route => route.fulfill({ json: [game] }));
        await page.route("**/api/games/episode-fixture/episode", route => route.fulfill({ json: preview }));
        await page.route("**/api/games/quiet-sage-room/episode", route => route.fulfill({ json: preview }));
        await page.route("**/api/game-entries/quiet-sage-room", route => route.fulfill({ json: { id: "episode-fixture", slug: "quiet-sage-room", gameKind: "influence" } }));
        await page.route("**/api/games/quiet-sage-room", route => route.fulfill({ json: game }));
        await page.goto(`${servers.webUrl}/games`, { waitUntil: "networkidle" });
        await page.getByLabel("Search games", { exact: true }).fill(" ");
        const card = page.getByTestId("episode-card");
        await expect(card.getByRole("heading", { name: "Good Company" })).toBeVisible();
        const destination = card.getByRole("link").filter({ has: page.getByRole("heading", { name: "Good Company", exact: true }) });
        await expect(destination).toHaveAttribute("href", "/games/quiet-sage-room");
        const details = card.getByRole("link", { name: "Details", exact: true });
        const watch = card.getByRole("link", { name: /Watch replay/ });
        await expect(details).toHaveAttribute("href", "/games/quiet-sage-room/results");
        await expect(watch).toHaveAttribute("href", "/games/quiet-sage-room/replay");
        await details.click({ trial: true });
        await watch.click({ trial: true });

        if (touch) {
          await card.getByRole("heading", { name: "Good Company", exact: true }).tap();
        } else {
          // Click the footer padding beside the action buttons.
          const footer = card.locator(".episode-card-footer");
          await footer.scrollIntoViewIfNeeded();
          const box = (await footer.boundingBox())!;
          await page.mouse.click(box.x + 5, box.y + box.height / 2);
        }
        // The isolated Next dev server compiles this route on its first visit.
        await expect(page).toHaveURL(`${servers.webUrl}/games/quiet-sage-room`, { timeout: 30_000 });
        await expect(page.getByRole("heading", { name: "Good Company", exact: true })).toBeVisible();
        await expect(page.getByRole("link", { name: "See Results" })).toHaveAttribute("href", "/games/quiet-sage-room/results");
        const video = page.locator("video");
        await expect(video).toHaveAttribute("data-play-called", "true");
        await expect(page.getByRole("button", { name: "Play trailer", exact: true })).toBeVisible();
        await video.evaluate((video) => { video.dataset.allowPlay = "true"; });
        await page.getByRole("button", { name: "Play trailer", exact: true }).click();
        await expect(page.getByRole("button", { name: "Play trailer", exact: true })).toHaveCount(0);
        await page.getByRole("button", { name: "Sound on", exact: true }).click();
        await expect(video).toHaveJSProperty("muted", false);
        await page.reload({ waitUntil: "networkidle" });
        await expect(video).toBeVisible();
        await expect(video).not.toHaveAttribute("data-play-called", "true");
      } finally { await page.unrouteAll({ behavior: "wait" }); await context.close(); }
    }
  });

  test("collection routes stay scoped and production batches require exact selection", async ({ browser }) => {
    test.setTimeout(90_000);
    const context = await authenticatedContext(browser, fixture.completeJwt);
    const page = await context.newPage();
    const games = Array.from({ length: 60 }, (_, i) => ({
      id: `production-${i}`, slug: `episode-${i}`, status: "completed", playerCount: 6, currentRound: 4, maxRounds: 5, currentPhase: "END", alivePlayers: 1, eliminatedPlayers: 5,
      modelLabel: "Standard", visibility: i === 2 ? "unlisted" : "public", createdAt: new Date().toISOString(), hidden: false,
      completionSettlement: { state: "not_applicable" }, season: i === 0 ? { id: "s0", name: "Season 0", slug: "season-0" } : null,
      episode: { title: `Episode ${i}`, description: "A teaser", status: "unrequested", cast: [], frameOrder: [], locked: false, revision: 0, episodeNumber: null, coverUrl: null },
    }));
    const batches: Array<{ gameIds: string[]; preview: boolean; regenerate: boolean }> = [];
    const library: ProductionLibraryGame[] = games.map(game => ({
      id: game.id, slug: game.slug, gameKind: "influence", status: "completed",
      createdAt: game.createdAt, hidden: false, playerCount: game.playerCount,
      title: game.episode.title, namingStatus: game.episode.status, needsAttention: false, recovery: null,
      capabilities: { visualRead: false, sceneRepair: false, editorial: false, policy: false, resume: false,
        influenceRecovery: false, formRepair: false, episodeRead: true, episodeEdit: true, trailerRead: false, trailerRender: false },
    }));
    try {
      await routeAuthAccountOverride(page, () => ({ isAdmin: true, roles: ["admin", "producer"], permissions: ["view_admin", "manage_postgame_media"] }));
      await page.route("**/api/games", route => route.fulfill({ json: games }));
      await page.route("**/api/seasons", route => route.fulfill({ json: { schemaVersion: 1, seasons: [{
        id: "s0", name: "Season 0", slug: "season-0", status: "active", ratedPool: "free",
        admissionStartsAt: null, admissionClosesAt: null, finalizedAt: null,
      }] } }));
      await page.route("**/api/admin/games", route => route.fulfill({ json: games }));
      await page.route(/\/api\/admin\/production\/library(?:\?.*)?$/, route => {
        const query = new URL(route.request().url()).searchParams;
        const limit = Number(query.get("limit"));
        expect(limit).toBe(25);
        const matching = library.filter(game => game.slug.includes(query.get("search") ?? ""));
        return route.fulfill({ json: { items: matching.slice(0, limit), skippedInvalidPauses: 0,
          nextCursor: matching.length > limit ? "fixture-next-page" : null } satisfies ProductionLibraryPage });
      });
      await page.route(/\/api\/admin\/games\/production-\d+\/episode$/, route => {
        const id = new URL(route.request().url()).pathname.split("/").at(-2);
        const game = games.find(game => game.id === id);
        if (!game) return route.fulfill({ status: 404, json: { error: "Game not found" } });
        return route.fulfill({ json: { episode: game.episode } });
      });
      await page.route("**/api/admin/episodes/backfill", route => {
        const body = route.request().postDataJSON(); batches.push(body);
        return route.fulfill({ json: { gameIds: body.gameIds, calls: body.gameIds.length, skipped: 0, queued: !body.preview } });
      });
      await page.goto(`${servers.webUrl}/games`, { waitUntil: "networkidle" });
      await page.getByLabel("Search games", { exact: true }).fill(" ");
      await expect(page.getByRole("button", { name: "Backfill missing titles" })).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Edit episode", exact: true })).toHaveCount(0);
      await expect(page.getByRole("region", { name: "Active season", exact: true }).getByRole("link", { name: "View all" })).toHaveAttribute("href", "/games/season/season-0");
      await expect(page.getByTestId("episode-card")).toHaveCount(59);
      await expect(page.getByRole("heading", { name: "Episode 2", exact: true })).toHaveCount(0);
      await page.getByLabel("Search games").fill("Episode 20");
      await expect(page.getByTestId("episode-card")).toHaveCount(1);
      await expect(page.getByRole("heading", { name: "Episode 20", exact: true })).toBeVisible();
      for (const [path, expected] of [["season/season-0", "Episode 0"]]) {
        await page.goto(`${servers.webUrl}/games/${path}`, { waitUntil: "networkidle" });
        await page.getByLabel("Search games", { exact: true }).fill(" ");
        await expect(page.getByTestId("episode-card")).toHaveCount(1);
        await expect(page.getByTestId("episode-card").getByRole("heading", { name: expected, exact: true })).toBeVisible();
        await page.reload({ waitUntil: "networkidle" });
        await page.getByLabel("Search games", { exact: true }).fill(" ");
        await expect(page.getByTestId("episode-card")).toHaveCount(1);
      }
      await page.goto(`${servers.webUrl}/games/public`, { waitUntil: "networkidle" });
      await page.getByLabel("Search games", { exact: true }).fill(" ");
      await expect(page.getByTestId("episode-card")).toHaveCount(58);
      await page.goto(`${servers.webUrl}/admin/games`);
      await expect(page.getByRole("heading", { name: "Influence Admin", exact: true })).toBeVisible();
      await page.goto(`${servers.webUrl}/admin/production`, { waitUntil: "networkidle" });
      await expect(page.getByRole("heading", { name: "Production Studio" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Review naming batch" })).toBeDisabled();
      await expect(page.getByRole("checkbox", { name: /^Select episode-/ })).toHaveCount(25);
      await expect(page.getByRole("checkbox", { name: "Select episode-40", exact: true })).toHaveCount(0);
      await page.getByRole("checkbox", { name: "Select episode-0", exact: true }).check();
      await page.getByRole("searchbox", { name: "Search production" }).fill("episode-1");
      await expect(page.getByRole("button", { name: "Review naming batch" })).toBeDisabled();
      await expect(page.getByRole("checkbox", { name: "Select episode-0", exact: true })).toHaveCount(0);
      await page.getByRole("checkbox", { name: "Select episode-1", exact: true }).check();
      await page.getByRole("button", { name: "Review naming batch" }).click();
      await expect(page.getByRole("button", { name: "Queue 1 naming requests" })).toBeVisible();
      expect(batches).toEqual([{ gameIds: ["production-1"], regenerate: false, preview: true }]);
      await page.getByRole("button", { name: "Queue 1 naming requests" }).click();
      await expect(page.getByText("1 naming requests queued; 0 skipped because their state changed.")).toBeVisible();
      expect(batches[1]).toEqual({ gameIds: ["production-1"], regenerate: false, preview: false });
    } finally { await page.unrouteAll({ behavior: "wait" }); await context.close(); }
  });

  test("uses ordinary sign-in copy without making Privy an onboarding step", async ({ page }) => {
    await page.goto(servers.webUrl, { waitUntil: "domcontentloaded" });

    await expect(page.getByRole("button", { name: "Sign in", exact: true }))
      .toBeVisible();
    await expect(page.getByText("Sign in with Privy", { exact: true }))
      .toHaveCount(0);
  });

  test("renders the same anonymous public profile by handle and UUID without private data", async ({
    page,
  }) => {
    const webUrl = servers.webUrl;
    const handleResponse = await page.goto(
      `${webUrl}/profile/${fixture.handle}`,
      { waitUntil: "networkidle", timeout: 60_000 },
    );
    expect(handleResponse?.status()).toBe(200);
    await expect(page.getByRole("heading", { name: "E2E Flick", level: 1 }))
      .toBeVisible();
    await expect(page.getByRole("heading", { name: "Saved competitors", level: 2 }))
      .toBeVisible();
    await expect(page.getByRole("heading", { name: "Vesper E2E", level: 3 }))
      .toBeVisible();
    await expect(page.getByRole("heading", { name: "Quartz E2E", level: 3 }))
      .toBeVisible();
    await expect(page.getByText("No public results yet.", { exact: true }))
      .toBeVisible();
    await expect(page.locator('link[rel="canonical"]'))
      .toHaveAttribute("href", new RegExp(`/profile/${fixture.handle}$`));

    const uuidResponse = await page.goto(
      `${webUrl}/profile/${fixture.publicId}`,
      { waitUntil: "networkidle", timeout: 60_000 },
    );
    expect(uuidResponse?.status()).toBe(200);
    await expect(page.getByRole("heading", { name: "E2E Flick", level: 1 }))
      .toBeVisible();
    await expect(page.locator('link[rel="canonical"]'))
      .toHaveAttribute("href", new RegExp(`/profile/${fixture.handle}$`));

    const apiResponse = await fetch(
      `${servers.apiUrl}/api/players/${fixture.handle}`,
    );
    expect(apiResponse.status).toBe(200);
    const body = await apiResponse.json();
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain(PRIVATE_SENTINEL);
    expect(serialized).not.toContain(fixture.walletAddress);
    assertNoForbiddenPublicKeys(body);
    await expect(page.getByText(PRIVATE_SENTINEL, { exact: false })).toHaveCount(0);
  });

  test("supports hover transfer and keyboard dismissal on a profile portrait", async ({
    page,
  }) => {
    await page.goto(
      `${servers.webUrl}/profile/${fixture.handle}`,
      { waitUntil: "networkidle", timeout: 60_000 },
    );
    const trigger = page.getByRole("button", {
      name: "View Vesper E2E portrait and stats",
    });
    await trigger.hover();
    const tooltip = page.getByRole("tooltip");
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toContainText("1");
    await tooltip.hover();
    await expect(tooltip).toBeVisible();

    await trigger.focus();
    await expect(tooltip).toBeVisible();
    await trigger.press("Escape");
    await expect(tooltip).toBeHidden();
    await expect(trigger).toBeFocused();
  });

  test("pins and dismisses the preview on touch inside a narrow viewport", async ({
    browser,
  }) => {
    const context = await identityContext(browser, {
      hasTouch: true,
      isMobile: true,
      viewport: { width: 390, height: 844 },
    });
    const page = await context.newPage();
    try {
      await page.goto(
        `${servers.webUrl}/profile/${fixture.handle}`,
        { waitUntil: "networkidle", timeout: 60_000 },
      );
      const trigger = page.getByRole("button", {
        name: "View Vesper E2E portrait and stats",
      });
      await trigger.click();
      const tooltip = page.getByRole("tooltip");
      await expect(tooltip).toBeVisible();
      const bounds = await tooltip.boundingBox();
      expect(bounds).not.toBeNull();
      expect(bounds!.x).toBeGreaterThanOrEqual(0);
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390);

      await page.getByRole("heading", { name: "E2E Flick", level: 1 }).click();
      await expect(tooltip).toBeHidden();
    } finally {
      await context.close();
    }
  });

  test("requires terms and identity without a global queue prompt", async ({
    browser,
  }) => {
    const context = await authenticatedContext(browser, fixture.requiredJwt);
    const page = await context.newPage();
    try {
      await page.goto(`${servers.webUrl}/dashboard`, {
        waitUntil: "networkidle",
        timeout: 60_000,
      });
      await expect(page.getByRole("heading", { name: "Review and accept" })).toBeVisible();
      await page.getByRole("checkbox").check();
      await page.getByRole("button", { name: "Accept and continue" }).click();
      const dialog = page.getByRole("dialog", {
        name: "Choose how players know you",
      });
      await expect(dialog).toBeVisible();
      await expect(dialog.getByRole("button", { name: "Not now" })).toHaveCount(0);

      await dialog.getByLabel("Display name").fill("Required Player");
      await dialog.getByLabel("Handle").fill("required-player");
      await dialog.getByRole("button", { name: "Create public profile" }).click();
      await expect(dialog).toBeHidden();
      await page.waitForTimeout(3_500);
      await expect(page.getByRole("dialog", { name: "Play for Free" })).toHaveCount(0);
      await expect(page.getByRole("link", { name: "Create your first agent", exact: true })).toBeVisible();
    } finally {
      await context.close();
    }
  });

  test("does not show the acquisition modal after onboarding when Daily Free is unavailable", async ({ browser }) => {
    test.setTimeout(60_000);
    const context = await authenticatedContext(browser, fixture.noQueueJwt);
    const page = await context.newPage();
    try {
      // Model the gap between seasons without changing the shared identity fixture.
      await page.route("**/api/free-queue", async (route) => {
        const response = await route.fetch();
        await route.fulfill({
          response,
          json: { ...await response.json(), acceptingSeasonId: null, promptEligible: false },
        });
      });
      await page.goto(`${servers.webUrl}/dashboard`, { waitUntil: "networkidle" });
      await page.getByRole("checkbox").check();
      await page.getByRole("button", { name: "Accept and continue" }).click();
      const profile = page.getByRole("dialog", { name: "Choose how players know you" });
      await profile.getByLabel("Display name").fill("No Queue Player");
      await profile.getByLabel("Handle").fill("no-queue-player");
      await profile.getByRole("button", { name: "Create public profile" }).click();
      await expect(profile).toBeHidden();
      await page.waitForTimeout(3_500);
      await expect(page.getByRole("dialog", { name: "Create your first Agent" })).toHaveCount(0);
      await expect(page.getByRole("dialog", { name: "Play for Free" })).toHaveCount(0);
      // Explicit character creation remains available; only the automatic prompt is suppressed.
      await page.getByRole("link", { name: "Create your first agent", exact: true }).click();
      await expect(page).toHaveURL(`${servers.webUrl}/agents/create`, { timeout: 30_000 });
    } finally {
      await context.close();
    }
  });

  test("guides character approval and headshot confirmation on desktop and mobile", async ({ browser }) => {
    test.setTimeout(120_000);
    for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
      const context = await authenticatedContext(browser, fixture.completeJwt);
      const page = await context.newPage();
      await page.setViewportSize(viewport);
      const sourceUrl = `${servers.webUrl}/creation-fixture.svg`;
      const character = { name: "Mira Vale", gender: "female", personaKey: "diplomat", personality: "A warm diplomat with a long memory and a secret fear of betrayal. She listens carefully, records promises, and tests trust through small favors.", backstory: "An exiled ambassador building a new coalition.", strategyStyle: "Build trust before asking for a decisive vote.", werewolfStrategyStyle: "Compare public claims before choosing a suspect.", performanceInstructions: "Quiet, precise gestures.", visualDesign: "A blue dragon in a gold coat.", introQuips: ["A promise is a beginning.", "I remember our deal.", "Tea before betrayal?"] };
      const imageReady = Promise.withResolvers<void>();
      const selectedTraitIds = ["gender-non-binary"];
      let turnCount = 0;
      let currentPersonality = character.personality;
      let currentStrategyStyle = character.strategyStyle;
      let imageRequests = 0;
      let imageRequestId = "";
      let imageAvailable = false;
      let exported: Record<string, unknown> | null = null;
      try {
        await page.route("**/creation-fixture.svg", route => route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="900"><rect width="600" height="900" fill="#333950"/><circle cx="300" cy="165" r="85" fill="#8faee0"/><rect x="175" y="270" width="250" height="480" rx="60" fill="#d0a646"/></svg>' }));
        await page.route("**/api/agent-profiles/creation-turn", route => {
          const body = route.request().postDataJSON() as {
            message: string;
            creationTraitIds?: string[];
            sections?: string[];
          };
          turnCount++;
          if (turnCount === 1) {
            expect(body.creationTraitIds).toEqual(selectedTraitIds);
            return route.fulfill({
              json: {
                action: "update_character",
                reply: "Mira Vale is ready. Tell me what to tweak or press ↑ to bring her to life.",
                profile: character,
                updatedFields: ["name", "personality", "backstory", "strategyStyle", "werewolfStrategyStyle", "performanceInstructions", "visualDesign"],
              },
            });
          }
          if (body.sections?.includes("personality")) {
            currentPersonality = "A suspicious diplomat who verifies every promise.";
            return route.fulfill({
              json: {
                action: "update_character",
                reply: "Sharpened Mira's instincts so she verifies every promise.",
                profile: { ...character, personality: currentPersonality, strategyStyle: currentStrategyStyle },
                updatedFields: ["personality"],
              },
            });
          }
          if (body.sections?.includes("strategyStyle")) {
            currentStrategyStyle = "Be more patient with allies.";
            return route.fulfill({
              json: {
                action: "update_character",
                reply: "Updated Mira's Influence strategy.",
                profile: { ...character, personality: currentPersonality, strategyStyle: currentStrategyStyle },
                updatedFields: ["strategyStyle"],
              },
            });
          }
          return route.fulfill({
            json: {
              action: "bring_to_life",
              reply: "Mira steps onto the stage in a gold coat.",
              profile: { ...character, personality: currentPersonality, strategyStyle: currentStrategyStyle, visualDesign: "A blue dragon in a gold coat." },
              updatedFields: ["visualDesign"],
            },
          });
        });
        await page.route("**/api/agent-profiles/visual-reference", async route => {
          imageRequests++;
          imageRequestId = route.request().postDataJSON().requestId;
          await imageReady.promise;
          imageAvailable = true;
          await route.fulfill({ json: { id: imageRequestId, status: "queued", stage: "waiting" } });
        });
        await page.route("**/api/agent-profiles/visual-references/**", route => {
          if (route.request().method() === "POST") return route.fulfill({ json: { ok: true } });
          if (!imageAvailable) return route.fulfill({ status: 404, json: { error: "Not found" } });
          return route.fulfill({ json: { status: "ready", stage: "ready", createdAt: new Date().toISOString(), result: { requestId: imageRequestId, fullBodyReferenceUrl: sourceUrl, width: 600, height: 900, avatarUrl: sourceUrl, portraitCrop: { sourceUrl, x: 0.2, y: 0.02, width: 0.6, height: 0.4 }, cropWarning: null, headSuggestion: { sourceUrl, sourceHash: "a".repeat(64), sourceWidth: 600, sourceHeight: 900, rect: { x: 0.36, y: 0.09, width: 0.28, height: 0.2 } } } } });
        });
        await page.route("**/api/agent-profiles/portrait-crop", route => {
          const { headRectangle, ...portraitCrop } = route.request().postDataJSON();
          exported = portraitCrop;
          return route.fulfill({ json: { avatarUrl: sourceUrl, portraitCrop, headPosition: { sourceUrl, sourceHash: "a".repeat(64), sourceWidth: 600, sourceHeight: 900, rect: headRectangle } } });
        });
        await page.goto(`${servers.webUrl}/agents/create`, { waitUntil: "networkidle" });
        // Creation should remain usable without a global queue prompt.
        await page.evaluate(() => window.dispatchEvent(new Event("free-queue:changed")));
        await page.waitForTimeout(3500);
        await expect(page.getByRole("dialog", { name: "Play for Free", exact: true })).toHaveCount(0);
        const composer = page.getByLabel("Message the character assistant", { exact: true });
        await expect(page.getByRole("dialog", { name: "Character ideas", exact: true })).toHaveCount(0);
        await page.getByRole("button", { name: "Character ideas", exact: true }).click();
        const ideasPopover = page.getByRole("dialog", { name: "Character ideas", exact: true });
        await expect(ideasPopover).toBeVisible();
        await expect(ideasPopover.getByText("Interests", { exact: true })).toHaveCount(0);
        await expect(ideasPopover.getByText("Origin", { exact: true })).toHaveCount(1);
        await ideasPopover.getByRole("button", { name: "Add Non-binary ingredient", exact: true }).click();
        await expect(page.getByRole("button", { name: "Remove Non-binary ingredient", exact: true })).toBeVisible();
        const background = ideasPopover.getByRole("group", { name: "Background suggestions" });
        for (let index = 0; index < 2; index++) {
          const button = background.getByRole("button").first();
          const label = await button.innerText();
          selectedTraitIds.push(ALL_AGENT_CREATION_TRAITS.find(trait => trait.label === label)!.id);
          await button.click();
          await expect(page.getByRole("button", { name: `Remove ${label} ingredient`, exact: true })).toBeVisible();
        }
        await page.screenshot({ path: `/tmp/agent-starter-pills-${viewport.width}.png` });
        await page.getByRole("button", { name: "Send", exact: true }).click();
        await expect(page.getByRole("button", { name: "Bring Mira Vale to life", exact: true })).toBeEnabled();
        await page.getByRole("button", { name: "Revise Name", exact: true }).click();
        const nameReader = page.getByRole("dialog", { name: "Name", exact: true });
        await expect(nameReader.getByRole("textbox", { name: "Name" })).toHaveValue("Mira Vale");
        await nameReader.getByRole("button", { name: "Cancel", exact: true }).click();
        await expect(page.getByRole("button", { name: "Remove change Name" })).toHaveCount(0);
        await page.getByRole("button", { name: "Revise Character prompt", exact: true }).click();
        const reader = page.getByRole("dialog", { name: "Character prompt", exact: true });
        await expect(reader.getByText(character.personality, { exact: true })).toBeVisible();
        expect((await reader.boundingBox())!.height).toBeLessThan(viewport.height);
        await page.screenshot({ path: `/tmp/character-section-reader-${viewport.width}.png` });
        await reader.getByRole("button", { name: "Refine", exact: true }).click();
        await expect(reader).toBeHidden();
        await expect(composer).toBeFocused();
        await expect(page.getByRole("button", { name: "Remove change Character prompt" })).toBeVisible();
        await composer.fill("No, make her suspicious");
        await page.getByRole("button", { name: "Send", exact: true }).click();
        await expect(page.getByRole("button", { name: "Revise Character prompt", exact: true })).toContainText("A suspicious diplomat who verifies every promise.");
        await page.getByRole("button", { name: "Look & style", exact: true }).click();
        const lookPopover = page.getByRole("dialog", { name: "Look & style ingredients", exact: true });
        await expect(lookPopover).toBeVisible();
        const form = lookPopover.getByRole("group", { name: "Character form suggestions" }).getByRole("button").first();
        const formLabel = await form.innerText();
        await form.click();
        await expect(page.getByRole("button", { name: `Remove ${formLabel} ingredient`, exact: true })).toBeVisible();
        await composer.fill("A blue dragon in a gold coat");
        await page.screenshot({ path: `/tmp/agent-visual-tags-${viewport.width}.png` });
        const shellBounds = await page.locator(".agent-creation-composer-shell").boundingBox();
        const inputBounds = await composer.boundingBox();
        const sendBounds = await page.getByRole("button", { name: "Send", exact: true }).boundingBox();
        expect(shellBounds && inputBounds && sendBounds && sendBounds.x >= inputBounds.x + inputBounds.width - 1 && sendBounds.x + sendBounds.width <= shellBounds.x + shellBounds.width + 1).toBeTruthy();
        await page.getByRole("button", { name: "Send", exact: true }).click();
        const stage = page.getByRole("region", { name: "Revealing Mira Vale", exact: true });
        await expect(stage).toBeVisible();
        await expect(stage).toHaveAttribute("data-contestant-reveal-stage", "true");
        await page.screenshot({ path: `/tmp/character-formation-${viewport.width}.png` });
        await page.emulateMedia({ reducedMotion: "reduce" });
        await expect(stage).toHaveAttribute("data-reveal-phase", "backstage_hold");
        await page.screenshot({ path: `/tmp/character-formation-reduced-${viewport.width}.png` });
        imageReady.resolve();
        await expect(stage).toHaveAttribute("data-reveal-phase", "revealed", { timeout: 15_000 });
        await page.getByRole("button", { name: "Refine in Studio", exact: true }).click();
        await page.emulateMedia({ reducedMotion: "no-preference" });
        await expect(page.getByText("Artwork ready", { exact: true })).toBeVisible();
        await page.getByRole("button", { name: "Select", exact: true }).click();
        const dialog = page.getByRole("dialog", { name: "Headshot preview" });
        await expect(dialog).toBeVisible();
        await expect(dialog.getByRole("button", { name: "Head", exact: true })).toBeVisible();
        await expect(dialog.getByRole("button", { name: "Confirm", exact: true })).toBeEnabled();
        await dialog.getByText("Precise adjustments", { exact: true }).click();
        const frame = dialog.getByRole("slider", { name: "Frame size", exact: true });
        const originalFrameSize = await frame.inputValue();
        const cropBox = dialog.getByLabel("Portrait box; drag to move");
        const originalOrigin = await cropBox.boundingBox();
        const confirm = dialog.getByRole("button", { name: "Confirm", exact: true });
        const beforeWarning = await confirm.evaluate(element => element.getBoundingClientRect().top + (element.closest("dialog")?.scrollTop ?? 0));
        await frame.evaluate(element => { (element as HTMLInputElement).value = "32"; element.dispatchEvent(new Event("input", { bubbles: true })); });
        expect(await cropBox.boundingBox()).toMatchObject({ x: originalOrigin!.x, y: originalOrigin!.y });
        await expect(dialog.getByRole("img", { name: "Head outside portrait crop" })).toBeVisible();
        await expect(confirm).toBeDisabled();
        const duringWarning = await confirm.evaluate(element => element.getBoundingClientRect().top + (element.closest("dialog")?.scrollTop ?? 0));
        expect(duringWarning).toBeCloseTo(beforeWarning, 1);
        await page.screenshot({ path: `/tmp/crop-warning-${viewport.width}.png` });
        await frame.evaluate((element, value) => { (element as HTMLInputElement).value = value; element.dispatchEvent(new Event("input", { bubbles: true })); }, originalFrameSize);
        await expect(dialog.getByRole("img", { name: "Head outside portrait crop" })).toHaveCount(0);
        await expect(confirm).toBeEnabled();
        await dialog.getByText("Precise adjustments", { exact: true }).click();
        const dialogBounds = await dialog.boundingBox();
        expect(dialogBounds?.height).toBe(viewport.height);
        await page.screenshot({ path: `/tmp/agent-auto-crop-${viewport.width}.png` });
        if (viewport.width < 500) {
          const box = dialog.getByLabel("Portrait box; drag to move");
          await expect(box).toBeVisible();
          const rect = await box.boundingBox();
          if (!rect) throw new Error("Portrait box has no bounds");
          // Native touch events exercise pointer capture and touch-action, not synthetic DOM events.
          const cdp = await context.newCDPSession(page);
          await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }] });
          await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: rect.x + rect.width / 2 + 4, y: rect.y + rect.height / 2 + 4 }] });
          await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
          const corner = await dialog.getByLabel("Resize portrait box").boundingBox();
          if (!corner) throw new Error("Portrait resize handle has no bounds");
          await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: corner.x + 8, y: corner.y + 8 }] });
          await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: corner.x + 13, y: corner.y + 13 }] });
          await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
          await cdp.detach();
          await dialog.getByRole("button", { name: "Head", exact: true }).click();
          const head = await dialog.getByLabel("Head box; drag to move").boundingBox();
          if (!head) throw new Error("Head box has no bounds");
          await page.mouse.move(head.x + head.width / 2, head.y + head.height / 2);
          await page.mouse.down(); await page.mouse.move(head.x + head.width / 2 + 3, head.y + head.height / 2 + 3); await page.mouse.up();
          const headCorner = await dialog.getByLabel("Resize head box").boundingBox();
          if (!headCorner) throw new Error("Head resize handle has no bounds");
          await page.mouse.move(headCorner.x + 8, headCorner.y + 8);
          await page.mouse.down(); await page.mouse.move(headCorner.x + 6, headCorner.y + 6); await page.mouse.up();
          await page.screenshot({ path: "/tmp/agent-crop-mobile.png", fullPage: false });
        }
        await dialog.getByRole("button", { name: "Confirm", exact: true }).click();
        await expect(dialog).toBeHidden();
        const reviewDialog = page.getByRole("dialog", { name: "Review character", exact: true });
        await expect(reviewDialog).toBeVisible();
        await reviewDialog.getByRole("button", { name: "Back", exact: true }).click();
        await expect(reviewDialog).toBeHidden();
        expect(exported).not.toBeNull();
        if (viewport.width < 500) {
          expect(Number(exported?.["x"])).toBeGreaterThan(0.2);
          expect(Number(exported?.["width"])).toBeGreaterThan(0.6);
        }
        await expect(page.getByRole("button", { name: "Review", exact: true })).toBeEnabled();
        await page.getByRole("button", { name: "Revise Influence strategy", exact: true }).click();
        await page.getByRole("dialog", { name: "Influence strategy", exact: true }).getByRole("button", { name: "Refine", exact: true }).click();
        await composer.fill("Be more patient with allies");
        await page.getByRole("button", { name: "Send", exact: true }).click();
        await expect(page.getByRole("button", { name: "Revise Influence strategy", exact: true })).toContainText("Be more patient with allies.");
        await expect(page.getByRole("button", { name: "Review", exact: true })).toBeEnabled();
        expect(imageRequests).toBe(1);
        // Appearance generation must not replace the approved character prompt.
        await expect(page.getByRole("button", { name: "Revise Character prompt", exact: true })).toContainText("A suspicious diplomat who verifies every promise.");
        await page.getByRole("button", { name: "Advanced", exact: true }).click();
        await expect(page.locator("#agent-personality")).toHaveValue("A suspicious diplomat who verifies every promise.");
        await expect(page.locator("#agent-name")).toHaveValue("Mira Vale");
        await page.getByRole("button", { name: "Cancel", exact: true }).click();
        await page.getByRole("dialog", { name: "Discard draft?" }).getByRole("button", { name: "Discard", exact: true }).click();
        await page.waitForURL(/\/dashboard/);
      } finally { imageReady.resolve(); await context.close(); }
    }
  });

  test("lets a pre-cutoff user open and defer profile onboarding from the CTA rail while keeping recovery visible", async ({
    browser,
  }) => {
    const firstContext = await authenticatedContext(browser, fixture.deferrableJwt);
    const firstPage = await firstContext.newPage();
    try {
      await firstPage.goto(`${servers.webUrl}/dashboard`, {
        waitUntil: "networkidle",
        timeout: 60_000,
      });
      const dialog = firstPage.getByRole("dialog", {
        name: "Choose how players know you",
      });
      await expect(dialog).toHaveCount(0);

      const inlineCta = firstPage.getByTestId("house-cta-inline");
      await expect(inlineCta).toHaveAttribute("data-cta-kind", "create_first_agent");
      await inlineCta.getByRole("button", { name: "Not now" }).click();

      await expect(inlineCta).toHaveAttribute("data-cta-kind", "complete_public_profile");
      await inlineCta.getByRole("button", { name: "Set public profile" }).click();
      await expect(dialog).toBeVisible();
      await dialog.getByRole("button", { name: "Not now" }).click();
      await expect(dialog).toBeHidden();

      await inlineCta.getByRole("button", { name: "Not now" }).click();
      await expect(inlineCta).toHaveCount(0);
      await expect(firstPage.getByRole("button", { name: "Complete profile →" })).toBeVisible();

      await firstPage.getByRole("button", { name: /Settings/ }).click();
      await expect(firstPage.getByRole("button", {
        name: "Complete your public profile",
      })).toBeVisible();
    } finally {
      await firstContext.close();
    }

    const freshContext = await authenticatedContext(browser, fixture.deferrableJwt);
    const freshPage = await freshContext.newPage();
    try {
      await freshPage.goto(`${servers.webUrl}/dashboard`, {
        waitUntil: "networkidle",
        timeout: 60_000,
      });
      await expect(freshPage.getByRole("dialog", {
        name: "Choose how players know you",
      })).toHaveCount(0);
      const freshCta = freshPage.getByTestId("house-cta-inline");
      await expect(freshCta).toHaveAttribute("data-cta-kind", "create_first_agent");
      await freshCta.getByRole("button", { name: "Not now" }).click();
      await expect(freshCta).toHaveAttribute("data-cta-kind", "complete_public_profile");
    } finally {
      await freshContext.close();
    }
  });

  test("shares published agents from the dashboard and opens the link signed out", async ({ browser }) => {
    test.setTimeout(90_000);
    const owner = await authenticatedContext(browser, fixture.completeJwt);
    const visitor = await identityContext(browser);
    try {
      const page = await owner.newPage();
      await page.goto(`${servers.webUrl}/dashboard/agents`);
      const profile = page.getByRole("link", { name: "View Vesper E2E public profile" });
      await expect(profile).toHaveAttribute("href", /^\/agents\/[^/]+$/);
      const target = (await profile.getAttribute("href"))!;
      await page.getByRole("button", { name: "Share Vesper E2E profile" }).click();
      const link = page.getByRole("textbox", { name: "House share link" });
      await expect(link).toHaveValue(/\/s\/[A-Za-z0-9]{10}$/);
      const sharedUrl = await link.inputValue();

      const signedOut = await visitor.newPage();
      const preview = await signedOut.request.get(sharedUrl);
      expect(preview.status()).toBe(200);
      const html = await preview.text();
      expect(html).toContain("Vesper E2E — The House");
      expect(html).toContain(`${target}/card-image`);
      await signedOut.goto(sharedUrl);
      // The isolated Next dev server compiles /agents/[id] on its first visit after /s/[code] redirects.
      await expect(signedOut).toHaveURL(`${servers.webUrl}${target}`, { timeout: 30_000 });
      await expect(signedOut.getByRole("heading", { name: "Vesper E2E", level: 1 })).toBeVisible({ timeout: 15_000 });
      await expect(signedOut.getByRole("textbox", { name: "Describe an update to Vesper E2E" })).toHaveCount(0);
      await signedOut.getByRole("button", { name: "Share Vesper E2E profile" }).click();
      const publicShare = signedOut.getByRole("dialog", { name: "Share Vesper E2E profile" });
      const publicLink = publicShare.getByRole("textbox", { name: "House share link" });
      await expect(publicLink).toHaveValue(/\/s\/[A-Za-z0-9]{10}$/);
      const publicSharedUrl = await publicLink.inputValue();
      expect(publicSharedUrl).not.toBe(sharedUrl);
      const publicPreview = await signedOut.request.get(publicSharedUrl);
      expect(publicPreview.status()).toBe(200);
      expect(await publicPreview.text()).toContain(`${target}/card-image`);
      await visitor.grantPermissions(["clipboard-read", "clipboard-write"]);
      await publicShare.getByRole("button", { name: "Copy link" }).click();
      await expect(publicShare.getByText("Link copied.")).toBeVisible();
      expect(await signedOut.evaluate(() => navigator.clipboard.readText())).toBe(publicSharedUrl);

      await page.getByRole("button", { name: "Close share" }).click();
      await profile.click();
      await expect(page.getByRole("textbox", { name: "Describe an update to Vesper E2E" })).toBeVisible();
    } finally {
      await visitor.close();
      await owner.close();
    }
  });

  test("architect carousel advances, supports manual navigation, and respects reduced motion", async ({ page }) => {
    test.setTimeout(60_000);
    await page.goto(`${servers.webUrl}/profile/${fixture.handle}`);
    const carousel = page.getByRole("region", { name: "Agents in the spotlight" });
    await expect(carousel.getByRole("heading", { name: "Vesper E2E" })).toBeVisible();
    await carousel.evaluate(element => {
      const record = { observed: false };
      (window as unknown as { __carouselTransformTransition?: { observed: boolean } }).__carouselTransformTransition = record;
      element.addEventListener("transitionrun", event => {
        if (event.propertyName !== "transform") return;
        const target = event.target instanceof Element ? event.target : null;
        if (!target?.matches('[data-position="current"]')) return;
        if (target.getAnimations().some(animation => animation instanceof CSSTransition && animation.transitionProperty === "transform")) {
          record.observed = true;
        }
      });
    });
    await expect(carousel.getByRole("heading", { name: "Quartz E2E" })).toBeVisible({ timeout: 12000 });
    const currentSlide = carousel.locator('[data-position="current"]');
    await expect.poll(() => currentSlide.evaluate(element =>
      Boolean((window as unknown as { __carouselTransformTransition?: { observed: boolean } }).__carouselTransformTransition?.observed)
      || element.getAnimations().some(animation =>
        animation instanceof CSSTransition && animation.transitionProperty === "transform",
      ),
    ), { timeout: 1000 }).toBe(true);
    await carousel.getByRole("button", { name: "Pause carousel" }).click();
    await carousel.getByRole("button", { name: "Previous agent" }).click();
    await expect(carousel.getByRole("heading", { name: "Vesper E2E" })).toBeVisible();
    await expect(carousel.getByRole("button", { name: "Play carousel" })).toBeVisible();

    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await expect(carousel.getByRole("button", { name: "Play carousel" })).toBeVisible();
    const record = page.getByRole("heading", { name: "Influence competitive record" });
    const recordTop = () => record.evaluate(element => element.getBoundingClientRect().top + window.scrollY);
    const before = await recordTop();
    await carousel.getByRole("button", { name: "Next agent" }).click();
    await expect(carousel.getByRole("heading", { name: "Quartz E2E" })).toBeVisible();
    await expect(currentSlide).toHaveCSS("transition-duration", "0s");
    expect(await recordTop()).toBeCloseTo(before);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  });

  test("touch carousel swipes through the whole roster with one artwork per onstage agent", async ({ browser }) => {
    test.setTimeout(60_000);
    const context = await identityContext(browser, { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, reducedMotion: "no-preference" });
    const birchArtwork = Promise.withResolvers<void>();
    try {
      const page = await context.newPage();
      const client = await context.newCDPSession(page);
      const requests: string[] = [];
      page.on("request", request => requests.push(new URL(request.url()).pathname));
      await page.route(url => url.pathname === "/api/public/agents/carousel-birch/art", async route => {
        await birchArtwork.promise;
        await route.continue();
      });
      await page.goto(`${servers.webUrl}/profile/e2e-carousel`, { waitUntil: "domcontentloaded" });
      const carousel = page.getByRole("region", { name: "Agents in the spotlight" });
      await carousel.getByRole("button", { name: "Pause carousel" }).tap();
      const stage = carousel.getByRole("button", { name: "Play carousel" });
      const slide = (position: string) => carousel.locator(`[data-position="${position}"]`);
      await expect(carousel.getByRole("heading")).toHaveText("Atlas E2E");
      await expect(carousel.getByRole("button", { name: "Next agent" })).toHaveCSS("clip-path", "inset(50%)");
      await expect(stage).toBeVisible();
      await expect(slide("current").locator("img")).toHaveAttribute("src", /\/api\/public\/agents\/carousel-atlas\/art/);
      await expect(slide("previous").locator("img")).toHaveAttribute("src", /\/avatars\/personas\/wildcard\.png$/);
      await expect(slide("next").locator("img")).toHaveAttribute("src", /\/api\/public\/agents\/carousel-birch\/art/);
      await expect(slide("next").locator("img[data-artwork-settled]")).toHaveCount(0);
      await expect(slide("ahead").locator("img[data-artwork-settled]")).toHaveAttribute("src", /\/observer\.png$/);
      await expect(slide("behind").locator("img[data-artwork-settled]")).toHaveAttribute("src", /\/social\.png$/);
      await expect(slide("ahead")).toHaveCSS("opacity", "0");
      await expect(slide("behind")).toHaveCSS("opacity", "0");
      await expect(carousel.locator("[data-position] img")).toHaveCount(5);
      await expect.poll(() => requests.filter(path => path.endsWith("/art")).sort()).toEqual([
        "/api/public/agents/carousel-atlas/art", "/api/public/agents/carousel-birch/art",
      ]);

      const stageBox = (await stage.boundingBox())!;
      const gesture = async (dx: number, dy: number) => {
        const x = stageBox.x + stageBox.width * (dx < 0 ? .75 : .25);
        const y = stageBox.y + stageBox.height * .65;
        await client.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
        for (let step = 1; step <= 5; step++) {
          await client.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x + dx * step / 5, y: y + dy * step / 5 }] });
        }
        await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      };

      await gesture(-110, 0);
      await expect(carousel.getByRole("heading")).toHaveText("Atlas E2E");
      birchArtwork.resolve();

      for (const [index, [name, source]] of [
        ["Birch E2E", /\/api\/public\/agents\/carousel-birch\/art/], ["Cedar E2E", /\/observer\.png$/],
        ["Dune E2E", /\/loyalist\.png$/], ["Elm E2E", /\/social\.png$/], ["Fern E2E", /\/wildcard\.png$/],
        ["Atlas E2E", /\/api\/public\/agents\/carousel-atlas\/art/],
      ].entries()) {
        if (index > 0) await gesture(-110, 0);
        await expect(carousel.getByRole("heading")).toHaveText(name);
        await expect(slide("current").locator("img")).toHaveAttribute("src", source);
        await expect.poll(() => carousel.locator("[data-position]").evaluateAll(elements =>
          elements.every(element => element.getAnimations().length === 0),
        )).toBe(true);
        await expect(slide("current").locator("img")).toHaveAttribute("src", source);
        const images = await carousel.locator("[data-position] img").evaluateAll(elements => elements.map(element => element.getAttribute("src")));
        expect(images).toHaveLength(5);
        expect(new Set(images).size).toBe(5);
      }

      await gesture(110, 0);
      await expect(carousel.getByRole("heading")).toHaveText("Fern E2E");
      await expect(slide("current").locator("img")).toHaveCSS("mask-image", "none");
      await gesture(0, -105);
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
      await expect(carousel.getByRole("heading")).toHaveText("Fern E2E");
    } finally {
      birchArtwork.resolve();
      await context.close();
    }
  });

  test("dashboard and owned agent profile lead to one assistant request", async ({ browser }, testInfo) => {
    test.setTimeout(120_000);
    const context = await authenticatedContext(browser, fixture.completeJwt);
    const page = await context.newPage();
    const assistantRequests: string[] = [];
    try {
      await page.route("**/api/agent-profiles/creation-assistant", route => route.fulfill({ json: { command: "revise_character", reply: "" } }));
      await page.route("**/api/agent-profiles/edit-assistant", route => {
        assistantRequests.push(route.request().postDataJSON().message);
        return route.fulfill({ json: { tool: "clarify", message: "What should Arden prioritize?" } });
      });
      await page.route("**/api/agent-learning/eligible-inputs", route => route.fulfill({ json: {
        credit: { mode: "unlimited", balance: 1, nextAvailableAt: null, latestEligibleCompletion: null },
        profiles: [{
          agentProfileId: "agent-1",
          name: "Vesper E2E",
          gameKind: "influence",
          games: [],
          prompt: {
            threshold: 1,
            prominent: false,
            suppressedByDismissal: false,
            shouldSurfaceBanner: true,
            hasCompletedReviewOnRevision: false,
            freshGamesUntilNextNudge: 0,
          },
        }],
        recommendedAgentProfileId: "agent-1", prompt: { threshold: 1, prominent: false, suppressedByDismissal: false }, openReview: null,
      } }));
      await page.goto(`${servers.webUrl}/dashboard`, { waitUntil: "networkidle", timeout: 60_000 });
      await expect(page.getByRole("heading", { name: "Your agents" })).toBeVisible();
      await expect(page.getByRole("heading", { name: "Your game history" })).toBeVisible();
      const inlineCta = page.getByTestId("house-cta-inline");
      await expect(inlineCta).toHaveAttribute("data-cta-kind", "enter_season");
      await inlineCta.getByRole("button", { name: "Not now" }).click();
      await expect(inlineCta).toHaveAttribute("data-cta-kind", "coaching_review");
      await expect(inlineCta).toContainText("Vesper E2E");
      await expect(page.getByRole("heading", { name: "Recent Result" })).toHaveCount(0);
      await expect(page.getByRole("heading", { name: "Daily Free" })).toHaveCount(0);
      await page.screenshot({ path: testInfo.outputPath("house-dashboard-desktop.png"), fullPage: true });
      await page.getByRole("button", { name: /Settings/ }).click();
      await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
      const settings = page.getByRole("dialog", { name: "Settings" });
      await expect(settings.getByRole("heading", { name: "Sign-in methods" })).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath("house-dashboard-settings.png") });
      const passwordAction = settings.getByRole("button", { name: /Add email\/password|Reset password/ });
      if (await passwordAction.count()) {
        await passwordAction.click();
        await expect(settings).toBeHidden();
        const authDialog = page.getByRole("dialog", { name: "Influence authentication" });
        await expect(authDialog).toBeVisible();
        await authDialog.getByRole("button", { name: "Close authentication" }).click();
      } else {
        await expect(settings.getByText("New sign-in methods are temporarily unavailable.")).toBeVisible();
        await settings.getByRole("button", { name: "Close", exact: true }).click();
      }
      await page.setViewportSize({ width: 390, height: 844 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath("house-dashboard-mobile.png"), fullPage: true });
      await page.getByRole("link", { name: "Vesper E2E", exact: true }).first().click();
      const bar = page.getByRole("textbox", { name: /Describe an update to Vesper E2E/ });
      await expect(bar).toBeVisible({ timeout: 30_000 });
      await bar.fill("Make Vesper more patient.");
      await page.getByRole("button", { name: /Continue/ }).click();
      await expect(page).toHaveURL(/\/dashboard\/agents\/[^/]+\/edit\?profileRequest=1$/, { timeout: 30_000 });
      await expect.poll(() => assistantRequests.length).toBe(1);
      expect(assistantRequests).toEqual(["Make Vesper more patient."]);
      await expect(page.getByText("What should Arden prioritize?")).toBeVisible();
      await page.reload();
      await expect(page.getByRole("heading", { name: "Vesper E2E" })).toBeVisible();
      expect(assistantRequests).toHaveLength(1);
    } finally {
      await page.unrouteAll({ behavior: "wait" });
      await context.close();
    }
  });

  test("keeps collision recovery editable and hides an empty invite-code section", async ({
    browser,
  }) => {
    test.setTimeout(60_000);
    const collisionContext = await authenticatedContext(browser, fixture.collisionJwt);
    const collisionPage = await collisionContext.newPage();
    try {
      await collisionPage.goto(`${servers.webUrl}/dashboard`, {
        waitUntil: "networkidle",
        timeout: 60_000,
      });
      const dialog = collisionPage.getByRole("dialog", {
        name: "Choose how players know you",
      });
      await dialog.getByLabel("Display name").fill("Collision Player");
      const handle = dialog.getByLabel("Handle");
      await handle.click();
      await expect(handle).toHaveValue("collision-player-2");
      await handle.fill("collision-player");
      await handle.press("Tab");
      await expect(handle).toHaveValue("collision-player");
      await dialog.getByRole("button", { name: "Create public profile" }).click();
      await expect(dialog.getByRole("alert")).toContainText("handle is taken");
      await expect(handle).toHaveValue("collision-player");
      await expect(handle).toBeEditable();
    } finally {
      await collisionContext.close();
    }

    const completeContext = await authenticatedContext(browser, fixture.completeJwt);
    const completePage = await completeContext.newPage();
    try {
      await completePage.goto(`${servers.webUrl}/dashboard`, {
        waitUntil: "networkidle",
        timeout: 60_000,
      });
      await completePage.getByRole("button", { name: /Settings/ }).click();
      await expect(completePage.getByRole("heading", { name: "Invite Codes" }))
        .toHaveCount(0);
    } finally {
      await completeContext.close();
    }
  });
});

async function identityContext(browser: Browser, options: BrowserContextOptions = {}): Promise<BrowserContext> {
  const context = await browser.newContext(options);
  // Identity stories use a saved opt-out so the region-dependent analytics
  // notice cannot cover their controls. Consent behavior has its own coverage.
  await context.addInitScript(() => {
    localStorage.setItem("house:analytics-consent", JSON.stringify({ version: 1, analytics: false }));
  });
  return context;
}

async function authenticatedContext(
  browser: Browser,
  jwt: string,
): Promise<BrowserContext> {
  const context = await identityContext(browser);
  await context.addInitScript((token) => {
    localStorage.setItem("influence_session", token);
  }, jwt);
  return context;
}

function withJwtClaims(token: string, claims: Record<string, unknown>): string {
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("Expected a 3-segment JWT fixture");
  const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as Record<string, unknown>;
  const encoded = Buffer.from(JSON.stringify({ ...payload, ...claims }), "utf8").toString("base64url");
  return `${parts[0]}.${encoded}.${parts[2]}`;
}

async function routeAuthAccountOverride(
  page: Page,
  getOverride: () => Record<string, unknown>,
): Promise<void> {
  await page.route("**/api/auth/me", async (route) => {
    const response = await route.fetch();
    if (!response.ok()) {
      await route.fulfill({ response });
      return;
    }
    await route.fulfill({ response, json: { ...await response.json(), ...getOverride() } });
  });
  await page.route("**/api/auth/refresh", async (route) => {
    const response = await route.fetch();
    if (!response.ok()) {
      await route.fulfill({ response });
      return;
    }
    const payload = await response.json() as Record<string, unknown>;
    const override = getOverride();
    const user = payload.user && typeof payload.user === "object"
      ? { ...(payload.user as Record<string, unknown>), ...override }
      : payload.user;
    const account = payload.account && typeof payload.account === "object"
      ? { ...(payload.account as Record<string, unknown>), ...override }
      : payload.account;
    await route.fulfill({
      response,
      json: {
        ...payload,
        ...(user !== undefined ? { user } : {}),
        ...(account !== undefined ? { account } : {}),
      },
    });
  });
}

async function startLocalIdentityHarness(): Promise<{
  process: LocalHarnessProcess;
  harness: LocalIdentityHarness;
}> {
  return startLocalHarness<LocalIdentityHarness>({
    script: "packages/api/src/e2e/public-player-identity-harness.ts",
    readyPrefix: "E2E_IDENTITY_READY ",
    startupTimeoutMs: 100_000,
    errorLabel: "Local identity harness exited before it was ready.",
  });
}

async function stopLocalIdentityHarness(
  child: LocalHarnessProcess,
): Promise<void> {
  await stopLocalHarness(child);
}

function assertNoForbiddenPublicKeys(value: unknown): void {
  const forbidden = new Set([
    "id",
    "internalUserId",
    "userId",
    "ownerId",
    "walletAddress",
    "email",
    "personality",
    "backstory",
    "strategyStyle",
    "agentProfileId",
    "agentRevisionId",
    "currentRevisionId",
  ]);
  walkPublicValue(value, (key) => {
    expect(forbidden.has(key), `public response leaked key ${key}`).toBe(false);
  });
}

function walkPublicValue(
  value: unknown,
  visitKey: (key: string) => void,
): void {
  if (Array.isArray(value)) {
    for (const item of value) walkPublicValue(item, visitKey);
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    visitKey(key);
    walkPublicValue(child, visitKey);
  }
}
