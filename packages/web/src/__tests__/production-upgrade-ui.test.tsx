import { afterEach, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import type { HouseParticipation } from "@influence/engine/house-participation";
import { InfluenceAuthContext, type InfluenceAuthState } from "@/hooks/use-auth";
import { resetCanUpgradeMediaCacheForTests } from "@/hooks/use-can-upgrade-media";
import {
  isMediaUpgradeable,
  type UserProductionTaskItem,
} from "@/lib/production-upgrade-api";
import {
  productionTaskDismissKey,
  selectHouseNextAction,
  type SelectHouseNextActionInput,
} from "@/components/cta/house-next-action-model";
import {
  formatProductionTaskSummary,
  ProductionTasksModal,
  resolveTaskRetrySelection,
} from "@/components/billing/production-tasks-modal";
import { DashboardHistory } from "@/app/dashboard/dashboard-history";
import { EpisodeCard } from "@/app/games/episode-preview";
import type { GameSummary } from "@/lib/api";

afterEach(() => {
  resetCanUpgradeMediaCacheForTests();
});

function makeBaseCtaInput(
  overrides: Partial<SelectHouseNextActionInput> = {},
): SelectHouseNextActionInput {
  return {
    authenticated: true,
    pathname: "/games",
    placement: "dock",
    summary: {
      agentCount: 1,
      activeSeasonOpen: true,
      activeSeasonSlug: "season-1",
      activeSeasonName: "Season 1",
      hasEligibleSeasonAgent: true,
      enrolledInActiveSeason: false,
      seasonPromptSuppressed: false,
      hasCompletedGames: true,
      pushConfigured: false,
      hasActivePushSubscription: false,
      vapidPublicKey: "",
    },
    eligibleReview: null,
    identity: null,
    pushEnv: {
      supported: false,
      isIos: false,
      isStandalone: false,
      requiresIosHomeScreen: false,
      permission: "unsupported",
    },
    vapidConfigured: false,
    currentBrowserSubscribed: false,
    notificationInviteSnoozed: false,
    contextualEnrollmentMoment: false,
    sessionDismissedKinds: new Set<string>(),
    ...overrides,
  };
}

function makeTask(
  overrides: Partial<UserProductionTaskItem> = {},
): UserProductionTaskItem {
  return {
    gameId: "game-1",
    gameSlug: "crimson-iron-bell",
    gameKind: "influence",
    gameTitle: "The Bell of Crimson Iron",
    status: "active",
    visuals: { total: 10, ready: 4, active: 6, failed: 0 },
    audio: { status: "running" },
    updatedAt: "2026-12-22T01:00:00.000Z",
    ...overrides,
  };
}

function makeCompletedGameSummary(overrides: Partial<GameSummary> = {}): GameSummary {
  return {
    id: "game-completed-1",
    slug: "crimson-iron-bell",
    status: "completed",
    playerCount: 6,
    currentRound: 5,
    maxRounds: 10,
    currentPhase: "END",
    phaseTimeRemaining: null,
    alivePlayers: 1,
    eliminatedPlayers: 5,
    modelLabel: "Gemini 4 Hydrogen",
    visibility: "public",
    createdAt: "2026-12-20T00:00:00.000Z",
    completedAt: "2026-12-20T01:00:00.000Z",
    mediaProduction: { visualsReady: false, audioReady: false, active: false },
    ...overrides,
  };
}

describe("Post-game production upgrade UI & CTA model", () => {
  test("isMediaUpgradeable returns false only when both visuals and audio are ready and inactive", () => {
    expect(isMediaUpgradeable(undefined)).toBe(true);
    expect(isMediaUpgradeable({ visualsReady: false, audioReady: false, active: false })).toBe(true);
    expect(isMediaUpgradeable({ visualsReady: true, audioReady: false, active: false })).toBe(true);
    expect(isMediaUpgradeable({ visualsReady: false, audioReady: true, active: false })).toBe(true);
    expect(isMediaUpgradeable({ visualsReady: true, audioReady: true, active: true })).toBe(true);
    expect(isMediaUpgradeable({ visualsReady: true, audioReady: true, active: false })).toBe(false);
  });

  test("selectHouseNextAction prioritizes active and undismissed production tasks in CTA area and respects suppressed routes", () => {
    const activeTask = makeTask({ status: "active" });
    const activeAction = selectHouseNextAction(
      makeBaseCtaInput({
        productionTasks: { tasks: [activeTask], activeCount: 1 },
      }),
    );
    expect(activeAction?.kind).toBe("production_tasks");
    if (activeAction?.kind === "production_tasks") {
      expect(activeAction.activeCount).toBe(1);
      expect(activeAction.primaryTask.gameId).toBe("game-1");
    }

    // Suppressed during movie-mode replay playback
    expect(
      selectHouseNextAction(
        makeBaseCtaInput({
          pathname: "/games/crimson-iron-bell/replay",
          productionTasks: { tasks: [activeTask], activeCount: 1 },
        }),
      ),
    ).toBeNull();

    // Terminal ready task surfaces until dismissed, then falls through to enter_season
    const readyTask = makeTask({
      status: "ready",
      visuals: { total: 10, ready: 10, active: 0, failed: 0 },
      audio: { status: "ready" },
      updatedAt: "2026-12-22T02:00:00.000Z",
    });
    const readyAction = selectHouseNextAction(
      makeBaseCtaInput({
        productionTasks: { tasks: [readyTask], activeCount: 0 },
      }),
    );
    expect(readyAction?.kind).toBe("production_tasks");

    const dismissedKey = productionTaskDismissKey(readyTask);
    const afterDismiss = selectHouseNextAction(
      makeBaseCtaInput({
        productionTasks: { tasks: [readyTask], activeCount: 0 },
        dismissedProductionKeys: new Set([dismissedKey]),
      }),
    );
    expect(afterDismiss?.kind).toBe("enter_season");

    // A newer updatedAt on the same game resurfaces the CTA cleanly
    const newerTask = { ...readyTask, updatedAt: "2026-12-22T03:00:00.000Z" };
    const resurfaced = selectHouseNextAction(
      makeBaseCtaInput({
        productionTasks: { tasks: [newerTask], activeCount: 0 },
        dismissedProductionKeys: new Set([dismissedKey]),
      }),
    );
    expect(resurfaced?.kind).toBe("production_tasks");
  });

  test("formatProductionTaskSummary and ProductionTasksModal render progress, ready, and failed states", () => {
    const activeTask = makeTask({
      audio: { status: "running", readyClips: 42, totalClips: 143 },
    });
    expect(formatProductionTaskSummary(activeTask)).toBe(
      "Visuals 4/10 scenes · Audio 42/143 clips",
    );

    const failedTask = makeTask({
      gameId: "game-2",
      gameSlug: "amber-dusk-gate",
      gameTitle: "Amber Dusk Gate",
      status: "failed",
      visuals: { total: 8, ready: 6, active: 0, failed: 2 },
      audio: { status: "failed" },
    });
    expect(formatProductionTaskSummary(failedTask)).toBe(
      "Visuals 6/8 (2 incomplete) · Audio failed",
    );

    const reconcilingTask = makeTask({
      gameId: "game-3",
      gameSlug: "velvet-clock-vault",
      gameTitle: "Velvet Clock Vault",
      status: "failed",
      reconciling: true,
      visuals: { total: 4, ready: 3, active: 0, failed: 1 },
      audio: null,
    });
    expect(formatProductionTaskSummary(reconcilingTask)).toBe(
      "Visuals 3/4 (reconciling)",
    );

    const modalHtml = renderToStaticMarkup(
      <ProductionTasksModal
        tasks={[activeTask, failedTask, reconcilingTask]}
        onClose={() => {}}
        onUpgradeGame={() => {}}
      />,
    );
    expect(modalHtml).toContain("The Bell of Crimson Iron");
    expect(modalHtml).toContain("42/143 clips (29%)");
    expect(modalHtml).toContain('role="progressbar"');
    expect(modalHtml).toContain("Amber Dusk Gate");
    expect(modalHtml).toContain("Retry remaining ✨");
    expect(modalHtml).toContain("Velvet Clock Vault");
    expect(modalHtml).toContain("Reconciling");
    expect(modalHtml).not.toContain("Unspent credits were refunded");
    expect(modalHtml).toContain("/games/crimson-iron-bell/replay");

    // Task retry selection defaults strictly to the failed modality
    expect(
      resolveTaskRetrySelection({
        ...failedTask,
        visuals: null,
        audio: { status: "failed", readyClips: 69, totalClips: 143 },
      }),
    ).toEqual({ audio: true, visuals: false });
    expect(
      resolveTaskRetrySelection({
        ...failedTask,
        audio: null,
        visuals: { total: 7, ready: 2, active: 0, failed: 5 },
      }),
    ).toEqual({ audio: false, visuals: true });
    expect(resolveTaskRetrySelection(failedTask)).toEqual({ audio: true, visuals: true });
    expect(resolveTaskRetrySelection({ ...activeTask, status: "ready" })).toBeUndefined();
  });

  test("EpisodeCard shows ✨ trigger only for authorized users on upgradeable completed games", () => {
    const signedOutAuth = {
      authenticated: false,
      ready: true,
      account: null,
    } as unknown as InfluenceAuthState;
    const adminAuth = {
      authenticated: true,
      ready: true,
      account: { id: "admin-1", roles: ["admin"] },
    } as unknown as InfluenceAuthState;

    const upgradeableGame = makeCompletedGameSummary();
    const completeGame = makeCompletedGameSummary({
      id: "game-done",
      mediaProduction: { visualsReady: true, audioReady: true, active: false },
    });

    // Signed-out viewer never sees ✨
    const signedOutHtml = renderToStaticMarkup(
      <InfluenceAuthContext.Provider value={signedOutAuth}>
        <EpisodeCard game={upgradeableGame} />
      </InfluenceAuthContext.Provider>,
    );
    expect(signedOutHtml).not.toContain("episode-upgrade-trigger");

    // Admin sees ✨ on upgradeable completed game
    const adminUpgradeableHtml = renderToStaticMarkup(
      <InfluenceAuthContext.Provider value={adminAuth}>
        <EpisodeCard game={upgradeableGame} />
      </InfluenceAuthContext.Provider>,
    );
    expect(adminUpgradeableHtml).toContain("episode-upgrade-trigger");
    expect(adminUpgradeableHtml).toContain("✨");

    // Passive public auth route (/games hard reload): account is null, tokenClaims has userId + roles
    const passiveAdminAuth = {
      authenticated: true,
      ready: true,
      account: null,
      tokenClaims: { userId: "admin-1", roles: ["admin"], permissions: [] },
    } as unknown as InfluenceAuthState;
    const passiveAdminHtml = renderToStaticMarkup(
      <InfluenceAuthContext.Provider value={passiveAdminAuth}>
        <EpisodeCard game={upgradeableGame} />
      </InfluenceAuthContext.Provider>,
    );
    expect(passiveAdminHtml).toContain("episode-upgrade-trigger");
    expect(passiveAdminHtml).toContain("✨");

    // Admin does NOT see ✨ when both visuals & audio are already complete
    const adminCompleteHtml = renderToStaticMarkup(
      <InfluenceAuthContext.Provider value={adminAuth}>
        <EpisodeCard game={completeGame} />
      </InfluenceAuthContext.Provider>,
    );
    expect(adminCompleteHtml).not.toContain("episode-upgrade-trigger");
  });

  test("DashboardHistory renders ✨ Upgrade only when canUpgrade is true and media is incomplete", () => {
    const entries: HouseParticipation[] = [
      {
        gameId: "g-1",
        gameSlug: "crimson-iron-bell",
        gameKind: "influence",
        gameTitle: "Crimson Iron Bell",
        playerId: "p-1",
        agentProfileId: "a-1",
        agentName: "Vera",
        totalPlayers: 6,
        completedAt: "2026-12-20T00:00:00.000Z",
        result: null,
        mediaProduction: { visualsReady: false, audioReady: false, active: false },
      },
      {
        gameId: "g-2",
        gameSlug: "silent-lantern-hall",
        gameKind: "werewolf",
        gameTitle: "Silent Lantern Hall",
        playerId: "p-2",
        agentProfileId: "a-1",
        agentName: "Vera",
        totalPlayers: 6,
        completedAt: "2026-12-21T00:00:00.000Z",
        result: null,
        mediaProduction: { visualsReady: true, audioReady: true, active: false },
      },
    ];

    const unfundedHtml = renderToStaticMarkup(
      <DashboardHistory
        entries={entries}
        loading={false}
        error={null}
        kind="all"
        page={0}
        hasNext={false}
        canUpgrade={false}
        onUpgradeGame={() => {}}
        onKindChange={() => {}}
        onPrevious={() => {}}
        onNext={() => {}}
        onRetry={() => {}}
      />,
    );
    expect(unfundedHtml).not.toContain("dashboard-history-upgrade");

    const fundedHtml = renderToStaticMarkup(
      <DashboardHistory
        entries={entries}
        loading={false}
        error={null}
        kind="all"
        page={0}
        hasNext={false}
        canUpgrade={true}
        onUpgradeGame={() => {}}
        onKindChange={() => {}}
        onPrevious={() => {}}
        onNext={() => {}}
        onRetry={() => {}}
      />,
    );
    // Only the first entry is upgradeable; the second is already complete
    const matches = fundedHtml.match(/dashboard-history-upgrade/g) ?? [];
    expect(matches).toHaveLength(1);
    expect(fundedHtml).toContain("✨ Upgrade");
  });

  test("Codex R4 UI regressions (F-016, F-023, F-024): superseded wallet lookup, storage listener teardown, and non-overlapping modal post-submit refresh", () => {
    const result = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `
          import assert from "node:assert/strict";
          import { mock } from "bun:test";
          import { Window } from "happy-dom";

          const dom = new Window({ url: "http://localhost/games" });
          for (const name of [
            "window",
            "document",
            "navigator",
            "HTMLElement",
            "HTMLButtonElement",
            "HTMLDialogElement",
            "Element",
            "Node",
            "Event",
            "CustomEvent",
            "StorageEvent",
          ]) {
            Object.defineProperty(globalThis, name, {
              configurable: true,
              value: name === "window" ? dom : dom[name],
            });
          }

          const { createElement } = await import("react");
          const { render, fireEvent, waitFor, cleanup } = await import("@testing-library/react");

          let walletCalls = 0;
          const pendingWalletResolvers = [];
          const realApi = await import("@/lib/api");
          mock.module("@/lib/api", () => ({
            ...realApi,
            getAuthToken: () => "opaque-test-token",
          }));
          const realBilling = await import("@/lib/billing-api");
          mock.module("@/lib/billing-api", () => ({
            ...realBilling,
            getUserBillingWallet: () => {
              walletCalls += 1;
              return new Promise((resolve) => {
                pendingWalletResolvers.push(resolve);
              });
            },
          }));

          let quoteCalls = 0;
          const pendingQuoteResolvers = [];
          const realUpgradeApi = await import("@/lib/production-upgrade-api");
          let quoteHandler = () => {
            quoteCalls += 1;
            return new Promise((resolve) => {
              pendingQuoteResolvers.push(resolve);
            });
          };
          let enqueueHandler = async () => ({
            ok: true,
            gameId: "g-1",
            gameSlug: "test-game",
            queuedVisualCount: 0,
            skippedVisualCount: 0,
            queuedAudioClipCount: 12,
            audioTrackId: "track-1",
            wallet: { totalCredits: 400, monthlyBalance: 0, purchasedGrant: 400 },
          });
          mock.module("@/lib/production-upgrade-api", () => ({
            ...realUpgradeApi,
            getProductionUpgradeQuote: (...args) => quoteHandler(...args),
            enqueueProductionUpgrade: (...args) => enqueueHandler(...args),
          }));

          const { InfluenceAuthContext } = await import("@/hooks/use-auth");
          const { useCanUpgradeMedia, resetCanUpgradeMediaCacheForTests } = await import(
            "@/hooks/use-can-upgrade-media"
          );
          const { ProductionUpgradeModal } = await import(
            "@/components/billing/production-upgrade-modal"
          );

          // 1. F-023 + F-024: superseded lookup cannot erase newer funded balance,
          //    unrelated storage writes do not fetch, and teardown detaches listeners.
          resetCanUpgradeMediaCacheForTests();
          const userAuth = {
            authenticated: true,
            ready: true,
            account: { id: "user-1", roles: ["user"], permissions: [] },
            tokenClaims: null,
          };
          function WalletProbe() {
            const { canUpgrade, walletCredits } = useCanUpgradeMedia();
            return createElement("div", { "data-testid": "probe" }, canUpgrade ? "yes:" + walletCredits : "no");
          }

          const view = render(
            createElement(InfluenceAuthContext.Provider, { value: userAuth }, createElement(WalletProbe)),
          );
          await waitFor(() => assert.equal(walletCalls, 1));

          // Trigger a global refresh while lookup #1 is still in flight
          window.dispatchEvent(new Event("auth:session-ready"));
          await waitFor(() => assert.equal(walletCalls, 2));

          // Resolve newer lookup #2 FIRST with funded balance (500 cr)
          pendingWalletResolvers[1]({
            wallet: { totalCredits: 500, monthlyBalance: 0, purchasedGrant: 500 },
          });
          await waitFor(() => assert.equal(view.getByTestId("probe").textContent, "yes:500"));

          // Now resolve superseded lookup #1 LAST -> must NOT erase 500 cr!
          pendingWalletResolvers[0]({
            wallet: { totalCredits: 0, monthlyBalance: 0, purchasedGrant: 0 },
          });
          await new Promise((r) => setTimeout(r, 20));
          assert.equal(view.getByTestId("probe").textContent, "yes:500");

          // F-024: Unrelated storage write must NOT trigger wallet fetch
          const callsBeforeUnrelated = walletCalls;
          window.dispatchEvent(new StorageEvent("storage", { key: "some_unrelated_setting" }));
          await new Promise((r) => setTimeout(r, 20));
          assert.equal(walletCalls, callsBeforeUnrelated);

          // F-024: Unmount final subscriber -> auth storage event must NOT trigger wallet fetch
          view.unmount();
          window.dispatchEvent(new StorageEvent("storage", { key: realApi.AUTH_TOKEN_KEY }));
          await new Promise((r) => setTimeout(r, 20));
          assert.equal(walletCalls, callsBeforeUnrelated);

          // F-025: Spend occurs while idle -> remounting same owner MUST fetch fresh balance (not stale 500)
          window.dispatchEvent(new Event(realUpgradeApi.HOUSE_PRODUCTION_UPGRADE_CHANGED_EVENT));
          const remountedView = render(
            createElement(InfluenceAuthContext.Provider, { value: userAuth }, createElement(WalletProbe)),
          );
          assert.equal(remountedView.getByTestId("probe").textContent, "no");
          await waitFor(() => assert.equal(walletCalls, callsBeforeUnrelated + 1));
          pendingWalletResolvers[walletCalls - 1]({
            wallet: { totalCredits: 0, monthlyBalance: 0, purchasedGrant: 0 },
          });
          await new Promise((r) => setTimeout(r, 20));
          assert.equal(remountedView.getByTestId("probe").textContent, "no");
          remountedView.unmount();

          // 2. F-016: Submitting audio while visuals are already active must NOT let
          //    visibilitychange overlap or invalidate the immediate post-submit refresh.
          const modalView = render(
            createElement(
              InfluenceAuthContext.Provider,
              { value: userAuth },
              createElement(ProductionUpgradeModal, {
                gameId: "g-1",
                gameSlug: "test-game",
                gameTitle: "Test Game",
                onClose: () => {},
              }),
            ),
          );
          await waitFor(() => assert.equal(quoteCalls, 1));
          pendingQuoteResolvers[0]({
            gameId: "g-1",
            gameSlug: "test-game",
            gameKind: "werewolf",
            gameTitle: "Test Game",
            planHash: "plan-1",
            operatorExempt: false,
            alreadyComplete: false,
            anyActive: true,
            wallet: { totalCredits: 500, monthlyBalance: 0, purchasedGrant: 500, paused: false },
            visuals: {
              credits: 0,
              sceneCount: 0,
              readyScenes: 1,
              totalScenes: 4,
              alreadyComplete: false,
              inProgress: true,
              eligible: false,
            },
            audio: {
              credits: 100,
              clipCount: 12,
              readyClips: 0,
              totalClips: 12,
              alreadyComplete: false,
              inProgress: false,
              eligible: true,
            },
          });

          const submitBtn = await waitFor(() => modalView.getByText(/Produce audio/i));
          fireEvent.click(submitBtn);
          // Immediate post-submit quote refresh starts (quoteCalls === 2)
          await waitFor(() => assert.equal(quoteCalls, 2));

          // Fire visibilitychange while post-submit refresh is still pending -> MUST NOT start a 3rd request!
          document.dispatchEvent(new Event("visibilitychange"));
          await new Promise((r) => setTimeout(r, 20));
          assert.equal(quoteCalls, 2);

          // Resolve the single post-submit refresh -> modal updates cleanly
          pendingQuoteResolvers[1]({
            gameId: "g-1",
            gameSlug: "test-game",
            gameKind: "werewolf",
            gameTitle: "Test Game",
            planHash: "plan-2",
            operatorExempt: false,
            alreadyComplete: false,
            anyActive: true,
            wallet: { totalCredits: 400, monthlyBalance: 0, purchasedGrant: 400, paused: false },
            visuals: {
              credits: 0,
              sceneCount: 0,
              readyScenes: 2,
              totalScenes: 4,
              alreadyComplete: false,
              inProgress: true,
              eligible: false,
            },
            audio: {
              credits: 0,
              clipCount: 0,
              readyClips: 3,
              totalClips: 12,
              alreadyComplete: false,
              inProgress: true,
              eligible: false,
            },
          });
          await waitFor(() => assert.ok(modalView.queryByText(/Generating \\(3\\/12\\)/i)));
          modalView.unmount();

          // 3. Retry modal respects initialSelection (audio-only retry does not pre-select visuals)
          //    and renders 409 server error messages in-place inside the fixed-height status slot.
          const { ApiError } = realApi;
          quoteHandler = async () => ({
            gameId: "g-2",
            gameSlug: "whispers",
            gameKind: "werewolf",
            gameTitle: "Whispers, Wrenches, and Warnings",
            planHash: "plan-retry",
            operatorExempt: false,
            alreadyComplete: false,
            anyActive: false,
            wallet: { totalCredits: 1645, monthlyBalance: 0, purchasedGrant: 1645, paused: false },
            visuals: {
              credits: 210,
              missingScenes: 7,
              readyScenes: 0,
              totalScenes: 7,
              activeScenes: 0,
              alreadyComplete: false,
              inProgress: false,
            },
            audio: {
              credits: 221,
              totalMoments: 143,
              voicedMoments: 69,
              unvoicedMoments: 74,
              readyClips: 69,
              totalClips: 143,
              activeTrackId: "track-failed",
              activeTrackStatus: "failed",
              alreadyComplete: false,
              inProgress: false,
            },
          });
          enqueueHandler = async () => {
            throw new ApiError(409, "Specific conflict reason from API", "already_in_progress");
          };

          const retryView = render(
            createElement(
              InfluenceAuthContext.Provider,
              { value: userAuth },
              createElement(ProductionUpgradeModal, {
                gameId: "g-2",
                gameSlug: "whispers",
                gameTitle: "Whispers, Wrenches, and Warnings",
                initialSelection: { audio: true, visuals: false },
                onClose: () => {},
              }),
            ),
          );
          const produceAudioBtn = await waitFor(() => retryView.getByText(/Produce audio \\(221 cr\\)/i));
          assert.ok(produceAudioBtn);
          const checkboxes = retryView.getAllByRole("checkbox");
          assert.equal(checkboxes[0].checked, true);
          assert.equal(checkboxes[1].checked, false);

          // Fixed-height status slot renders assertive credit copy initially, and balance bar shows Total (not Max hold)
          const initialSlot = retryView.getByTestId("production-modal-status-slot");
          assert.ok(initialSlot.className.includes("h-[56px]"));
          assert.ok(
            initialSlot.textContent?.includes(
              "Credits are charged when you start and refunded automatically on failure.",
            ),
          );
          assert.ok(retryView.queryByText(/Total:/i));
          assert.equal(retryView.queryByText(/Max hold:/i), null);

          // Submitting a failing 409 swaps the same fixed-height slot in-place with the exact API message
          fireEvent.click(produceAudioBtn);
          await waitFor(() =>
            assert.ok(
              retryView.getByTestId("production-modal-status-slot").textContent?.includes(
                "Specific conflict reason from API",
              ),
            ),
          );
          assert.equal(retryView.getAllByTestId("production-modal-status-slot").length, 1);
          assert.ok(
            retryView.getByTestId("production-modal-status-slot").className.includes("h-[56px]"),
          );

          // Toggling a checkbox clears the error notice back to the calm credit notice in the same slot
          fireEvent.click(checkboxes[1]);
          await waitFor(() =>
            assert.ok(
              retryView.getByTestId("production-modal-status-slot").textContent?.includes(
                "Credits are charged when you start and refunded automatically on failure.",
              ),
            ),
          );
          cleanup();
        `,
      ],
      { cwd: resolve(import.meta.dir, "../.."), stderr: "pipe", stdout: "pipe" },
    );
    if (result.exitCode !== 0) {
      throw new Error(
        `Codex R4 UI regression subprocess failed:\nSTDOUT:\n${result.stdout.toString()}\nSTDERR:\n${result.stderr.toString()}`,
      );
    }
    expect(result.exitCode).toBe(0);
  });
});
