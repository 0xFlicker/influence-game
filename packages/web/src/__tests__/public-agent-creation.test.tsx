import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { useState } from "react";
import { Window } from "happy-dom";
import { AgentForm } from "../app/dashboard/agents/agent-form";
import { agentEditorDraftKey, readPendingPostAuthAction } from "../app/dashboard/agents/agent-editor-storage";
import { writeCampaignIdea } from "../components/campaigns/season-one-entry";
import { InfluenceAuthContext, type InfluenceAuthState } from "../hooks/use-auth";
import { RuntimeConfigProvider } from "../lib/runtime-config";

const originalFetch = globalThis.fetch;
const globalKeys = ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "InputEvent", "localStorage", "sessionStorage"] as const;
const saved = new Map(globalKeys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
let dom: Window;
let signupCalls: number;
let paths: string[];
let postBodies: Record<string, unknown>[];
let signIn: (accountId?: string | null) => void;
const draftKey = "influence:agent-editor:4:anonymous:create:manage:none";
const character = { name: "Mira Vale", personaKey: "diplomat", gender: "female", personality: "A warm diplomat who keeps receipts.",
  backstory: "An exiled ambassador.", strategyStyle: "Build trust.", performanceInstructions: "Quiet gestures.", visualDesign: "Blue coat.", werewolfStrategyStyle: "Test claims as village; bluff consistently as wolf.", introQuips: ["One", "Two", "Three"] };

beforeEach(() => {
  dom = new Window({ url: "http://localhost/agents/create" });
  for (const key of globalKeys) Object.defineProperty(globalThis, key, { configurable: true, value: key === "window" ? dom : dom[key] });
  signupCalls = 0; paths = []; postBodies = [];
  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).includes("/agent-profiles/generations")) return Response.json([]);
    const path = String(input); paths.push(`${init?.method ?? "GET"} ${path}`);
    if (init?.method === "POST" && typeof init.body === "string") {
      try { postBodies.push(JSON.parse(init.body) as Record<string, unknown>); } catch { /* ignore non-JSON */ }
    }
    if (path.endsWith("/anonymous/warm")) return Response.json({ verified: true, anonymousProof: "hhs1.inline-proof", db: "cold" });
    if (path.endsWith("/anonymous/visual-design")) return Response.json({ visualDesign: "Cobalt coat and brass rings.", db: "waking" });
    if (path.endsWith("/anonymous")) return Response.json(init?.method === "POST"
      ? { reply: "Mira builds trust at the risk of waiting too long. Does she feel right?", profile: character, usage: { used: false, count: 1, limit: 3, remaining: 2 } }
      : { used: false, count: 0, limit: 3, remaining: 3, humanSessionValid: false });
    if (path.endsWith("/signup-availability")) return Response.json({ available: true, rate: 25, nextAvailableAt: null });
    if (path.endsWith("/creation-turn")) {
      return Response.json({
        action: "clarify",
        reply: "Your character is ready for another choice.",
        profile: null,
        updatedFields: [],
      });
    }
    if (path.includes("/visual-reference")) return Response.json(init?.method === "POST" ? { requestId: "ref-1", status: "queued" } : { status: "queued" });
    if (path.includes("/drafts/")) return Response.json(init?.method === "PUT" ? { version: "11111111-1111-4111-8111-111111111111:1" } : null);
    throw new Error(`Unexpected request ${path}`);
  }, { preconnect: originalFetch.preconnect });
});
afterEach(async () => {
  await act(async () => { cleanup(); await new Promise(resolve => setTimeout(resolve, 0)); });
  dom.close(); globalThis.fetch = originalFetch;
  for (const key of globalKeys) { const descriptor = saved.get(key); if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); }
});
function mount(ideaRequest?: string, options?: {
  turnstileSiteKey?: string;
  initialAuthenticated?: boolean;
  initialAccountId?: string | null;
  initialReady?: boolean;
  initialHydrationError?: boolean;
}) {
  function Harness() {
    const [authenticated, setAuthenticated] = useState(options?.initialAuthenticated ?? false);
    const [accountId, setAccountId] = useState(options?.initialAccountId === undefined ? "new-account" : options.initialAccountId);
    const [ready, setReady] = useState(options?.initialReady ?? true);
    signIn = (nextAccount = "new-account") => {
      if (nextAccount) dom.localStorage.setItem("influence_session", "test-session");
      else dom.localStorage.removeItem("influence_session");
      setAccountId(nextAccount);
      setAuthenticated(Boolean(nextAccount));
      setReady(true);
    };
    const auth = {
      ready,
      authenticated,
      hydrationError: options?.initialHydrationError ?? false,
      account: authenticated && accountId ? { id: accountId } : null,
      openCreateAccount: () => { signupCalls++; },
      beginAuthenticationAttempt: () => ({ generation: "test-attempt" }),
      cancelAuthenticationAttempt: () => {},
      needsInvite: false,
      openPrivySignIn: () => {},
      resetPrivyIdentity: async () => {},
    } as unknown as InfluenceAuthState;
    return (
      <RuntimeConfigProvider
        initialConfig={{
          TURNSTILE_SITE_KEY: options?.turnstileSiteKey ?? "",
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
        <InfluenceAuthContext.Provider value={auth}>
          <AgentForm publicPreview guided ideaRequest={ideaRequest} draftScope="create:manage:none" onCancel={() => {}} onSubmit={async () => {}} />
        </InfluenceAuthContext.Provider>
      </RuntimeConfigProvider>
    );
  }
  return render(<Harness />);
}

test.each([false, true])("public creation and visual signup preserve the new character over a stale account draft (retry image activity=%s)", async (retryActivity) => {
  const staleRemoteDraft = {
    version: "22222222-2222-4222-8222-222222222222:1",
    document: {
      version: 4,
      savedAt: "2026-12-10T00:00:00.000Z",
      creationRequestId: "22222222-2222-4222-8222-222222222222",
      base: {
        voiceId: null,
        modelPreference: "default",
        visualDesign: null,
        portraitCrop: null,
        headPosition: null,
        headSuggestion: null,
        name: "",
        backstory: "",
        personality: "",
        strategyStyle: "",
        werewolfStrategyStyle: "",
        performanceInstructions: "",
        personaKey: "strategic",
        gender: "",
        fullBodyReferenceUrl: null,
      },
      current: {
        voiceId: null,
        modelPreference: "default",
        visualDesign: null,
        portraitCrop: null,
        headPosition: null,
        headSuggestion: null,
        name: "Old Stale Draft",
        backstory: "Old.",
        personality: "Stale.",
        strategyStyle: "",
        werewolfStrategyStyle: "",
        performanceInstructions: "",
        personaKey: "strategic",
        gender: "male",
        fullBodyReferenceUrl: null,
      },
    },
  };
  const activity = Promise.withResolvers<Response>();
  let firstCheck = retryActivity;
  const baseFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    const path = String(input);
    if (firstCheck && path.endsWith("/agent-profiles/generations")) {
      firstCheck = false;
      return activity.promise;
    }
    if (path.includes("/drafts/") && (!init?.method || init.method === "GET")) {
      return Response.json(staleRemoteDraft);
    }
    return baseFetch(input, init);
  }, { preconnect: originalFetch.preconnect });

  const view = mount();
  await waitFor(() => expect(view.getByLabelText("Message the character assistant").hasAttribute("disabled")).toBe(false));
  expect(signupCalls).toBe(0); expect(view.getByText("Your character starts here.")).toBeTruthy();
  expect(view.getByRole("button", { name: "Advanced" })).toBeTruthy();
  fireEvent.input(view.getByLabelText("Message the character assistant"), { target: { value: "An exiled diplomat who keeps receipts" } });
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Send" })));
  await waitFor(() => expect(view.getByRole("button", { name: "Revise Name" }).textContent).toContain("Mira Vale"));
  expect(paths.filter(path => path.startsWith("POST"))).toEqual(["POST /api/agent-profiles/anonymous"]);
  expect(signupCalls).toBe(0);
  // Streamlined Guided creation hides the legacy bottom editor footer and model/voice dock.
  expect(view.container.querySelector('[aria-label="Editor actions"]')?.hasAttribute("hidden")).toBe(true);
  expect(view.queryByLabelText("Model and voice")).toBeNull();
  // Single-click Bring to life via the enabled empty ↑ button (no intermediate Act II step!)
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Bring Mira Vale to life" })));
  // Parallel visual-design pre-pass fires immediately AND bespoke warm signup gate renders inline
  await waitFor(() => expect(paths).toContain("POST /api/agent-profiles/anonymous/visual-design"));
  expect(view.getByText("Bring Mira Vale into The House")).toBeTruthy();
  expect(JSON.parse(dom.sessionStorage.getItem(draftKey)!).current.name).toBe("Mira Vale");
  // Existing-account sign-in preserves Mira Vale (never restores "Old Stale Draft") and transitions directly onto the stage reveal!
  await act(async () => signIn());
  await waitFor(() => expect(view.queryByText("Bring Mira Vale into The House")).toBeNull());
  if (retryActivity) {
    expect(readPendingPostAuthAction("create:manage:none")?.kind).toBe("visual_reveal");
    expect(paths.some((path) => path.startsWith("POST") && path.includes("visual-reference"))).toBe(false);
    await act(async () => activity.reject(new TypeError("Disconnected")));
    expect(view.getByText("Couldn’t load image requests.")).toBeTruthy();
    await act(async () => fireEvent.click(view.getByRole("button", { name: "Retry" })));
  }
  const stage = view.getByRole("region", { name: "Revealing Mira Vale" });
  expect(stage.getAttribute("data-contestant-reveal-stage")).toBe("true");
  expect(stage.getAttribute("data-reveal-phase")).toBe("approach");
  expect(view.getByText(/Entering The House with Mira Vale/)).toBeTruthy();
  expect(view.queryByText("Old Stale Draft")).toBeNull();
  expect(view.queryByText("A local draft is available.")).toBeNull();
  const accountKey = agentEditorDraftKey("new-account", "create:manage:none");
  await waitFor(() => expect(dom.sessionStorage.getItem(`${accountKey}:visual-reference`)).toBeTruthy());
  expect(dom.sessionStorage.getItem(`${draftKey}:visual-reference`)).toBeNull();
});

test.each(["other-account", null])("sign-in moves the live preview into the first account and hides it on an account change (%s)", async (nextOwner) => {
  const baseFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith("/creation-turn")) {
      return Response.json({
        action: "update_character",
        reply: "Updated the name.",
        updatedFields: ["name"],
        profile: { ...character, name: "Private Name" },
      });
    }
    return baseFetch(input, init);
  }, { preconnect: originalFetch.preconnect });
  const view = mount();
  const send = async (message: string) => {
    const input = view.getByLabelText("Message the character assistant") as HTMLTextAreaElement;
    await waitFor(() => expect(input.disabled).toBe(false));
    fireEvent.input(input, { target: { value: message } });
    await act(async () => fireEvent.click(view.getByRole("button", { name: "Send" })));
  };
  await send("A public diplomat");
  await waitFor(() => expect(dom.sessionStorage.getItem(draftKey)).toBeTruthy(), { timeout: 3000 });
  const original = JSON.parse(dom.sessionStorage.getItem(draftKey)!);
  await act(async () => signIn());
  await send("Change her name privately");
  const key = agentEditorDraftKey("new-account", "create:manage:none");
  await waitFor(() => expect(dom.sessionStorage.getItem(key)).toContain("Private Name"), { timeout: 3000 });
  expect(JSON.parse(dom.sessionStorage.getItem(key)!).creationRequestId).toBe(original.creationRequestId);
  expect(dom.sessionStorage.getItem(draftKey)).toBeNull();
  await act(async () => signIn(nextOwner));
  expect(view.getByText("Your account changed.")).toBeTruthy();
  expect(view.queryByLabelText("Message the character assistant")).toBeNull();
  expect(view.container.textContent).not.toContain("Private Name");
  expect(dom.sessionStorage.getItem(key)).toContain("Private Name");
  expect(dom.sessionStorage.getItem(draftKey)).toBeNull();
  view.unmount();

  const next = mount(undefined, { initialAuthenticated: true, initialAccountId: "other-account" });
  await waitFor(() => expect(next.getByLabelText("Message the character assistant").hasAttribute("disabled")).toBe(false));
  expect(next.container.textContent).not.toContain("Private Name");
  expect(next.container.textContent).toContain("Your character starts here.");
});

test("an optimistic signed-in session waits for its account before reading a draft", async () => {
  dom.localStorage.setItem("influence_session", "test-session");
  mount(undefined, { initialAuthenticated: true, initialAccountId: null });
  await act(async () => {});
  expect(paths.filter((path) => path.includes("/drafts/"))).toHaveLength(0);
  await act(async () => signIn());
  await waitFor(() => expect(paths.filter((path) => path.includes("/drafts/"))).toHaveLength(1));
});

