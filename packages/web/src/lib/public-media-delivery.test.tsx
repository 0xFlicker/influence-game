import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { renderToStaticMarkup } from "react-dom/server";
import { createFormatKernelViewerScenario } from "@influence/engine/fixtures/format-kernel-viewer";
import { completedWerewolfResultsFixture } from "@influence/engine/fixtures/werewolf-results";
import { projectWerewolfProductionWatch } from "@influence/engine/werewolf/watch";
import { configuredPublicMediaDelivery, publicMediaDeliveryView, resolvePublicMediaUrl } from "./public-media-delivery";
import { PublicMediaDeliveryProvider } from "./public-media-delivery-context";
import { prepareProductionAssets } from "./production-studio";
import { fetchReplay, ReplayAssets, sha256 } from "./replay-export/assets";
import { buildExportCues } from "./replay-export/cues";
import { AgentAvatar, resolveAgentAvatarUrl } from "../components/agent-avatar";
import { HousePortrait } from "../components/watch/house-conversation";
import { SampledStageProvider } from "../components/watch/sampled-stage";
import { SceneThinkingProvider } from "../components/watch/watch-thinking";
import { RuntimeConfigProvider } from "./runtime-config";
import { getPublicRuntimeConfig } from "./server-runtime-config";
import EmbedLayout from "../app/embed/layout";
import { VisualPresentationFrame } from "../app/games/[slug]/components/visual-presentation";
import { WerewolfContentFrame } from "../components/games/werewolf/werewolf-watch-stage";
import { werewolfMomentCues } from "../components/games/werewolf/werewolf-watch-model";
import type { GameWatchReplayFrame } from "./api";

const old = "https://influence-assets-stg.us-iad-10.linodeobjects.com";
const target = "https://assets-staging.thehouse.game";
const keys = ["HOUSE_OBJECT_STORAGE_PROVIDER", "HOUSE_PUBLIC_BASE_URL", "HOUSE_LEGACY_PUBLIC_BASE_URLS"];
let saved: Record<string, string | undefined>;
beforeEach(() => {
  saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  process.env.HOUSE_OBJECT_STORAGE_PROVIDER = "aws";
  process.env.HOUSE_PUBLIC_BASE_URL = target;
  process.env.HOUSE_LEGACY_PUBLIC_BASE_URLS = `${old},https://us-iad-10.linodeobjects.com/influence-assets-stg`;
});
afterEach(() => { for (const key of keys) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; } });

test("exact public origins preserve keys and reject cross-environment or credential URLs", () => {
  expect(resolvePublicMediaUrl(`${old}/pfp/a%20%23.png?X-Amz-Signature=expired`)).toBe(`${target}/pfp/a%20%23.png`);
  expect(resolvePublicMediaUrl("https://us-iad-10.linodeobjects.com/influence-assets-stg/characters/a.png")).toBe(`${target}/characters/a.png`);
  expect(resolvePublicMediaUrl(`${old}/postgame-media/a.mp4?view=preview&X-Amz-Signature=expired#t=1`)).toBe(`${target}/postgame-media/a.mp4?view=preview#t=1`);
  expect(() => resolvePublicMediaUrl(`${old}/pfp/a.png?versionId=retained-source-version`)).toThrow("retained-version mapping");
  for (const url of ["https://influence-assets-prd.us-iad-10.linodeobjects.com/pfp/a.png", `${old}.evil.test/pfp/a.png`, `${old}/pfp/%2e%2e%2fprivate`, `https://user:secret@${new URL(old).host}/pfp/a.png`, "/api/private/image", "assets/pinned-image"]) expect(resolvePublicMediaUrl(url)).toBe(url);
});

test("incomplete AWS delivery fails instead of silently fetching the old origin", () => {
  delete process.env.HOUSE_PUBLIC_BASE_URL;
  expect(() => configuredPublicMediaDelivery()).toThrow();
  delete process.env.HOUSE_OBJECT_STORAGE_PROVIDER;
  expect(resolvePublicMediaUrl(`${old}/pfp/a.png`)).toBe(`${old}/pfp/a.png`);
});

