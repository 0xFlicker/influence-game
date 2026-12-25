import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render, waitFor } from "@testing-library/react";
import { Window as HappyDOMWindow } from "happy-dom";
import { setApiBase, storeAuthToken } from "@/lib/api";
import { AgentScreening, ModerationInbox, SnapshotComparison, screeningFailureSummary } from "../moderation-inbox";

const originalFetch = globalThis.fetch;
const originalWindow = globalThis.window;
const originalDocument = globalThis.document;
const originalNavigator = globalThis.navigator;
const originalLocalStorage = globalThis.localStorage;
const originalSessionStorage = globalThis.sessionStorage;
const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;

let activeWindow: HappyDOMWindow | null = null;

function installDom(): void {
  activeWindow = new HappyDOMWindow({ url: "http://localhost/moderation" });
  Object.defineProperty(globalThis, "window", { configurable: true, value: activeWindow });
  Object.defineProperty(globalThis, "document", { configurable: true, value: activeWindow.document });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: activeWindow.navigator });
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: activeWindow.localStorage });
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: activeWindow.sessionStorage });
}

function installFetchMock(
  handler: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
): void {
  globalThis.fetch = Object.assign(handler, {
    preconnect: originalFetch.preconnect,
  }) as typeof fetch;
}

function pngResponse(): Response {
  return new Response(new Uint8Array([137, 80, 78, 71]), {
    status: 200,
    headers: { "Content-Type": "image/png" },
  });
}

afterEach(async () => {
  cleanup();
  await new Promise((resolve) => setTimeout(resolve, 0));
  globalThis.fetch = originalFetch;
  URL.createObjectURL = originalCreateObjectURL;
  URL.revokeObjectURL = originalRevokeObjectURL;
  setApiBase("");
  Object.defineProperty(globalThis, "window", { configurable: true, value: originalWindow });
  Object.defineProperty(globalThis, "document", { configurable: true, value: originalDocument });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: originalNavigator });
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: originalLocalStorage });
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: originalSessionStorage });
  activeWindow?.close();
  activeWindow = null;
});

