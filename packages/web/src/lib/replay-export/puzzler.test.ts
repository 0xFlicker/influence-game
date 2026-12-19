import { expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { puzzlerSceneFixture } from "../../scripts/puzzler-scene-fixture";
import { preparePuzzlerExport } from "./puzzler";

test("an export needs an authenticated operator before it can prepare a bundle", async () => {
  await expect(preparePuzzlerExport({ token: "", gameId: "game", audience: "combined", apiOrigin: "http://localhost", directory: "" }))
    .rejects.toThrow("authenticated operator");
});

test("a saved cut verifies the accepted source and compiles a unified HouseReplay manifest for selected moments", async () => {
  const token = "operator";
  const digest = `sha256:${createHash("sha256").update("unified-house-replay").digest("hex")}`;
  const source = { ...puzzlerSceneFixture(digest), seats: [], assets: [] };
  const selection = {
    gameId: source.gameId,
    audience: "combined" as const,
    sourceDigest: source.sourceDigest,
    selectedIds: [source.moments[1]!.id],
    width: 640,
    height: 360,
  };
  const directory = await mkdtemp(join(tmpdir(), "house-puzzler-selected-"));
  const requests: string[] = [];
  let preparing = true;
  const read = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    requests.push(url.pathname);
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${token}`);
    if (url.pathname.endsWith("/source")) {
      expect(url.searchParams.get("audience")).toBe("combined");
      if (preparing) expect(url.searchParams.get("revision")).toBe(selection.sourceDigest);
      if (preparing) {
        preparing = false;
        return Response.json({ status: "preparing", retryAfterMs: 1, sequence: 9 }, { status: 202 });
      }
      if (requests.length === 2) expect(url.searchParams.get("sequence")).toBe("9");
      return Response.json(source);
    }
    if (url.pathname.endsWith("/audio/manifest")) {
      return Response.json(null);
    }
    return new Response(null, { status: 404 });
  });
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = Object.assign(read, { preconnect: realFetch.preconnect });
    const prepared = await preparePuzzlerExport({
      gameId: source.gameId,
      directory,
      token,
      apiOrigin: "http://localhost",
      audience: "combined",
      selection,
    });
    expect(requests).toEqual([
      `/api/puzzler/${source.gameId}/source`,
      `/api/puzzler/${source.gameId}/source`,
      `/api/admin/production/games/${source.gameId}/audio/manifest`,
    ]);
    expect(prepared.schema).toBe("house.puzzler-export.v2");
    expect(prepared.sourceDigest).toBe(selection.sourceDigest);
    expect(prepared.rendererDigest).toBe(digest);
    expect(prepared.input.manifest.game.kind).toBe("puzzler");
    expect(prepared.input.manifest.width).toBe(640);
    expect(prepared.input.manifest.height).toBe(360);
    expect(prepared.input.manifest.cues.map((cue) => cue.momentId)).toEqual([
      source.moments[1]!.id,
    ]);
    await expect(
      preparePuzzlerExport({
        gameId: source.gameId,
        directory,
        token,
        apiOrigin: "http://localhost",
        audience: "combined",
        selection: { ...selection, sourceDigest: "other" },
      }),
    ).rejects.toThrow("Selection does not match");
  } finally {
    globalThis.fetch = realFetch;
    await rm(directory, { recursive: true, force: true });
  }
});