test("a late visual brief cannot rewrite the public draft or retire a newer preview", async () => {
  const brief = Promise.withResolvers<Response>();
  const accountRead = Promise.withResolvers<Response>();
  const baseFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith("/anonymous/visual-design")) return brief.promise;
    if (String(input).includes("/drafts/") && (init?.method ?? "GET") === "GET") {
      return accountRead.promise;
    }
    return baseFetch(input, init);
  }, { preconnect: originalFetch.preconnect });
  const view = mount();
  const input = view.getByLabelText("Message the character assistant") as HTMLTextAreaElement;
  await waitFor(() => expect(input.disabled).toBe(false));
  fireEvent.input(input, { target: { value: "A public diplomat" } });
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Send" })));
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Bring Mira Vale to life" })));
  const original = dom.sessionStorage.getItem(draftKey)!;
  const scope = "create:manage:none";
  await act(async () => signIn());
  await act(async () => brief.resolve(Response.json({ visualDesign: "Late brief.", db: "warm" })));
  await waitFor(() => {
    const continuation = readPendingPostAuthAction(scope);
    expect(continuation?.kind === "visual_reveal" && continuation.visualDesign).toBe("Late brief.");
  });
  expect(dom.sessionStorage.getItem(draftKey)).toBe(original);

  const replacement = JSON.stringify({ ...JSON.parse(original), creationRequestId: crypto.randomUUID() });
  dom.sessionStorage.setItem(draftKey, replacement);
  await act(async () => accountRead.resolve(Response.json(null)));
  const accountKey = agentEditorDraftKey("new-account", scope);
  await waitFor(() => expect(dom.sessionStorage.getItem(accountKey)).toContain("Late brief."), { timeout: 3000 });
  expect(dom.sessionStorage.getItem(draftKey)).toBe(replacement);
});

test("Advanced is visible before a preview and requests an account without spending it", async () => {
  const view = mount();
  await waitFor(() => expect(view.getByLabelText("Message the character assistant").hasAttribute("disabled")).toBe(false));
  fireEvent.click(view.getByRole("button", { name: "Advanced" }));
  expect(signupCalls).toBe(1);
  expect(paths.filter(path => path.startsWith("POST"))).toEqual([]);
  expect(view.getByText("Your character starts here.")).toBeTruthy();
});

test("a busy pool offers signup or later and retains the message and ingredients", async () => {
  globalThis.fetch = Object.assign(async (_input: string | URL | Request, init?: RequestInit) => Response.json(init?.method === "POST"
    ? { error: "The free House preview is busy. Create an account or try again later.", code: "anonymous_pool_busy", retryAfterSeconds: 30 } : { used: false }, { status: init?.method === "POST" ? 429 : 200 }), { preconnect: originalFetch.preconnect });
  const view = mount();
  fireEvent.click(view.getByRole("button", { name: "Character ideas" }));
  const ingredient = view.getAllByRole("button", { name: /^Add / })[0];
  const label = ingredient.textContent;
  await act(async () => fireEvent.click(ingredient));
  fireEvent.input(view.getByLabelText("Message the character assistant"), { target: { value: "A quiet schemer" } });
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Send" })));
  await waitFor(() => expect(view.getByRole("button", { name: "Try again later" })).toBeTruthy());
  expect((view.getByLabelText("Message the character assistant") as HTMLTextAreaElement).value).toBe("A quiet schemer");
  expect(view.getByRole("button", { name: `Remove ${label} ingredient` })).toBeTruthy();
  expect(signupCalls).toBe(0);
  fireEvent.click(view.getByRole("button", { name: "Create a free account" }));
  expect(signupCalls).toBe(1);
});

test("a used message opens signup and restores the question without a character mutation", async () => {
  globalThis.fetch = Object.assign(async (_input: string | URL | Request, init?: RequestInit) => Response.json(init?.method === "POST"
    ? { error: "Create a free account to continue.", code: "anonymous_signup_required" } : { used: true }, { status: init?.method === "POST" ? 403 : 200 }), { preconnect: originalFetch.preconnect });
  const view = mount();
  fireEvent.input(view.getByLabelText("Message the character assistant"), { target: { value: "What is a sealed ballot?" } });
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Send" })));
  await waitFor(() => expect(signupCalls).toBe(1));
  expect(view.getByText("Your character starts here.")).toBeTruthy();
  expect((view.getByLabelText("Message the character assistant") as HTMLTextAreaElement).value).toBe("What is a sealed ballot?");
});

test("campaign handoff with Turnstile proof immediately starts Act I generation, allows multi-turn refinement without re-challenging, and opens warm signup at Act II", async () => {
  writeCampaignIdea("campaign-test", {
    text: "An exiled diplomat who keeps receipts",
    autoStart: true,
    turnstileToken: "hhs1.campaign-proof",
  });
  const view = mount("campaign-test", { turnstileSiteKey: "site-key-1" });
  await waitFor(() => expect(view.getByRole("button", { name: "Revise Name" }).textContent).toContain("Mira Vale"));
  expect(paths.filter(path => path.startsWith("POST"))).toEqual(["POST /api/agent-profiles/anonymous"]);
  expect(postBodies[0]).toEqual({
    message: "An exiled diplomat who keeps receipts",
    creationTraitIds: [],
    turnstileToken: "hhs1.campaign-proof",
    stage: "soul",
  });
  expect(dom.sessionStorage.getItem("influence:campaign-idea:campaign-test")).toBeNull();
  expect(signupCalls).toBe(0);
  // Turn 2 refinement works without triggering a second Turnstile challenge!
  fireEvent.input(view.getByLabelText("Message the character assistant"), { target: { value: "Make her slightly colder" } });
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Send" })));
  await waitFor(() => expect(paths.filter(path => path === "POST /api/agent-profiles/anonymous")).toHaveLength(2));
  // Single-click empty ↑ launches visual pre-pass + warm inline signup
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Bring Mira Vale to life" })));
  await waitFor(() => expect(paths).toContain("POST /api/agent-profiles/anonymous/visual-design"));
  expect(view.getByText("Bring Mira Vale into The House")).toBeTruthy();
});

test("direct anonymous visit to /agents/create starts Turnstile silently, shows thinking indicator on submit, swaps to checkbox if interactive, and sends once verified", async () => {
  let renderCount = 0;
  let capturedAction = "";
  let capturedAppearance = "";
  let capturedContainer: HTMLElement | null = null;
  let turnstileCallback: ((token: string) => void) | null = null;
  let beforeInteractiveCallback: (() => void) | null = null;
  let afterInteractiveCallback: (() => void) | null = null;
  let errorCallback: (() => void) | null = null;
  (dom as unknown as { turnstile?: unknown }).turnstile = {
    render(
      el: HTMLElement,
      opts: {
        action: string;
        appearance?: string;
        callback: (token: string) => void;
        "before-interactive-callback"?: () => void;
        "after-interactive-callback"?: () => void;
        "error-callback"?: () => void;
      },
    ) {
      renderCount += 1;
      capturedAction = opts.action;
      capturedAppearance = opts.appearance ?? "";
      capturedContainer = el;
      turnstileCallback = opts.callback;
      beforeInteractiveCallback = opts["before-interactive-callback"] ?? null;
      afterInteractiveCallback = opts["after-interactive-callback"] ?? null;
      errorCallback = opts["error-callback"] ?? null;
      return `inline-widget-${renderCount}`;
    },
    remove() {},
  };
  const view = mount(undefined, { turnstileSiteKey: "site-key-1" });
  // Turnstile starts immediately in the background, visually hidden with no thinking indicator before submit
  await waitFor(() => expect(turnstileCallback).not.toBeNull());
  expect(capturedAction).toBe("house_anonymous_create");
  expect(capturedAppearance).toBe("interaction-only");
  expect(capturedContainer!.getAttribute("aria-hidden")).toBe("true");
  expect(view.queryByRole("status", { name: "Verifying…" })).toBeNull();
  expect(view.queryByText(/Complete the quick human check/i)).toBeNull();

  // Drafting before pressing Send: a background Turnstile error + Try again must NEVER submit the unfinished draft (F-001)
  const textarea = view.getByLabelText("Message the character assistant") as HTMLTextAreaElement;
  fireEvent.input(textarea, { target: { value: "Unfinished draft" } });
  await act(async () => {
    errorCallback?.();
  });
  fireEvent.click(await view.findByRole("button", { name: "Try again" }));
  await waitFor(() => expect(renderCount).toBe(2));
  expect(view.queryByRole("status", { name: "Verifying…" })).toBeNull();
  expect(paths.filter(path => path.endsWith("/anonymous") && path.startsWith("POST"))).toEqual([]);

  // Now submit explicitly -> shows thinking indicator above composer while silently verifying
  fireEvent.input(textarea, { target: { value: "A ruthless archivist" } });
  fireEvent.click(view.getByRole("button", { name: "Send" }));
  expect(await view.findByRole("status", { name: "Verifying…" })).toBeTruthy();
  expect(view.queryByText(/Complete the quick human check/i)).toBeNull();
  expect(paths.filter(path => path.endsWith("/anonymous") && path.startsWith("POST"))).toEqual([]);

  // If Turnstile needs a checkbox, the thinking animation is replaced in-place by the same mounted widget container
  const widgetContainerBeforeInteractive = capturedContainer;
  const renderCountBeforeInteractive = renderCount;
  await act(async () => {
    beforeInteractiveCallback?.();
  });
  expect(view.queryByRole("status", { name: "Verifying…" })).toBeNull();
  expect(capturedContainer).toBe(widgetContainerBeforeInteractive);
  expect(capturedContainer!.getAttribute("aria-hidden")).toBeNull();
  expect(renderCount).toBe(renderCountBeforeInteractive);
  expect(await view.findByText(/Complete the quick human check/i)).toBeTruthy();

  // After completing interaction, checkbox hides and thinking indicator returns without recreating widget
  await act(async () => {
    afterInteractiveCallback?.();
  });
  expect(capturedContainer!.getAttribute("aria-hidden")).toBe("true");
  expect(await view.findByRole("status", { name: "Verifying…" })).toBeTruthy();
  expect(renderCount).toBe(renderCountBeforeInteractive);

  // If Turnstile fails on an explicit submission, prompt is restored and Try again requeues it
  await act(async () => {
    errorCallback?.();
  });
  expect(textarea.value).toBe("A ruthless archivist");
  fireEvent.click(await view.findByRole("button", { name: "Try again" }));
  expect(await view.findByRole("status", { name: "Verifying…" })).toBeTruthy();

  await act(async () => {
    turnstileCallback?.("raw-inline-token");
  });
  await waitFor(() => expect(view.getByRole("button", { name: "Revise Name" }).textContent).toContain("Mira Vale"));
  expect(paths.filter(path => path.startsWith("POST"))).toEqual([
    "POST /api/agent-profiles/anonymous/warm",
    "POST /api/agent-profiles/anonymous",
  ]);
  expect(postBodies[1]).toEqual({
    message: "A ruthless archivist",
    creationTraitIds: [],
    turnstileToken: "hhs1.inline-proof",
    stage: "soul",
  });
});

test("handoff from homepage without turnstileToken starts Turnstile immediately on /agents/create with single-row composer, thinking animation, and auto-sends once verified", async () => {
  let turnstileCallback: ((token: string) => void) | null = null;
  let beforeInteractiveCallback: (() => void) | null = null;
  (dom as unknown as { turnstile?: unknown }).turnstile = {
    render(
      _el: HTMLElement,
      opts: {
        callback: (token: string) => void;
        "before-interactive-callback"?: () => void;
      },
    ) {
      turnstileCallback = opts.callback;
      beforeInteractiveCallback = opts["before-interactive-callback"] ?? null;
      return "handoff-widget-1";
    },
    remove() {},
  };
  writeCampaignIdea("home-handoff-test", {
    text: "A velvet-tongued diplomat\nwho keeps receipts\nfor every alliance",
    autoStart: true,
  });
  const view = mount("home-handoff-test", { turnstileSiteKey: "site-key-1" });
  await waitFor(() => expect(turnstileCallback).not.toBeNull());
  expect(await view.findByRole("status", { name: "Verifying…" })).toBeTruthy();
  expect(view.queryByText(/Complete the quick human check/i)).toBeNull();
  // Composer stays compact single-row ("Generating…") during verification so multiline prompts never jump the glide target (F-003)
  const textarea = view.getByLabelText("Message the character assistant") as HTMLTextAreaElement;
  expect(textarea.value).toBe("");
  expect(textarea.style.height).toBe("");
  expect(textarea.placeholder).toBe("Generating…");

  // Interactive checkbox replaces thinking animation only if needed
  await act(async () => {
    beforeInteractiveCallback?.();
  });
  expect(view.queryByRole("status", { name: "Verifying…" })).toBeNull();
  expect(await view.findByText(/Complete the quick human check/i)).toBeTruthy();

  await act(async () => {
    turnstileCallback?.("raw-handoff-token");
  });
  await waitFor(() => expect(view.getByRole("button", { name: "Revise Name" }).textContent).toContain("Mira Vale"));
  expect(postBodies[1]).toEqual({
    message: "A velvet-tongued diplomat\nwho keeps receipts\nfor every alliance",
    creationTraitIds: [],
    turnstileToken: "hhs1.inline-proof",
    stage: "soul",
  });
});

