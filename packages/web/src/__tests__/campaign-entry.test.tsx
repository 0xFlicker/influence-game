import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { Window } from "happy-dom";
import {
  CampaignIdeaHandoff,
  type ResolvedCampaignIdea,
} from "../components/campaigns/campaign-idea-handoff";
import {
  campaignIdeaKey,
  readCampaignIdea,
  SEASON_ONE_SLUG,
  seasonOneCreationHref,
  writeCampaignIdea,
} from "../components/campaigns/season-one-entry";
import type { InfluenceAuthState } from "../hooks/use-auth";
import { RuntimeConfigProvider } from "../lib/runtime-config";
import type { SeasonIdentity } from "../lib/api";

const pushedRoutes: string[] = [];
mock.module("next/navigation", () => ({
  useRouter: () => ({
    push: (href: string) => pushedRoutes.push(href),
    replace: (href: string) => pushedRoutes.push(href),
  }),
  usePathname: () => "/",
}));
const { InfluenceAuthContext } = await import("../hooks/use-auth");

const season: SeasonIdentity = {
  id: "s1",
  slug: SEASON_ONE_SLUG,
  name: "Season 1",
  status: "active",
  ratedPool: "free",
  admissionStartsAt: null,
  admissionClosesAt: null,
  finalizedAt: null,
};
test("campaign entry pins Season 1 even when another active season comes first", () => {
  const url = new URL(
    seasonOneCreationHref([{ ...season, id: "s2", slug: "season-2" }, season]),
    "https://thehouse.game",
  );
  expect(url.pathname).toBe("/agents/create");
  expect(Object.fromEntries(url.searchParams)).toEqual({
    flow: "daily_free",
    seasonId: "s1",
    season: SEASON_ONE_SLUG,
  });

  const stagingSeason: SeasonIdentity = {
    ...season,
    id: "s1-stg",
    slug: "season-1-d9cf369a",
  };
  const stagingUrl = new URL(
    seasonOneCreationHref(
      [{ ...season, id: "s2", slug: "season-2" }, stagingSeason],
      Date.now(),
      "season-1-d9cf369a",
    ),
    "https://staging.thehouse.game",
  );
  expect(Object.fromEntries(stagingUrl.searchParams)).toEqual({
    flow: "daily_free",
    seasonId: "s1-stg",
    season: "season-1-d9cf369a",
  });
});
test("missing, closed, and future Season 1 never substitute another season", () => {
  const now = Date.parse("2026-11-08T12:00:00Z");
  for (const unavailable of [
    [],
    [{ ...season, slug: "season-2" }],
    [{ ...season, status: "closing" as const }],
    [{ ...season, admissionStartsAt: "2026-11-09T00:00:00Z" }],
    [{ ...season, admissionClosesAt: "2026-11-08T12:00:00Z" }],
  ]) {
    expect(() => seasonOneCreationHref(unavailable, now)).toThrow(
      "not accepting",
    );
  }
});
const keys = [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "HTMLTextAreaElement",
  "Element",
  "Node",
  "Event",
  "InputEvent",
  "KeyboardEvent",
  "sessionStorage",
] as const;
const saved = new Map(
  keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
);
const originalFetch = globalThis.fetch;
let dom: Window;
beforeEach(() => {
  pushedRoutes.length = 0;
  dom = new Window({ url: "http://localhost/season-1/create" });
  for (const key of keys)
    Object.defineProperty(globalThis, key, {
      configurable: true,
      value: key === "window" ? dom : dom[key],
    });
});
afterEach(async () => {
  await act(async () => {
    cleanup();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  globalThis.fetch = originalFetch;
  dom.close();
  for (const key of keys) {
    const descriptor = saved.get(key);
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});
test("idea handoff waits for draft recovery, carries structured autoStart + turnstileToken, and keeps storage until auto-send consumes it", async () => {
  writeCampaignIdea("new", {
    text: "A magician with a secret",
    autoStart: true,
    turnstileToken: "hap1.proof",
  });
  expect(readCampaignIdea("new")).toEqual({
    text: "A magician with a secret",
    autoStart: true,
    turnstileToken: "hap1.proof",
  });
  const applied: ResolvedCampaignIdea[] = [];
  const apply = (idea: ResolvedCampaignIdea) => applied.push(idea);
  const view = render(
    <CampaignIdeaHandoff
      requestId="new"
      ready={false}
      hasConversation={false}
      onApply={apply}
    />,
  );
  expect(applied).toEqual([]);
  view.rerender(
    <CampaignIdeaHandoff
      requestId="new"
      ready
      hasConversation={false}
      onApply={apply}
    />,
  );
  await waitFor(() =>
    expect(applied).toEqual([
      {
        id: "new",
        text: "A magician with a secret",
        autoStart: true,
        turnstileToken: "hap1.proof",
      },
    ]),
  );
  // autoStart payloads remain in storage until the chat dispatch consumes them.
  expect(sessionStorage.getItem(campaignIdeaKey("new"))).not.toBeNull();
  view.rerender(
    <CampaignIdeaHandoff
      requestId="new"
      ready
      hasConversation
      onApply={apply}
    />,
  );
  expect(applied).toHaveLength(1);
});
test("an existing conversation immediately starts fresh with the new landing-page idea (no top banner)", async () => {
  sessionStorage.setItem(campaignIdeaKey("new"), "A loyal underdog");
  const applied: ResolvedCampaignIdea[] = [];
  const fresh: ResolvedCampaignIdea[] = [];
  const view = render(
    <CampaignIdeaHandoff
      requestId="new"
      ready
      hasConversation
      onApply={(idea) => applied.push(idea)}
      onStartFresh={(idea) => {
        fresh.push(idea);
        return true;
      }}
    />,
  );
  await waitFor(() =>
    expect(fresh).toEqual([
      { id: "new", text: "A loyal underdog", autoStart: true },
    ]),
  );
  expect(applied).toEqual([]);
  expect(view.queryByRole("button", { name: "Use this idea in the composer" })).toBeNull();
});
test("when an anonymous visitor has exhausted free turns, existing preview is kept and signup is requested", async () => {
  sessionStorage.setItem(campaignIdeaKey("new"), "A loyal underdog");
  const applied: ResolvedCampaignIdea[] = [];
  const fresh: ResolvedCampaignIdea[] = [];
  let accountRequests = 0;
  render(
    <CampaignIdeaHandoff
      requestId="new"
      ready
      hasConversation
      anonymousExhausted
      onApply={(idea) => applied.push(idea)}
      onStartFresh={(idea) => {
        fresh.push(idea);
        return true;
      }}
      onRequireAccount={() => {
        accountRequests += 1;
      }}
    />,
  );
  await waitFor(() => expect(accountRequests).toBe(1));
  expect(applied).toEqual([]);
  expect(fresh).toEqual([]);
  expect(sessionStorage.getItem(campaignIdeaKey("new"))).toBeNull();
});
test("blocked session storage fails silently without crashing or applying", async () => {
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    get() {
      throw new Error("Denied");
    },
  });
  let applied = 0;
  render(
    <CampaignIdeaHandoff
      requestId="new"
      ready
      hasConversation={false}
      onApply={() => {
        applied += 1;
      }}
    />,
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(applied).toBe(0);
});

test("AI selector shows inline client setup and starter prompts remain copyable without clipboard access", async () => {
  const { AiCampaignTools } =
    await import("../components/campaigns/ai-campaign-tools");
  const view = render(<AiCampaignTools />);
  fireEvent.change(view.getByLabelText("Your AI client"), {
    target: { value: "chatgpt" },
  });
  const installLink = view.getByRole("link", { name: /Install in ChatGPT/ });
  expect(installLink.getAttribute("href")).toMatch(/^https:\/\/chatgpt\.com\/plugins\//);
  expect(view.getByText(/press Connect/i)).toBeTruthy();
  expect(view.getByText("ChatGPT manual setup")).toBeTruthy();
  fireEvent.change(view.getByLabelText("Your AI client"), {
    target: { value: "codex" },
  });
  expect(view.queryByRole("link", { name: /Open .* setup|Install in/ })).toBeNull();
  expect(
    view.getByText(
      "codex mcp add the-house-influence --url http://localhost:3000/mcp",
    ),
  ).toBeTruthy();
  expect(view.getByText("Set up Codex")).toBeTruthy();
  fireEvent.click(view.getAllByRole("button", { name: "Use this prompt" })[2]!);
  const prompt = view.getByRole("textbox", {
    name: "Prepare for Season 1",
  }) as HTMLTextAreaElement;
  expect(prompt.value).toContain("do not substitute a different season");
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: undefined,
  });
  fireEvent.click(view.getByRole("button", { name: "Copy prompt" }));
  await waitFor(() =>
    expect(view.getByRole("status").textContent).toContain("manual copying"),
  );
  expect(prompt.selectionEnd - prompt.selectionStart).toBe(prompt.value.length);
});

test("a later campaign idea starts fresh immediately when the creator route is reused", async () => {
  writeCampaignIdea("first", { text: "First idea", autoStart: false });
  writeCampaignIdea("second", { text: "Second idea", autoStart: true });
  const applied: ResolvedCampaignIdea[] = [];
  const fresh: ResolvedCampaignIdea[] = [];
  const onApply = (idea: ResolvedCampaignIdea) => applied.push(idea);
  const view = render(
    <CampaignIdeaHandoff
      requestId="first"
      ready
      hasConversation={false}
      onApply={onApply}
      onStartFresh={(idea) => {
        fresh.push(idea);
        return true;
      }}
    />,
  );
  expect(applied.map((item) => item.text)).toEqual(["First idea"]);
  view.rerender(
    <CampaignIdeaHandoff
      requestId="second"
      ready
      hasConversation
      onApply={onApply}
      onStartFresh={(idea) => {
        fresh.push(idea);
        return true;
      }}
    />,
  );
  await waitFor(() =>
    expect(fresh.map((item) => item.text)).toEqual(["Second idea"]),
  );
});

test("CreationCta surfaces an existing sessionStorage draft card alongside 'Or start someone new'", async () => {
  sessionStorage.setItem(
    "influence:agent-editor:4:anonymous:create:daily_free:s1",
    JSON.stringify({
      version: 4,
      savedAt: "2026-12-16T20:00:00.000Z",
      creationRequestId: "11111111-1111-4111-8111-111111111111",
      base: { name: "" },
      current: {
        name: "Mira Vale",
        personality: "A warm diplomat who quietly keeps receipts on every promise.",
      },
    }),
  );
  const { CreationCta } = await import("../components/campaigns/creation-cta");
  const { RuntimeConfigProvider } = await import("../lib/runtime-config");
  const view = render(
    <RuntimeConfigProvider
      initialConfig={{
        TURNSTILE_SITE_KEY: "",
        PRIVY_APP_ID: "",
        CLERK_PUBLISHABLE_KEY: "",
        MANAGED_AUTH_MODE: "full",
        API_URL: "",
        WS_URL: "",
        MCP_OAUTH_RESOURCE_URI: "",
        ADMIN_ADDRESS: "",
        EPHEMERAL: false,
        EPHEMERAL_PR: "",
      }}
    >
      <CreationCta composer />
    </RuntimeConfigProvider>,
  );
  expect(await view.findByText("Draft in progress")).toBeTruthy();
  const link = view.getByRole("link", { name: "Continue Mira Vale →" });
  expect(link.getAttribute("href")).toContain("/agents/create?");
  expect(link.getAttribute("href")).toContain("seasonId=s1");
  expect(view.getByLabelText("Or start someone new")).toBeTruthy();
});

test("CreationCta defers Turnstile to /agents/create, submits on Enter, and passes idea in sessionStorage", async () => {
  let renderedTurnstile = false;
  (dom as unknown as { turnstile?: unknown }).turnstile = {
    render() {
      renderedTurnstile = true;
      return "widget-unused";
    },
    remove() {},
  };
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/api/seasons")) {
        return Response.json({ seasons: [season] });
      }
      throw new Error(`Unexpected fetch ${url}`);
    },
    { preconnect: originalFetch.preconnect },
  );
  const { CreationCta } = await import("../components/campaigns/creation-cta");
  const auth = {
    ready: true,
    authenticated: false,
    account: null,
  } as InfluenceAuthState;
  const runtimeConfig = {
    TURNSTILE_SITE_KEY: "site-key-1",
    PRIVY_APP_ID: "",
    CLERK_PUBLISHABLE_KEY: "",
    MANAGED_AUTH_MODE: "full" as const,
    API_URL: "",
    WS_URL: "",
    MCP_OAUTH_RESOURCE_URI: "",
    ADMIN_ADDRESS: "",
    EPHEMERAL: false,
    EPHEMERAL_PR: "",
  };
  const view = render(
    <RuntimeConfigProvider initialConfig={runtimeConfig}>
      <InfluenceAuthContext.Provider value={auth}>
        <CreationCta composer />
      </InfluenceAuthContext.Provider>
    </RuntimeConfigProvider>,
  );

  // Fresh viewers are never bothered with Turnstile on campaign pages
  await act(async () => {
    await Promise.resolve();
  });
  expect(view.container.querySelector("[data-anonymous-human-check]")).toBeNull();
  expect(renderedTurnstile).toBe(false);
  const textarea = view.getByLabelText("Who do you have in mind?");
  fireEvent.input(textarea, {
    target: { value: "A clever clockmaker who bargains in borrowed time" },
  });
  // Shift+Enter should not submit
  fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true });
  expect(pushedRoutes).toEqual([]);
  // Enter submits immediately and defers human verification to /agents/create
  fireEvent.keyDown(textarea, { key: "Enter" });
  await waitFor(() => expect(pushedRoutes).toHaveLength(1));
  expect(renderedTurnstile).toBe(false);
  const dest = new URL(pushedRoutes[0]!, "https://thehouse.game");
  expect(dest.pathname).toBe("/agents/create");
  expect(dest.searchParams.get("season")).toBe(SEASON_ONE_SLUG);
  const ideaId = dest.searchParams.get("idea")!;
  expect(ideaId).toBeTruthy();
  expect(dest.toString()).not.toContain("clockmaker");
  expect(readCampaignIdea(ideaId)).toEqual({
    text: "A clever clockmaker who bargains in borrowed time",
    autoStart: true,
  });
});

