import { afterEach, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { S3Client } from "@aws-sdk/client-s3";
import { schema, type DrizzleDB } from "../db/index.js";
import { setupTestDB } from "./test-utils.js";
import { seedProductionStudioFixture } from "./production-studio-fixtures.js";
import { previewAudioTrack, queueAudioBackfill, runAudioTrack } from "../services/audio-tracks.js";
import { readHouseGame, readHouseGameThinking } from "../services/house-game-inspection.js";
import { readHouseGameAudio, type HouseAudioClipLink, type HouseAudioClipSummary } from "../services/house-game-audio.js";
import { houseContent, validateHouseInput } from "../game-mcp/house-contracts.js";
import { thinkingFollowUp } from "../game-mcp/house-follow-ups.js";
import { createMcpRoutes } from "../routes/mcp.js";
import {
  MCP_OAUTH_AUDIENCE,
  MCP_OAUTH_CLIENT_ID,
  MCP_OAUTH_PURPOSE,
  hashOpaqueSecret,
} from "../services/mcp-oauth.js";
import { CURRENT_PRIVACY_VERSION, CURRENT_TERMS_VERSION } from "../services/legal-acceptance.js";
import {
  S3PayloadObjectStore,
  setPayloadObjectStoreForTests,
  storeBinary,
} from "../services/payload-storage.js";
import { testPayloadStore } from "./payload-test-store.js";

let db: DrizzleDB;
let fixture: Awaited<ReturnType<typeof seedProductionStudioFixture>>;

const priorEnv = {
  JWT_SECRET: process.env.JWT_SECRET,
  MCP_OAUTH_RESOURCE_URI: process.env.MCP_OAUTH_RESOURCE_URI,
  LINODE_PRIVATE_CONTENT_BUCKET: process.env.LINODE_PRIVATE_CONTENT_BUCKET,
  LINODE_OBJ_BUCKET: process.env.LINODE_OBJ_BUCKET,
  HOUSE_PUBLIC_BUCKET: process.env.HOUSE_PUBLIC_BUCKET,
};

beforeEach(async () => {
  db = await setupTestDB();
  process.env.JWT_SECRET = "house-audio-mcp-test-only";
  process.env.MCP_OAUTH_RESOURCE_URI = "http://127.0.0.1:3000/mcp";
  fixture = await seedProductionStudioFixture(db);
});

afterEach(() => {
  setPayloadObjectStoreForTests(testPayloadStore);
  for (const [key, value] of Object.entries(priorEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function generateDeterministicAudio(gameId: string) {
  const preview = await previewAudioTrack(db, gameId);
  const trackId = await queueAudioBackfill(db, gameId, fixture.producer.userId, preview.previewHash);
  await runAudioTrack(
    db,
    async (recipe) => ({
      bytes: new TextEncoder().encode(`mp3:${recipe.context}:${recipe.momentId}:${recipe.text}`),
      durationMs: recipe.context.endsWith("thinking") ? 2200 : 3400,
      evidence: { fixture: true },
    }),
    undefined,
    trackId,
  );
  return trackId;
}

test("Werewolf Omniscient exposes compact audio metadata on read_game/read_game_thinking and fresh presigned thinking + speech links via read_game_audio", async () => {
  // Before audio exists, capabilities.audio is false and read_game_audio reports not_generated.
  const beforeGame = await readHouseGame(db, {
    gameIdOrSlug: fixture.werewolf.id,
    audience: "omniscient",
    view: "replay",
    limit: 20,
  });
  expect(beforeGame.gameKind).toBe("werewolf");
  expect(beforeGame.capabilities.audio).toBe(false);
  if (beforeGame.gameKind === "werewolf") {
    expect(beforeGame.entries.every((entry) => entry.audio === undefined)).toBe(true);
  }
  houseContent("read_game", beforeGame);

  const notGenerated = await readHouseGameAudio(db, {
    gameIdOrSlug: fixture.werewolf.id,
    audience: "omniscient",
    cursor: 1,
  });
  expect(notGenerated).toMatchObject({
    availability: "not_generated",
    trackId: null,
    clips: [],
    thinking: true,
    audience: "omniscient",
    gameKind: "werewolf",
  });
  houseContent("read_game_audio", notGenerated);

  const trackId = await generateDeterministicAudio(fixture.werewolf.id);

  // Drain all Omniscient replay pages to find a moment that has both thinking + speech.
  let cursor: string | undefined;
  let momentWithBoth: { cursor: number; audio: HouseAudioClipSummary[] } | undefined;
  let sawFollowUp = false;
  for (let i = 0; i < 30; i++) {
    const page = await readHouseGame(db, {
      gameIdOrSlug: fixture.werewolf.id,
      audience: "omniscient",
      view: "replay",
      cursor,
      limit: 10,
    });
    const packed = houseContent("read_game", page);
    if (packed.structuredContent.followUps.some((item) => item.tool === "read_game_audio")) {
      sawFollowUp = true;
    }
    expect(page.gameKind).toBe("werewolf");
    if (page.gameKind !== "werewolf") break;
    for (const entry of page.entries) {
      if (entry.audio) {
        // Never include presigned URLs inline on paginated read_game entries.
        expect(JSON.stringify(entry.audio)).not.toContain("https://");
        const hasThinking = entry.audio.some((clip) => clip.part === "thinking");
        const hasSpeech = entry.audio.some((clip) => clip.part === "speech");
        if (hasThinking && hasSpeech && !momentWithBoth) {
          momentWithBoth = { cursor: entry.cursor, audio: entry.audio };
        }
      }
    }
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }
  expect(sawFollowUp).toBe(true);
  expect(momentWithBoth).toBeDefined();

  // Lookup by Werewolf cursor returns BOTH thinking and speech with presigned URLs (thinking first).
  const byCursor = await readHouseGameAudio(db, {
    gameIdOrSlug: fixture.werewolf.id,
    audience: "omniscient",
    cursor: momentWithBoth!.cursor,
  });
  houseContent("read_game_audio", byCursor);
  expect(byCursor.availability).toBe("available");
  expect(byCursor.trackId).toBe(trackId);
  expect(byCursor.thinking).toBe(true);
  expect(byCursor.clips.map((clip) => clip.part)).toEqual(
    momentWithBoth!.audio.map((clip) => clip.part),
  );
  expect(byCursor.clips.some((clip) => clip.part === "thinking")).toBe(true);
  expect(byCursor.clips.some((clip) => clip.part === "speech")).toBe(true);
  for (const clip of byCursor.clips) {
    expect(clip.url).toContain("https://test-payload.invalid/payloads/v1/binary/");
    expect(clip.url).toContain("contentType=audio%2Fmpeg");
    expect(clip.url).toContain("expiresIn=900");
    expect(clip.contentType).toBe("audio/mpeg");
    expect(clip.byteLength).toBeGreaterThan(0);
    expect(Date.parse(clip.expiresAt)).toBeGreaterThan(Date.now());
  }

  // Explicitly setting thinking: false filters out thinking clips.
  const speechOnly = await readHouseGameAudio(db, {
    gameIdOrSlug: fixture.werewolf.id,
    audience: "omniscient",
    cursor: momentWithBoth!.cursor,
    thinking: false,
  });
  houseContent("read_game_audio", speechOnly);
  expect(speechOnly.thinking).toBe(false);
  expect(speechOnly.clips.length).toBeGreaterThan(0);
  expect(speechOnly.clips.every((clip) => clip.part === "speech")).toBe(true);

  // Lookup by exact versionIds from compact metadata returns the same clips.
  const versionIds = momentWithBoth!.audio.map((clip) => clip.versionId);
  const byVersionIds = await readHouseGameAudio(db, {
    gameIdOrSlug: fixture.werewolf.id,
    audience: "omniscient",
    versionIds,
  });
  houseContent("read_game_audio", byVersionIds);
  expect(byVersionIds.clips.map((clip) => clip.versionId)).toEqual(versionIds);

  // read_game_thinking attaches compact thinking audio metadata and emits read_game_audio follow-up.
  const thinkingPage = await readHouseGameThinking(db, {
    gameIdOrSlug: fixture.werewolf.id,
    audience: "omniscient",
    position: [momentWithBoth!.cursor],
    limit: 20,
  });
  const thinkingFollowUps = thinkingFollowUp(thinkingPage, {
    gameIdOrSlug: fixture.werewolf.id,
    audience: "omniscient",
    position: [momentWithBoth!.cursor],
    limit: 20,
  });
  houseContent("read_game_thinking", thinkingPage, thinkingFollowUps);
  expect(thinkingPage.gameKind).toBe("werewolf");
  if (thinkingPage.gameKind === "werewolf") {
    const atCursor = thinkingPage.entries.filter((entry) => entry.cursor === momentWithBoth!.cursor);
    expect(atCursor.length).toBeGreaterThan(0);
    expect(atCursor.some((entry) => entry.audio?.every((clip) => clip.part === "thinking"))).toBe(true);
  }
  const audioFollowUp = thinkingFollowUps.find((item) => item.tool === "read_game_audio");
  expect(audioFollowUp).toBeDefined();
  const followed = await readHouseGameAudio(db, audioFollowUp!.arguments as Parameters<typeof readHouseGameAudio>[1]);
  houseContent("read_game_audio", followed);
  expect(followed.availability).toBe("available");
  expect(followed.clips.some((clip) => clip.part === "thinking")).toBe(true);
}, 30000);

test("Werewolf Mystery never exposes thinking or night-action audio through metadata, coordinates, or versionIds", async () => {
  await generateDeterministicAudio(fixture.werewolf.id);

  // Collect an Omniscient thinking versionId so we can verify Mystery rejects/omits it.
  const omniPage = await readHouseGame(db, {
    gameIdOrSlug: fixture.werewolf.id,
    audience: "omniscient",
    view: "current",
    limit: 20,
  });
  expect(omniPage.gameKind).toBe("werewolf");
  let omniscientThinkingVersionId: string | undefined;
  let cursor: string | undefined;
  for (let i = 0; i < 30 && !omniscientThinkingVersionId; i++) {
    const page = await readHouseGame(db, {
      gameIdOrSlug: fixture.werewolf.id,
      audience: "omniscient",
      view: "replay",
      cursor,
      limit: 20,
    });
    if (page.gameKind === "werewolf") {
      for (const entry of page.entries) {
        const thought = entry.audio?.find((clip) => clip.part === "thinking");
        if (thought) {
          omniscientThinkingVersionId = thought.versionId;
          break;
        }
      }
    }
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }
  expect(omniscientThinkingVersionId).toBeDefined();

  // Mystery read_game only includes speech clips.
  let mysteryCursor: string | undefined;
  let mysterySpeechCursor: number | undefined;
  for (let i = 0; i < 30; i++) {
    const page = await readHouseGame(db, {
      gameIdOrSlug: fixture.werewolf.id,
      audience: "mystery",
      view: "replay",
      cursor: mysteryCursor,
      limit: 20,
    });
    houseContent("read_game", page);
    if (page.gameKind === "werewolf") {
      for (const entry of page.entries) {
        if (entry.audio) {
          expect(entry.audio.every((clip) => clip.part === "speech")).toBe(true);
          expect(entry.audio.every((clip) => clip.action === undefined)).toBe(true);
          if (mysterySpeechCursor === undefined) mysterySpeechCursor = entry.cursor;
        }
      }
    }
    if (!page.nextCursor) break;
    mysteryCursor = page.nextCursor;
  }
  expect(mysterySpeechCursor).toBeDefined();

  // Default Mystery read_game_audio defaults thinking to false and returns only speech.
  const mysteryAudio = await readHouseGameAudio(db, {
    gameIdOrSlug: fixture.werewolf.id,
    audience: "mystery",
    cursor: mysterySpeechCursor!,
  });
  houseContent("read_game_audio", mysteryAudio);
  expect(mysteryAudio.availability).toBe("available");
  expect(mysteryAudio.thinking).toBe(false);
  expect(mysteryAudio.clips.every((clip) => clip.part === "speech")).toBe(true);

  // Requesting thinking: true or night action in Mystery is rejected.
  await expect(
    readHouseGameAudio(db, {
      gameIdOrSlug: fixture.werewolf.id,
      audience: "mystery",
      cursor: mysterySpeechCursor!,
      thinking: true,
    }),
  ).rejects.toMatchObject({ code: "invalid_input" });

  await expect(
    readHouseGameAudio(db, {
      gameIdOrSlug: fixture.werewolf.id,
      audience: "mystery",
      cursor: mysterySpeechCursor!,
      action: "protect",
    }),
  ).rejects.toMatchObject({ code: "invalid_input" });

  // Passing an Omniscient thinking versionId under Mystery never leaks it.
  const mysteryByThinkingId = await readHouseGameAudio(db, {
    gameIdOrSlug: fixture.werewolf.id,
    audience: "mystery",
    versionIds: [omniscientThinkingVersionId!],
  });
  houseContent("read_game_audio", mysteryByThinkingId);
  expect(mysteryByThinkingId.availability).toBe("no_matching_clips");
  expect(mysteryByThinkingId.clips).toEqual([]);
}, 30000);

test("Influence exposes compact thinking + speech clip metadata and resolves links by transcriptId, entrySequence, eventSequence, and versionIds", async () => {
  const trackId = await generateDeterministicAudio(fixture.influence.id);

  // Drain Influence replay pages to find the seeded dialogue turn with thinking + speech.
  let cursor: string | undefined;
  let dialogueWithBoth:
    | { rowId: number; entrySequence: number | null; speakerId: string | null; audio: HouseAudioClipSummary[] }
    | undefined;
  let factWithAudio: { sequence: number; audio: HouseAudioClipSummary[] } | undefined;
  let maxPosition: [number, number] = [0, 0];

  for (let i = 0; i < 40; i++) {
    const page = await readHouseGame(db, {
      gameIdOrSlug: fixture.influence.id,
      view: "replay",
      cursor,
      limit: 20,
    });
    houseContent("read_game", page);
    expect(page.gameKind).toBe("influence");
    if (page.gameKind !== "influence") break;
    maxPosition = [page.position.eventSequence, page.position.transcriptSequence ?? 0];
    for (const item of page.dialogue) {
      if (item.audio) {
        expect(JSON.stringify(item.audio)).not.toContain("https://");
        const hasThinking = item.audio.some((clip) => clip.part === "thinking");
        const hasSpeech = item.audio.some((clip) => clip.part === "speech");
        if (hasThinking && hasSpeech && !dialogueWithBoth) {
          dialogueWithBoth = {
            rowId: item.rowId,
            entrySequence: item.entrySequence,
            speakerId: item.audio[0]?.speakerId ?? item.speaker?.playerId ?? null,
            audio: item.audio,
          };
        }
      }
    }
    for (const fact of page.facts) {
      if (fact.audio && !factWithAudio) {
        factWithAudio = { sequence: fact.sequence, audio: fact.audio };
      }
    }
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }

  expect(dialogueWithBoth).toBeDefined();
  expect(dialogueWithBoth!.entrySequence).not.toBeNull();

  // Lookup by transcriptId returns BOTH thinking and speech.
  const byTranscript = await readHouseGameAudio(db, {
    gameIdOrSlug: fixture.influence.id,
    transcriptId: String(dialogueWithBoth!.rowId),
  });
  houseContent("read_game_audio", byTranscript);
  expect(byTranscript.availability).toBe("available");
  expect(byTranscript.trackId).toBe(trackId);
  expect(byTranscript.audience).toBe("public");
  expect(byTranscript.thinking).toBe(true);
  expect(byTranscript.clips.map((clip) => clip.part)).toEqual(["thinking", "speech"]);
  expect(byTranscript.clips.every((clip) => clip.url.startsWith("https://test-payload.invalid/"))).toBe(true);

  // Lookup by entrySequence returns the exact same thinking + speech pair.
  const byEntrySequence = await readHouseGameAudio(db, {
    gameIdOrSlug: fixture.influence.id,
    entrySequence: dialogueWithBoth!.entrySequence!,
  });
  houseContent("read_game_audio", byEntrySequence);
  expect(byEntrySequence.clips.map((clip) => clip.versionId)).toEqual(
    byTranscript.clips.map((clip) => clip.versionId),
  );

  // Lookup by exact versionIds also matches.
  const byVersionIds = await readHouseGameAudio(db, {
    gameIdOrSlug: fixture.influence.id,
    versionIds: dialogueWithBoth!.audio.map((clip) => clip.versionId),
  });
  houseContent("read_game_audio", byVersionIds);
  expect(byVersionIds.clips.map((clip) => clip.versionId)).toEqual(
    byTranscript.clips.map((clip) => clip.versionId),
  );

  // Lookup by eventSequence works for event-anchored moments (if present) or transcript-linked events.
  if (factWithAudio) {
    const byEvent = await readHouseGameAudio(db, {
      gameIdOrSlug: fixture.influence.id,
      eventSequence: factWithAudio.sequence,
    });
    houseContent("read_game_audio", byEvent);
    expect(byEvent.availability).toBe("available");
    expect(byEvent.clips.length).toBeGreaterThan(0);
  }

  // Influence read_game_thinking attaches thinking audio metadata and read_game_audio follow-up.
  expect(dialogueWithBoth!.speakerId).toBeTruthy();
  const thinkingPage = await readHouseGameThinking(db, {
    gameIdOrSlug: fixture.influence.id,
    audience: "public",
    actorId: dialogueWithBoth!.speakerId!,
    position: maxPosition,
  });
  const followUps = thinkingFollowUp(thinkingPage, {
    gameIdOrSlug: fixture.influence.id,
    audience: "public",
    actorId: dialogueWithBoth!.speakerId!,
    position: maxPosition,
  });
  houseContent("read_game_thinking", thinkingPage, followUps);
  expect(thinkingPage.gameKind).toBe("influence");
  if (thinkingPage.gameKind === "influence") {
    const withAudio = thinkingPage.entries.filter((card) => card.audio && card.audio.length > 0);
    expect(withAudio.length).toBeGreaterThan(0);
    expect(withAudio.every((card) => card.audio!.every((clip) => clip.part === "thinking"))).toBe(true);
  }
  const audioFollowUp = followUps.find((item) => item.tool === "read_game_audio");
  expect(audioFollowUp).toBeDefined();
}, 30000);

test("enforces spectator visibility, live audio frontier, cross-game isolation, input validation, and fail-closed storage errors", async () => {
  const wolfTrackId = await generateDeterministicAudio(fixture.werewolf.id);
  await generateDeterministicAudio(fixture.influence.id);

  // Unlisted games remain readable by spectators; hidden games are inaccessible.
  await db
    .update(schema.games)
    .set({ config: '{"visibility":"unlisted"}' })
    .where(eq(schema.games.id, fixture.werewolf.id));
  const unlisted = await readHouseGameAudio(db, {
    gameIdOrSlug: fixture.werewolf.id,
    audience: "omniscient",
    cursor: 1,
  });
  expect(["available", "no_matching_clips"]).toContain(unlisted.availability);

  // Grab a valid Werewolf versionId to test cross-game isolation and live frontier.
  const omniPage = await readHouseGame(db, {
    gameIdOrSlug: fixture.werewolf.id,
    audience: "omniscient",
    view: "current",
    limit: 20,
  });
  const wolfClip =
    omniPage.gameKind === "werewolf"
      ? omniPage.entries.flatMap((entry) => entry.audio ?? [])[0]
      : undefined;
  expect(wolfClip).toBeDefined();

  // Foreign versionId on another game returns no_matching_clips (never leaks another game's audio).
  const foreignLookup = await readHouseGameAudio(db, {
    gameIdOrSlug: fixture.influence.id,
    versionIds: [wolfClip!.versionId],
  });
  expect(foreignLookup.availability).toBe("no_matching_clips");
  expect(foreignLookup.clips).toEqual([]);

  // Live audio frontier: clips beyond readyEventSequence are excluded.
  await db
    .update(schema.gameAudioTracks)
    .set({ mode: "live", status: "running", readyEventSequence: 0 })
    .where(eq(schema.gameAudioTracks.id, wolfTrackId));
  const beforeFrontier = await readHouseGameAudio(db, {
    gameIdOrSlug: fixture.werewolf.id,
    audience: "omniscient",
    versionIds: [wolfClip!.versionId],
  });
  expect(beforeFrontier.availability).toBe("not_generated");
  expect(beforeFrontier.clips).toEqual([]);
  await db
    .update(schema.gameAudioTracks)
    .set({ mode: "backfill", status: "ready", readyEventSequence: 999999 })
    .where(eq(schema.gameAudioTracks.id, wolfTrackId));

  // Hidden games fail closed with not_accessible.
  await db
    .update(schema.games)
    .set({ hiddenAt: "2026-12-18T00:00:00.000Z" })
    .where(eq(schema.games.id, fixture.werewolf.id));
  await expect(
    readHouseGameAudio(db, {
      gameIdOrSlug: fixture.werewolf.id,
      audience: "omniscient",
      cursor: 1,
    }),
  ).rejects.toMatchObject({ code: "not_accessible" });
  await db
    .update(schema.games)
    .set({ hiddenAt: null })
    .where(eq(schema.games.id, fixture.werewolf.id));

  // Input validation rejects missing selector, mixed selectors, and wrong game-kind coordinates.
  await expect(
    readHouseGameAudio(db, { gameIdOrSlug: fixture.werewolf.id }),
  ).rejects.toMatchObject({ code: "invalid_input" });
  await expect(
    readHouseGameAudio(db, {
      gameIdOrSlug: fixture.werewolf.id,
      cursor: 1,
      versionIds: [wolfClip!.versionId],
    }),
  ).rejects.toMatchObject({ code: "invalid_input" });
  await expect(
    readHouseGameAudio(db, {
      gameIdOrSlug: fixture.werewolf.id,
      transcriptId: "1",
    }),
  ).rejects.toMatchObject({ code: "invalid_input" });
  await expect(
    readHouseGameAudio(db, {
      gameIdOrSlug: fixture.influence.id,
      cursor: 1,
    }),
  ).rejects.toMatchObject({ code: "invalid_input" });

  // Signing failures fail closed with unavailable without leaking storage details.
  setPayloadObjectStoreForTests({
    putIfAbsent: (key, bytes, contentType) => testPayloadStore.putIfAbsent(key, bytes, contentType),
    get: (key) => testPayloadStore.get(key),
    async binaryDownloadUrl() {
      throw new Error("SECRET_INTERNAL_BUCKET_NAME");
    },
  });
  try {
    await readHouseGameAudio(db, {
      gameIdOrSlug: fixture.werewolf.id,
      audience: "omniscient",
      versionIds: [wolfClip!.versionId],
    });
    throw new Error("Expected unavailable error");
  } catch (error) {
    expect(error).toMatchObject({ code: "unavailable" });
    expect((error as Error).message).not.toContain("SECRET_INTERNAL_BUCKET_NAME");
  }
}, 30000);

test("HTTP MCP advertises and serves read_game_audio under games:read with Cache-Control: private, no-store", async () => {
  await generateDeterministicAudio(fixture.werewolf.id);

  const userId = "mcp-audio-reader";
  const wallet = "0xmcpaudioreader";
  await db.insert(schema.users).values({
    id: userId,
    displayName: "Audio Reader",
    handle: "mcp-audio-reader",
    walletAddress: wallet,
  });
  await db.insert(schema.legalAcceptances).values({
    userId,
    termsVersion: CURRENT_TERMS_VERSION,
    privacyVersion: CURRENT_PRIVACY_VERSION,
    deploymentSha: "0123456789abcdef0123456789abcdef01234567",
    source: "existing_account",
  });

  async function issueToken(scope: string) {
    const raw = randomUUID();
    await db.insert(schema.mcpOauthAccessTokens).values({
      id: randomUUID(),
      tokenHash: hashOpaqueSecret(raw),
      userId,
      walletAddress: wallet,
      clientId: MCP_OAUTH_CLIENT_ID,
      resourceUri: "http://127.0.0.1:3000/mcp",
      scope,
      audience: MCP_OAUTH_AUDIENCE,
      purpose: MCP_OAUTH_PURPOSE,
      expiresAt: "2099-01-01T00:00:00.000Z",
    });
    return raw;
  }

  const gamesToken = await issueToken("games:read");
  const agentsOnlyToken = await issueToken("agents:read");
  const app = createMcpRoutes(db, {
    auditLogger: () => undefined,
    ownerLearningConnectionRecorder: async () => undefined,
  });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.fetch });

  const rpc = async (token: string, method: string, params?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${server.port}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return {
      status: response.status,
      headers: response.headers,
      body: (await response.json()) as {
        error?: unknown;
        result?: {
          isError?: boolean;
          tools?: Array<{ name: string }>;
          structuredContent?: Record<string, unknown>;
        };
      },
    };
  };

  try {
    const listed = await rpc(gamesToken, "tools/list");
    expect(listed.status).toBe(200);
    expect(listed.body.result?.tools?.some((tool) => tool.name === "read_game_audio")).toBe(true);

    // agents:read alone cannot invoke read_game_audio.
    const denied = await rpc(agentsOnlyToken, "tools/call", {
      name: "read_game_audio",
      arguments: { gameIdOrSlug: fixture.werewolf.id, audience: "omniscient", cursor: 1 },
    });
    expect(Boolean(denied.body.error) || denied.body.result?.isError === true).toBe(true);

    // Read a game page, grab the typed read_game_audio follow-up, and invoke it over HTTP MCP.
    const gameRead = await rpc(gamesToken, "tools/call", {
      name: "read_game",
      arguments: { gameIdOrSlug: fixture.werewolf.id, audience: "omniscient", view: "current", limit: 20 },
    });
    expect(gameRead.status).toBe(200);
    const followUps = (gameRead.body.result?.structuredContent?.followUps ?? []) as Array<{
      tool: string;
      arguments: Record<string, unknown>;
    }>;
    const audioFollowUp = followUps.find((item) => item.tool === "read_game_audio");
    expect(audioFollowUp).toBeDefined();
    validateHouseInput("read_game_audio", audioFollowUp!.arguments);

    const audioCall = await rpc(gamesToken, "tools/call", {
      name: "read_game_audio",
      arguments: audioFollowUp!.arguments,
    });
    expect(audioCall.status).toBe(200);
    expect(audioCall.headers.get("cache-control")).toBe("private, no-store");
    expect(audioCall.headers.get("pragma")).toBe("no-cache");
    const structured = audioCall.body.result?.structuredContent as {
      availability: string;
      clips: HouseAudioClipLink[];
    };
    expect(structured.availability).toBe("available");
    expect(structured.clips.length).toBeGreaterThan(0);
    expect(structured.clips[0]!.url).toContain("https://test-payload.invalid/payloads/v1/binary/");
  } finally {
    server.stop(true);
  }
}, 30000);

test("S3PayloadObjectStore.binaryDownloadUrl signs a GetObject URL with ResponseContentType and private no-store cache control", async () => {
  process.env.LINODE_PRIVATE_CONTENT_BUCKET = "house-private-test-bucket";
  process.env.LINODE_OBJ_BUCKET = "house-public-test-bucket";
  delete process.env.HOUSE_PUBLIC_BUCKET;

  const ref = await storeBinary(new TextEncoder().encode("synthetic-mp3"));
  const s3 = new S3Client({
    region: "us-west-1",
    credentials: { accessKeyId: "test-access-key", secretAccessKey: "test-secret-key" },
  });
  const s3Store = new S3PayloadObjectStore(s3);
  const signed = await s3Store.binaryDownloadUrl(ref, {
    contentType: "audio/mpeg",
    expiresIn: 900,
  });
  const url = new URL(signed);
  expect(url.pathname).toContain(ref.key);
  expect(url.searchParams.get("response-content-type")).toBe("audio/mpeg");
  expect(url.searchParams.get("response-cache-control")).toBe("private, no-store");
  expect(url.searchParams.get("X-Amz-Expires")).toBe("900");
  expect(url.searchParams.get("X-Amz-Signature")).toBeTruthy();
});
