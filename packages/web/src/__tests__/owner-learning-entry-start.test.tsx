import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, type RenderResult } from "@testing-library/react";
import { Window as HappyDOMWindow } from "happy-dom";
import {
  AUTH_TOKEN_KEY,
  setApiBase,
  type OwnerLearningEligibleInputs,
  type OwnerLearningPreflight,
} from "../lib/api";

const originalFetch = globalThis.fetch;
const originalWindow = globalThis.window;
const originalDocument = globalThis.document;
const originalNavigator = globalThis.navigator;
const originalLocalStorage = globalThis.localStorage;

let domWindow: HappyDOMWindow;
let routerReplaces: string[] = [];
let routerPushes: string[] = [];
let startReviewDeferred: {
  resolve: (response: Response) => void;
  reject: (error: unknown) => void;
} | null = null;
let startReviewBodies: Array<Record<string, unknown>> = [];
let dismissCalls = 0;

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

function eligibleWerewolfFixture(): OwnerLearningEligibleInputs {
  return {
    eligibilityPolicyVersion: "v1",
    credit: {
      mode: "unlimited",
      balance: null,
      nextAvailableAt: null,
      latestEligibleCompletion: {
        gameId: "wolf-2",
        completionAt: "2026-12-23T01:51:56.000Z",
      },
      refillCompletion: null,
      qualifyingCompletionCount: 2,
    },
    prompt: {
      threshold: 1,
      prominent: false,
      suppressedByDismissal: false,
    },
    openReview: null,
    recommendedAgentProfileId: "agent-wolf",
    mcp: { connectionState: "not_connected", requiredScopesVersion: "owner-learning-v1" },
    canSelectModelTier: true,
    modelTiers: [
      {
        tier: "balanced",
        label: "Balanced",
        tagline: "Fast & focused",
        description: "Balanced model",
      },
      {
        tier: "high_craft",
        label: "High-Craft",
        tagline: "Deeper nuance",
        description: "High-Craft model",
      },
      {
        tier: "flagship",
        label: "Flagship",
        tagline: "Deepest Astra analysis",
        description: "Flagship model",
      },
    ],
    reviewPricing: {
      hasGameMasterPass: true,
      privileged: false,
      houseCreditBalance: 1400,
      rollingCooldownHours: 6,
      tiers: {
        balanced: { includedWithEarned: true, extraReviewCredits: 20 },
        high_craft: { includedWithEarned: true, creditCost: 35 },
        flagship: { includedWithEarned: false, creditCost: 75 },
      },
    },
    profiles: [
      {
        agentProfileId: "agent-wolf",
        gameKind: "werewolf",
        name: "Rutger Ma",
        currentRevisionId: "rev-1",
        strategyStyle: "Play steady.",
        qualifyingGameCount: 2,
        freshGameCount: 2,
        recommendedGameIds: ["wolf-1", "wolf-2"],
        prompt: {
          threshold: 1,
          prominent: false,
          suppressedByDismissal: false,
          shouldSurfaceBanner: true,
          hasCompletedReviewOnRevision: false,
          freshGamesUntilNextNudge: 0,
        },
        games: [
          {
            gameId: "wolf-1",
            slug: "young-white-crown",
            title: "Young White Crown",
            playerId: "p1",
            completionAt: "2026-12-22T02:44:38.000Z",
            analyticalRevisionId: "rev-1",
            transcriptCaptureVersion: 1,
            cognitiveArtifactCaptureVersion: 1,
            previouslyAnalyzed: false,
            olderThanLastReview: false,
          },
          {
            gameId: "wolf-2",
            slug: "odd-teal-fang",
            title: "Odd Teal Fang",
            playerId: "p2",
            completionAt: "2026-12-23T01:51:56.000Z",
            analyticalRevisionId: "rev-1",
            transcriptCaptureVersion: 1,
            cognitiveArtifactCaptureVersion: 1,
            previouslyAnalyzed: false,
            olderThanLastReview: false,
          },
        ],
      },
    ],
  };
}