test("the promoted image uses per-request public runtime config without sharing delivery state", () => {
  const config = getPublicRuntimeConfig();
  expect(config.PUBLIC_MEDIA_DELIVERY?.publicBaseUrl).toBe(target);
  expect(Object.keys(config.PUBLIC_MEDIA_DELIVERY!)).toEqual(["version", "publicBaseUrl", "legacyBases"]);
  delete process.env.HOUSE_OBJECT_STORAGE_PROVIDER;
  const draw = (delivery: typeof config.PUBLIC_MEDIA_DELIVERY) => renderToStaticMarkup(
    <RuntimeConfigProvider initialConfig={{...config, PUBLIC_MEDIA_DELIVERY:delivery}}>
      <AgentAvatar avatarUrl={`${old}/pfp/a.png`} persona="" name="Synthetic" />
    </RuntimeConfigProvider>);
  expect(draw(config.PUBLIC_MEDIA_DELIVERY)).toContain(`${target}/pfp/a.png`);
  expect(draw(null)).toContain(`${old}/pfp/a.png`);
  process.env.HOUSE_OBJECT_STORAGE_PROVIDER = "aws";
  // Explicit legacy configuration remains authoritative even in an AWS SSR process.
  expect(draw(null)).toContain(`${old}/pfp/a.png`);
  expect(draw(config.PUBLIC_MEDIA_DELIVERY)).not.toContain(old);
});

test("the embed layout supplies its own delivery map and preserves explicit legacy mode", () => {
  const draw = () => renderToStaticMarkup(<EmbedLayout>
    <AgentAvatar avatarUrl={`${old}/pfp/a.png`} persona="" name="Synthetic" />
  </EmbedLayout>);
  expect(draw()).toContain(`${target}/pfp/a.png`);
  delete process.env.HOUSE_OBJECT_STORAGE_PROVIDER;
  expect(draw()).toContain(`${old}/pfp/a.png`);
});

test("a display view preserves canonical source identity, map keys, prose and hashes", () => {
  const source = { sourceHash: "sha256:" + "a".repeat(64), avatarUrl: `${old}/pfp/a.png`, fullBodies: { a: `${old}/characters/a.png` }, assets: { [`${old}/pfp/a.png`]: "original-byte-hash" }, text: `${old}/pfp/a.png`, settings: { fps: 30 } };
  const before = JSON.stringify(source), hash = sha256(before);
  const view = publicMediaDeliveryView(source);
  expect(view.avatarUrl).toBe(`${target}/pfp/a.png`);
  expect(view.fullBodies.a).toBe(`${target}/characters/a.png`);
  expect(view.assets).toEqual(source.assets);
  expect(view.text).toBe(source.text);
  expect(view.sourceHash).toBe(source.sourceHash);
  expect(sha256(JSON.stringify(source))).toBe(hash);
  expect(resolveAgentAvatarUrl(source.avatarUrl, "", "Synthetic")).toBe(view.avatarUrl);
});

test("replay redirects resolve before authentication and never forward the API token to the CDN", async () => {
  const requests: Request[] = [];
  const fake = Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const request = new Request(input, init); requests.push(request);
    return request.url.startsWith("https://api.example.test") ? Response.redirect(`${old}/pfp/a.png`, 302) : new Response("synthetic");
  }, { preconnect: () => {} });
  const api = new URL("https://api.example.test");
  await fetchReplay(new URL("/api/media", api), api, "synthetic-api-token", AbortSignal.timeout(5000), fake);
  expect(requests.map(row => row.url)).toEqual(["https://api.example.test/api/media", `${target}/pfp/a.png`]);
  expect(requests[0]!.headers.get("Authorization")).toBe("Bearer synthetic-api-token");
  expect(requests[1]!.headers.has("Authorization")).toBe(false);
});