test("cold anonymous handoff immediately shows prompt, thinking indicator, and locked Ideas trigger before usage resolves, then transitions cleanly into Turnstile (F-002)", async () => {
  let resolveUsage!: (value: Response) => void;
  let resolveTurn!: (value: Response) => void;
  const baseFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    const path = String(input);
    if (path.endsWith("/anonymous") && (!init?.method || init.method === "GET")) {
      return new Promise<Response>((resolve) => {
        resolveUsage = resolve;
      });
    }
    if (path.endsWith("/anonymous") && init?.method === "POST") {
      return new Promise<Response>((resolve) => {
        resolveTurn = resolve;
      });
    }
    return baseFetch(input, init);
  }, { preconnect: originalFetch.preconnect });

  let turnstileCallback: ((token: string) => void) | null = null;
  let beforeInteractiveCallback: (() => void) | null = null;
  (dom as unknown as { turnstile?: unknown }).turnstile = {
    render(
      _el: HTMLElement,
      opts: {
        callback: (token: string) => void;
        "before-interactive-callback"?: () => void;
      },
    ) {
      turnstileCallback = opts.callback;
      beforeInteractiveCallback = opts["before-interactive-callback"] ?? null;
      return "delayed-handoff-widget";
    },
    remove() {},
  };

  writeCampaignIdea("delayed-ideas-handoff", {
    text: "A patient saboteur",
    autoStart: true,
  });
  const view = mount("delayed-ideas-handoff", { turnstileSiteKey: "site-key-1" });
  await waitFor(() => expect(typeof resolveUsage).toBe("function"));

  // Immediately visible while server is still waking up / GET /anonymous is in flight:
  const chatLog = view.getByRole("log", { name: "Character creation conversation" });
  expect(chatLog.hasAttribute("hidden")).toBe(false);
  expect(chatLog.textContent).toContain("A patient saboteur");
  expect(view.getByRole("status", { name: "Assistant typing" })).toBeTruthy();
  const textarea = view.getByLabelText("Message the character assistant") as HTMLTextAreaElement;
  expect(textarea.disabled).toBe(true);
  expect(textarea.placeholder).toBe("Generating…");
  expect((view.getByRole("button", { name: "Character ideas" }) as HTMLButtonElement).disabled).toBe(true);
  expect(beforeInteractiveCallback).toBeNull();

  // Usage resolves -> switches cleanly to silent Turnstile verification while keeping prompt visible (no duplicate dots)
  await act(async () => {
    resolveUsage(Response.json({ used: false, count: 0, limit: 3, remaining: 3, humanSessionValid: false }));
  });
  await waitFor(() => expect(typeof beforeInteractiveCallback).toBe("function"));
  expect(chatLog.hasAttribute("hidden")).toBe(false);
  expect(chatLog.textContent).toContain("A patient saboteur");
  expect(view.queryByRole("status", { name: "Assistant typing" })).toBeNull();
  expect(await view.findByRole("status", { name: "Verifying…" })).toBeTruthy();
  expect(view.queryByRole("dialog", { name: "Character ideas" })).toBeNull();

  // Interactive Turnstile check replaces Verifying… while prompt remains visible
  await act(async () => {
    beforeInteractiveCallback?.();
  });
  expect(await view.findByText(/Complete the quick human check/i)).toBeTruthy();
  expect(chatLog.textContent).toContain("A patient saboteur");

  // Once verified, POST /anonymous runs with Assistant typing dots and prompt still visible
  await act(async () => {
    turnstileCallback?.("raw-saboteur-token");
  });
  await waitFor(() => expect(typeof resolveTurn).toBe("function"));
  expect(chatLog.textContent).toContain("A patient saboteur");
  expect(view.getByRole("status", { name: "Assistant typing" })).toBeTruthy();

  await act(async () => {
    resolveTurn(Response.json({
      reply: "A patient saboteur enters the hall.",
      profile: character,
      usage: { used: false, count: 1, limit: 3, remaining: 2 },
    }));
  });
  await waitFor(() => expect(view.getByText("A patient saboteur enters the hall.")).toBeTruthy());
});

test("submitting with Character ideas popover open closes it so interactive Turnstile challenge stays visible (F-002)", async () => {
  let beforeInteractiveCallback: (() => void) | null = null;
  (dom as unknown as { turnstile?: unknown }).turnstile = {
    render(
      _el: HTMLElement,
      opts: {
        "before-interactive-callback"?: () => void;
      },
    ) {
      beforeInteractiveCallback = opts["before-interactive-callback"] ?? null;
      return "ideas-open-widget";
    },
    remove() {},
  };

  const view = mount(undefined, { turnstileSiteKey: "site-key-1" });
  await waitFor(() => expect(typeof beforeInteractiveCallback).toBe("function"));
  fireEvent.click(view.getByRole("button", { name: "Character ideas" }));
  expect(view.getByRole("dialog", { name: "Character ideas" })).toBeTruthy();
  fireEvent.input(view.getByLabelText("Message the character assistant"), {
    target: { value: "A patient saboteur" },
  });
  fireEvent.click(view.getByRole("button", { name: "Send" }));
  expect(view.queryByRole("dialog", { name: "Character ideas" })).toBeNull();
  await act(async () => {
    beforeInteractiveCallback?.();
  });
  expect(await view.findByText(/Complete the quick human check/i)).toBeTruthy();
});

test("cold signed-in homepage handoff immediately displays prompt and thinking indicator across deferred account hydration and sleeping draft fetch", async () => {
  dom.localStorage.setItem("influence_session", "test-session");
  let resolveDraft!: (value: Response) => void;
  let resolveTurn!: (value: Response) => void;
  const baseFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    const path = String(input);
    if (path.includes("/drafts/") && (!init?.method || init.method === "GET")) {
      paths.push(`GET ${path}`);
      return new Promise<Response>((resolve) => {
        resolveDraft = resolve;
      });
    }
    if (path.endsWith("/creation-turn") && init?.method === "POST") {
      paths.push(`POST ${path}`);
      if (typeof init.body === "string") {
        postBodies.push(JSON.parse(init.body) as Record<string, unknown>);
      }
      return new Promise<Response>((resolve) => {
        resolveTurn = resolve;
      });
    }
    return baseFetch(input, init);
  }, { preconnect: originalFetch.preconnect });

  writeCampaignIdea("cold-signed-in-idea", {
    text: "A velvet-tongued diplomat who keeps receipts",
    autoStart: true,
  });

  // Simulate arriving from passive homepage `/` before /api/auth/me hydrates account
  const view = mount("cold-signed-in-idea", {
    initialAuthenticated: true,
    initialAccountId: null,
    initialReady: false,
  });

  // Frame 0: prompt and thinking indicator are immediately visible even while auth is waking
  const chatLog = view.getByRole("log", { name: "Character creation conversation" });
  expect(chatLog.hasAttribute("hidden")).toBe(false);
  expect(chatLog.textContent).toContain("A velvet-tongued diplomat who keeps receipts");
  expect(view.getByRole("status", { name: "Assistant typing" })).toBeTruthy();
  const textarea = view.getByLabelText("Message the character assistant") as HTMLTextAreaElement;
  expect(textarea.disabled).toBe(true);
  expect(textarea.placeholder).toBe("Generating…");
  expect(view.getByRole("button", { name: "Assistant working" })).toBeTruthy();
  expect(paths.some((path) => path.includes("/creation-turn"))).toBe(false);

  // Account hydrates, then GET /drafts/... waits for Aurora cold wake
  await act(async () => signIn("new-account"));
  await waitFor(() => expect(typeof resolveDraft).toBe("function"));
  expect(chatLog.hasAttribute("hidden")).toBe(false);
  expect(chatLog.textContent).toContain("A velvet-tongued diplomat who keeps receipts");
  expect(view.getByRole("status", { name: "Assistant typing" })).toBeTruthy();
  expect(textarea.disabled).toBe(true);
  expect(textarea.placeholder).toBe("Generating…");

  // Aurora wakes up and draft read returns null -> creation turn fires seamlessly
  await act(async () => {
    resolveDraft(Response.json(null));
  });
  await waitFor(() => expect(typeof resolveTurn).toBe("function"));
  expect(chatLog.textContent).toContain("A velvet-tongued diplomat who keeps receipts");
  expect(view.getByRole("status", { name: "Assistant typing" })).toBeTruthy();
  expect(postBodies[0]?.message).toBe("A velvet-tongued diplomat who keeps receipts");

  await act(async () => {
    resolveTurn(Response.json({
      action: "update_character",
      reply: "Mira steps into the chamber.",
      profile: character,
      updatedFields: ["name", "personality"],
    }));
  });
  await waitFor(() => expect(view.getByText("Mira steps into the chamber.")).toBeTruthy());
  expect(view.queryByRole("status", { name: "Assistant typing" })).toBeNull();
});

test("cold signed-in handoff suppresses flashing an old remote draft while discarding it and keeps the new prompt and thinking indicator visible", async () => {
  dom.localStorage.setItem("influence_session", "test-session");
  const staleRemoteDraft = {
    version: "22222222-2222-4222-8222-222222222222:1",
    document: {
      version: 4,
      savedAt: "2026-12-10T00:00:00.000Z",
      creationRequestId: "22222222-2222-4222-8222-222222222222",
      guided: false,
      generationDeadline: Date.now() - 60_000,
      base: {
        voiceId: null,
        modelPreference: "default",
        visualDesign: null,
        portraitCrop: null,
        headPosition: null,
        headSuggestion: null,
        name: "",
        backstory: "",
        personality: "",
        strategyStyle: "",
        werewolfStrategyStyle: "",
        performanceInstructions: "",
        personaKey: "strategic",
        gender: "",
        fullBodyReferenceUrl: null,
      },
      current: {
        voiceId: null,
        modelPreference: "default",
        visualDesign: null,
        portraitCrop: null,
        headPosition: null,
        headSuggestion: null,
        name: "Old Stale Draft",
        backstory: "Old.",
        personality: "Stale secret personality.",
        strategyStyle: "",
        werewolfStrategyStyle: "",
        performanceInstructions: "",
        personaKey: "strategic",
        gender: "male",
        fullBodyReferenceUrl: null,
      },
      conversation: {
        stage: "review",
        messages: [{ role: "user", text: "Old stale prompt" }, { role: "assistant", text: "Old stale reply" }],
        input: "",
        sections: ["personality"],
        ended: false,
      },
    },
  };
  let resolveDraft!: (value: Response) => void;
  let resolveDelete!: (value: Response) => void;
  let resolveTurn!: (value: Response) => void;
  const baseFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    const path = String(input);
    if (path.includes("/drafts/") && (!init?.method || init.method === "GET")) {
      return new Promise<Response>((resolve) => {
        resolveDraft = resolve;
      });
    }
    if (path.includes("/drafts/") && init?.method === "DELETE") {
      return new Promise<Response>((resolve) => {
        resolveDelete = resolve;
      });
    }
    if (path.endsWith("/creation-turn") && init?.method === "POST") {
      if (typeof init.body === "string") {
        postBodies.push(JSON.parse(init.body) as Record<string, unknown>);
      }
      return new Promise<Response>((resolve) => {
        resolveTurn = resolve;
      });
    }
    return baseFetch(input, init);
  }, { preconnect: originalFetch.preconnect });

  writeCampaignIdea("cold-replace-draft", {
    text: "A fresh schemer with an alibi",
    autoStart: true,
  });

  const view = mount("cold-replace-draft", { initialAuthenticated: true });
  await waitFor(() => expect(typeof resolveDraft).toBe("function"));
  const form = view.container.querySelector("[data-agent-workspace]")!;
  const chatLog = view.getByRole("log", { name: "Character creation conversation" });
  expect(form.getAttribute("data-mode")).toBe("guided");
  expect(chatLog.textContent).toContain("A fresh schemer with an alibi");
  expect(view.getByRole("status", { name: "Assistant typing" })).toBeTruthy();

  // Remote draft (saved in Advanced mode with selected sections and a stale timeout deadline)
  // arrives and starts clearing via DELETE — editor must stay in Guided mode and suppress ALL
  // stale name, profile, section, timeout notice, and hint copy (F-001, F-003, F-004)
  await act(async () => {
    resolveDraft(Response.json(staleRemoteDraft));
  });
  await waitFor(() => expect(typeof resolveDelete).toBe("function"));
  expect(form.getAttribute("data-mode")).toBe("guided");
  expect(view.getByRole("button", { name: "Guided" }).getAttribute("aria-pressed")).toBe("true");
  const deleteLog = view.getByRole("log", { name: "Character creation conversation" });
  expect(deleteLog.closest("[hidden]")).toBeNull();
  expect(deleteLog.textContent).toContain("A fresh schemer with an alibi");
  expect(deleteLog.textContent).not.toContain("Old stale prompt");
  expect(view.queryByRole("button", { name: "Revise Name" })).toBeNull();
  expect(view.queryByLabelText("Selected sections")).toBeNull();
  expect(view.queryByText("Character update timed out.")).toBeNull();
  expect(view.queryByRole("button", { name: "Activity" })).toBeNull();
  expect(view.getByRole("heading", { level: 1 }).textContent).toBe("Create your agent");
  expect(view.queryAllByText(/Old Stale Draft/).every((el) => Boolean(el.closest("[hidden]")))).toBe(true);
  expect(view.queryAllByText(/Stale secret personality/).every((el) => Boolean(el.closest("[hidden]")))).toBe(true);
  expect(view.getByRole("status", { name: "Assistant typing" })).toBeTruthy();
  const textarea = view.getByLabelText("Message the character assistant") as HTMLTextAreaElement;
  expect(textarea.disabled).toBe(true);
  expect(textarea.placeholder).toBe("Generating…");

  // DELETE finishes and POST starts — stays in Guided mode with prompt & thinking indicator visible
  await act(async () => {
    resolveDelete(Response.json({ ok: true }));
  });
  await waitFor(() => expect(typeof resolveTurn).toBe("function"));
  expect(form.getAttribute("data-mode")).toBe("guided");
  const activeLog = view.getByRole("log", { name: "Character creation conversation" });
  expect(activeLog.closest("[hidden]")).toBeNull();
  expect(activeLog.textContent).toContain("A fresh schemer with an alibi");
  expect(view.getByRole("status", { name: "Assistant typing" })).toBeTruthy();
  expect(postBodies[0]?.message).toBe("A fresh schemer with an alibi");

  await act(async () => {
    resolveTurn(Response.json({
      action: "clarify",
      reply: "Your character is ready for another choice.",
      profile: null,
      updatedFields: [],
    }));
  });
  await waitFor(() => expect(view.getByText("Your character is ready for another choice.")).toBeTruthy());
  expect(form.getAttribute("data-mode")).toBe("guided");
});

