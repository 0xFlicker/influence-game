import { afterEach, expect, test } from "bun:test";
import { HouseGameRoute } from "../app/games/[slug]/house-route";
import { anonymousApiFetch } from "../lib/api";
import { serverApiFetch } from "../lib/server-api";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

function serveIdentity(status = 200) {
  const reads: string[] = [];
  globalThis.fetch = (async input => {
    reads.push(String(input));
    return Response.json(status === 200
      ? { id: "wolf-id", slug: "wolf-game", gameKind: "werewolf", visibility: "public", title: "Card title" }
      : { error: "Game not found" }, { status });
  }) as typeof fetch;
  return reads;
}

test("Werewolf dispatch only reads safe identity and preserves replay intent", async () => {
  const reads = serveIdentity();
  const page = await HouseGameRoute({ slug: "wolf-game", mode: "replay", audience: "mystery", cursor: "65" });
  expect(reads).toHaveLength(1);
  expect(reads[0]).toEndWith("/api/game-entries/wolf-game/card?view=metadata");
  expect(page.props.identity).toEqual({ id: "wolf-id", slug: "wolf-game", gameKind: "werewolf", visibility: "public" });
  expect(page.props.cursor).toBe("65");
  expect(page.props.initialGame).toBeUndefined();
});

test("Werewolf entry seeds the public lobby before the browser loads the entry code", async () => {
  const reads: string[] = [];
  const identity = { id: "wolf-id", slug: "wolf-game", gameKind: "werewolf", visibility: "public" };
  const lobby = { id: "wolf-id", slug: "wolf-game", status: "waiting", players: [] };
  globalThis.fetch = (async input => {
    const path = new URL(String(input)).pathname;
    reads.push(path);
    if (path === "/api/game-entries/wolf-id/card") return Response.json(identity);
    if (path === "/api/werewolf/wolf-game/lobby") return Response.json(lobby);
    return Response.json({ error: "Unexpected read" }, { status: 404 });
  }) as typeof fetch;

  const page = await HouseGameRoute({ slug: "wolf-id", mode: "entry" });
  expect(reads).toEqual(["/api/game-entries/wolf-id/card", "/api/werewolf/wolf-game/lobby"]);
  expect(page.props.initialWerewolfLobby).toEqual(lobby);
});

test("anonymous 404 defers to authenticated client retry; transport failures retain their status", async () => {
  for (const status of [404, 503]) {
    const reads = serveIdentity(status);
    const page = await HouseGameRoute({ slug: "private-game", mode: "entry" });
    expect(page.props.initialStatus).toBe(status);
    expect(page.props.identity).toBeUndefined();
    expect(reads).toHaveLength(1);
  }
});

test("Werewolf results and Cuts dispatch; Influence sequences stop before loaders", async () => {
  const reads = serveIdentity();
  const results = await HouseGameRoute({slug:"wolf-game", mode:"results"});
  expect(results.props.mode).toBe("results");
  expect(results.props.initialGame).toBeUndefined();
  const cuts = await HouseGameRoute({slug:"wolf-game",mode:"highlights",audience:"omniscient"});
  expect(cuts.props.mode).toBe("highlights");
  expect(cuts.props.audience).toBe("omniscient");
  await expect(HouseGameRoute({ slug: "wolf-game", mode: "replay", startSequence: 4 })).rejects.toThrow("NEXT_HTTP_ERROR_FALLBACK;404");
  expect(reads).toHaveLength(3);
  expect(reads.every(url => url.endsWith("/api/game-entries/wolf-game/card?view=metadata"))).toBe(true);
});

test("an unresponsive game lookup releases the route to the client entry", async () => {
  globalThis.fetch = ((_input, options) => new Promise((_, reject) => {
    options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true });
  })) as typeof fetch;
  const page = await HouseGameRoute({ slug: "slow-game", mode: "entry" });
  expect(page.props.initialStatus).toBe(503);
  expect(page.props.identity).toBeUndefined();
}, 3000);

test("API reads report the HTTP status without waiting for an HTML 503 body", async () => {
  let cancelled = 0;
  globalThis.fetch = Object.assign(
    async () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode("<html>Upstream details")); },
      cancel() { cancelled++; },
    }), {
      status: 503,
      headers: { "content-type": "text/html" },
    }),
    { preconnect: originalFetch.preconnect },
  );
  for (const request of [anonymousApiFetch, serverApiFetch]) {
    await expect(request("/api/games/game")).rejects.toMatchObject({
      status: 503,
      message: "Request failed (HTTP 503).",
    });
  }
  expect(cancelled).toBe(2);
});

test("browser API errors keep structured retry codes while hiding 5xx details", async () => {
  globalThis.fetch = Object.assign(
    async () => Response.json({ error: "Internal storage details", code: "generation_busy", retryable: true }, { status: 500 }),
    { preconnect: originalFetch.preconnect },
  );
  const failure = { status: 500, message: "Request failed (HTTP 500)." };
  await expect(anonymousApiFetch("/api/games/game")).rejects.toMatchObject({
    ...failure, code: "generation_busy", retryable: true,
    payload: { error: failure.message },
  });
  await expect(serverApiFetch("/api/games/game")).rejects.toMatchObject(failure);
});

test("anonymousApiFetch forwards x-house-staging-gate only on same-origin staging.thehouse.game while retaining credentials: omit", async () => {
  const savedWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const savedDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const observed: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      observed.push({ url: String(input), init });
      return Response.json({ ok: true });
    },
    { preconnect: originalFetch.preconnect },
  ) as typeof fetch;

  try {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { location: { hostname: "staging.thehouse.game", origin: "https://staging.thehouse.game" } },
    });
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: { cookie: "other=1; house_staging_gate=gate-secret-123" },
    });

    await anonymousApiFetch("https://staging.thehouse.game/api/games/g1/audio?audience=public&thinking=off");
    expect(observed[0]!.init?.credentials).toBe("omit");
    expect(new Headers(observed[0]!.init?.headers).get("x-house-staging-gate")).toBe("gate-secret-123");

    await anonymousApiFetch("https://thehouse.game/api/games/g1/audio?audience=public&thinking=off");
    expect(new Headers(observed[1]!.init?.headers).get("x-house-staging-gate")).toBeNull();
  } finally {
    if (savedWindow) Object.defineProperty(globalThis, "window", savedWindow);
    else Reflect.deleteProperty(globalThis, "window");
    if (savedDocument) Object.defineProperty(globalThis, "document", savedDocument);
    else Reflect.deleteProperty(globalThis, "document");
  }
});