test("CreationCta skips Turnstile for already signed-in visitors and submits immediately on Enter", async () => {
  let renderedTurnstile = false;
  (dom as unknown as { turnstile?: unknown }).turnstile = {
    render() {
      renderedTurnstile = true;
      return "widget-unused";
    },
    remove() {},
  };
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      if (String(input).endsWith("/api/seasons")) {
        return Response.json({ seasons: [season] });
      }
      throw new Error(`Unexpected fetch ${String(input)}`);
    },
    { preconnect: originalFetch.preconnect },
  );
  const { CreationCta } = await import("../components/campaigns/creation-cta");
  const auth = {
    ready: true,
    authenticated: true,
    account: { id: "user-1" },
  } as InfluenceAuthState;
  const runtimeConfig = {
    TURNSTILE_SITE_KEY: "site-key-1",
    PRIVY_APP_ID: "",
    CLERK_PUBLISHABLE_KEY: "",
    MANAGED_AUTH_MODE: "full" as const,
    API_URL: "",
    WS_URL: "",
    MCP_OAUTH_RESOURCE_URI: "",
    ADMIN_ADDRESS: "",
    EPHEMERAL: false,
    EPHEMERAL_PR: "",
  };
  const view = render(
    <RuntimeConfigProvider initialConfig={runtimeConfig}>
      <InfluenceAuthContext.Provider value={auth}>
        <CreationCta composer />
      </InfluenceAuthContext.Provider>
    </RuntimeConfigProvider>,
  );
  const textarea = view.getByLabelText("Who do you have in mind?");
  fireEvent.input(textarea, { target: { value: "A quiet archivist" } });
  fireEvent.keyDown(textarea, { key: "Enter" });
  await waitFor(() => expect(pushedRoutes).toHaveLength(1));
  expect(renderedTurnstile).toBe(false);
  const dest = new URL(pushedRoutes[0]!, "https://thehouse.game");
  const ideaId = dest.searchParams.get("idea")!;
  expect(readCampaignIdea(ideaId)).toEqual({
    text: "A quiet archivist",
    autoStart: true,
  });
});

