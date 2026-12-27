import { afterEach, describe, expect, test } from "bun:test";
import { emitAuthSessionEvent, subscribeAuthSessionEvents } from "../lib/auth-session-events";

const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");

function installWindow(target: EventTarget | undefined): void {
  Object.defineProperty(globalThis, "window", { configurable: true, value: target });
}

afterEach(() => {
  if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
  else Reflect.deleteProperty(globalThis, "window");
});

describe("browser auth notifications", () => {
  test("distinguishes an expiry request from the coordinator's synchronous notifications", () => {
    installWindow(new EventTarget());
    const order: string[] = [];
    const unsubscribe = subscribeAuthSessionEvents({
      "auth:expired": ({ detail }) => {
        if (detail?.coordinated) {
          order.push("expired");
          return;
        }
        order.push("requested");
        emitAuthSessionEvent("auth:session-cleared");
        emitAuthSessionEvent("auth:expired", { coordinated: true });
        order.push("settled");
      },
      "auth:session-cleared": (event: Event) => order.push(event.type),
    });
    emitAuthSessionEvent("auth:expired");
    expect(order).toEqual(["requested", "auth:session-cleared", "expired", "settled"]);
    unsubscribe();
  });

  test("preserves optional password prompts and the updated public identity", () => {
    installWindow(new EventTarget());
    const seen: string[] = [];
    const unsubscribe = subscribeAuthSessionEvents({
      "auth:open-sign-in": () => seen.push("sign in"),
      "auth:open-create-account": () => seen.push("create"),
      "auth:open-link-password": ({ detail }) => seen.push(detail?.email ?? "link"),
      "auth:open-reset-password": ({ detail }) => seen.push(detail?.email ?? "reset"),
      "auth:identity-updated": ({ detail }) => seen.push(detail.publicId),
    });
    emitAuthSessionEvent("auth:open-sign-in");
    emitAuthSessionEvent("auth:open-create-account");
    emitAuthSessionEvent("auth:open-link-password", { email: "link@example.test" });
    emitAuthSessionEvent("auth:open-reset-password");
    emitAuthSessionEvent("auth:identity-updated", {
      publicId: "player-id",
      displayName: "Player",
      handle: "player",
      publicIdentityOnboarding: { state: "complete", diagnosticCode: null },
    });
    expect(seen).toEqual(["sign in", "create", "link@example.test", "reset", "player-id"]);
    unsubscribe();
  });

  test("removes only the original subscription even across a window replacement", () => {
    const original = new EventTarget();
    installWindow(original);
    let calls = 0;
    const ready = () => { calls++; };
    const first = subscribeAuthSessionEvents({ "auth:session-ready": ready });
    const second = subscribeAuthSessionEvents({ "auth:session-ready": ready });
    emitAuthSessionEvent("auth:session-ready");
    expect(calls).toBe(2);
    installWindow(new EventTarget());
    first();
    first();
    original.dispatchEvent(new Event("auth:session-ready"));
    expect(calls).toBe(3);
    second();
    original.dispatchEvent(new Event("auth:session-ready"));
    expect(calls).toBe(3);
  });

  test("server rendering neither emits nor retains listeners for hydration", () => {
    installWindow(undefined);
    let called = false;
    const unsubscribe = subscribeAuthSessionEvents({
      "auth:logout-started": () => { called = true; },
    });
    emitAuthSessionEvent("auth:logout-started");
    installWindow(new EventTarget());
    emitAuthSessionEvent("auth:logout-started");
    unsubscribe();
    expect(called).toBe(false);
  });
});
