import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render, type RenderResult } from "@testing-library/react";
import { Window as HappyDOMWindow } from "happy-dom";
import { AgentBrainMemoryPanel } from "../app/dashboard/agents/[id]/agent-memory-notebook";
import { AgentSeasonAnalysisView } from "../app/dashboard/agents/[id]/agent-season-analysis";
import { OwnerLearningReviewWorkspace } from "../app/dashboard/agents/[id]/review/owner-learning-workspace";
import {
  AUTH_TOKEN_KEY,
  setApiBase,
  type OwnerLearningReview,
  type OwnerLearningReviewStatus,
} from "../lib/api";

const originalFetch = globalThis.fetch;
const originalWindow = globalThis.window;
const originalDocument = globalThis.document;
const originalNavigator = globalThis.navigator;
const originalLocalStorage = globalThis.localStorage;

let domWindow: HappyDOMWindow;
let timers: FakeTimers;
let fullReviewCalls: number;
let statusCalls: number;
let statusMode: "transient_then_terminal" | "terminal_404" | "running";

beforeEach(() => {
  domWindow = new HappyDOMWindow({
    url: "http://localhost/dashboard/agents/agent-1/review/review-1",
  });
  timers = new FakeTimers();
  domWindow.setTimeout = timers.setTimeout as unknown as typeof domWindow.setTimeout;
  domWindow.clearTimeout = timers.clearTimeout as unknown as typeof domWindow.clearTimeout;
  fullReviewCalls = 0;
  statusCalls = 0;
  statusMode = "transient_then_terminal";
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: domWindow,
  });
  Object.defineProperty(globalThis, "document", { configurable: true, value: domWindow.document });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: domWindow.navigator });
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: domWindow.localStorage,
  });
  domWindow.localStorage.setItem(AUTH_TOKEN_KEY, "session-token");
  setApiBase("");
  globalThis.fetch = (async (request) => {
    const url = String(request);
    if (url.includes("/status?")) {
      statusCalls += 1;
      if (statusMode === "terminal_404") {
        return new Response(JSON.stringify({ error: "Review not found" }), {
          status: 404,
          headers: { "content-type": "application/json" },
        });
      }
      if (statusMode === "running") return jsonResponse({ ...terminalStatus(),
        analysisStatus: "running", stage: "scanning_narratives", safeFailureCode: null,
      });
      if (statusCalls === 1) throw new Error("transient network failure");
      return jsonResponse(terminalStatus());
    }
    if (url.includes("/api/agent-learning/reviews/review-1?")) {
      fullReviewCalls += 1;
      return jsonResponse(fullReviewCalls === 1 ? runningReview() : failedReview());
    }
    if (url.includes("/api/agent-profiles/agent-1")) {
      return jsonResponse({
        id: "agent-1",
        name: "Atlas",
        personality: "Observant",
        backstory: null,
        strategyStyle: "Build trust.",
        personaKey: "strategic",
        gender: "nonbinary",
        avatarUrl: null,
      });
    }
    if (url.endsWith("/api/agent-learning/eligible-inputs")) {
      return jsonResponse({
        mcp: { connectionState: "not_connected", requiredScopesVersion: "owner-learning-v1" },
      });
    }
    if (url.includes("/mcp-offer-viewed") || url.includes("/viewed")) {
      return jsonResponse({ recorded: true });
    }
    throw new Error(`Unexpected request: ${url}`);
  }) as typeof fetch;
});

afterEach(() => {
  cleanup();
  domWindow.close();
  globalThis.fetch = originalFetch;
  setApiBase("");
  Object.defineProperty(globalThis, "window", { configurable: true, value: originalWindow });
  Object.defineProperty(globalThis, "document", { configurable: true, value: originalDocument });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: originalNavigator });
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: originalLocalStorage,
  });
});