test("loadTurnstileApi removes a failed script element so retries append a fresh script and resolve", async () => {
  type HappyNode = Parameters<typeof dom.document.head.appendChild>[0];
  type HappyElement = ReturnType<typeof dom.document.createElement>;
  const appended: HappyElement[] = [];
  const origAppend = dom.document.head.appendChild.bind(dom.document.head);
  dom.document.head.appendChild = ((node: HappyNode) => {
    const el = node as HappyElement;
    if (el.tagName === "SCRIPT") {
      appended.push(el);
      Object.defineProperty(el, "remove", {
        configurable: true,
        value: () => {
          const idx = appended.indexOf(el);
          if (idx >= 0) appended.splice(idx, 1);
        },
      });
      return node;
    }
    return origAppend(node);
  }) as typeof dom.document.head.appendChild;
  const origQuery = dom.document.querySelector.bind(dom.document);
  dom.document.querySelector = ((selector: string) =>
    selector.includes("turnstile")
      ? (appended.find((el) => el.tagName === "SCRIPT") ?? null)
      : origQuery(selector)) as typeof dom.document.querySelector;

  const { loadTurnstileApi } = await import("../lib/turnstile-loader");
  const firstAttempt = loadTurnstileApi();
  expect(appended).toHaveLength(1);
  const firstScript = appended[0]!;
  firstScript.dispatchEvent(new dom.Event("error"));
  await expect(firstAttempt).rejects.toThrow("Failed to load Cloudflare Turnstile.");
  expect(appended).toHaveLength(0);

  const secondAttempt = loadTurnstileApi();
  expect(appended).toHaveLength(1);
  const secondScript = appended[0]!;
  expect(secondScript).not.toBe(firstScript);
  const api = { render: () => "w", remove: () => {} };
  (dom as unknown as { turnstile?: typeof api }).turnstile = api;
  secondScript.dispatchEvent(new dom.Event("load"));
  expect(await secondAttempt).toBe(api);
});