test("cold handoff clears thinking indicator on draft load failure and resumes automatically on Retry sync", async () => {
  dom.localStorage.setItem("influence_session", "test-session");
  let draftAttempts = 0;
  let resolveRetryDraft!: (value: Response) => void;
  const baseFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    const path = String(input);
    if (path.includes("/drafts/") && (!init?.method || init.method === "GET")) {
      draftAttempts += 1;
      if (draftAttempts === 1) {
        return Response.json({ error: "Unavailable" }, { status: 500 });
      }
      return new Promise<Response>((resolve) => {
        resolveRetryDraft = resolve;
      });
    }
    return baseFetch(input, init);
  }, { preconnect: originalFetch.preconnect });

  writeCampaignIdea("cold-retry-draft", {
    text: "A stubborn clockmaker",
    autoStart: true,
  });

  const view = mount("cold-retry-draft", { initialAuthenticated: true });
  await waitFor(() => expect(view.getByRole("button", { name: "Retry sync" })).toBeTruthy());
  expect(view.queryByRole("status", { name: "Assistant typing" })).toBeNull();

  // Retrying resumes the pending handoff thinking indicator and completes once draft read succeeds
  fireEvent.click(view.getByRole("button", { name: "Retry sync" }));
  await waitFor(() => expect(typeof resolveRetryDraft).toBe("function"));
  expect(view.getByRole("status", { name: "Assistant typing" })).toBeTruthy();
  expect(view.getByRole("log", { name: "Character creation conversation" }).textContent).toContain("A stubborn clockmaker");

  await act(async () => {
    resolveRetryDraft(Response.json(null));
  });
  await waitFor(() => expect(view.getByText("Your character is ready for another choice.")).toBeTruthy());
  expect(postBodies[0]?.message).toBe("A stubborn clockmaker");
});

test("cold anonymous handoff stops thinking indicator and opens signup if usage resolves as exhausted", async () => {
  let resolveUsage!: (value: Response) => void;
  const baseFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    const path = String(input);
    if (path.endsWith("/anonymous") && (!init?.method || init.method === "GET")) {
      return new Promise<Response>((resolve) => {
        resolveUsage = resolve;
      });
    }
    return baseFetch(input, init);
  }, { preconnect: originalFetch.preconnect });

  writeCampaignIdea("cold-exhausted-idea", {
    text: "A daring jewel thief",
    autoStart: true,
  });
  const view = mount("cold-exhausted-idea");
  await waitFor(() => expect(typeof resolveUsage).toBe("function"));
  expect(view.getByRole("status", { name: "Assistant typing" })).toBeTruthy();
  expect(view.getByRole("log", { name: "Character creation conversation" }).textContent).toContain("A daring jewel thief");

  await act(async () => {
    resolveUsage(Response.json({ used: true, count: 3, limit: 3, remaining: 0, humanSessionValid: false }));
  });
  await waitFor(() => expect(signupCalls).toBe(1));
  expect(view.queryByRole("status", { name: "Assistant typing" })).toBeNull();
  expect((view.getByLabelText("Message the character assistant") as HTMLTextAreaElement).value).toBe("A daring jewel thief");
});

test("failed draft discard during cold handoff abandons pending indicator permanently and reveals existing draft", async () => {
  dom.localStorage.setItem("influence_session", "test-session");
  const staleRemoteDraft = {
    version: "33333333-3333-4333-8333-333333333333:1",
    document: {
      version: 4,
      savedAt: "2026-12-10T00:00:00.000Z",
      creationRequestId: "33333333-3333-4333-8333-333333333333",
      generationDeadline: Date.now() - 60_000,
      base: {
        voiceId: null,
        modelPreference: "default",
        visualDesign: null,
        portraitCrop: null,
        headPosition: null,
        headSuggestion: null,
        name: "",
        backstory: "",
        personality: "",
        strategyStyle: "",
        werewolfStrategyStyle: "",
        performanceInstructions: "",
        personaKey: "strategic",
        gender: "",
        fullBodyReferenceUrl: null,
      },
      current: {
        voiceId: null,
        modelPreference: "default",
        visualDesign: null,
        portraitCrop: null,
        headPosition: null,
        headSuggestion: null,
        name: "Existing Draft",
        backstory: "Old.",
        personality: "Saved.",
        strategyStyle: "",
        werewolfStrategyStyle: "",
        performanceInstructions: "",
        personaKey: "strategic",
        gender: "female",
        fullBodyReferenceUrl: null,
      },
      conversation: {
        stage: "review",
        messages: [{ role: "user", text: "Old prompt" }, { role: "assistant", text: "Old reply" }],
        input: "",
        sections: ["personality"],
        ended: false,
      },
    },
  };
  const baseFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    const path = String(input);
    if (path.includes("/drafts/") && (!init?.method || init.method === "GET")) {
      return Response.json(staleRemoteDraft);
    }
    if (path.includes("/drafts/") && init?.method === "DELETE") {
      return Response.json({ error: "Cannot delete" }, { status: 500 });
    }
    return baseFetch(input, init);
  }, { preconnect: originalFetch.preconnect });

  writeCampaignIdea("cold-failed-discard", {
    text: "A brand new idea",
    autoStart: true,
  });

  const view = mount("cold-failed-discard", { initialAuthenticated: true });
  await waitFor(() => expect(view.getByRole("alert").textContent).toContain("Couldn’t discard draft."));
  expect(view.queryByRole("status", { name: "Assistant typing" })).toBeNull();
  expect(view.getByRole("button", { name: "Revise Name" }).textContent).toContain("Existing Draft");
  expect(view.getByLabelText("Selected sections").textContent).toContain("Saved.");
  expect(view.getByRole("heading", { level: 1 }).textContent).toBe("Existing Draft");

  // Wait past autosaveMs (500ms) to ensure autosave clearing draftStorageError cannot resurrect the abandoned handoff
  // and reveals the restored draft's timeout notice once discard_failed clears
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 600));
  });
  expect(view.queryByRole("status", { name: "Assistant typing" })).toBeNull();
  expect(view.getByRole("button", { name: "Revise Name" }).textContent).toContain("Existing Draft");
  expect(view.getByText("Character update timed out.")).toBeTruthy();
});

test("failed discard on a saved Advanced (guided:false) draft restores Advanced mode cleanly (F-001)", async () => {
  dom.localStorage.setItem("influence_session", "test-session");
  const advancedDraft = {
    version: "44444444-4444-4444-8444-444444444444:1",
    document: {
      version: 4,
      guided: false,
      savedAt: "2026-12-10T00:00:00.000Z",
      creationRequestId: "44444444-4444-4444-8444-444444444444",
      base: {
        voiceId: null,
        modelPreference: "default",
        visualDesign: null,
        portraitCrop: null,
        headPosition: null,
        headSuggestion: null,
        name: "",
        backstory: "",
        personality: "",
        strategyStyle: "",
        werewolfStrategyStyle: "",
        performanceInstructions: "",
        personaKey: "strategic",
        gender: "",
        fullBodyReferenceUrl: null,
      },
      current: {
        voiceId: null,
        modelPreference: "default",
        visualDesign: null,
        portraitCrop: null,
        headPosition: null,
        headSuggestion: null,
        name: "Advanced Draft",
        backstory: "Old.",
        personality: "Saved in Advanced.",
        strategyStyle: "",
        werewolfStrategyStyle: "",
        performanceInstructions: "",
        personaKey: "strategic",
        gender: "male",
        fullBodyReferenceUrl: null,
      },
      conversation: {
        stage: "review",
        messages: [{ role: "user", text: "Old prompt" }],
        input: "",
        sections: [],
        ended: false,
      },
    },
  };
  let resolveDelete!: (value: Response) => void;
  const baseFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    const path = String(input);
    if (path.includes("/drafts/") && (!init?.method || init.method === "GET")) {
      return Response.json(advancedDraft);
    }
    if (path.includes("/drafts/") && init?.method === "DELETE") {
      return new Promise<Response>((resolve) => {
        resolveDelete = resolve;
      });
    }
    return baseFetch(input, init);
  }, { preconnect: originalFetch.preconnect });

  writeCampaignIdea("cold-failed-advanced", {
    text: "A fresh guided prompt",
    autoStart: true,
  });

  const view = mount("cold-failed-advanced", { initialAuthenticated: true });
  await waitFor(() => expect(typeof resolveDelete).toBe("function"));
  const form = view.container.querySelector("[data-agent-workspace]")!;
  expect(form.getAttribute("data-mode")).toBe("guided");
  expect(view.getByRole("status", { name: "Assistant typing" })).toBeTruthy();

  await act(async () => {
    resolveDelete(Response.json({ error: "Cannot delete" }, { status: 500 }));
  });
  await waitFor(() => expect(form.getAttribute("data-mode")).toBe("advanced"));
  expect(view.getByRole("button", { name: "Advanced" }).getAttribute("aria-pressed")).toBe("true");
  expect(view.getByText("Couldn’t discard draft.")).toBeTruthy();
  expect(view.getByRole("heading", { level: 1 }).textContent).toBe("Advanced Draft");
});