test("fresh replay asset preparation fetches identical bytes through the alias and retains the frozen input", async () => {
  const root = await mkdtemp(join(tmpdir(), "house-delivery-fixture-"));
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
  const seen: string[] = [];
  const fake = Object.assign(async (input: Parameters<typeof fetch>[0]) => { seen.push(String(input)); return new Response(png, { headers: { "Content-Type": "image/png" } }); }, { preconnect: () => {} });
  try {
    const assets = new ReplayAssets(root, root, new URL("https://api.example.test"), AbortSignal.timeout(10000), "synthetic-api-token", fake);
    const source = { sourceHash: "sha256:" + "b".repeat(64), avatarUrl: `${old}/pfp/fixture.png` };
    const before = JSON.stringify(source);
    const frozen = await assets.freeze(source);
    expect(seen).toEqual([`${target}/pfp/fixture.png`]);
    expect(frozen.avatarUrl).toBe(`assets/${sha256(png)}`);
    expect(await readFile(join(root, frozen.avatarUrl))).toEqual(png);
    expect(assets.table[frozen.avatarUrl]?.sha256).toBe(sha256(png));
    expect(JSON.stringify(source)).toBe(before);
    expect(frozen.sourceHash).toBe(source.sourceHash);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("the shared Influence presentation renderer resolves frozen portraits without changing the cue", () => {
  const fixture = createFormatKernelViewerScenario("safety_bounce_tie");
  const players = fixture.roster.map(player => ({ ...player, persona: "", avatarUrl: `${old}/pfp/${player.id}.png`, status: "alive" as const, shielded: false }));
  const frames: GameWatchReplayFrame[] = fixture.decisions.map(event => ({ schemaVersion: 3, gameId: "g", slug: "g", sequence: event.sequence, eventType: event.type, timestamp: Date.parse(event.timestamp), round: event.round, phase: event.phase ?? "INIT", players, viewerDecisionEvent: event, counts: { totalPlayers: players.length, alivePlayers: players.length, eliminatedPlayers: 0, unknownPlayers: 0 } }));
  const cues = buildExportCues({ kind: "influence", game: { id: "g", slug: "g", status: "completed", gameKernel: "format", players }, messages: [], frames, thoughts: {}, visual: { enabled: false, status: null, portraits: {}, scenes: [] } });
  const item = cues.find(cue => cue.picture.kind === "influence" && cue.picture.beat?.kind === "safety-chain")!;
  if (item.picture.kind !== "influence" || !item.picture.beat) throw new Error("Missing fixture");
  const before = JSON.stringify(item);
  const markup = renderToStaticMarkup(<VisualPresentationFrame beat={item.picture.beat} rooms={item.picture.rooms} roster={item.picture.roster} elapsedMs={1200} reducedMotion />);
  expect(markup).toContain(`${target}/pfp/`);
  expect(markup).not.toContain(old);
  expect(JSON.stringify(item)).toBe(before);
});

test("a Werewolf dissolve resolves both current and retained neighbor images", async () => {
  const events = await completedWerewolfResultsFixture("village", "storage-delivery-dissolve");
  const projected = projectWerewolfProductionWatch(events, "mystery");
  const cues = buildExportCues({ kind: "werewolf", windows: [{ ...projected, audience: "mystery", status: "completed", slug: "fixture", publicationCutoff: "now", media: {} }], thoughts: [] });
  const item = cues.find(cue => cue.picture.kind === "werewolf")!;
  if (item.picture.kind !== "werewolf") throw new Error("Missing fixture");
  const source = structuredClone(item.picture.cue.moment);
  source.chapterId = "introduction";
  source.mediaKey = null;
  for (const player of source.snapshot.players) player.fullBodyReferenceUrl = `${old}/characters/${player.id}.png`;
  const [first, second] = source.snapshot.players;
  if (!first || !second) throw new Error("Missing players");
  const make = (actorId: string, cursor: number) => werewolfMomentCues({ ...source, cursor, entry: { kind: "speech", day: 0, actorId, audience: "public", text: "Synthetic introduction.", cue: null } })[0]!;
  const previousCue = make(first.id, 1), cue = make(second.id, 2);
  const before = JSON.stringify({ previousCue, cue });
  const markup = renderToStaticMarkup(<WerewolfContentFrame cue={cue} previousCue={previousCue} scene={null} elapsed={100} reduced={false} />);
  expect(markup).toContain('data-solo-layer="outgoing"');
  expect(markup).toContain(`${target}/characters/${first.id}.png`);
  expect(markup).toContain(`${target}/characters/${second.id}.png`);
  expect(markup).not.toContain(old);
  expect(JSON.stringify({ previousCue, cue })).toBe(before);
});

test("the shared Werewolf result renderer resolves historical portraits without changing its source", async () => {
  const events = await completedWerewolfResultsFixture("village", "storage-delivery-fixture");
  const projected = projectWerewolfProductionWatch(events, "mystery");
  const cues = buildExportCues({ kind: "werewolf", windows: [{ ...projected, audience: "mystery", status: "completed", slug: "fixture", publicationCutoff: "now", media: {} }], thoughts: [] });
  const item = cues.find(cue => cue.picture.kind === "werewolf" && !cue.picture.cue.ballot && !cue.picture.cue.reprise && cue.picture.cue.moment.entry.kind === "vote" && Boolean(cue.picture.cue.moment.entry.result.eliminatedId))!;
  if (item.picture.kind !== "werewolf") throw new Error("Missing fixture");
  for (const player of item.picture.cue.moment.snapshot.players) player.fullBodyReferenceUrl = `${old}/characters/${player.id}.png`;
  const before = JSON.stringify(item);
  const markup = renderToStaticMarkup(<WerewolfContentFrame cue={item.picture.cue} scene={null} elapsed={6000} reduced />);
  expect(markup).toContain(`${target}/characters/`);
  expect(markup).not.toContain(old);
  expect(JSON.stringify(item)).toBe(before);
});

test("Studio prepareProductionAssets resolves legacy public URLs through runtime delivery without mutating source cues", async () => {
  const delivery = { version: 1 as const, publicBaseUrl: "https://assets.thehouse.game", legacyBases: ["https://influence-assets-prd.us-iad-10.linodeobjects.com", "https://us-iad-10.linodeobjects.com/influence-assets-prd"] };
  const cropKey = `pfp/crops/${"a".repeat(64)}.webp`;
  const legacyUrl = `https://influence-assets-prd.us-iad-10.linodeobjects.com/${cropKey}`;
  const expectedUrl = `https://assets.thehouse.game/${cropKey}`;
  const fixture = createFormatKernelViewerScenario("safety_bounce_tie");
  const players = fixture.roster.map((player, index) => ({ ...player, persona: "", avatarUrl: index === 0 ? legacyUrl : `https://us-iad-10.linodeobjects.com/influence-assets-prd/pfp/${player.id}.png`, status: "alive" as const, shielded: false }));
  const frames: GameWatchReplayFrame[] = fixture.decisions.map(event => ({ schemaVersion: 3, gameId: "g", slug: "g", sequence: event.sequence, eventType: event.type, timestamp: Date.parse(event.timestamp), round: event.round, phase: event.phase ?? "INIT", players, viewerDecisionEvent: event, counts: { totalPlayers: players.length, alivePlayers: players.length, eliminatedPlayers: 0, unknownPlayers: 0 } }));
  const cues = buildExportCues({ kind: "influence", game: { id: "g", slug: "g", status: "completed", gameKernel: "format", players }, messages: [], frames, thoughts: {}, visual: { enabled: false, status: null, portraits: {}, scenes: [] } });
  const targetCue = cues.find(cue => JSON.stringify(cue).includes(legacyUrl))!;
  expect(targetCue).toBeTruthy();
  const before = JSON.stringify(targetCue);
  const loadedUrls: string[] = [];
  const savedWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const savedDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const savedImage = Object.getOwnPropertyDescriptor(globalThis, "Image");
  const savedHTMLImageElement = Object.getOwnPropertyDescriptor(globalThis, "HTMLImageElement");
  const savedHTMLMediaElement = Object.getOwnPropertyDescriptor(globalThis, "HTMLMediaElement");
  const savedHTMLVideoElement = Object.getOwnPropertyDescriptor(globalThis, "HTMLVideoElement");
  class FakeMediaElement {
    preload = "";
    duration = 5;
    onloadedmetadata: (() => void) | null = null;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    #src = "";
    set src(value: string) {
      this.#src = value;
      loadedUrls.push(value);
      queueMicrotask(() => {
        if (value.includes("linodeobjects.com")) this.onerror?.();
        else this.onloadedmetadata?.();
      });
    }
    get src() { return this.#src; }
    removeAttribute() { this.#src = ""; }
    load() {}
  }
  class FakeVideoElement extends FakeMediaElement {
    videoWidth = 1280;
    videoHeight = 720;
  }
  class FakeImageElement {
    naturalWidth = 512;
    naturalHeight = 512;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    #src = "";
    set src(value: string) {
      this.#src = value;
      loadedUrls.push(value);
      queueMicrotask(() => {
        if (value.includes("linodeobjects.com")) this.onerror?.();
        else this.onload?.();
      });
    }
    get src() { return this.#src; }
    removeAttribute() { this.#src = ""; }
  }
  Object.defineProperty(globalThis, "window", { configurable: true, value: { location: { origin: "https://thehouse.game" } } });
  Object.defineProperty(globalThis, "document", { configurable: true, value: { createElement: (tag: string) => tag === "video" ? new FakeVideoElement() : new FakeMediaElement() } });
  Object.defineProperty(globalThis, "Image", { configurable: true, value: FakeImageElement });
  Object.defineProperty(globalThis, "HTMLImageElement", { configurable: true, value: FakeImageElement });
  Object.defineProperty(globalThis, "HTMLMediaElement", { configurable: true, value: FakeMediaElement });
  Object.defineProperty(globalThis, "HTMLVideoElement", { configurable: true, value: FakeVideoElement });
  try {
    // Explicit browser delivery maps prod legacy URLs to AWS CloudFront even if process env differs.
    const prepared = await prepareProductionAssets([targetCue], AbortSignal.timeout(5000), new Map(), undefined, delivery);
    expect(loadedUrls).toContain(expectedUrl);
    expect(loadedUrls.some(url => url.includes("linodeobjects.com"))).toBe(false);
    expect(prepared.assets[expectedUrl]).toMatchObject({ path: expectedUrl, width: 512, height: 512, mediaType: "image" });
    expect(JSON.stringify(prepared.cues)).toContain(expectedUrl);
    expect(JSON.stringify(prepared.cues)).not.toContain("linodeobjects.com");
    expect(JSON.stringify(targetCue)).toBe(before);
    // Explicit legacy mode (null) leaves legacy URLs untouched rather than falling back to process env.
    await expect(prepareProductionAssets([targetCue], AbortSignal.timeout(5000), new Map(), undefined, null)).rejects.toThrow(`Media could not load: ${legacyUrl}`);
  } finally {
    const restore = (key: string, descriptor: PropertyDescriptor | undefined) => {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    };
    restore("window", savedWindow);
    restore("document", savedDocument);
    restore("Image", savedImage);
    restore("HTMLImageElement", savedHTMLImageElement);
    restore("HTMLMediaElement", savedHTMLMediaElement);
    restore("HTMLVideoElement", savedHTMLVideoElement);
  }
});

test("VisualPresentationFrame focusActor fallback and HousePortrait resolve legacy public URLs", () => {
  const delivery = { version: 1 as const, publicBaseUrl: target, legacyBases: [old] };
  const cropSource = `${old}/pfp/body.png`;
  const portraitHtml = renderToStaticMarkup(
    <PublicMediaDeliveryProvider delivery={delivery}>
      <HousePortrait source={{ avatarUrl: null, fullBodyReferenceUrl: cropSource, portraitCrop: { sourceUrl: cropSource, x: 0.2, y: 0.1, width: 0.4, height: 0.4 } }} />
    </PublicMediaDeliveryProvider>,
  );
  expect(portraitHtml).toContain(`${target}/pfp/body.png`);
  expect(portraitHtml).not.toContain(old);
  expect(portraitHtml).toContain("width:250%");

  const sceneHtml = renderToStaticMarkup(
    <PublicMediaDeliveryProvider delivery={delivery}>
      <SampledStageProvider value={{ images: { [`${target}/scenes/lobby.png`]: { width: 1280, height: 720 } }, previousScene: null, previousSpeaker: null, firstInScene: false }}>
        <SceneThinkingProvider thought={{ text: "Thinking through the vote.", speaker: "Ada", elapsedMs: 600, focus: 1, opacity: 1, durationMs: 3000 }}>
          <VisualPresentationFrame
            beat={{ kind: "scene", sceneId: "scene-1", roomId: "lobby", speech: null }}
            rooms={[{ id: "scene-1", roomId: "lobby", version: 1, imageUrl: `${old}/scenes/lobby.png`, annotatedImageUrl: "", participantIds: ["p1"], anchors: [] }]}
            focusActor={{ id: "p1", name: "Ada", persona: "", avatarUrl: `${old}/pfp/ada.png` }}
            elapsedMs={600}
            reducedMotion
          />
        </SceneThinkingProvider>
      </SampledStageProvider>
    </PublicMediaDeliveryProvider>,
  );
  expect(sceneHtml).toContain(`${target}/pfp/ada.png`);
  expect(sceneHtml).not.toContain(old);
});