test("loadTurnstileApi retires a stalled script after timeout so retries append a fresh script and ignore late events (F-006)", async () => {
  type HappyNode = Parameters<typeof dom.document.head.appendChild>[0];
  type HappyElement = ReturnType<typeof dom.document.createElement>;
  const appended: HappyElement[] = [];
  const origAppend = dom.document.head.appendChild.bind(dom.document.head);
  dom.document.head.appendChild = ((node: HappyNode) => {
    const el = node as HappyElement;
    if (el.tagName === "SCRIPT") {
      appended.push(el);
      Object.defineProperty(el, "remove", {
        configurable: true,
        value: () => {
          const idx = appended.indexOf(el);
          if (idx >= 0) appended.splice(idx, 1);
        },
      });
      return node;
    }
    return origAppend(node);
  }) as typeof dom.document.head.appendChild;
  const origQuery = dom.document.querySelector.bind(dom.document);
  dom.document.querySelector = ((selector: string) =>
    selector.includes("turnstile")
      ? (appended.find((el) => el.tagName === "SCRIPT") ?? null)
      : origQuery(selector)) as typeof dom.document.querySelector;

  const { loadTurnstileApi } = await import("../lib/turnstile-loader");
  const stalledAttempt = loadTurnstileApi({ timeoutMs: 25 });
  expect(appended).toHaveLength(1);
  const firstScript = appended[0]!;
  await expect(stalledAttempt).rejects.toThrow("Timed out loading Cloudflare Turnstile.");
  expect(appended).toHaveLength(0);

  const retryAttempt = loadTurnstileApi({ timeoutMs: 500 });
  expect(appended).toHaveLength(1);
  const secondScript = appended[0]!;
  expect(secondScript).not.toBe(firstScript);

  // Late load event on the retired script must not interfere with the active retry promise
  const api = { render: () => "w2", remove: () => {} };
  firstScript.dispatchEvent(new dom.Event("load"));
  const concurrentCaller = loadTurnstileApi({ timeoutMs: 500 });
  expect(concurrentCaller).toBe(retryAttempt);
  expect(appended).toHaveLength(1);

  (dom as unknown as { turnstile?: typeof api }).turnstile = api;
  secondScript.dispatchEvent(new dom.Event("load"));
  expect(await retryAttempt).toBe(api);
});