test.each([true, false])("cold handoff replacing an ended previous conversation keeps new prompt and locked composer visible during deferred DELETE (deleteSucceeds=%s) (F-002)", async (deleteSucceeds) => {
  dom.localStorage.setItem("influence_session", "test-session");
  const endedDraft = {
    version: "55555555-5555-4555-8555-555555555555:1",
    document: {
      version: 4,
      guided: true,
      savedAt: "2026-12-10T00:00:00.000Z",
      creationRequestId: "55555555-5555-4555-8555-555555555555",
      base: {
        voiceId: null,
        modelPreference: "default",
        visualDesign: null,
        portraitCrop: null,
        headPosition: null,
        headSuggestion: null,
        name: "",
        backstory: "",
        personality: "",
        strategyStyle: "",
        werewolfStrategyStyle: "",
        performanceInstructions: "",
        personaKey: "strategic",
        gender: "",
        fullBodyReferenceUrl: null,
      },
      current: {
        voiceId: null,
        modelPreference: "default",
        visualDesign: null,
        portraitCrop: null,
        headPosition: null,
        headSuggestion: null,
        name: "Ended Draft",
        backstory: "Old.",
        personality: "Ended draft persona.",
        strategyStyle: "",
        werewolfStrategyStyle: "",
        performanceInstructions: "",
        personaKey: "strategic",
        gender: "female",
        fullBodyReferenceUrl: null,
      },
      conversation: {
        stage: "review",
        messages: [
          { role: "user", text: "Old ended prompt" },
          { role: "assistant", text: "Conversation ended previously." },
        ],
        input: "",
        sections: ["personality"],
        ended: true,
      },
    },
  };
  let resolveDelete!: (value: Response) => void;
  const baseFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    const path = String(input);
    if (path.includes("/drafts/") && (!init?.method || init.method === "GET")) {
      return Response.json(endedDraft);
    }
    if (path.includes("/drafts/") && init?.method === "DELETE") {
      return new Promise<Response>((resolve) => {
        resolveDelete = resolve;
      });
    }
    return baseFetch(input, init);
  }, { preconnect: originalFetch.preconnect });

  const ideaId = `cold-ended-${deleteSucceeds ? "ok" : "fail"}`;
  writeCampaignIdea(ideaId, {
    text: "A bold newcomer with a secret plan",
    autoStart: true,
  });

  const view = mount(ideaId, { initialAuthenticated: true });
  await waitFor(() => expect(typeof resolveDelete).toBe("function"));

  // During deferred DELETE: new prompt, thinking indicator, and locked composer stay visible; old ended transcript stays hidden
  const chatLog = view.getByRole("log", { name: "Character creation conversation" });
  expect(chatLog.textContent).toContain("A bold newcomer with a secret plan");
  expect(chatLog.textContent).not.toContain("Old ended prompt");
  expect(chatLog.textContent).not.toContain("Conversation ended previously.");
  expect(view.getByRole("status", { name: "Assistant typing" })).toBeTruthy();
  const textarea = view.getByLabelText("Message the character assistant") as HTMLTextAreaElement;
  expect(textarea.disabled).toBe(true);
  expect(textarea.placeholder).toBe("Generating…");
  expect(view.queryByLabelText("Selected sections")).toBeNull();
  expect(view.queryByText(/Ended Draft/)).toBeNull();

  if (deleteSucceeds) {
    await act(async () => {
      resolveDelete(Response.json({ ok: true }));
    });
    await waitFor(() => expect(view.getByText("Your character is ready for another choice.")).toBeTruthy());
    expect(postBodies[0]?.message).toBe("A bold newcomer with a secret plan");
    expect((view.getByLabelText("Message the character assistant") as HTMLTextAreaElement).disabled).toBe(false);
  } else {
    await act(async () => {
      resolveDelete(Response.json({ error: "Cannot delete" }, { status: 500 }));
    });
    await waitFor(() => expect(view.getByRole("alert").textContent).toContain("Couldn’t discard draft."));
    expect(view.queryByRole("status", { name: "Assistant typing" })).toBeNull();
    expect(view.getByText("Conversation ended previously.")).toBeTruthy();
    expect(view.getByRole("heading", { level: 1 }).textContent).toBe("Ended Draft");
    expect(view.queryByLabelText("Message the character assistant")).toBeNull();
  }
});

test("a failed allowance lookup still verifies and sends the queued campaign idea exactly once", async () => {
  const usage = Promise.withResolvers<Response>();
  const baseFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith("/anonymous") && (init?.method ?? "GET") === "GET") {
      return usage.promise;
    }
    return baseFetch(input, init);
  }, { preconnect: originalFetch.preconnect });
  let checks = 0;
  (dom as unknown as { turnstile?: unknown }).turnstile = {
    render(_element: HTMLElement, options: { callback: (token: string) => void }) {
      checks++;
      options.callback("raw-token");
      return "campaign-widget";
    },
    remove() {},
  };
  writeCampaignIdea("usage-failure", { text: "An observant diplomat", autoStart: true });
  const view = mount("usage-failure", { turnstileSiteKey: "fixture" });
  await act(async () => {});
  expect(checks).toBe(0);
  await act(async () => usage.resolve(Response.json({ error: "Unavailable" }, { status: 503 })));
  await waitFor(() => expect(view.getByRole("button", { name: "Revise Name" }).textContent).toContain("Mira Vale"));
  expect(checks).toBe(1);
  expect(paths.filter(path => path.startsWith("POST"))).toEqual([
    "POST /api/agent-profiles/anonymous/warm",
    "POST /api/agent-profiles/anonymous",
  ]);
  expect(postBodies[1]).toMatchObject({ message: "An observant diplomat", turnstileToken: "hhs1.inline-proof" });
});

test("signing in cancels a stale visitor lookup and preserves the queued message", async () => {
  const usage = Promise.withResolvers<Response>();
  let signal: AbortSignal | null | undefined;
  const baseFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith("/anonymous") && (init?.method ?? "GET") === "GET") {
      signal = init?.signal;
      return usage.promise;
    }
    return baseFetch(input, init);
  }, { preconnect: originalFetch.preconnect });
  const view = mount(undefined, { turnstileSiteKey: "fixture" });
  await waitFor(() => expect(signal?.aborted).toBe(false));
  const message = "A diplomat with a secret";
  fireEvent.input(view.getByLabelText("Message the character assistant"), { target: { value: message } });
  fireEvent.click(view.getByRole("button", { name: "Send" }));
  await act(async () => signIn());
  expect(signal?.aborted).toBe(true);
  await act(async () => usage.resolve(Response.json({ used: true, remaining: 0 })));
  await waitFor(() => expect(paths.filter(path => path.startsWith("POST"))).toEqual([
    "POST /api/agent-profiles/creation-turn",
  ]));
  expect(postBodies[0]?.message).toBe(message);
  expect(signupCalls).toBe(0);
});

test("repeated Turnstile load failures on explicit Send still unlock the composer without deadlocking (F-004)", async () => {
  let renderAttempts = 0;
  (dom as unknown as { turnstile?: unknown }).turnstile = {
    render() {
      renderAttempts += 1;
      throw new Error("Turnstile unavailable");
    },
    remove() {},
  };

  const view = mount(undefined, { turnstileSiteKey: "site-key-1" });
  await waitFor(() => expect(renderAttempts).toBe(1));
  expect(await view.findByText("Verification could not load. Try again.")).toBeTruthy();

  const textarea = view.getByLabelText("Message the character assistant") as HTMLTextAreaElement;
  fireEvent.input(textarea, { target: { value: "A resilient strategist" } });
  fireEvent.click(view.getByRole("button", { name: "Send" }));

  // Second attempt fails again with unavailable -> composer must unlock with prompt intact
  await waitFor(() => expect(renderAttempts).toBe(2));
  await waitFor(() => expect(textarea.disabled).toBe(false));
  expect(textarea.value).toBe("A resilient strategist");
  expect(view.getByRole("button", { name: "Try again" })).toBeTruthy();
});

test("AnonymousHumanCheck invalidates timed-out attempts so late widget callbacks cannot erase timeout recovery UI (F-007)", async () => {
  const { AnonymousHumanCheck } = await import("../components/anonymous-human-check");
  let capturedCallback: ((token: string) => void) | null = null;
  const removedIds: string[] = [];
  (dom as unknown as { turnstile?: unknown }).turnstile = {
    render(_el: HTMLElement, opts: { callback: (token: string) => void }) {
      capturedCallback = opts.callback;
      return "stalled-widget-1";
    },
    remove(id: string) {
      removedIds.push(id);
    },
  };

  const proofs: string[] = [];
  const view = render(
    <RuntimeConfigProvider
      initialConfig={{
        TURNSTILE_SITE_KEY: "site-key-1",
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
      <AnonymousHumanCheck
        variant="creator"
        pending
        startupTimeoutMs={30}
        onProofChange={(proof) => proofs.push(proof)}
      />
    </RuntimeConfigProvider>,
  );

  await waitFor(() => expect(capturedCallback).not.toBeNull());
  expect(await view.findByText("Verification timed out. Try again.")).toBeTruthy();
  expect(removedIds).toEqual(["stalled-widget-1"]);

  // Late callback from the timed-out widget must be ignored and leave timeout recovery intact
  await act(async () => {
    capturedCallback?.("late-stale-token");
  });
  expect(view.getByText("Verification timed out. Try again.")).toBeTruthy();
  expect(view.getByRole("button", { name: "Try again" })).toBeTruthy();
  expect(proofs.filter(Boolean)).toEqual([]);
});

test("failed auto-start restores the typed idea in the composer and prompts a fresh human check on 403", async () => {
  let renderCount = 0;
  (dom as unknown as { turnstile?: unknown }).turnstile = {
    render() {
      renderCount++;
      return `inline-widget-${renderCount}`;
    },
    remove() {},
  };
  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    const path = String(input);
    if (path.endsWith("/runtime-config")) {
      return new Response("not found", { status: 404 });
    }
    if (path.endsWith("/anonymous") && init?.method === "POST") {
      return Response.json(
        { error: "Complete a fresh human verification.", code: "human_verification_required" },
        { status: 403 },
      );
    }
    return Response.json({ used: false });
  }, { preconnect: originalFetch.preconnect });
  writeCampaignIdea("expired-test", {
    text: "A patient clockmaker",
    autoStart: true,
    turnstileToken: "hap1.expired-proof",
  });
  const view = mount("expired-test", { turnstileSiteKey: "site-key-1" });
  await waitFor(() =>
    expect((view.getByLabelText("Message the character assistant") as HTMLTextAreaElement).value).toBe("A patient clockmaker"),
  );
  await waitFor(() => expect(renderCount).toBeGreaterThanOrEqual(1));
});

test("signed-in campaign handoff immediately starts authenticated creation without Turnstile", async () => {
  dom.localStorage.setItem("influence_session", "test-session");
  writeCampaignIdea("signed-in-test", {
    text: "A charming tactician",
    autoStart: true,
  });
  const view = mount("signed-in-test", { turnstileSiteKey: "site-key-1", initialAuthenticated: true });
  await waitFor(() => expect(paths).toContain("POST /api/agent-profiles/creation-turn"));
  expect(paths.some(path => path.includes("/anonymous"))).toBe(false);
  expect(view.getByText("Your character is ready for another choice.")).toBeTruthy();
});

test("generateAnonymousCharacter preserves Idempotency-Key across response-loss retries with refreshed Turnstile proofs", async () => {
  const { generateAnonymousCharacter } = await import("../lib/api");
  const seenKeys: string[] = [];
  let attempt = 0;
  globalThis.fetch = Object.assign(
    async (_input: string | URL | Request, init?: RequestInit) => {
      seenKeys.push(new Headers(init?.headers).get("Idempotency-Key") ?? "");
      attempt += 1;
      if (attempt === 1) {
        throw new TypeError("Network connection lost after dispatch");
      }
      return Response.json({ reply: "Ready", profile: character });
    },
    { preconnect: originalFetch.preconnect },
  );
  await expect(
    generateAnonymousCharacter("A quiet diplomat", [], "hap1.proof-one"),
  ).rejects.toThrow("Network connection lost");
  await generateAnonymousCharacter("A quiet diplomat", [], "hap1.proof-two");
  expect(seenKeys).toHaveLength(2);
  expect(seenKeys[0]).toBeTruthy();
  expect(seenKeys[0]).toBe(seenKeys[1]);
});

test("ingredient-only direct submission with empty composer resumes once inline Turnstile completes", async () => {
  let turnstileCallback: ((token: string) => void) | null = null;
  (dom as unknown as { turnstile?: unknown }).turnstile = {
    render(_el: HTMLElement, opts: { callback: (token: string) => void }) {
      turnstileCallback = opts.callback;
      return "inline-widget-ingredients";
    },
    remove() {},
  };
  const view = mount(undefined, { turnstileSiteKey: "site-key-1" });
  await waitFor(() => expect(turnstileCallback).not.toBeNull());
  fireEvent.click(view.getByRole("button", { name: "Character ideas" }));
  const ingredient = view.getAllByRole("button", { name: /^Add / })[0]!;
  await act(async () => fireEvent.click(ingredient));
  fireEvent.click(view.getByRole("button", { name: "Send" }));
  expect(await view.findByRole("status", { name: "Verifying…" })).toBeTruthy();
  expect((view.getByRole("button", { name: "Character ideas" }) as HTMLButtonElement).disabled).toBe(true);
  expect((view.getByRole("button", { name: /^Remove .* ingredient$/ }) as HTMLButtonElement).disabled).toBe(true);
  expect(paths.filter(path => path.endsWith("/anonymous") && path.startsWith("POST"))).toEqual([]);
  await act(async () => {
    turnstileCallback?.("raw-ingredient-token");
  });
  await waitFor(() => expect(view.getByRole("button", { name: "Revise Name" }).textContent).toContain("Mira Vale"));
  expect(paths.filter(path => path.startsWith("POST"))).toEqual([
    "POST /api/agent-profiles/anonymous/warm",
    "POST /api/agent-profiles/anonymous",
  ]);
});

