import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { adminAccessResource } from "../app/admin/admin-session";

test("adminAccessResource normalizes Werewolf list query variants to one access family", () => {
  expect(adminAccessResource("/api/admin/werewolf")).toBe("/api/admin/werewolf");
  expect(adminAccessResource("/api/admin/werewolf?sort=most_watched&visibility=visible")).toBe("/api/admin/werewolf");
  expect(adminAccessResource("/api/admin/werewolf/game-123/costs")).toBe("/api/admin/werewolf/game-123");
});

test("Influence AdminPanel keeps recent pagination under Most watched and Werewolf GameList forwards sort and filters to the server", () => {
  const result = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `
        import { mock } from "bun:test";
        import { strict as assert } from "node:assert";
        import { Window } from "happy-dom";

        const dom = new Window({ url: "http://localhost/admin/games" });
        for (const name of ["window", "document", "navigator", "localStorage", "sessionStorage", "HTMLElement", "HTMLSelectElement", "Element", "Node", "Event"]) {
          Object.defineProperty(globalThis, name, { configurable: true, value: name === "window" ? dom : dom[name] });
        }

        let currentPathname = "/admin/werewolf";
        let currentSearch = "sort=most_watched&visibility=visible&q=oldest";
        const routerReplacements = [];
        mock.module("next/navigation", () => ({
          useRouter: () => ({
            push: () => {},
            replace: (url) => {
              routerReplacements.push(url);
              const idx = url.indexOf("?");
              currentSearch = idx >= 0 ? url.slice(idx + 1) : "";
            },
          }),
          usePathname: () => currentPathname,
          useSearchParams: () => new URLSearchParams(currentSearch),
        }));
        mock.module("next/link", () => ({
          default: ({ href, children, ...rest }) => createElement("a", { href, ...rest }, children),
        }));
        mock.module("@/app/admin/werewolf/workspace.module.css", () => ({
          default: new Proxy({}, { get: (_target, prop) => String(prop) }),
        }));
        mock.module("@/app/games/episodes.css", () => ({}));
        mock.module("@/hooks/use-permissions", () => ({
          usePermissions: () => ({
            loading: false,
            user: null,
            authError: false,
            roles: ["admin"],
            permissions: ["view_admin", "create_game", "start_game", "stop_game", "fill_game", "hide_game"],
            isAdmin: true,
            hasPermission: () => true,
            hasAnyPermission: () => true,
          }),
        }));

        const { createElement } = await import("react");
        const { render, act, cleanup, fireEvent, waitFor } = await import("@testing-library/react");
        const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
        const { AdminSessionProvider } = await import("./src/app/admin/admin-session");
        const { AdminPanel } = await import("./src/app/admin/admin-panel");
        const { GameList, GameWorkspace } = await import("./src/app/admin/werewolf/workspace");

        const makeCompletedInfluenceGame = (idx, viewCount) => ({
          id: "inf-" + idx,
          slug: "inf-game-" + idx,
          status: "completed",
          playerCount: 6,
          currentRound: 4,
          maxRounds: 6,
          currentPhase: "END",
          phaseTimeRemaining: null,
          alivePlayers: 1,
          eliminatedPlayers: 5,
          modelLabel: "Model A",
          visibility: "public",
          trackType: "custom",
          createdAt: new Date(Date.UTC(2026, 0, 1 + idx)).toISOString(),
          completedAt: new Date(Date.UTC(2026, 0, 1 + idx, 1)).toISOString(),
          hidden: false,
          viewCount,
          completionSettlement: {
            schemaVersion: 1,
            state: "completed",
            retryEligible: false,
            attemptCount: 0,
            resultHash: null,
            boundary: null,
            failureCode: null,
            capturedAt: null,
            retryReadyAt: null,
            lastAttemptedAt: null,
            completedAt: null,
          },
          providerFailures: {
            schemaVersion: 1,
            state: "empty",
            failureCount: 0,
            exactFailureCount: 0,
            rateLimitCount: 0,
            recoveredCount: 0,
            terminalCount: 0,
            degradedCount: 0,
            transitionedCount: 0,
            lastFailureAt: null,
          },
        });

        // 8 completed games; the oldest game (idx=0) has the highest view count (99).
        const influenceGames = [
          makeCompletedInfluenceGame(0, 99),
          makeCompletedInfluenceGame(1, 10),
          makeCompletedInfluenceGame(2, 50),
          makeCompletedInfluenceGame(3, 5),
          makeCompletedInfluenceGame(4, 75),
          makeCompletedInfluenceGame(5, 30),
          makeCompletedInfluenceGame(6, 20),
          makeCompletedInfluenceGame(7, 40),
        ];

        let hiddenFlag = false;
        const requestedUrls = [];
        globalThis.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          requestedUrls.push(url);
          if (url.includes("/api/admin/games")) {
            return new Response(JSON.stringify(influenceGames), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
          if (url.includes("/api/admin/werewolf/wolf-oldest-top") && (!init?.method || init.method === "GET")) {
            return new Response(
              JSON.stringify({
                id: "wolf-oldest-top",
                slug: "wolf-oldest-hit",
                status: "completed",
                hidden: hiddenFlag,
                createdAt: "2026-01-01T00:00:00.000Z",
                endedAt: "2026-01-01T01:00:00.000Z",
                snapshot: {
                  rulesVersion: 14,
                  day: 3,
                  phase: "end",
                  cursor: 20,
                  players: [],
                  outcome: { faction: "villagers", reason: "all_wolves_eliminated" },
                },
                capabilities: { stop: false, visibility: true, production: false },
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          if (init?.method === "POST" || init?.method === "PATCH") {
            hiddenFlag = true;
            return new Response(JSON.stringify({ ok: true, hidden: true }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
          if (url.includes("/api/admin/werewolf")) {
            return new Response(
              JSON.stringify(
                hiddenFlag
                  ? []
                  : [
                      {
                        id: "11111111-2222-3333-4444-555555555555",
                        slug: "wolf-oldest-hit",
                        status: "completed",
                        createdAt: "2026-01-01T00:00:00.000Z",
                        playerCount: 6,
                        hidden: false,
                        viewCount: 88,
                        progress: { day: 3, phase: "end" },
                        error: null,
                        cost: null,
                        production: { active: 0, failed: 0 },
                      },
                    ],
              ),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          return new Response(JSON.stringify([]), { status: 200, headers: { "Content-Type": "application/json" } });
        };

        // 1. Influence AdminPanel (UC-06): Most watched sorts full history before applying recentLimit=5
        //    and preserves the "Show more (3 remaining)" incremental loader.
        let panelView;
        await act(async () => {
          panelView = render(createElement(AdminPanel));
        });
        await waitFor(() => assert.ok(panelView.getByLabelText("Sort games")));
        await waitFor(() => assert.equal(panelView.container.querySelectorAll("tbody tr").length, 5));

        const sortSelect = panelView.getByLabelText("Sort games");
        await act(async () => {
          fireEvent.change(sortSelect, { target: { value: "most_watched" } });
        });
        const rowsAfterSort = Array.from(panelView.container.querySelectorAll("tbody tr"));
        assert.equal(rowsAfterSort.length, 5);
        // Top 5 by viewCount: 99 (idx 0), 75 (idx 4), 50 (idx 2), 40 (idx 7), 30 (idx 5)
        const visibleSlugs = rowsAfterSort.map((row) => row.textContent ?? "");
        assert.ok(visibleSlugs[0].includes("inf-game-0"));
        assert.ok(visibleSlugs[1].includes("inf-game-4"));
        assert.ok(visibleSlugs[2].includes("inf-game-2"));
        assert.ok(visibleSlugs[3].includes("inf-game-7"));
        assert.ok(visibleSlugs[4].includes("inf-game-5"));

        const showMoreButton = panelView.getByRole("button", { name: /Show more \\(3 remaining\\)/ });
        assert.ok(showMoreButton);
        await act(async () => {
          fireEvent.click(showMoreButton);
        });
        assert.equal(panelView.container.querySelectorAll("tbody tr").length, 8);
        await act(async () => cleanup());

        // 2. Werewolf Admin GameList (UC-01 & UC-09): forwards sort=most_watched, visibility, and trimmed q
        //    to server endpoint, and renders server-matched UUID and whitespace-padded slug results directly.
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 60_000 } } });
        let wolfView;
        await act(async () => {
          wolfView = render(
            createElement(
              QueryClientProvider,
              { client: queryClient },
              createElement(AdminSessionProvider, { scope: "test-wolf" }, createElement(GameList)),
            ),
          );
        });
        await waitFor(() => assert.ok(wolfView.container.textContent?.includes("wolf-oldest-hit")));
        const wolfRequest = requestedUrls.find((url) => url.includes("/api/admin/werewolf"));
        assert.ok(wolfRequest, "Expected Werewolf admin fetch");
        assert.ok(wolfRequest.includes("sort=most_watched"), "Expected sort=most_watched in " + wolfRequest);
        assert.ok(wolfRequest.includes("visibility=visible"), "Expected visibility=visible in " + wolfRequest);
        assert.ok(wolfRequest.includes("q=oldest"), "Expected q=oldest in " + wolfRequest);
        assert.ok(wolfView.container.textContent?.includes("Top 100 by views"));
        await act(async () => cleanup());

        // UC-09a: Searching by full UUID (not present in slug) still renders the server-matched row.
        currentSearch = "visibility=visible&q=11111111-2222-3333-4444-555555555555";
        await act(async () => {
          wolfView = render(
            createElement(
              QueryClientProvider,
              { client: queryClient },
              createElement(AdminSessionProvider, { scope: "test-wolf" }, createElement(GameList)),
            ),
          );
        });
        await waitFor(() => assert.ok(wolfView.container.textContent?.includes("wolf-oldest-hit")));
        await act(async () => cleanup());

        // UC-09b: Whitespace-padded slug search renders the server-matched row and sends trimmed q.
        currentSearch = "visibility=visible&q=%20%20wolf-oldest-hit%20%20";
        await act(async () => {
          wolfView = render(
            createElement(
              QueryClientProvider,
              { client: queryClient },
              createElement(AdminSessionProvider, { scope: "test-wolf" }, createElement(GameList)),
            ),
          );
        });
        await waitFor(() => assert.ok(wolfView.container.textContent?.includes("wolf-oldest-hit")));
        assert.ok(requestedUrls.some((url) => url.includes("q=wolf-oldest-hit") && !url.includes("%20")));
        await act(async () => cleanup());

        // 3. UC-10: Visibility mutation in GameWorkspace invalidates cached filtered list queries so
        //    returning immediately to /admin/werewolf?visibility=visible refetches fresh rows.
        const sharedClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000, gcTime: 60_000 } } });
        const cachedListKey = ["admin", "test-wolf-inv", "/api/admin/werewolf?sort=most_watched&visibility=visible"];
        sharedClient.setQueryData(cachedListKey, [{ id: "wolf-oldest-top", slug: "wolf-oldest-hit", hidden: false }]);
        assert.equal(sharedClient.getQueryState(cachedListKey)?.isInvalidated, false);

        currentPathname = "/admin/werewolf/wolf-oldest-top";
        currentSearch = "sort=most_watched&visibility=visible";
        let workspaceView;
        await act(async () => {
          workspaceView = render(
            createElement(
              QueryClientProvider,
              { client: sharedClient },
              createElement(
                AdminSessionProvider,
                { scope: "test-wolf-inv" },
                createElement(GameWorkspace, { gameId: "wolf-oldest-top" }, null),
              ),
            ),
          );
        });
        await waitFor(() => assert.ok(workspaceView.getByRole("button", { name: "Hide game" })));
        await act(async () => {
          fireEvent.click(workspaceView.getByRole("button", { name: "Hide game" }));
        });
        await waitFor(() => assert.equal(sharedClient.getQueryState(cachedListKey)?.isInvalidated, true));
        await act(async () => cleanup());
        queryClient.clear();
        sharedClient.clear();
        await dom.close();
        process.exit(0);
      `,
    ],
    { cwd: resolve(import.meta.dir, "../.."), stdout: "pipe", stderr: "pipe" },
  );
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
});