test("CreationCta resolves remote drafts by listing actual creation scopes and preserves scope in the continuation link", async () => {
  const seasonId = "03d98fa2-51b7-452e-a05c-ffe4b908673d";
  const remoteScope = `create:daily_free:${seasonId}`;
  const requestedUrls: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.endsWith("/api/agent-profiles/drafts")) {
        return Response.json([
          { scope: "edit:agent-old", name: "Old Edit", updatedAt: "2026-12-16T12:00:00Z" },
          { scope: "create:manage:none", name: "Older Draft", updatedAt: "2026-12-16T08:00:00Z" },
          { scope: remoteScope, name: "Mira Vale", updatedAt: "2026-12-16T11:00:00Z" },
        ]);
      }
      if (url.endsWith(`/api/agent-profiles/drafts/${encodeURIComponent(remoteScope)}`)) {
        return Response.json({
          version: "v1",
          document: {
            version: 4,
            savedAt: "2026-12-16T11:00:00Z",
            current: {
              name: "Mira Vale",
              personality: "A serene diplomat who remembers every slight.",
            },
          },
        });
      }
      throw new Error(`Unexpected fetch ${url}`);
    },
    { preconnect: originalFetch.preconnect },
  );

  const { CreationCta } = await import("../components/campaigns/creation-cta");
  const auth = {
    ready: true,
    authenticated: true,
    account: { id: "user-remote-1" },
  } as InfluenceAuthState;
  const runtimeConfig = {
    TURNSTILE_SITE_KEY: "",
    PRIVY_APP_ID: "",
    CLERK_PUBLISHABLE_KEY: "",
    MANAGED_AUTH_MODE: "full" as const,
    API_URL: "",
    WS_URL: "",
    MCP_OAUTH_RESOURCE_URI: "",
    ADMIN_ADDRESS: "",
    EPHEMERAL: false,
    EPHEMERAL_PR: "",
  };
  const view = render(
    <RuntimeConfigProvider initialConfig={runtimeConfig}>
      <InfluenceAuthContext.Provider value={auth}>
        <CreationCta composer />
      </InfluenceAuthContext.Provider>
    </RuntimeConfigProvider>,
  );
  const link = await waitFor(() =>
    view.getByRole("link", { name: /Continue Mira Vale/ }),
  );
  const href = link.getAttribute("href") ?? "";
  expect(href).toContain(`seasonId=${seasonId}`);
  expect(href).toContain(`draft=${encodeURIComponent(remoteScope)}`);
  // Unknown season slug is omitted instead of substituting Season 1.
  expect(href).not.toContain("season=");
  expect(requestedUrls.some((u) => u.endsWith("/api/agent-profiles/drafts"))).toBe(true);
  expect(requestedUrls.some((u) => u.endsWith("/api/agent-profiles/drafts/create"))).toBe(false);
});