test("delayed anonymous usage response resolves queued submission for both valid human session and exhausted allowance (F-001)", async () => {
  let resolveUsage!: (value: Response) => void;
  const baseFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    const path = String(input);
    if (path.endsWith("/anonymous") && (!init?.method || init.method === "GET")) {
      return new Promise<Response>((resolve) => {
        resolveUsage = resolve;
      });
    }
    return baseFetch(input, init);
  }, { preconnect: originalFetch.preconnect });

  (dom as unknown as { turnstile?: unknown }).turnstile = {
    render() {
      return "delayed-usage-widget";
    },
    remove() {},
  };

  // Case 1: delayed GET /anonymous returns humanSessionValid=true -> resumes and sends immediately
  const view = mount(undefined, { turnstileSiteKey: "site-key-1" });
  const textarea = view.getByLabelText("Message the character assistant") as HTMLTextAreaElement;
  fireEvent.input(textarea, { target: { value: "A veiled strategist" } });
  fireEvent.click(view.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(textarea.disabled).toBe(true));

  await act(async () => {
    resolveUsage(Response.json({ used: false, count: 0, limit: 3, remaining: 3, humanSessionValid: true }));
  });
  await waitFor(() => expect(view.getByRole("button", { name: "Revise Name" }).textContent).toContain("Mira Vale"));
  view.unmount();

  // Case 2: delayed GET /anonymous returns used=true -> routes to signup and unlocks composer
  const view2 = mount(undefined, { turnstileSiteKey: "site-key-1" });
  const textarea2 = view2.getByLabelText("Message the character assistant") as HTMLTextAreaElement;
  fireEvent.input(textarea2, { target: { value: "A second strategist" } });
  fireEvent.click(view2.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(textarea2.disabled).toBe(true));

  await act(async () => {
    resolveUsage(Response.json({ used: true, count: 3, limit: 3, remaining: 0, humanSessionValid: false }));
  });
  await waitFor(() => expect(signupCalls).toBe(1));
  expect(textarea2.disabled).toBe(false);
});

test("character revision and gender controls stay locked while deferred verification is pending on a restored draft (F-006)", async () => {
  let turnstileCallback: ((token: string) => void) | null = null;
  (dom as unknown as { turnstile?: unknown }).turnstile = {
    render(_el: HTMLElement, opts: { callback: (token: string) => void }) {
      turnstileCallback = opts.callback;
      return "restored-draft-widget";
    },
    remove() {},
  };

  // First visit generates Mira Vale and persists the anonymous draft in sessionStorage
  const firstView = mount(undefined, { turnstileSiteKey: "site-key-1" });
  fireEvent.input(firstView.getByLabelText("Message the character assistant"), {
    target: { value: "A warm diplomat" },
  });
  fireEvent.click(firstView.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(turnstileCallback).not.toBeNull());
  await act(async () => {
    turnstileCallback?.("raw-initial-token");
  });
  await waitFor(() => expect(firstView.getByRole("button", { name: "Revise Name" }).textContent).toContain("Mira Vale"));
  await waitFor(() => expect(dom.sessionStorage.getItem(draftKey)).toBeTruthy());
  firstView.unmount();

  // Returning visit restores Mira Vale with an expired human session (GET /anonymous returns humanSessionValid: false)
  turnstileCallback = null;
  postBodies.length = 0;
  const view = mount(undefined, { turnstileSiteKey: "site-key-1" });
  const reviseName = await view.findByRole("button", { name: "Revise Name" });
  fireEvent.click(reviseName);
  fireEvent.click(view.getByRole("button", { name: "Change Name with AI" }));
  const removeName = await view.findByRole("button", { name: "Remove change Name" });
  expect((removeName as HTMLButtonElement).disabled).toBe(false);
  const textarea = view.getByLabelText("Message the character assistant") as HTMLTextAreaElement;
  fireEvent.input(textarea, { target: { value: "Call her Vera instead" } });
  fireEvent.click(view.getByRole("button", { name: "Send" }));

  await waitFor(() => expect(turnstileCallback).not.toBeNull());
  expect(await view.findByRole("status", { name: "Verifying…" })).toBeTruthy();
  expect((view.getByRole("group", { name: "Gender" }) as HTMLFieldSetElement).disabled).toBe(true);
  expect((view.getByRole("button", { name: "Revise Name" }) as HTMLButtonElement).disabled).toBe(true);
  expect((view.getByRole("button", { name: "Remove change Name" }) as HTMLButtonElement).disabled).toBe(true);

  await act(async () => {
    turnstileCallback?.("raw-revision-token");
  });
  await waitFor(() => expect(postBodies.some((body) => body.message === "Call her Vera instead")).toBe(true));
  expect(postBodies.find((body) => body.message === "Call her Vera instead")).toMatchObject({
    message: "Call her Vera instead",
    sections: ["name"],
    turnstileToken: "hhs1.inline-proof",
  });
});

test("Act II visual pre-pass failure preserves selected traits and note, retries after auth, and never starts artwork on a stale brief if retry fails", async () => {
  let prepassAttempts = 0;
  const baseFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    const path = String(input);
    if (path.endsWith("/anonymous/visual-design")) {
      paths.push(`${init?.method ?? "GET"} ${path}`);
      prepassAttempts += 1;
      return Response.json({ error: "Visual pre-pass temporarily unavailable" }, { status: 503 });
    }
    return baseFetch(input, init);
  }, { preconnect: originalFetch.preconnect });

  const view = mount();
  fireEvent.input(view.getByLabelText("Message the character assistant"), {
    target: { value: "An exiled diplomat" },
  });
  fireEvent.click(view.getByRole("button", { name: "Send" }));
  await waitFor(() =>
    expect(view.getByRole("button", { name: "Bring Mira Vale to life" })).toBeTruthy(),
  );

  fireEvent.click(view.getByRole("button", { name: "Look & style" }));
  const visualIngredient = view.getAllByRole("button", { name: /^Add / })[0]!;
  const ingredientLabel = visualIngredient.getAttribute("aria-label")!.replace(/^Add /, "");
  fireEvent.click(visualIngredient);
  fireEvent.click(view.getByRole("button", { name: "Bring Mira Vale to life" }));
  await waitFor(() => expect(view.container.querySelector("[data-onboarding-signup-gate]")).toBeTruthy());
  await waitFor(() => expect(prepassAttempts).toBe(1));

  // Complete sign-in: retries visual pre-pass once; because retry also fails, keeps visual inputs
  // intact and does NOT call POST /api/agent-profiles/visual-reference with a stale brief.
  await act(async () => signIn());
  await waitFor(() => expect(prepassAttempts).toBe(2));
  expect(paths.some(p => p.includes("POST") && p.includes("visual-reference"))).toBe(false);
  expect(view.getByRole("button", { name: `Remove ${ingredientLabel}` })).toBeTruthy();
});

test("blocked image admission keeps the Studio editor accessible instead of trapping the user in an empty reveal stage", async () => {
  const baseFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const path = String(input);
      if (path.includes("/agent-profiles/generations")) {
        return Response.json([
          {
            id: "active-other-gen",
            source: "reference",
            name: "Other Draft",
            agentId: null,
            draftScope: "create:manage:other",
            status: "running",
            stage: "rendering",
            createdAt: new Date().toISOString(),
            blocksGeneration: true,
          },
        ]);
      }
      return baseFetch(input, init);
    },
    { preconnect: originalFetch.preconnect },
  );

  // Build Mira Vale in Act I, advance to Act II, and sign in to an account that already
  // has a blocking image generation for another draft.
  const view = mount();
  await waitFor(() =>
    expect(view.getByLabelText("Message the character assistant").hasAttribute("disabled")).toBe(false),
  );
  fireEvent.input(view.getByLabelText("Message the character assistant"), {
    target: { value: "An exiled diplomat" },
  });
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Send" })));
  await waitFor(() =>
    expect(view.getByRole("button", { name: "Bring Mira Vale to life" })).toBeTruthy(),
  );
  await act(async () =>
    fireEvent.click(view.getByRole("button", { name: "Bring Mira Vale to life" })),
  );
  await waitFor(() => expect(paths).toContain("POST /api/agent-profiles/anonymous/visual-design"));

  // Sign in: account already has a blocking active image generation -> reveal stage closes so
  // the user is never stranded behind closed curtains and keeps Studio generation controls visible.
  await act(async () => signIn());
  await waitFor(() =>
    expect(view.container.querySelector("[data-onboarding-signup-gate]")).toBeNull(),
  );
  await waitFor(() =>
    expect(view.container.querySelector("[data-contestant-reveal-stage]")).toBeNull(),
  );
  expect(view.container.querySelector("[data-agent-workspace]")?.getAttribute("hidden")).toBeNull();
  expect(paths.some((p) => p.startsWith("POST") && p.includes("visual-reference"))).toBe(false);
});

test("submitted user messages attach selected ingredients as pills (with or without typed text)", async () => {
  const view = mount();
  await waitFor(() =>
    expect(view.getByLabelText("Message the character assistant").hasAttribute("disabled")).toBe(false),
  );
  fireEvent.click(view.getByRole("button", { name: "Character ideas" }));
  const firstIngredient = view.getAllByRole("button", { name: /^Add / })[0]!;
  const secondIngredient = view.getAllByRole("button", { name: /^Add / })[1]!;
  const labelOne = firstIngredient.textContent!.trim();
  const labelTwo = secondIngredient.textContent!.trim();

  // Case 1: text + selected tags -> text renders without inline '·' join and tags render as attached pills.
  fireEvent.click(firstIngredient);
  fireEvent.click(secondIngredient);
  fireEvent.input(view.getByLabelText("Message the character assistant"), {
    target: { value: "Knows what everyone wants" },
  });
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Send" })));
  await waitFor(() => expect(view.getByText("Knows what everyone wants")).toBeTruthy());
  expect(view.queryByText(/Knows what everyone wants ·/)).toBeNull();
  expect(view.container.querySelector(`[data-message-tag="${labelOne}"]`)).toBeTruthy();
  expect(view.container.querySelector(`[data-message-tag="${labelTwo}"]`)).toBeTruthy();

  // Case 2: tags-only submission (no text) -> renders just the tag pills inside the user bubble.
  cleanup();
  dom.sessionStorage.clear();
  const viewTwo = mount();
  await waitFor(() =>
    expect(viewTwo.getByLabelText("Message the character assistant").hasAttribute("disabled")).toBe(false),
  );
  fireEvent.click(viewTwo.getByRole("button", { name: "Character ideas" }));
  const tagOnlyBtn = viewTwo.getAllByRole("button", { name: /^Add / })[0]!;
  const tagOnlyLabel = tagOnlyBtn.textContent!.trim();
  fireEvent.click(tagOnlyBtn);
  await act(async () => fireEvent.click(viewTwo.getByRole("button", { name: "Send" })));
  await waitFor(() =>
    expect(viewTwo.container.querySelector(`[data-message-tag="${tagOnlyLabel}"]`)).toBeTruthy(),
  );
  const tagOnlyBubble = viewTwo.container
    .querySelector(`[data-message-tag="${tagOnlyLabel}"]`)!
    .closest(".agent-creation-bubble");
  expect(tagOnlyBubble?.querySelector("p")).toBeNull();
});

test("survives unmount/remount across Terms acceptance and immediately starts the reveal stage without re-submitting", async () => {
  const view = mount();
  await waitFor(() =>
    expect(view.getByLabelText("Message the character assistant").hasAttribute("disabled")).toBe(false),
  );
  fireEvent.input(view.getByLabelText("Message the character assistant"), {
    target: { value: "An exiled diplomat who keeps receipts" },
  });
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Send" })));
  await waitFor(() =>
    expect(view.getByRole("button", { name: "Revise Name" }).textContent).toContain("Mira Vale"),
  );

  await act(async () => fireEvent.click(view.getByRole("button", { name: "Bring Mira Vale to life" })));
  await waitFor(() => expect(paths).toContain("POST /api/agent-profiles/anonymous/visual-design"));
  expect(view.getByText("Bring Mira Vale into The House")).toBeTruthy();

  // Simulate AuthExperience unmounting AgentForm for LegalAcceptancePrompt, then remounting after terms acceptance.
  view.unmount();
  dom.localStorage.setItem("influence_session", "test-session");
  const remounted = mount(undefined, { initialAuthenticated: true });

  await waitFor(() =>
    expect(remounted.getByRole("region", { name: "Revealing Mira Vale" })).toBeTruthy(),
  );
  await waitFor(() =>
    expect(paths.some((p) => p.startsWith("POST ") && p.includes("/visual-reference"))).toBe(true),
  );
  expect(remounted.queryByText("A local draft is available.")).toBeNull();
  expect(remounted.queryByText("Your character starts here.")).toBeNull();
});