describe("owner learning workspace lifecycle", () => {
  test("recovers from one failed status poll and loads the terminal review", async () => {
    let mounted!: RenderResult;
    await act(async () => {
      mounted = render(<OwnerLearningReviewWorkspace agentId="agent-1" reviewId="review-1" />);
      await settlePromises();
    });
    expect(mounted.container.querySelector('[data-review-status="running"]')).not.toBeNull();
    expect(timers.pendingTimerCount).toBe(1);

    await act(async () => {
      await timers.runNextTimer();
      await settlePromises();
    });
    expect(statusCalls).toBe(1);
    expect(timers.pendingTimerCount).toBe(1);
    expect(mounted.container.querySelector('[data-review-status="running"]')).not.toBeNull();

    await act(async () => {
      await timers.runNextTimer();
      await settlePromises();
    });
    expect(statusCalls).toBe(2);
    expect(fullReviewCalls).toBe(2);
    expect(mounted.container.querySelector('[data-review-status="failed"]')).not.toBeNull();
    expect(timers.pendingTimerCount).toBe(0);

    await act(async () => mounted.unmount());
  });

  test("polls quietly without check-again noise, shows failed checks, and recovers on retry", async () => {
    let mounted!: RenderResult;
    await act(async () => {
      mounted = render(<OwnerLearningReviewWorkspace agentId="agent-1" reviewId="review-1" />);
      await settlePromises();
    });
    expect(mounted.queryByText("Checked just now")).toBeNull();
    expect(mounted.queryByRole("button", { name: "Check again" })).toBeNull();
    await act(async () => { await timers.runNextTimer(); await settlePromises(); });
    expect(mounted.getByText("Unable to check status")).not.toBeNull();
    statusMode = "running";
    await act(async () => { fireEvent.click(mounted.getByRole("button", { name: "Try again" })); await settlePromises(); });
    expect(mounted.queryByText("Unable to check status")).toBeNull();
    expect(mounted.queryByRole("button", { name: "Check again" })).toBeNull();
    expect(statusCalls).toBe(2);
    expect(fullReviewCalls).toBe(1);
    expect(mounted.container.querySelector('[data-review-status="running"]')).not.toBeNull();
    expect(timers.pendingTimerCount).toBe(1);
  });

  test("shares a pending manual retry with scheduled polling and hides it on completion", async () => {
    let mounted!: RenderResult;
    await act(async () => {
      mounted = render(<OwnerLearningReviewWorkspace agentId="agent-1" reviewId="review-1" />);
      await settlePromises();
    });
    // Trigger one failed status poll so the recovery retry button surfaces.
    await act(async () => { await timers.runNextTimer(); await settlePromises(); });
    expect(mounted.getByText("Unable to check status")).not.toBeNull();

    const fetchBeforeCheck = globalThis.fetch;
    let checks = 0;
    let resolveStatus: ((value: Response) => void) | undefined;
    globalThis.fetch = (async (request, init) => {
      if (String(request).includes("/status?")) {
        checks += 1;
        return new Promise<Response>((resolve) => { resolveStatus = resolve; });
      }
      return fetchBeforeCheck(request, init);
    }) as typeof fetch;
    await act(async () => { fireEvent.click(mounted.getByRole("button", { name: "Try again" })); await settlePromises(); });
    expect(mounted.getByRole("button", { name: "Retrying…" }).hasAttribute("disabled")).toBe(true);
    // Start the scheduled callback without waiting for its still-pending request.
    let scheduled: Promise<void> | undefined;
    await act(async () => { scheduled = timers.runNextTimer(); await settlePromises(); });
    expect(checks).toBe(1);
    await act(async () => { resolveStatus!(jsonResponse(terminalStatus())); await scheduled; await settlePromises(); });
    expect(mounted.container.querySelector('[data-review-status="failed"]')).not.toBeNull();
    expect(mounted.queryByText("Unable to check status")).toBeNull();
    expect(timers.pendingTimerCount).toBe(0);
  });

  test("clears the pending poll when the workspace unmounts", async () => {
    let mounted!: RenderResult;
    await act(async () => {
      mounted = render(<OwnerLearningReviewWorkspace agentId="agent-1" reviewId="review-1" />);
      await settlePromises();
    });
    expect(timers.pendingTimerCount).toBe(1);

    await act(async () => mounted.unmount());
    expect(timers.pendingTimerCount).toBe(0);
    expect(statusCalls).toBe(0);
  });

  test("stops polling after an ownership or missing-review response", async () => {
    statusMode = "terminal_404";
    let mounted!: RenderResult;
    await act(async () => {
      mounted = render(<OwnerLearningReviewWorkspace agentId="agent-1" reviewId="review-1" />);
      await settlePromises();
    });

    await act(async () => {
      await timers.runNextTimer();
      await settlePromises();
    });
    expect(statusCalls).toBe(1);
    expect(timers.pendingTimerCount).toBe(0);
    expect(mounted.getByText("Review unavailable.")).not.toBeNull();

    await act(async () => mounted.unmount());
  });

  test("continues polling after submitting an update for moderation and redirects to agent profile once applied", async () => {
    let applyStep: "ready" | "submitted" | "applied" = "ready";
    const navigated: string[] = [];
    const baseReview: OwnerLearningReview = {
      ...runningReview(),
      analysisStatus: "ready",
      stage: "complete",
      proposalFingerprint: "fp-1",
      applyDisposition: "available",
      result: {
        diagnosis: "Commit only after reciprocal support.",
        analysisTrack: "evidence_rich",
        recommendations: [],
        proposal: {
          field: "strategyStyle",
          before: "Commit early.",
          after: "Wait for reciprocal support before committing.",
        },
      },
    };
    const fetchBefore = globalThis.fetch;
    globalThis.fetch = (async (request, init) => {
      const url = String(request);
      if (url.includes("/apply")) {
        applyStep = "submitted";
        return jsonResponse({ applied: false });
      }
      if (url.includes("/status?")) {
        statusCalls += 1;
        if (statusCalls === 1) {
          return jsonResponse({
            ...terminalStatus(),
            analysisStatus: "ready",
            stage: "complete",
            resolution: null,
            applyDisposition: "submitted",
            applySubmissionState: "reviewing",
            safeFailureCode: null,
          });
        }
        applyStep = "applied";
        return jsonResponse({
          ...terminalStatus(),
          analysisStatus: "ready",
          stage: "complete",
          resolution: "applied",
          applyDisposition: "applied",
          applySubmissionState: null,
          safeFailureCode: null,
        });
      }
      if (url.includes("/api/agent-learning/reviews/review-1?")) {
        fullReviewCalls += 1;
        if (applyStep === "ready") return jsonResponse(baseReview);
        if (applyStep === "submitted") {
          return jsonResponse({
            ...baseReview,
            applyDisposition: "submitted",
            applySubmissionState: "reviewing",
            resolution: null,
          });
        }
        return jsonResponse({
          ...baseReview,
          applyDisposition: "applied",
          applySubmissionState: null,
          resolution: "applied",
        });
      }
      return fetchBefore(request, init);
    }) as typeof fetch;

    let mounted!: RenderResult;
    await act(async () => {
      mounted = render(
        <OwnerLearningReviewWorkspace
          agentId="agent-1"
          reviewId="review-1"
          onNavigate={(href) => navigated.push(href)}
        />,
      );
      await settlePromises();
    });
    expect(timers.pendingTimerCount).toBe(0);

    await act(async () => {
      fireEvent.click(mounted.getByRole("button", { name: "Apply strategy update" }));
      await settlePromises();
    });

    // Polling starts while moderation is screening the submitted update.
    expect(mounted.getByText("Checking update…")).not.toBeNull();
    expect(timers.pendingTimerCount).toBe(1);
    expect(navigated).toEqual([]);

    // First status poll still submitted -> keeps polling.
    await act(async () => {
      await timers.runNextTimer();
      await settlePromises();
    });
    expect(timers.pendingTimerCount).toBe(1);
    expect(navigated).toEqual([]);

    // Second status poll accepted -> stops polling and redirects to agent profile with success banner params.
    await act(async () => {
      await timers.runNextTimer();
      await settlePromises();
    });
    expect(timers.pendingTimerCount).toBe(0);
    expect(navigated).toEqual([
      "/dashboard/agents/agent-1?reviewApplied=applied&reviewId=review-1&game=influence",
    ]);

    await act(async () => mounted.unmount());
  });

  test("stops automatic polling and shows held state when screening transitions from reviewing to held", async () => {
    let submissionState: "reviewing" | "held" = "reviewing";
    const navigated: string[] = [];
    const submittedReview: OwnerLearningReview = {
      ...runningReview(),
      analysisStatus: "ready",
      stage: "complete",
      proposalFingerprint: "fp-1",
      applyDisposition: "submitted",
      applySubmissionState: "reviewing",
      resolution: null,
      result: {
        diagnosis: "Commit only after reciprocal support.",
        analysisTrack: "evidence_rich",
        recommendations: [],
        proposal: {
          field: "strategyStyle",
          before: "Commit early.",
          after: "Wait for reciprocal support before committing.",
        },
      },
    };
    const fetchBefore = globalThis.fetch;
    globalThis.fetch = (async (request, init) => {
      const url = String(request);
      if (url.includes("/status?")) {
        submissionState = "held";
        return jsonResponse({
          ...terminalStatus(),
          analysisStatus: "ready",
          stage: "complete",
          resolution: null,
          applyDisposition: "submitted",
          applySubmissionState: "held",
          safeFailureCode: null,
        });
      }
      if (url.includes("/api/agent-learning/reviews/review-1?")) {
        return jsonResponse({
          ...submittedReview,
          applySubmissionState: submissionState,
        });
      }
      return fetchBefore(request, init);
    }) as typeof fetch;

    let mounted!: RenderResult;
    await act(async () => {
      mounted = render(
        <OwnerLearningReviewWorkspace
          agentId="agent-1"
          reviewId="review-1"
          onNavigate={(href) => navigated.push(href)}
        />,
      );
      await settlePromises();
    });

    try {
      expect(mounted.getByText("Checking update…")).not.toBeNull();
      expect(timers.pendingTimerCount).toBe(1);

      await act(async () => {
        await timers.runNextTimer();
        await settlePromises();
      });

      expect(timers.pendingTimerCount).toBe(0);
      expect(navigated).toEqual([]);
      expect(mounted.getByText("Needs moderation review")).not.toBeNull();
    } finally {
      await act(async () => mounted.unmount());
    }
  });

  test("shows a one-shot success banner on the agent profile page after redirect and strips query params", async () => {
    domWindow.happyDOM.setURL(
      "http://localhost/dashboard/agents/agent-1?reviewApplied=applied&reviewId=review-1&game=werewolf",
    );
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/agent-profiles/agent-1")) {
        return jsonResponse({ id: "agent-1", name: "Milo Hartwell", profileHref: "/agents/milo" });
      }
      if (url.includes("/api/seasons")) {
        return jsonResponse({ seasons: [] });
      }
      if (url.includes("/api/agent-learning/eligible-inputs")) {
        return jsonResponse({
          activeReview: null,
          profiles: [],
          credit: {
            mode: "metered",
            available: false,
            latestEligibleCompletion: null,
          },
          prompt: { threshold: null, prominent: false },
          mcp: { connectionState: "disconnected" },
        });
      }
      if (url.includes("/api/agent-learning/history")) {
        return jsonResponse({ items: [] });
      }
      return jsonResponse({});
    }) as typeof fetch;

    let mounted!: RenderResult;
    await act(async () => {
      mounted = render(<AgentSeasonAnalysisView agentId="agent-1" />);
      await settlePromises();
      await settlePromises();
    });

    try {
      const toast = mounted.getByTestId("agent-review-outcome-toast");
      expect(toast.textContent).toContain("Strategy update live");
      expect(toast.textContent).toContain("Milo Hartwell’s updated Werewolf strategy is active.");
      expect(toast.textContent).toContain("Find a game →");
      expect(toast.textContent).toContain("View review");
      expect(domWindow.location.search).toBe("");

      await act(async () => {
        fireEvent.click(mounted.getByRole("button", { name: "Dismiss update notification" }));
      });
      expect(mounted.queryByTestId("agent-review-outcome-toast")).toBeNull();
    } finally {
      await act(async () => mounted.unmount());
    }
  });

  test("dismisses open Clear notes confirmation when switching between Influence and Werewolf (F-019)", async () => {
    const deleteCalls: string[] = [];
    globalThis.fetch = (async (request, init) => {
      const url = String(request);
      if (url.includes("/api/agent-profiles/agent-1/memory") && init?.method === "DELETE") {
        deleteCalls.push(url);
      }
      if (url.includes("/api/agent-profiles/agent-1/memory")) {
        return jsonResponse({
          agentProfileId: "agent-1",
          agentName: "Atlas",
          memoryEnabled: true,
          memoryAutoApply: false,
          publicImpressionsEnabled: true,
          entitled: true,
          hasGameMasterPass: true,
          privileged: false,
          paused: false,
          version: 1,
          compactedGameCount: 2,
          lastCompactedGameId: "game-1",
          lastCompactedAt: "2026-08-04T12:00:00.000Z",
          pendingCounts: { total: 0, influence: 0, werewolf: 0 },
          notebook: {
            schemaVersion: 2,
            influencePlaybook: [
              {
                id: "inf-note-1",
                note: "Influence note one.",
                status: "approved",
                sourceGameId: "game-1",
                updatedAt: "2026-08-04T12:00:00.000Z",
              },
            ],
            werewolfPlaybook: [
              {
                id: "ww-note-1",
                note: "Werewolf note one.",
                status: "approved",
                sourceGameId: "game-2",
                updatedAt: "2026-08-04T12:00:00.000Z",
              },
            ],
            pendingInfluencePlaybook: [],
            pendingWerewolfPlaybook: [],
            opponents: [],
            publicQuotes: [],
            recentGames: [],
          },
          recentJobs: [],
        });
      }
      return jsonResponse({});
    }) as typeof fetch;

    let mounted!: RenderResult;
    await act(async () => {
      mounted = render(<AgentBrainMemoryPanel agentId="agent-1" gameKind="influence" />);
      await settlePromises();
      await settlePromises();
    });

    try {
      // Open Clear Influence notes confirmation
      await act(async () => {
        fireEvent.click(mounted.getByRole("button", { name: "Clear Influence notes" }));
      });
      expect(mounted.container.textContent).toContain(
        "Clear all Influence memory notes for this agent?",
      );

      // Switching mode to Werewolf must dismiss the open Influence confirmation!
      await act(async () => {
        mounted.rerender(<AgentBrainMemoryPanel agentId="agent-1" gameKind="werewolf" />);
      });
      expect(mounted.container.textContent).not.toContain(
        "Clear all Werewolf memory notes for this agent?",
      );
      expect(mounted.queryByRole("button", { name: "Clear notes" })).toBeNull();
      expect(mounted.getByRole("button", { name: "Clear Werewolf notes" })).toBeTruthy();

      // Switching back to Influence keeps it dismissed rather than resurrecting the abandoned confirmation
      await act(async () => {
        mounted.rerender(<AgentBrainMemoryPanel agentId="agent-1" gameKind="influence" />);
      });
      expect(mounted.queryByRole("button", { name: "Clear notes" })).toBeNull();
      expect(deleteCalls).toHaveLength(0);
    } finally {
      await act(async () => mounted.unmount());
    }
  });
});