test("CampaignNav renders Dashboard, Moderation, Admin, and Sign out from decoded JWT tokenClaims without DB hydration", async () => {
  const { CampaignNav } = await import("../components/campaigns/campaign-nav");
  let signOutCalls = 0;
  let signInCalls = 0;
  const runtimeConfig = {
    TURNSTILE_SITE_KEY: "",
    PRIVY_APP_ID: "",
    CLERK_PUBLISHABLE_KEY: "",
    MANAGED_AUTH_MODE: "full" as const,
    API_URL: "",
    WS_URL: "",
    MCP_OAUTH_RESOURCE_URI: "",
    ADMIN_ADDRESS: "",
    EPHEMERAL: false,
    EPHEMERAL_PR: "",
  };
  const signedInPassive = {
    ready: true,
    authenticated: true,
    account: null,
    tokenClaims: {
      userId: "mod-admin-1",
      roles: ["admin"],
      permissions: ["view_admin", "review_agent_content"],
    },
    logout: async () => {
      signOutCalls += 1;
    },
    openSignIn: () => {
      signInCalls += 1;
    },
  } as unknown as InfluenceAuthState;

  const view = render(
    <RuntimeConfigProvider initialConfig={runtimeConfig}>
      <InfluenceAuthContext.Provider value={signedInPassive}>
        <CampaignNav cinematic />
      </InfluenceAuthContext.Provider>
    </RuntimeConfigProvider>,
  );

  expect(view.getAllByRole("link", { name: "Dashboard" })[0]!.getAttribute("href")).toBe("/dashboard");
  expect(view.getByRole("link", { name: "Moderation" }).getAttribute("href")).toBe("/moderation");
  expect(view.getByRole("link", { name: "Admin" }).getAttribute("href")).toBe("/admin");
  expect(view.queryByRole("button", { name: "Sign in" })).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Sign out" }));
  expect(signOutCalls).toBe(1);

  // Mobile navigation toggle exposes collapsed links and Sign out cleanly.
  fireEvent.click(view.getByRole("button", { name: "Open navigation menu" }));
  expect(view.getByRole("button", { name: "Close navigation menu" })).toBeTruthy();
  expect(view.getAllByRole("button", { name: "Sign out" })).toHaveLength(2);
  fireEvent.click(view.getAllByRole("button", { name: "Sign out" })[1]!);
  expect(signOutCalls).toBe(2);

  const signedOut = {
    ready: true,
    authenticated: false,
    account: null,
    tokenClaims: null,
    openSignIn: () => {
      signInCalls += 1;
    },
  } as unknown as InfluenceAuthState;

  view.rerender(
    <RuntimeConfigProvider initialConfig={runtimeConfig}>
      <InfluenceAuthContext.Provider value={signedOut}>
        <CampaignNav cinematic />
      </InfluenceAuthContext.Provider>
    </RuntimeConfigProvider>,
  );

  expect(view.queryByRole("link", { name: "Dashboard" })).toBeNull();
  fireEvent.click(view.getAllByRole("button", { name: "Sign in" })[0]!);
  expect(signInCalls).toBe(1);
});