test("typing at the image step after exhausting anonymous turns auto-resumes into reveal once signed in and terms accepted", async () => {
  const baseFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    const path = String(input);
    if (path.endsWith("/anonymous") && init?.method === "POST") {
      paths.push(`POST ${path}`);
      return Response.json({
        reply: "Mira is ready. Say the word to bring her to life.",
        profile: character,
        usage: { used: true, count: 3, limit: 3, remaining: 0 },
      });
    }
    if (path.endsWith("/creation-turn") && init?.method === "POST") {
      paths.push(`POST ${path}`);
      if (typeof init.body === "string") {
        postBodies.push(JSON.parse(init.body) as Record<string, unknown>);
      }
      return Response.json({
        action: "bring_to_life",
        reply: "Bringing Mira onto the stage now.",
        profile: { ...character, visualDesign: "Tailored cobalt coat and silver cuffs." },
        updatedFields: ["visualDesign"],
      });
    }
    return baseFetch(input, init);
  }, { preconnect: originalFetch.preconnect });

  const view = mount();
  await waitFor(() =>
    expect(view.getByLabelText("Message the character assistant").hasAttribute("disabled")).toBe(false),
  );
  fireEvent.input(view.getByLabelText("Message the character assistant"), {
    target: { value: "An exiled diplomat who keeps receipts" },
  });
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Send" })));
  await waitFor(() =>
    expect(view.getByRole("button", { name: "Revise Name" }).textContent).toContain("Mira Vale"),
  );

  // User types confirmation and presses Send while anonymous turns are exhausted -> prompts login/signup.
  fireEvent.input(view.getByLabelText("Message the character assistant"), {
    target: { value: "Yes, generate the image now" },
  });
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Send" })));
  await waitFor(() => expect(signupCalls).toBe(1));

  // Simulate completing login + LegalAcceptancePrompt (unmount -> remount authenticated).
  view.unmount();
  dom.localStorage.setItem("influence_session", "test-session");
  const remounted = mount(undefined, { initialAuthenticated: true });

  await waitFor(() =>
    expect(paths).toContain("POST /api/agent-profiles/creation-turn"),
  );
  expect(postBodies.some((body) => body.message === "Yes, generate the image now")).toBe(true);
  await waitFor(() =>
    expect(remounted.getByRole("region", { name: "Revealing Mira Vale" })).toBeTruthy(),
  );
  await waitFor(() =>
    expect(paths.some((p) => p.startsWith("POST ") && p.includes("/visual-reference"))).toBe(true),
  );
});

test("precomputed bring_to_life visualDesign survives unmount/remount across Terms acceptance without extra pre-pass", async () => {
  const baseFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    const path = String(input);
    if (path.endsWith("/anonymous") && init?.method === "POST") {
      paths.push(`POST ${path}`);
      return Response.json({
        action: "bring_to_life",
        reply: "Mira steps onto the stage.",
        profile: { ...character, visualDesign: "Precomputed cobalt velvet coat." },
        usage: { used: false, count: 1, limit: 3, remaining: 2 },
      });
    }
    return baseFetch(input, init);
  }, { preconnect: originalFetch.preconnect });

  const view = mount();
  await waitFor(() =>
    expect(view.getByLabelText("Message the character assistant").hasAttribute("disabled")).toBe(false),
  );
  fireEvent.input(view.getByLabelText("Message the character assistant"), {
    target: { value: "Exiled diplomat in a cobalt velvet coat, bring her to life" },
  });
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Send" })));
  await waitFor(() => expect(view.getByText("Bring Mira Vale into The House")).toBeTruthy());
  expect(paths).not.toContain("POST /api/agent-profiles/anonymous/visual-design");

  view.unmount();
  dom.localStorage.setItem("influence_session", "test-session");
  const remounted = mount(undefined, { initialAuthenticated: true });

  await waitFor(() =>
    expect(remounted.getByRole("region", { name: "Revealing Mira Vale" })).toBeTruthy(),
  );
  await waitFor(() =>
    expect(paths.some((p) => p.startsWith("POST ") && p.includes("/visual-reference"))).toBe(true),
  );
  expect(paths).not.toContain("POST /api/agent-profiles/anonymous/visual-design");
});

test("late anonymous visual pre-pass resolving after unmount and consumption does not recreate a consumed continuation", async () => {
  let resolveFirstPrepass: ((response: Response) => void) | null = null;
  let prepassCallCount = 0;
  const baseFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    const path = String(input);
    if (path.endsWith("/anonymous/visual-design") && init?.method === "POST") {
      prepassCallCount += 1;
      paths.push(`POST ${path}`);
      if (prepassCallCount === 1) {
        return new Promise<Response>((resolve) => {
          resolveFirstPrepass = resolve;
        });
      }
      return Response.json({ visualDesign: "Authenticated retry cobalt coat.", db: "warm" });
    }
    return baseFetch(input, init);
  }, { preconnect: originalFetch.preconnect });

  const view = mount();
  await waitFor(() =>
    expect(view.getByLabelText("Message the character assistant").hasAttribute("disabled")).toBe(false),
  );
  fireEvent.input(view.getByLabelText("Message the character assistant"), {
    target: { value: "An exiled diplomat who keeps receipts" },
  });
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Send" })));
  await waitFor(() =>
    expect(view.getByRole("button", { name: "Revise Name" }).textContent).toContain("Mira Vale"),
  );

  await act(async () => fireEvent.click(view.getByRole("button", { name: "Bring Mira Vale to life" })));
  await waitFor(() => expect(prepassCallCount).toBe(1));
  expect(readPendingPostAuthAction("create:manage:none")?.kind).toBe("visual_reveal");

  // Unmount while first pre-pass is still in flight, then remount authenticated and consume continuation.
  view.unmount();
  dom.localStorage.setItem("influence_session", "test-session");
  const remounted = mount(undefined, { initialAuthenticated: true });
  await waitFor(() =>
    expect(remounted.getByRole("region", { name: "Revealing Mira Vale" })).toBeTruthy(),
  );
  await waitFor(() =>
    expect(paths.some((p) => p.startsWith("POST ") && p.includes("/visual-reference"))).toBe(true),
  );
  expect(readPendingPostAuthAction("create:manage:none")).toBeNull();

  // Now resolve the stale pre-pass from the unmounted instance; it must NOT recreate the continuation.
  await act(async () => {
    resolveFirstPrepass?.(Response.json({ visualDesign: "Late stale brief.", db: "waking" }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(readPendingPostAuthAction("create:manage:none")).toBeNull();
});

test("signed-in mixed bring_to_life turn passes fresh name, archetype, and performance into first-image reveal", async () => {
  dom.localStorage.setItem("influence_session", "test-session");
  let turnIndex = 0;
  let capturedVisualReferenceBody: Record<string, unknown> | null = null;
  const baseFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    const path = String(input);
    if (path.endsWith("/creation-turn") && init?.method === "POST") {
      turnIndex += 1;
      if (turnIndex === 1) {
        return Response.json({
          action: "update_character",
          reply: "Drafted Mira Vale as a calm diplomat.",
          updatedFields: ["name", "personaKey", "gender", "personality", "backstory", "strategyStyle", "werewolfStrategyStyle", "performanceInstructions"],
          profile: {
            name: "Mira Vale",
            personaKey: "diplomat",
            gender: "female",
            personality: "Calm and observant.",
            backstory: "Former envoy.",
            strategyStyle: "Build trust early.",
            werewolfStrategyStyle: "Track quiet alliances.",
            performanceInstructions: "Measured calm posture.",
            visualDesign: "",
            introQuips: ["One.", "Two.", "Three."],
          },
        });
      }
      return Response.json({
        action: "bring_to_life",
        reply: "Renamed to Vesper Kane and stepping onto the stage.",
        updatedFields: ["name", "personaKey", "performanceInstructions", "visualDesign"],
        profile: {
          name: "Vesper Kane",
          personaKey: "strategic",
          gender: "female",
          personality: "Calm and observant.",
          backstory: "Former envoy.",
          strategyStyle: "Build trust early.",
          werewolfStrategyStyle: "Track quiet alliances.",
          performanceInstructions: "Sharp, clipped gestures.",
          visualDesign: "Pastel lavender-blue bob in a tailored jacket.",
          introQuips: ["One.", "Two.", "Three."],
        },
      });
    }
    if (path.endsWith("/visual-reference") && init?.method === "POST") {
      capturedVisualReferenceBody = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
    }
    return baseFetch(input, init);
  }, { preconnect: originalFetch.preconnect });

  const view = mount(undefined, { initialAuthenticated: true });
  await waitFor(() =>
    expect(view.getByLabelText("Message the character assistant").hasAttribute("disabled")).toBe(false),
  );
  fireEvent.input(view.getByLabelText("Message the character assistant"), {
    target: { value: "Create a calm diplomat" },
  });
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Send" })));
  await waitFor(() =>
    expect(view.getByRole("button", { name: "Revise Name" }).textContent).toContain("Mira Vale"),
  );

  fireEvent.input(view.getByLabelText("Message the character assistant"), {
    target: { value: "Rename her Vesper Kane, make her strategic, and give her a pastel lavender-blue bob" },
  });
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Send" })));

  await waitFor(() => expect(capturedVisualReferenceBody).not.toBeNull());
  expect(capturedVisualReferenceBody).toMatchObject({
    name: "Vesper Kane",
    personaKey: "strategic",
    performanceInstructions: "Sharp, clipped gestures.",
    visualDesign: "Pastel lavender-blue bob in a tailored jacket.",
  });
});

test("streamlined Guided creation surfaces 401 expired-session error inline above composer, ignores unsent-only drafts, and exposes Discard", async () => {
  const baseFetch = globalThis.fetch;
  let draftWrites = 0;
  let draftDeletes = 0;
  let sessionExpired = true;
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const path = String(input);
      if (path.includes("/agent-profiles/drafts/") && init?.method === "PUT") {
        draftWrites += 1;
        return Response.json({ version: "v1" });
      }
      if (path.includes("/agent-profiles/drafts/") && init?.method === "DELETE") {
        draftDeletes += 1;
        return new Response(null, { status: 204 });
      }
      if (path.endsWith("/creation-turn") && init?.method === "POST") {
        if (sessionExpired) {
          return Response.json({ error: "Session expired" }, { status: 401 });
        }
        return Response.json({
          action: "update_character",
          reply: "Meet Owlsworth.",
          updatedFields: ["name", "personality"],
          profile: {
            name: "Owlsworth",
            personaKey: "diplomat",
            gender: "non-binary",
            personality: "Quiet observer.",
            backstory: "Perches in corners.",
            strategyStyle: "Trade whispers.",
            werewolfStrategyStyle: "Listen first.",
            performanceInstructions: "Soft cadence.",
            visualDesign: "Brass-feathered clockwork owl.",
            introQuips: ["Hoot."],
          },
        });
      }
      return baseFetch(input, init);
    },
    { preconnect: originalFetch.preconnect },
  );

  writeCampaignIdea("expired-sso-test", {
    text: "A brass-feathered clockwork owl.",
    autoStart: true,
  });

  const view = mount("expired-sso-test", { initialAuthenticated: true });
  // Expired SSO 401 must surface visibly inside the composer dock (not trapped in hidden editorFooter)
  const alert = await view.findByRole("alert");
  expect(alert.textContent).toContain("Sign in to continue.");
  expect(alert.closest("footer[aria-label='Editor actions']")).toBeNull();
  expect(view.getAllByRole("alert")).toHaveLength(1);
  // Clicking Sign in invokes account re-auth
  fireEvent.click(view.getByRole("button", { name: "Sign in" }));
  expect(signupCalls).toBe(1);
  // Restored unsent prompt alone must NOT persist a zero-generation draft
  expect((view.getByLabelText("Message the character assistant") as HTMLTextAreaElement).value).toBe(
    "A brass-feathered clockwork owl.",
  );
  await new Promise((resolve) => setTimeout(resolve, 550));
  expect(draftWrites).toBe(0);

  // Once signed back in and a real character generates, Discard appears in the streamlined header and clears the draft
  sessionExpired = false;
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Send" })));
  await waitFor(() =>
    expect(view.getByRole("button", { name: "Revise Name" }).textContent).toContain("Owlsworth"),
  );
  const discardHeaderBtn = view.getByRole("button", { name: "Discard" });
  fireEvent.click(discardHeaderBtn);
  const dialog = view.getByRole("dialog", { name: "Discard draft?" });
  const confirmBtn = Array.from(dialog.querySelectorAll("button")).find(
    (btn) => btn.textContent?.trim() === "Discard",
  )!;
  await act(async () => fireEvent.click(confirmBtn));
  await waitFor(() => expect(draftDeletes).toBe(1));
});

