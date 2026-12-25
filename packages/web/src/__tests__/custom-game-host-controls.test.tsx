import { expect, mock, test } from "bun:test";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { fileURLToPath } from "node:url";

test("CustomGameHostControls skips host-status fetches when enabled is false and fetches when enabled is true", async () => {
  if (process.env.CUSTOM_HOST_CONTROLS_UI_TEST !== "1") {
    const child = Bun.spawn(
      [process.execPath, "test", fileURLToPath(import.meta.url)],
      {
        env: { ...process.env, CUSTOM_HOST_CONTROLS_UI_TEST: "1" },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ code, errors: code ? stdout + stderr : "" }).toEqual({
      code: 0,
      errors: "",
    });
    return;
  }

  const { Window } = await import("happy-dom");
  const dom = new Window({ url: "http://localhost" });
  const globals = [
    "window",
    "document",
    "navigator",
    "localStorage",
    "HTMLElement",
    "Node",
    "Event",
  ] as const;
  const saved = new Map(
    globals.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  );
  for (const key of globals) {
    Object.defineProperty(globalThis, key, { configurable: true, value: dom[key] });
  }
  const navigation = await import("next/navigation");
  mock.module("next/navigation", () => ({
    ...navigation,
    useRouter: () => ({ push() {} }),
  }));

  const { InfluenceAuthContext } = await import("../hooks/use-auth");
  const { CustomGameHostControls } = await import(
    "../components/billing/custom-game-host-controls"
  );
  const { setApiBase } = await import("../lib/api");
  setApiBase("");

  const oldFetch = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requests.push(url);
      return Response.json({
        isHost: true,
        gameId: "game-1",
        gameKind: "influence",
        status: "waiting",
        quotedCredits: 50,
        operatorExempt: false,
        canFill: true,
        canStart: false,
        canCancel: true,
        availableCredits: 100,
        canAfford: true,
        playerCount: 6,
        currentPlayers: 1,
        recoveryGraceHours: 24,
      });
    },
    { preconnect: oldFetch.preconnect },
  ) as typeof fetch;

  const authState = {
    ready: true,
    authenticated: true,
    account: { id: "user-1", publicId: "pub-1", roles: ["player"], permissions: [] },
    hydrationError: false,
  } as unknown as import("../hooks/use-auth").InfluenceAuthState;

  try {
    const disabledView = render(
      <InfluenceAuthContext.Provider value={authState}>
        <CustomGameHostControls
          gameId="game-1"
          slug="seasonal-game"
          enabled={false}
          onUpdated={() => {}}
        />
      </InfluenceAuthContext.Provider>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(requests).toEqual([]);
    expect(disabledView.container.textContent).toBe("");
    cleanup();

    const enabledView = render(
      <InfluenceAuthContext.Provider value={authState}>
        <CustomGameHostControls
          gameId="game-1"
          slug="custom-game"
          enabled={true}
          onUpdated={() => {}}
        />
      </InfluenceAuthContext.Provider>,
    );
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]).toEndWith("/api/custom-games/game-1/host-status");
    expect(await enabledView.findByText("Custom Game Host")).toBeTruthy();
  } finally {
    await act(async () => cleanup());
    globalThis.fetch = oldFetch;
    dom.close();
    for (const key of globals) {
      const descriptor = saved.get(key);
      if (descriptor) {
        Object.defineProperty(globalThis, key, descriptor);
      } else {
        Reflect.deleteProperty(globalThis, key);
      }
    }
  }
});