test("CreationCta dock opens Ideas popover, skips remote draft fetch on passive tokenClaims, and submits with transition callback", async () => {
  const requestedUrls: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.endsWith("/api/seasons")) {
        return Response.json({ seasons: [season] });
      }
      throw new Error(`Unexpected fetch ${url}`);
    },
    { preconnect: originalFetch.preconnect },
  );

  const { CreationCta } = await import("../components/campaigns/creation-cta");
  const auth = {
    ready: true,
    authenticated: true,
    account: null,
    tokenClaims: {
      userId: "passive-user-1",
      roles: [],
      permissions: [],
    },
  } as unknown as InfluenceAuthState;
  const runtimeConfig = {
    TURNSTILE_SITE_KEY: "",
    PRIVY_APP_ID: "",
    CLERK_PUBLISHABLE_KEY: "",
    MANAGED_AUTH_MODE: "full" as const,
    API_URL: "",
    WS_URL: "",
    MCP_OAUTH_RESOURCE_URI: "",
    ADMIN_ADDRESS: "",
    EPHEMERAL: false,
    EPHEMERAL_PR: "",
  };

  let transitionStarted = 0;
  const view = render(
    <RuntimeConfigProvider initialConfig={runtimeConfig}>
      <InfluenceAuthContext.Provider value={auth}>
        <CreationCta
          composer
          dock
          onTransitionStart={() => {
            transitionStarted += 1;
          }}
        />
      </InfluenceAuthContext.Provider>
    </RuntimeConfigProvider>,
  );

  // Passive JWT auth must not wake the DB with /api/agent-profiles/drafts.
  expect(requestedUrls.some((u) => u.includes("/api/agent-profiles/drafts"))).toBe(false);

  fireEvent.click(view.getByRole("button", { name: "Character ideas" }));
  const dialog = view.getByRole("dialog", { name: "Character starter ideas" });
  const initialLabels = Array.from(dialog.querySelectorAll("strong")).map(
    (el) => el.textContent ?? "",
  );
  expect(initialLabels).toHaveLength(6);

  // Shuffle rotates to a fresh set of 6 sparks from the 60-item pool.
  fireEvent.click(view.getByRole("button", { name: /Shuffle/i }));
  const shuffledLabels = Array.from(dialog.querySelectorAll("strong")).map(
    (el) => el.textContent ?? "",
  );
  expect(shuffledLabels).toHaveLength(6);
  expect(shuffledLabels.some((label) => !initialLabels.includes(label))).toBe(true);

  const firstOption = dialog.querySelectorAll("button[aria-pressed]")[0] as HTMLButtonElement;
  const expectedPrompt = firstOption.querySelector("span")?.textContent ?? "";
  fireEvent.click(firstOption);
  const textarea = view.getByLabelText("Who do you have in mind?") as HTMLTextAreaElement;
  expect(textarea.value).toBe(expectedPrompt);

  fireEvent.click(view.getByRole("button", { name: "Start creating" }));
  await waitFor(() => expect(pushedRoutes).toHaveLength(1));
  expect(transitionStarted).toBe(1);
  const dest = new URL(pushedRoutes[0]!, "https://thehouse.game");
  expect(dest.pathname).toBe("/agents/create");
  const ideaId = dest.searchParams.get("idea")!;
  expect(readCampaignIdea(ideaId)?.text).toBe(expectedPrompt);
});