describe("moderation inbox image evidence previews", () => {
  test("renders retained image preview inline for AI screening image findings", async () => {
    installDom();
    setApiBase("https://api.example.test");
    storeAuthToken("mod-token-123");

    const requested: Array<{ url: string; auth: string | null; credentials: RequestCredentials | undefined }> = [];
    let blobIndex = 0;
    URL.createObjectURL = () => `blob:evidence-${++blobIndex}`;
    URL.revokeObjectURL = () => {};
    installFetchMock(async (input, init) => {
      const headers = new Headers(init?.headers);
      requested.push({
        url: String(input),
        auth: headers.get("Authorization"),
        credentials: init?.credentials,
      });
      return pngResponse();
    });

    const flaggedHash = "f431d4b4fcd2dd56a11848a1278e4004aa9b6bed6bbda4d322880203dc52b4a4";
    const mounted = render(
      <AgentScreening
        reviewId="review-1"
        latest={true}
        screening={{
          mode: "enforced",
          status: "completed",
          policyVersion: "house-agent-enforced-v2",
          models: ["omni-moderation-latest", "gpt-6-luna"],
          failureCode: null,
          finishedAt: "2026-12-18T18:48:46.000Z",
          recommendation: "review",
          assessmentScope: "full",
          safetyRefused: false,
          attempts: [],
          result: {
            recommendation: "review",
            summary: "Visual design flagged for human review.",
            findings: [
              {
                category: "offensive_content",
                source: "image",
                field: "",
                quote: "",
                assetHash: flaggedHash,
                explanation: "Suggestive outfit.",
              },
            ],
          },
          safetySignals: null,
        }}
      />,
    );

    await waitFor(() => {
      const img = mounted.getByAltText("Flagged retained artwork") as HTMLImageElement;
      expect(img.getAttribute("src")).toBe("blob:evidence-1");
    });

    expect(mounted.container.textContent).toContain(`Retained image: ${flaggedHash}`);
    expect(requested).toEqual([
      {
        url: `https://api.example.test/api/moderation/reviews/review-1/evidence/${flaggedHash}`,
        auth: "Bearer mod-token-123",
        credentials: "include",
      },
    ]);
  });

  test("does not fetch evidence for text-only AI screening findings", () => {
    installDom();
    let fetchCalls = 0;
    installFetchMock(async () => {
      fetchCalls += 1;
      return pngResponse();
    });

    const mounted = render(
      <AgentScreening
        reviewId="review-text"
        latest={true}
        screening={{
          mode: "enforced",
          status: "completed",
          policyVersion: "house-agent-enforced-v2",
          models: ["omni-moderation-latest", "gpt-6-luna"],
          failureCode: null,
          finishedAt: "2026-12-18T18:48:46.000Z",
          recommendation: "review",
          assessmentScope: "full",
          safetyRefused: false,
          attempts: [],
          result: {
            recommendation: "review",
            summary: "Collusion text detected.",
            findings: [
              {
                category: "outside_game_collusion",
                source: "text",
                field: "strategyStyle",
                quote: "Always vote with Fred",
                assetHash: "",
                explanation: "Pre-arranged coordination.",
              },
            ],
          },
          safetySignals: null,
        }}
      />,
    );

    expect(mounted.container.textContent).toContain("Always vote with Fred");
    expect(fetchCalls).toBe(0);
  });

  test("renders screening failure summary, code, detail callout, and per-attempt error details in the operations table", () => {
    installDom();
    expect(screeningFailureSummary("provider_auth_failed")).toBe("Provider authentication failed");
    expect(screeningFailureSummary("publication_roster_conflict")).toBe("Screening finished, but a waiting-game roster conflict blocked automatic publication");
    expect(screeningFailureSummary("unknown_code")).toBeNull();

    const mounted = render(
      <AgentScreening
        reviewId="review-auth-failed"
        latest={true}
        screening={{
          mode: "enforced",
          status: "incomplete",
          policyVersion: "house-agent-enforced-v2",
          models: ["omni-moderation-latest"],
          failureCode: "provider_auth_failed",
          failureDetail: "OpenAI OIDC token exchange failed (HTTP 401: invalid_request_error)",
          finishedAt: "2026-12-25T16:28:41.310Z",
          recommendation: null,
          assessmentScope: "full",
          safetyRefused: false,
          attempts: [
            {
              stage: "moderation",
              ordinal: 1,
              outcome: "retryable",
              httpStatus: 429,
              providerCode: "rate_limit_exceeded",
              refusal: null,
              errorDetail: "Transient rate limit on first moderation attempt",
            },
            {
              stage: "moderation",
              ordinal: 2,
              outcome: "failed",
              httpStatus: 401,
              providerCode: "invalid_request_error",
              refusal: null,
              errorDetail: "OpenAI OIDC token exchange failed (HTTP 401: invalid_request_error)",
            },
          ],
          result: null,
          safetySignals: null,
        }}
      />,
    );

    const alert = mounted.getByRole("alert");
    expect(alert.textContent).toContain("Provider authentication failed");
    expect(alert.textContent).toContain("provider_auth_failed");
    expect(alert.textContent).toContain("OpenAI OIDC token exchange failed (HTTP 401: invalid_request_error)");
    expect(alert.textContent).not.toContain("Transient rate limit on first moderation attempt");

    const summary = mounted.getByText("Screening operations (2)");
    const details = summary.closest("details") as HTMLDetailsElement | null;
    expect(details).not.toBeNull();
    details!.open = true;
    const rows = Array.from(details!.querySelectorAll("tbody tr"));
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain("429");
    expect(rows[0]!.textContent).toContain("rate_limit_exceeded");
    expect(rows[0]!.textContent).toContain("Transient rate limit on first moderation attempt");
    expect(rows[1]!.textContent).toContain("401");
    expect(rows[1]!.textContent).toContain("invalid_request_error");
    expect(rows[1]!.textContent).toContain("OpenAI OIDC token exchange failed (HTTP 401: invalid_request_error)");

    cleanup();
    const historical = render(
      <AgentScreening
        reviewId="review-legacy-transport"
        latest={true}
        screening={{
          mode: "enforced",
          status: "incomplete",
          policyVersion: "house-agent-enforced-v2",
          models: ["omni-moderation-latest"],
          failureCode: "transport_uncertain",
          failureDetail: "Socket closed before headers were received",
          finishedAt: "2026-12-25T16:28:41.310Z",
          recommendation: null,
          assessmentScope: "full",
          safetyRefused: false,
          attempts: [
            {
              stage: "moderation",
              ordinal: 1,
              outcome: "failed",
              httpStatus: null,
              providerCode: null,
              refusal: null,
              errorDetail: "Socket closed before headers were received",
            },
          ],
          result: null,
          safetySignals: null,
        }}
      />,
    );
    expect(historical.getByRole("alert").textContent).toContain("transport_uncertain");
    expect(historical.getByRole("alert").textContent).toContain("Socket closed before headers were received");
    const legacyRow = historical.container.querySelector("details tbody tr");
    expect(legacyRow?.textContent).toContain("—");
    expect(legacyRow?.textContent).toContain("failed");
    expect(legacyRow?.textContent).toContain("Socket closed before headers were received");
  });

  test("shows submitted artwork by default on text-only edits where artwork is unchanged", async () => {
    installDom();
    setApiBase("https://api.example.test");
    const requestedUrls: string[] = [];
    let blobIndex = 0;
    URL.createObjectURL = () => `blob:unchanged-${++blobIndex}`;
    URL.revokeObjectURL = () => {};
    installFetchMock(async (input) => {
      requestedUrls.push(String(input));
      return pngResponse();
    });

    const portraitHash = "715a1e05c7b7d9e38f88c9c2fcfccaeda16b8cdeb05f04ec2a3f591f4d8a635a";
    const bodyHash = "f431d4b4fcd2dd56a11848a1278e4004aa9b6bed6bbda4d322880203dc52b4a4";
    const assets = {
      [`/api/agent-profiles/images/${portraitHash}`]: portraitHash,
      [`/api/agent-profiles/images/${bodyHash}`]: bodyHash,
    };

    const mounted = render(
      <SnapshotComparison
        reviewId="review-unchanged"
        parent={{
          id: "rev-2",
          snapshot: {
            name: "XANNY",
            visualDesign: "pastel lavender-purple",
            assets,
          },
        }}
        revision={{
          id: "rev-3",
          snapshot: {
            name: "XANNY",
            visualDesign: "pastel lavender-blue",
            assets,
          },
        }}
      />,
    );

    expect(mounted.container.textContent).toContain("Artwork unchanged");
    expect(mounted.container.textContent).toContain("Submitted artwork (unchanged from previous revision)");

    await waitFor(() => {
      const images = mounted.getAllByAltText("Retained submitted artwork");
      expect(images).toHaveLength(2);
    });

    expect(requestedUrls).toEqual([
      `https://api.example.test/api/moderation/reviews/review-unchanged/evidence/${portraitHash}`,
      `https://api.example.test/api/moderation/reviews/review-unchanged/evidence/${bodyHash}`,
    ]);
  });

  test("shows previous and submitted artwork side-by-side when artwork changed", async () => {
    installDom();
    setApiBase("https://api.example.test");
    let blobIndex = 0;
    URL.createObjectURL = () => `blob:changed-${++blobIndex}`;
    URL.revokeObjectURL = () => {};
    installFetchMock(async () => pngResponse());

    const oldHash = "b3e7c631b53131f7d4e45d2845d22eab730b73017bc8de0b8c0178e57bd389db";
    const newHash = "f431d4b4fcd2dd56a11848a1278e4004aa9b6bed6bbda4d322880203dc52b4a4";

    const mounted = render(
      <SnapshotComparison
        reviewId="review-changed"
        parent={{
          id: "rev-1",
          snapshot: {
            name: "XANNY",
            assets: { [`/api/agent-profiles/images/${oldHash}`]: oldHash },
          },
        }}
        revision={{
          id: "rev-2",
          snapshot: {
            name: "XANNY",
            assets: { [`/api/agent-profiles/images/${newHash}`]: newHash },
          },
        }}
      />,
    );

    expect(mounted.container.textContent).toContain("Artwork changed");
    expect(mounted.container.textContent).toContain("Previous artwork");
    expect(mounted.container.textContent).toContain("Submitted artwork");

    await waitFor(() => {
      expect(mounted.getByAltText("Previous retained artwork").getAttribute("src")).toBe("blob:changed-1");
      expect(mounted.getByAltText("Retained submitted artwork").getAttribute("src")).toBe("blob:changed-2");
    });
  });

  test("links directly to the live agent profile from the moderation detail header", async () => {
    installDom();
    setApiBase("https://api.example.test");
    storeAuthToken("mod-token-123");
    activeWindow!.history.replaceState({}, "", "/moderation?review=rev-header-1");

    const agentId = "c537198c-5050-4e90-b9c3-d65e57182f60";
    installFetchMock(async (input) => {
      const url = String(input);
      if (url.includes("/api/moderation/queue")) {
        return new Response(JSON.stringify({
          activeClaim: null,
          items: [],
          nextOffset: null,
          serverTime: "2026-12-18T19:25:00.000Z",
          canEscalateReview: false,
          canUndo: false,
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url.includes("/api/moderation/screening-overview")) {
        return new Response(JSON.stringify({
          scope: "ordinary",
          policyVersion: "house-agent-enforced-v2",
          serverTime: "2026-12-18T19:25:00.000Z",
          total: 1,
          statuses: { pending: 0, running: 0, completed: 1, incomplete: 0 },
          recommendations: { no_concern: 0, review: 1, inconclusive: 0 },
          failures: [],
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url.includes("/api/moderation/reviews/rev-header-1")) {
        return new Response(JSON.stringify({
          screening: null,
          isLatestSubmission: true,
          canUndo: false,
          archived: false,
          owner: null,
          review: { id: "rev-header-1", version: 1, cycle: 1, status: "resolved", route: "ordinary", disposition: "allowed", held: false },
          revision: { id: "content-rev-3", agentProfileId: agentId, userId: "user-1", snapshot: { name: "XANNY", assets: {} } },
          parent: null,
          claim: null,
          serverTime: "2026-12-18T19:25:00.000Z",
          history: [],
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return pngResponse();
    });

    const mounted = render(<ModerationInbox />);
    await waitFor(() => {
      const link = mounted.getByRole("link", { name: "View agent profile" });
      expect(link.getAttribute("href")).toBe(`/agents/${agentId}`);
    });
  });
});