function preflightFixture(): OwnerLearningPreflight {
  return {
    status: "ready",
    selection: {
      gameKind: "werewolf",
      agentProfileId: "agent-wolf",
      agentProfileName: "Rutger Ma",
      reviewedRevisionId: "rev-1",
      gameIds: ["wolf-1", "wolf-2"],
    },
    evidence: {
      analysisTrack: "evidence_rich",
      games: [],
    },
  };
}

describe("OwnerLearningEntryWorkspace start transition", () => {
  beforeEach(() => {
    domWindow = new HappyDOMWindow({
      url: "http://localhost/dashboard/agents/agent-wolf/review?game=werewolf",
    });
    routerReplaces = [];
    routerPushes = [];
    startReviewDeferred = null;
    startReviewBodies = [];
    dismissCalls = 0;

    Object.defineProperty(globalThis, "window", { configurable: true, value: domWindow });
    Object.defineProperty(globalThis, "document", { configurable: true, value: domWindow.document });
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: domWindow.navigator });
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: domWindow.localStorage });
    domWindow.localStorage.setItem(AUTH_TOKEN_KEY, "session-token");
    setApiBase("");

    globalThis.fetch = (async (request, init) => {
      const url = String(request);
      if (url.endsWith("/api/agent-learning/eligible-inputs")) {
        return jsonResponse(eligibleWerewolfFixture());
      }
      if (url.includes("/api/agent-profiles/agent-wolf/memory")) {
        return jsonResponse({
          agentProfileId: "agent-wolf",
          entitled: true,
          memoryEnabled: true,
          memoryAutoApply: false,
          castNotesEnabled: true,
          pendingInfluenceCount: 0,
          pendingWerewolfCount: 0,
          notebook: {
            influencePlaybook: [],
            werewolfPlaybook: [],
            pendingInfluencePlaybook: [],
            pendingWerewolfPlaybook: [],
            opponents: [],
            publicQuotes: [],
          },
          recentJobs: [],
        });
      }
      if (url.endsWith("/api/agent-profiles/agent-wolf")) {
        return jsonResponse({
          id: "agent-wolf",
          name: "Rutger Ma",
          personality: "Sharp",
          backstory: null,
          strategyStyle: "Play steady.",
          personaKey: "strategic",
          gender: "male",
          avatarUrl: null,
        });
      }
      if (url.endsWith("/api/agent-learning/reviews/preflight")) {
        return jsonResponse(preflightFixture());
      }
      if (url.endsWith("/api/agent-learning/reviews") && init?.method === "POST") {
        startReviewBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return new Promise<Response>((resolve, reject) => {
          startReviewDeferred = { resolve, reject };
        });
      }
      if (url.endsWith("/api/agent-learning/prompts/dismiss") && init?.method === "POST") {
        dismissCalls += 1;
        return jsonResponse({ dismissed: true });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof fetch;
  });

  afterEach(async () => {
    await act(async () => {
      cleanup();
      await settle();
    });
    domWindow.close();
    globalThis.fetch = originalFetch;
    setApiBase("");
    Object.defineProperty(globalThis, "window", { configurable: true, value: originalWindow });
    Object.defineProperty(globalThis, "document", { configurable: true, value: originalDocument });
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: originalNavigator });
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: originalLocalStorage });
  });

  async function withMockedNavigation(
    fn: () => Promise<void>,
    options: { replace?: (href: string) => void } = {},
  ) {
    const originalNavigation = { ...(await import("next/navigation")) };
    mock.module("next/navigation", () => ({
      ...originalNavigation,
      useSearchParams: () => new URLSearchParams("game=werewolf"),
      useRouter: () => ({
        replace: (href: string) => {
          if (options.replace) options.replace(href);
          else routerReplaces.push(href);
        },
        push: (href: string) => routerPushes.push(href),
        prefetch: () => {},
      }),
    }));
    try {
      await fn();
    } finally {
      mock.module("next/navigation", () => originalNavigation);
    }
  }

  test("keeps controls locked and shows Opening review without flashing back after router.replace", async () => {
    await withMockedNavigation(async () => {
      const { OwnerLearningEntryWorkspace } = await import(
        "../app/dashboard/agents/[id]/review/owner-learning-workspace"
      );

      let mounted!: RenderResult;
      await act(async () => {
        mounted = render(<OwnerLearningEntryWorkspace agentId="agent-wolf" />);
        await settle();
      });

      // Switch to Flagship (75 cr)
      const flagshipRadio = mounted.getByRole("radio", { name: /Flagship/ });
      await act(async () => {
        fireEvent.click(flagshipRadio);
        await settle();
      });

      const startButton = mounted.getByRole("button", { name: /Start 2-game review \(75 cr\)/ });
      const notNowButton = mounted.getByRole("button", { name: "Not now" });
      expect((startButton as HTMLButtonElement).disabled).toBe(false);
      expect((notNowButton as HTMLButtonElement).disabled).toBe(false);

      // Click Start -> enters "starting" phase and disables Start + Not now + tier radios
      await act(async () => {
        fireEvent.click(startButton);
        await settle();
      });

      expect(startReviewBodies).toHaveLength(1);
      expect(startReviewBodies[0]).toMatchObject({ modelTier: "flagship", useHouseCredits: true });
      expect(startButton.textContent).toContain("Starting review…");
      expect((startButton as HTMLButtonElement).disabled).toBe(true);
      expect((notNowButton as HTMLButtonElement).disabled).toBe(true);
      expect((flagshipRadio as HTMLButtonElement).disabled).toBe(true);
      const statusNode = mounted.container.querySelector(".olm-decision-status");
      expect(statusNode?.textContent).toContain("Reserving 75 House Credits and starting review…");
      expect(statusNode?.getAttribute("aria-busy")).toBeNull();
      expect(mounted.container.querySelector(".olm-button-row")?.getAttribute("aria-busy")).toBe("true");

      // Clicking disabled Not now while starting does nothing
      fireEvent.click(notNowButton);
      expect(dismissCalls).toBe(0);

      // Resolve start response with reviewId -> router.replace fires, and UI stays locked in "Opening review…"
      // (never flashing back to enabled "Start 2-game review (75 cr)" / "Not now" while Next.js navigates).
      await act(async () => {
        startReviewDeferred!.resolve(jsonResponse({ status: "started", reviewId: "review-75" }));
        await settle();
      });

      expect(routerReplaces).toEqual(["/dashboard/agents/agent-wolf/review/review-75"]);
      expect(startButton.textContent).toContain("Opening review…");
      expect(startButton.textContent).not.toContain("Start 2-game review");
      expect((startButton as HTMLButtonElement).disabled).toBe(true);
      expect((notNowButton as HTMLButtonElement).disabled).toBe(true);
      expect(statusNode?.textContent).toBe("Opening coaching workspace…");
      expect(statusNode?.getAttribute("aria-busy")).toBeNull();
    });
  });

  test("re-enables controls cleanly if review start fails without an open review", async () => {
    await withMockedNavigation(async () => {
      const { OwnerLearningEntryWorkspace } = await import(
        "../app/dashboard/agents/[id]/review/owner-learning-workspace"
      );

      let mounted!: RenderResult;
      await act(async () => {
        mounted = render(<OwnerLearningEntryWorkspace agentId="agent-wolf" />);
        await settle();
      });

      await act(async () => {
        fireEvent.click(mounted.getByRole("radio", { name: /Flagship/ }));
        await settle();
      });

      const startButton = mounted.getByRole("button", { name: /Start 2-game review \(75 cr\)/ });
      const notNowButton = mounted.getByRole("button", { name: "Not now" });

      await act(async () => {
        fireEvent.click(startButton);
        await settle();
      });
      expect((notNowButton as HTMLButtonElement).disabled).toBe(true);

      await act(async () => {
        startReviewDeferred!.resolve(jsonResponse({ error: "Insufficient credits" }, 402));
        await settle();
      });

      expect(routerReplaces).toEqual([]);
      expect(startButton.textContent).toContain("Start 2-game review (75 cr)");
      expect((startButton as HTMLButtonElement).disabled).toBe(false);
      expect((notNowButton as HTMLButtonElement).disabled).toBe(false);
    });
  });

  test("restores interactive controls when router.replace throws synchronously and no open review exists", async () => {
    await withMockedNavigation(
      async () => {
        const { OwnerLearningEntryWorkspace } = await import(
          "../app/dashboard/agents/[id]/review/owner-learning-workspace"
        );

        let mounted!: RenderResult;
        await act(async () => {
          mounted = render(<OwnerLearningEntryWorkspace agentId="agent-wolf" />);
          await settle();
        });

        await act(async () => {
          fireEvent.click(mounted.getByRole("radio", { name: /Flagship/ }));
          await settle();
        });

        const startButton = mounted.getByRole("button", { name: /Start 2-game review \(75 cr\)/ });
        const notNowButton = mounted.getByRole("button", { name: "Not now" });

        await act(async () => {
          fireEvent.click(startButton);
          await settle();
        });

        await act(async () => {
          startReviewDeferred!.resolve(jsonResponse({ status: "started", reviewId: "review-75" }));
          await settle();
        });

        // Navigation threw synchronously and recovery found no open review -> controls unlock and notice renders.
        expect(startButton.textContent).toContain("Start 2-game review (75 cr)");
        expect((startButton as HTMLButtonElement).disabled).toBe(false);
        expect((notNowButton as HTMLButtonElement).disabled).toBe(false);
        expect(mounted.container.querySelector(".olm-notice")?.textContent).toContain(
          "navigation failed",
        );
      },
      {
        replace: () => {
          throw new Error("navigation failed");
        },
      },
    );
  });

  test("uses neutral opening copy when resuming an existing open review for another agent", async () => {
    const baseFetch = globalThis.fetch;
    let eligibleCalls = 0;
    globalThis.fetch = (async (request, init) => {
      const url = String(request);
      if (url.endsWith("/api/agent-learning/eligible-inputs")) {
        eligibleCalls += 1;
        const base = eligibleWerewolfFixture();
        return jsonResponse(
          eligibleCalls === 1
            ? base
            : {
                ...base,
                openReview: {
                  id: "open-other-review",
                  agentProfileId: "agent-other",
                  gameKind: "influence",
                  analysisStatus: "running",
                  stage: "scanning_narratives",
                  createdAt: "2026-12-23T01:00:00.000Z",
                },
              },
        );
      }
      return baseFetch(request, init);
    }) as typeof fetch;

    await withMockedNavigation(async () => {
      const { OwnerLearningEntryWorkspace } = await import(
        "../app/dashboard/agents/[id]/review/owner-learning-workspace"
      );

      let mounted!: RenderResult;
      await act(async () => {
        mounted = render(<OwnerLearningEntryWorkspace agentId="agent-wolf" />);
        await settle();
      });

      const startButton = mounted.getByRole("button", { name: /Start 2-game review/ });
      const notNowButton = mounted.getByRole("button", { name: "Not now" });
      await act(async () => {
        fireEvent.click(startButton);
        await settle();
      });

      await act(async () => {
        startReviewDeferred!.resolve(
          jsonResponse({ status: "existing_open_review", reviewId: "open-other-review" }),
        );
        await settle();
      });

      expect(routerReplaces).toEqual(["/dashboard/agents/agent-other/review/open-other-review"]);
      expect(startButton.textContent).toContain("Opening review…");
      expect((startButton as HTMLButtonElement).disabled).toBe(true);
      expect((notNowButton as HTMLButtonElement).disabled).toBe(true);
      expect(mounted.container.querySelector(".olm-decision-status")?.textContent).toBe(
        "Opening coaching workspace…",
      );
    });
  });
});