test("extractCreationDraftSummary ignores unsent input-only drafts with zero generation", async () => {
  const { extractCreationDraftSummary } = await import("../components/campaigns/season-one-entry");
  const { AGENT_EDITOR_DRAFT_VERSION } = await import("../app/dashboard/agents/agent-editor-storage");

  expect(
    extractCreationDraftSummary(
      {
        version: AGENT_EDITOR_DRAFT_VERSION,
        savedAt: "2026-12-21T00:00:00Z",
        current: { name: "", personality: "", backstory: "", fullBodyReferenceUrl: null },
        conversation: {
          input: "A brass-feathered clockwork owl.",
          messages: [],
        },
      },
      "create:manage:none",
    ),
  ).toBeNull();

  expect(
    extractCreationDraftSummary(
      {
        version: AGENT_EDITOR_DRAFT_VERSION,
        savedAt: "2026-12-21T00:00:00Z",
        current: { name: "Owlsworth", personality: "Quiet observer.", backstory: "" },
        conversation: { input: "", messages: [] },
      },
      "create:manage:none",
    ),
  ).toMatchObject({
    name: "Owlsworth",
    preview: "Quiet observer.",
    scope: "create:manage:none",
  });

  // F-003: findLatestRemoteCreationDraft skips arbitrarily many newer legacy input-only scopes and returns the older generated draft
  const { findLatestRemoteCreationDraft } = await import("../components/campaigns/season-one-entry");
  const found = await findLatestRemoteCreationDraft(
    [
      { scope: "create:manage:none", updatedAt: "2026-12-21T15:00:00Z" },
      { scope: "create:join_game:g1", updatedAt: "2026-12-21T14:00:00Z" },
      { scope: "create:join_game:g2", updatedAt: "2026-12-21T13:00:00Z" },
      { scope: "create:join_game:g3", updatedAt: "2026-12-21T12:00:00Z" },
      { scope: "create:join_game:g4", updatedAt: "2026-12-21T11:00:00Z" },
      { scope: "create:daily_free:s1", updatedAt: "2026-12-20T10:00:00Z" },
    ],
    async (scope) => {
      if (scope !== "create:daily_free:s1") {
        return {
          version: "v2",
          document: {
            version: AGENT_EDITOR_DRAFT_VERSION,
            savedAt: "2026-12-21T10:00:00Z",
            current: { name: "", personality: "", backstory: "" },
            conversation: { input: "Unsent legacy prompt", messages: [] },
          },
        };
      }
      return {
        version: "v1",
        document: {
          version: AGENT_EDITOR_DRAFT_VERSION,
          savedAt: "2026-12-20T10:00:00Z",
          current: { name: "Vesper", personality: "Sharp strategist.", backstory: "" },
          conversation: { input: "", messages: [] },
        },
      };
    },
  );
  expect(found).toMatchObject({
    name: "Vesper",
    preview: "Sharp strategist.",
    scope: "create:daily_free:s1",
  });
});
