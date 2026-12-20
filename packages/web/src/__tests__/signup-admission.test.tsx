import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { Window as HappyDOMWindow } from "happy-dom";
import { SignupAdmission } from "../components/signup-admission";
import { RuntimeConfigProvider, type PublicRuntimeConfig } from "../lib/runtime-config";
import { requestSignupStep } from "../lib/signup-verification";

const globals = ["window", "document", "navigator", "Element", "HTMLElement", "HTMLDialogElement", "Node", "Event", "getComputedStyle", "location", "history"] as const;
const original = new Map(globals.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
const originalFetch = globalThis.fetch;
let dom: HappyDOMWindow;

type TurnstileCallbacks = {
  callback?: (value: string) => void;
  "error-callback"?: () => void;
  "expired-callback"?: () => void;
};

const TEST_RUNTIME_CONFIG: PublicRuntimeConfig = {
  PUBLIC_MEDIA_DELIVERY: null,
  VAPID_PUBLIC_KEY: "",
  POSTHOG_PROJECT_TOKEN: "",
  TURNSTILE_SITE_KEY: "test-site-key",
  SEASON_ONE_SLUG: "",
  PRIVY_APP_ID: "",
  CLERK_PUBLISHABLE_KEY: "",
  MANAGED_AUTH_MODE: "full",
  API_URL: "http://localhost:3001",
  WS_URL: "ws://localhost:3001",
  MCP_OAUTH_RESOURCE_URI: "",
  ADMIN_ADDRESS: "",
  EPHEMERAL: false,
  EPHEMERAL_PR: "",
};

beforeEach(() => {
  dom = new HappyDOMWindow({ url: "http://localhost:3000" });
  const dialogProto = dom.HTMLDialogElement?.prototype as { showModal?: (this: HTMLElement) => void; close?: (this: HTMLElement) => void } | undefined;
  if (dialogProto) {
    dialogProto.showModal = function () { this.setAttribute("open", ""); };
    dialogProto.close = function () { this.removeAttribute("open"); };
  }
  for (const key of globals) {
    Object.defineProperty(globalThis, key, {
      configurable: true,
      value: key === "window" ? dom : key === "getComputedStyle" ? dom.getComputedStyle.bind(dom) : dom[key],
    });
  }
});

afterEach(async () => {
  await act(async () => {});
  cleanup();
  globalThis.fetch = originalFetch;
  dom.close();
  for (const key of globals) {
    const descriptor = original.get(key);
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

async function flush() {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

describe("SignupAdmission notice preservation", () => {
  test("preserves server retry notice across automatic Turnstile solve and clears on submit or explicit retry", async () => {
    const capturedCallbacks: TurnstileCallbacks[] = [];
    let renderCount = 0;
    Object.defineProperty(dom, "turnstile", {
      configurable: true,
      value: {
        render(_element: HTMLElement, options: TurnstileCallbacks) {
          renderCount += 1;
          capturedCallbacks.push(options);
          queueMicrotask(() => options.callback?.(`turnstile-token-${renderCount}`));
          return `widget-${renderCount}`;
        },
        remove() {},
      },
    });

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/runtime-config")) {
        return new Response(JSON.stringify(TEST_RUNTIME_CONFIG), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/auth/signup-availability")) {
        return new Response(JSON.stringify({ available: true, rate: 25 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/auth/signup-warm")) {
        return new Response(JSON.stringify({ verified: true, signupProof: `proof-${renderCount}`, db: "warm" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    const container = document.createElement("div");
    document.body.append(container);
    const view = render(
      <RuntimeConfigProvider initialConfig={TEST_RUNTIME_CONFIG}>
        <SignupAdmission>
          <div>App</div>
        </SignupAdmission>
      </RuntimeConfigProvider>,
      { container, baseElement: container },
    );

    const serverMessage = "Human verification is temporarily unavailable. Try again.";
    let pendingPromise!: Promise<string | undefined>;
    act(() => {
      pendingPromise = requestSignupStep({ kind: "verification", notice: serverMessage });
    });
    await flush();

    // Auto-solve completed, Create account is enabled, and the 503 server notice is still visible.
    expect(renderCount).toBe(1);
    const alert = view.getByRole("alert");
    expect(alert.textContent).toBe(serverMessage);
    const createButton = view.getByRole("button", { name: "Create account" }) as HTMLButtonElement;
    expect(createButton.disabled).toBe(false);

    // A transient widget error overrides the displayed alert, then clears back to the server notice when Turnstile re-solves.
    act(() => {
      capturedCallbacks[0]?.["error-callback"]?.();
    });
    await flush();
    expect(view.getByRole("alert").textContent).toBe("Verification failed. Try again.");

    act(() => {
      capturedCallbacks[0]?.callback?.("turnstile-token-retry");
    });
    await flush();
    expect(view.getByRole("alert").textContent).toBe(serverMessage);

    // Explicit "Try again" clears the server notice and re-renders the widget cleanly.
    fireEvent.click(view.getByRole("button", { name: "Try again" }));
    await flush();
    expect(renderCount).toBe(2);
    expect(view.queryByRole("alert")).toBeNull();

    // Submitting resolves with the warmed proof.
    fireEvent.click(view.getByRole("button", { name: "Create account" }));
    await flush();
    await expect(pendingPromise).resolves.toBe("proof-2");
  });
});
