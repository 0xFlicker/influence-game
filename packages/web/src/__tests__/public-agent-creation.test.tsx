import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { useState } from "react";
import { Window } from "happy-dom";
import { AgentForm } from "../app/dashboard/agents/agent-form";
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
let signIn: () => void;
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
    if (path.endsWith("/anonymous/warm")) return Response.json({ verified: true, anonymousProof: "hap1.inline-proof", db: "warm" });
    if (path.endsWith("/anonymous")) return Response.json(init?.method === "POST" ? { reply: "Mira builds trust at the risk of waiting too long. Does she feel right?", profile: character } : { used: false });
    if (path.endsWith("/creation-assistant")) return Response.json({ command: "clarify", reply: "Your character is ready for another choice." });
    if (path.includes("/drafts/")) return Response.json(init?.method === "PUT" ? { version: "11111111-1111-4111-8111-111111111111:1" } : null);
    throw new Error(`Unexpected request ${path}`);
  }, { preconnect: originalFetch.preconnect });
});
afterEach(async () => {
  await act(async () => { cleanup(); await new Promise(resolve => setTimeout(resolve, 0)); });
  dom.close(); globalThis.fetch = originalFetch;
  for (const key of globalKeys) { const descriptor = saved.get(key); if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); }
});
function mount(ideaRequest?: string, options?: { turnstileSiteKey?: string; initialAuthenticated?: boolean }) {
  function Harness() {
    const [authenticated, setAuthenticated] = useState(options?.initialAuthenticated ?? false);
    signIn = () => { dom.localStorage.setItem("influence_session", "test-session"); setAuthenticated(true); };
    const auth = { ready: true, authenticated, account: authenticated ? { id: "new-account" } : null,
      openCreateAccount: () => { signupCalls++; } } as InfluenceAuthState;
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

test("arrival stays public; one preview builds cards, image request gates, and signup preserves the draft and composer", async () => {
  const view = mount();
  await waitFor(() => expect(view.getByLabelText("Message the character assistant").hasAttribute("disabled")).toBe(false));
  expect(signupCalls).toBe(0); expect(view.getByText("Your character starts here.")).toBeTruthy();
  expect(view.getByRole("button", { name: "Advanced" })).toBeTruthy();
  fireEvent.input(view.getByLabelText("Message the character assistant"), { target: { value: "An exiled diplomat who keeps receipts" } });
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Send" })));
  await waitFor(() => expect(view.getByRole("button", { name: "Revise Name" }).textContent).toContain("Mira Vale"));
  expect(paths.filter(path => path.startsWith("POST"))).toEqual(["POST /api/agent-profiles/anonymous"]);
  expect(signupCalls).toBe(0);
  fireEvent.click(view.getByRole("button", { name: "Continue" }));
  fireEvent.input(view.getByLabelText("Message the character assistant"), { target: { value: "A blue coat and gold rings" } });
  fireEvent.click(view.getByRole("button", { name: "Send" }));
  expect(signupCalls).toBe(1);
  expect(JSON.parse(dom.sessionStorage.getItem(draftKey)!).current.name).toBe("Mira Vale");
  expect((view.getByLabelText("Message the character assistant") as HTMLTextAreaElement).value).toBe("A blue coat and gold rings");
  await act(async () => signIn());
  expect(view.getByRole("button", { name: "Revise Name" }).textContent).toContain("Mira Vale");
  expect(view.queryByText("A local draft is available.")).toBeNull();
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Send" })));
  await waitFor(() => expect(paths).toContain("POST /api/agent-profiles/creation-assistant"));
  expect(view.getByText("Your character is ready for another choice.")).toBeTruthy();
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

test("campaign handoff with Turnstile proof immediately starts generation and preserves signup timing", async () => {
  writeCampaignIdea("campaign-test", {
    text: "An exiled diplomat who keeps receipts",
    autoStart: true,
    turnstileToken: "hap1.campaign-proof",
  });
  const view = mount("campaign-test", { turnstileSiteKey: "site-key-1" });
  await waitFor(() => expect(view.getByRole("button", { name: "Revise Name" }).textContent).toContain("Mira Vale"));
  expect(paths.filter(path => path.startsWith("POST"))).toEqual(["POST /api/agent-profiles/anonymous"]);
  expect(postBodies[0]).toEqual({
    message: "An exiled diplomat who keeps receipts",
    creationTraitIds: [],
    turnstileToken: "hap1.campaign-proof",
  });
  expect(dom.sessionStorage.getItem("influence:campaign-idea:campaign-test")).toBeNull();
  expect(signupCalls).toBe(0);
  fireEvent.click(view.getByRole("button", { name: "Continue" }));
  fireEvent.input(view.getByLabelText("Message the character assistant"), { target: { value: "A blue coat and gold rings" } });
  fireEvent.click(view.getByRole("button", { name: "Send" }));
  expect(signupCalls).toBe(1);
  expect(paths.filter(path => path.startsWith("POST"))).toEqual(["POST /api/agent-profiles/anonymous"]);
});

test("direct anonymous visit to /agents/create verifies inline via Turnstile before sending", async () => {
  let turnstileCallback: ((token: string) => void) | null = null;
  (dom as unknown as { turnstile?: unknown }).turnstile = {
    render(_el: HTMLElement, opts: { callback: (token: string) => void }) {
      turnstileCallback = opts.callback;
      return "inline-widget-1";
    },
    remove() {},
  };
  const view = mount(undefined, { turnstileSiteKey: "site-key-1" });
  await waitFor(() => expect(turnstileCallback).not.toBeNull());
  fireEvent.input(view.getByLabelText("Message the character assistant"), { target: { value: "A ruthless archivist" } });
  fireEvent.click(view.getByRole("button", { name: "Send" }));
  // Queued until Turnstile completes
  expect(paths.filter(path => path.endsWith("/anonymous") && path.startsWith("POST"))).toEqual([]);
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
    turnstileToken: "hap1.inline-proof",
  });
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
  await waitFor(() => expect(paths).toContain("POST /api/agent-profiles/creation-assistant"));
  expect(paths.some(path => path.includes("/anonymous"))).toBe(false);
  expect(view.getByText("Your character is ready for another choice.")).toBeTruthy();
});

test("generateAnonymousCharacter preserves Idempotency-Key across response-loss retries with refreshed Turnstile proofs", async () => {
  const { generateAnonymousCharacter } = await import("../lib/api");
  const seenKeys: string[] = [];
  let attempt = 0;
  globalThis.fetch = Object.assign(
    async (_input: string | URL | Request, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string> | undefined;
      seenKeys.push(headers?.["Idempotency-Key"] ?? "");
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
  const ingredient = view.getAllByRole("button", { name: /^Add / })[0]!;
  await act(async () => fireEvent.click(ingredient));
  fireEvent.click(view.getByRole("button", { name: "Send" }));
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