class FakeTimers {
  private nextTimerId = 1;
  private readonly timers = new Map<number, () => void>();

  get pendingTimerCount(): number {
    return this.timers.size;
  }

  setTimeout = (callback: TimerHandler): number => {
    const id = this.nextTimerId++;
    this.timers.set(id, () => {
      if (typeof callback === "function") callback();
    });
    return id;
  };

  clearTimeout = (id: number): void => {
    this.timers.delete(id);
  };

  async runNextTimer(): Promise<void> {
    const next = this.timers.entries().next().value as [number, () => void] | undefined;
    if (!next) throw new Error("Expected a pending timer");
    this.timers.delete(next[0]);
    next[1]();
    await settlePromises();
  }
}

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

async function settlePromises(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

function runningReview(): OwnerLearningReview {
  return {
    id: "review-1",
    gameKind: "influence",
    agentProfileId: "agent-1",
    reviewedRevisionId: "revision-1",
    selectedGameIds: ["game-1"],
    analysisTrack: "evidence_rich",
    analysisStatus: "running",
    stage: "scanning_narratives",
    capacitySubstatus: null,
    resolution: null,
    result: null,
    proposalFingerprint: null,
    safeFailureCode: null,
    retryable: true,
    ownerRetriesRemaining: 1,
    logicalCallCount: 1,
    diveCount: 0,
    applyDisposition: "not_ready",
    evidence: { games: [] },
    application: null,
    createdAt: "2026-08-04T12:00:00.000Z",
    updatedAt: "2026-08-04T12:01:00.000Z",
    resolvedAt: null,
  };
}

function failedReview(): OwnerLearningReview {
  return {
    ...runningReview(),
    analysisStatus: "failed",
    safeFailureCode: "provider_timeout",
    retryable: true,
    updatedAt: "2026-08-04T12:02:00.000Z",
  };
}

function terminalStatus(): OwnerLearningReviewStatus {
  const review = failedReview();
  return {
    analysisStatus: review.analysisStatus,
    stage: review.stage,
    capacitySubstatus: review.capacitySubstatus,
    resolution: review.resolution,
    proposalFingerprint: review.proposalFingerprint,
    safeFailureCode: review.safeFailureCode,
    retryable: review.retryable,
    ownerRetriesRemaining: review.ownerRetriesRemaining,
    logicalCallCount: review.logicalCallCount,
    diveCount: review.diveCount,
    applyDisposition: review.applyDisposition,
    updatedAt: review.updatedAt,
    resolvedAt: review.resolvedAt,
  };
}