test("discarding while a signed-in bring_to_life turn is in flight prevents stale visual generation (F-001)", async () => {
  const baseFetch = globalThis.fetch;
  let resolveBringToLife!: (res: Response) => void;
  const bringToLifePromise = new Promise<Response>((resolve) => {
    resolveBringToLife = resolve;
  });
  let visualReferenceCalls = 0;
  let turnCount = 0;

  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const path = String(input);
      if (path.includes("/agent-profiles/drafts/") && init?.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      if (path.endsWith("/visual-reference") && init?.method === "POST") {
        visualReferenceCalls += 1;
        return Response.json({ requestId: "should-never-run" });
      }
      if (path.endsWith("/creation-turn") && init?.method === "POST") {
        turnCount += 1;
        if (turnCount === 1) {
          return Response.json({
            action: "update_character",
            reply: "Meet Mira Vale.",
            updatedFields: ["name", "personality"],
            profile: {
              name: "Mira Vale",
              personaKey: "diplomat",
              gender: "female",
              personality: "Calm and measured.",
              backstory: "Former envoy.",
              strategyStyle: "Build consensus.",
              werewolfStrategyStyle: "Read hesitations.",
              performanceInstructions: "Steady poise.",
              visualDesign: "Tailored obsidian blazer.",
              introQuips: ["Hello."],
            },
          });
        }
        return bringToLifePromise;
      }
      return baseFetch(input, init);
    },
    { preconnect: originalFetch.preconnect },
  );

  const view = mount(undefined, { initialAuthenticated: true });
  await waitFor(() =>
    expect(view.getByLabelText("Message the character assistant").hasAttribute("disabled")).toBe(false),
  );
  // Turn 1: create a character so Discard appears in streamlined header
  fireEvent.input(view.getByLabelText("Message the character assistant"), {
    target: { value: "Calm diplomat" },
  });
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Send" })));
  await waitFor(() =>
    expect(view.getByRole("button", { name: "Revise Name" }).textContent).toContain("Mira Vale"),
  );

  // Turn 2: start a deferred bring_to_life turn, then Discard before it resolves
  fireEvent.input(view.getByLabelText("Message the character assistant"), {
    target: { value: "Bring her to life now" },
  });
  fireEvent.click(view.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(turnCount).toBe(2));

  fireEvent.click(view.getByRole("button", { name: "Discard" }));
  const dialog = view.getByRole("dialog", { name: "Discard draft?" });
  const confirmBtn = Array.from(dialog.querySelectorAll("button")).find(
    (btn) => btn.textContent?.trim() === "Discard",
  )!;
  await act(async () => fireEvent.click(confirmBtn));

  // Late bring_to_life response resolves after Discard — must NOT start image generation
  await act(async () => {
    resolveBringToLife(
      Response.json({
        action: "bring_to_life",
        reply: "Stepping onto the stage.",
        updatedFields: ["visualDesign"],
        profile: {
          name: "Mira Vale",
          personaKey: "diplomat",
          gender: "female",
          personality: "Calm and measured.",
          backstory: "Former envoy.",
          strategyStyle: "Build consensus.",
          werewolfStrategyStyle: "Read hesitations.",
          performanceInstructions: "Steady poise.",
          visualDesign: "Tailored obsidian blazer with gold lapels.",
          introQuips: ["Hello."],
        },
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  expect(visualReferenceCalls).toBe(0);
});

test("discarding during a direct Bring to Life visual prepass prevents stale visual-reference creation (F-001)", async () => {
  const baseFetch = globalThis.fetch;
  let resolvePrepass!: (res: Response) => void;
  const prepassPromise = new Promise<Response>((resolve) => {
    resolvePrepass = resolve;
  });
  let visualReferenceCalls = 0;

  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const path = String(input);
      if (path.includes("/agent-profiles/drafts/") && init?.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      if (path.endsWith("/visual-design") && init?.method === "POST") {
        return prepassPromise;
      }
      if (path.endsWith("/visual-reference") && init?.method === "POST") {
        visualReferenceCalls += 1;
        return Response.json({ requestId: "should-never-run" });
      }
      if (path.endsWith("/creation-turn") && init?.method === "POST") {
        return Response.json({
          action: "update_character",
          reply: "Meet Mira Vale.",
          updatedFields: ["name", "personality"],
          profile: {
            name: "Mira Vale",
            personaKey: "diplomat",
            gender: "female",
            personality: "Calm and measured.",
            backstory: "Former envoy.",
            strategyStyle: "Build consensus.",
            werewolfStrategyStyle: "Read hesitations.",
            performanceInstructions: "Steady poise.",
            visualDesign: "Tailored obsidian blazer.",
            introQuips: ["Hello."],
          },
        });
      }
      return baseFetch(input, init);
    },
    { preconnect: originalFetch.preconnect },
  );

  const view = mount(undefined, { initialAuthenticated: true });
  await waitFor(() =>
    expect(view.getByLabelText("Message the character assistant").hasAttribute("disabled")).toBe(false),
  );
  fireEvent.input(view.getByLabelText("Message the character assistant"), {
    target: { value: "Calm diplomat" },
  });
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Send" })));
  await waitFor(() =>
    expect(view.getByRole("button", { name: "Bring Mira Vale to life" })).toBeTruthy(),
  );

  // Trigger direct empty-composer Bring to Life visual prepass, then Discard before it resolves
  fireEvent.click(view.getByRole("button", { name: "Bring Mira Vale to life" }));
  fireEvent.click(view.getByRole("button", { name: "Discard" }));
  const dialog = view.getByRole("dialog", { name: "Discard draft?" });
  const confirmBtn = Array.from(dialog.querySelectorAll("button")).find(
    (btn) => btn.textContent?.trim() === "Discard",
  )!;
  await act(async () => fireEvent.click(confirmBtn));

  await act(async () => {
    resolvePrepass(Response.json({ visualDesign: "Late obsidian visual brief" }));
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  expect(visualReferenceCalls).toBe(0);
});

test("failed Discard during an in-flight creation turn restores the composer so the user can send again (F-009)", async () => {
  const baseFetch = globalThis.fetch;
  let resolveTurn2!: (res: Response) => void;
  const turn2Promise = new Promise<Response>((resolve) => {
    resolveTurn2 = resolve;
  });
  let turnCalls = 0;

  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const path = String(input);
      if (path.includes("/agent-profiles/drafts/") && init?.method === "DELETE") {
        return Response.json({ error: "Temporary failure" }, { status: 503 });
      }
      if (path.endsWith("/creation-turn") && init?.method === "POST") {
        turnCalls += 1;
        if (turnCalls === 2) return turn2Promise;
        return Response.json({
          action: "update_character",
          reply: turnCalls === 1 ? "Meet Mira Vale." : "Updated Mira Vale.",
          updatedFields: ["name", "personality"],
          profile: {
            name: turnCalls === 1 ? "Mira Vale" : "Mira Sterling",
            personaKey: "diplomat",
            gender: "female",
            personality: "Calm and measured.",
            backstory: "Former envoy.",
            strategyStyle: "Build consensus.",
            werewolfStrategyStyle: "Read hesitations.",
            performanceInstructions: "Steady poise.",
            visualDesign: "Tailored obsidian blazer.",
            introQuips: ["Hello."],
          },
        });
      }
      return baseFetch(input, init);
    },
    { preconnect: originalFetch.preconnect },
  );

  const view = mount(undefined, { initialAuthenticated: true });
  await waitFor(() =>
    expect(view.getByLabelText("Message the character assistant").hasAttribute("disabled")).toBe(false),
  );
  // Turn 1 establishes a draft
  fireEvent.input(view.getByLabelText("Message the character assistant"), {
    target: { value: "Calm diplomat" },
  });
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Send" })));
  await waitFor(() =>
    expect(view.getByRole("button", { name: "Revise Name" }).textContent).toContain("Mira Vale"),
  );

  // Turn 2 stays pending while user attempts Discard whose remote DELETE fails (503)
  fireEvent.input(view.getByLabelText("Message the character assistant"), {
    target: { value: "Make her colder" },
  });
  fireEvent.click(view.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(turnCalls).toBe(2));

  fireEvent.click(view.getByRole("button", { name: "Discard" }));
  const dialog = view.getByRole("dialog", { name: "Discard draft?" });
  const confirmBtn = Array.from(dialog.querySelectorAll("button")).find(
    (btn) => btn.textContent?.trim() === "Discard",
  )!;
  await act(async () => fireEvent.click(confirmBtn));
  // F-010: Modal closes immediately, inline error appears, and composer is enabled BEFORE Turn 2 settles
  await waitFor(() => expect(view.queryByRole("dialog", { name: "Discard draft?" })).toBeNull());
  expect(view.getByRole("alert").textContent).toContain("Couldn’t discard draft.");
  const composer = view.getByLabelText("Message the character assistant") as HTMLTextAreaElement;
  expect(composer.disabled).toBe(false);
  // F-011: Submitted prompt from the invalidated turn is preserved in the composer
  expect(composer.value).toBe("Make her colder");

  // User can immediately submit Turn 3 while stale Turn 2 is STILL unresolved
  fireEvent.input(composer, { target: { value: "Rename her Mira Sterling" } });
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Send" })));
  await waitFor(() =>
    expect(view.getByRole("button", { name: "Revise Name" }).textContent).toContain("Mira Sterling"),
  );

  // Resolving stale Turn 2 afterward must NOT overwrite Mira Sterling or break composer state
  await act(async () => {
    resolveTurn2(
      Response.json({
        action: "update_character",
        reply: "Stale reply.",
        updatedFields: ["name"],
        profile: {
          name: "Stale Name",
          personaKey: "diplomat",
          gender: "female",
          personality: "Stale.",
          backstory: "",
          strategyStyle: "",
          werewolfStrategyStyle: "",
          performanceInstructions: "",
          visualDesign: "",
          introQuips: [],
        },
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  expect(view.getByRole("button", { name: "Revise Name" }).textContent).toContain("Mira Sterling");
  expect((view.getByLabelText("Message the character assistant") as HTMLTextAreaElement).disabled).toBe(false);
});

test("invalidated visual turn after failed Discard does not commit stale chat messages or lose the prompt (F-012)", async () => {
  const baseFetch = globalThis.fetch;
  let resolveVisualRef!: (res: Response) => void;
  const visualRefPromise = new Promise<Response>((resolve) => {
    resolveVisualRef = resolve;
  });
  let resolveDelete!: (res: Response) => void;
  const deletePromise = new Promise<Response>((resolve) => {
    resolveDelete = resolve;
  });
  let turnCalls = 0;

  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const path = String(input);
      if (path.includes("/agent-profiles/drafts/") && init?.method === "DELETE") {
        return deletePromise;
      }
      if (path.endsWith("/visual-reference") && init?.method === "POST") {
        return visualRefPromise;
      }
      if (path.endsWith("/creation-turn") && init?.method === "POST") {
        turnCalls += 1;
        if (turnCalls === 1) {
          return Response.json({
            action: "update_character",
            reply: "Meet Mira Vale.",
            updatedFields: ["name", "personality"],
            profile: {
              name: "Mira Vale",
              personaKey: "diplomat",
              gender: "female",
              personality: "Calm and measured.",
              backstory: "Former envoy.",
              strategyStyle: "Build consensus.",
              werewolfStrategyStyle: "Read hesitations.",
              performanceInstructions: "Steady poise.",
              visualDesign: "Tailored obsidian blazer.",
              introQuips: ["Hello."],
            },
          });
        }
        return Response.json({
          action: "revise_image",
          reply: "STALE_VISUAL_REPLY",
          updatedFields: ["visualDesign"],
          profile: {
            name: "Mira Vale",
            personaKey: "diplomat",
            gender: "female",
            personality: "Calm and measured.",
            backstory: "Former envoy.",
            strategyStyle: "Build consensus.",
            werewolfStrategyStyle: "Read hesitations.",
            performanceInstructions: "Steady poise.",
            visualDesign: "Emerald evening coat.",
            introQuips: ["Hello."],
          },
        });
      }
      return baseFetch(input, init);
    },
    { preconnect: originalFetch.preconnect },
  );

  const view = mount(undefined, { initialAuthenticated: true });
  await waitFor(() =>
    expect(view.getByLabelText("Message the character assistant").hasAttribute("disabled")).toBe(false),
  );
  fireEvent.input(view.getByLabelText("Message the character assistant"), {
    target: { value: "Calm diplomat" },
  });
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Send" })));
  await waitFor(() =>
    expect(view.getByRole("button", { name: "Revise Name" }).textContent).toContain("Mira Vale"),
  );

  // Start bring_to_life turn whose visual-reference POST hangs
  fireEvent.input(view.getByLabelText("Message the character assistant"), {
    target: { value: "Put her in an emerald coat" },
  });
  fireEvent.click(view.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(turnCalls).toBe(2));

  // Trigger Discard (bumps generationEpoch while DELETE is pending)
  fireEvent.click(view.getByRole("button", { name: "Discard" }));
  const dialog = view.getByRole("dialog", { name: "Discard draft?" });
  const confirmBtn = Array.from(dialog.querySelectorAll("button")).find(
    (btn) => btn.textContent?.trim() === "Discard",
  )!;
  fireEvent.click(confirmBtn);

  // Visual request settles BEFORE DELETE fails — must NOT commit STALE_VISUAL_REPLY and must preserve prompt
  await act(async () => {
    resolveVisualRef(Response.json({ requestId: "stale-ref-1" }));
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  await act(async () => {
    resolveDelete(Response.json({ error: "Delete failed" }, { status: 503 }));
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  await waitFor(() => expect(view.queryByRole("dialog", { name: "Discard draft?" })).toBeNull());
  expect(view.queryByText("STALE_VISUAL_REPLY")).toBeNull();
  const composer = view.getByLabelText("Message the character assistant") as HTMLTextAreaElement;
  expect(composer.disabled).toBe(false);
  expect(composer.value).toBe("Put her in an emerald coat");
});
