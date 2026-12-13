import { describe, expect, it } from "bun:test";
import type OpenAI from "openai";
import {
  ContextBuilder,
  DEFAULT_CONFIG,
  GameState,
  LLMHouseInterviewer,
  Phase,
  TemplateHouseInterviewer,
  TranscriptLogger,
  createUUID,
  diaryHighlightBudget,
  diaryHighlightsArtifact,
  extractSeatMemoryRecord,
  type IAgent,
} from "../index";
import type { PhaseRunnerContext } from "../phases/phase-runner-context";
import { DiaryRoom } from "../diary-room";
import { buildInfluenceProductionSources } from "../production-moments/influence-source";
import { assembleProductionCatalog } from "../production-moments/index";
import { MockAgent } from "./mock-agent";

function setupDiaryHarness(playerCount = 6) {
  const players = Array.from({ length: playerCount }, (_, idx) => ({
    id: createUUID(),
    name: `Player${idx + 1}`,
    persona: "strategic",
  }));
  const gameState = new GameState(players, { gameId: createUUID() });
  const logger = new TranscriptLogger(gameState);
  const agents = new Map<string, IAgent>(
    players.map((p) => [p.id, new MockAgent(p.id, p.name)]),
  );
  const contextBuilder = new ContextBuilder(gameState, logger, new Map(), players.length);
  const config = {
    ...DEFAULT_CONFIG,
    diaryRoomAfterPhases: [Phase.FORMAT_RESOLVE],
    maxDiaryFollowUps: 0,
  };
  return { players, gameState, logger, agents, contextBuilder, config };
}

describe("Diary Room producer highlight curation", () => {
  it("scales maximum highlights with remaining cast size", () => {
    expect(diaryHighlightBudget(0)).toBe(0);
    expect(diaryHighlightBudget(1)).toBe(0);
    expect(diaryHighlightBudget(2)).toBe(1);
    expect(diaryHighlightBudget(5)).toBe(1);
    expect(diaryHighlightBudget(6)).toBe(2);
    expect(diaryHighlightBudget(12)).toBe(2);
  });

  it("enforces exact strict JSON schema and rejects malformed or unauthorized selections", () => {
    const artifact = diaryHighlightsArtifact(["p1:1", "p2:1", "p3:1"], 2);

    // 0 selections is explicitly valid (discerning House)
    expect(artifact.decodeProviderPayload({ selected: [] })).toEqual({
      status: "valid",
      value: { selected: [] },
    });

    // 1 or 2 valid selections
    expect(
      artifact.decodeProviderPayload({
        selected: [
          { exchangeId: "p2:1", reason: "Reveals a hidden blindside." },
          { exchangeId: "p1:1", reason: "Direct contradiction with public promise." },
        ],
      }),
    ).toEqual({
      status: "valid",
      value: {
        selected: [
          { exchangeId: "p2:1", reason: "Reveals a hidden blindside." },
          { exchangeId: "p1:1", reason: "Direct contradiction with public promise." },
        ],
      },
    });

    // Rejects invalid shapes, extra fields, duplicates, unknown IDs, and over-budget picks
    expect(artifact.decodeProviderPayload({})).toMatchObject({ status: "invalid" });
    expect(artifact.decodeProviderPayload({ selected: [], extra: true })).toMatchObject({ status: "invalid" });
    expect(
      artifact.decodeProviderPayload({
        selected: [{ exchangeId: "unknown:1", reason: "Nope" }],
      }),
    ).toMatchObject({ status: "invalid" });
    expect(
      artifact.decodeProviderPayload({
        selected: [
          { exchangeId: "p1:1", reason: "First" },
          { exchangeId: "p1:1", reason: "Duplicate" },
        ],
      }),
    ).toMatchObject({ status: "invalid" });
    expect(
      artifact.decodeProviderPayload({
        selected: [
          { exchangeId: "p1:1", reason: "1" },
          { exchangeId: "p2:1", reason: "2" },
          { exchangeId: "p3:1", reason: "3 exceeds cap 2" },
        ],
      }),
    ).toMatchObject({ status: "invalid" });
    expect(
      artifact.decodeProviderPayload({
        selected: [{ exchangeId: "p1:1", reason: "   " }],
      }),
    ).toMatchObject({ status: "invalid" });
  });

  it("curates 0..2 diary highlights, keeps them out of contestant context and seat memory, and exposes only curated beats to production sources", async () => {
    const { players, gameState, logger, agents, contextBuilder, config } = setupDiaryHarness(6);
    const house = new TemplateHouseInterviewer();
    let seenCandidateCount = 0;
    let seenMaxSelections = 0;
    house.selectDiaryHighlights = async (ctx) => {
      seenCandidateCount = ctx.candidates.length;
      seenMaxSelections = ctx.maxSelections;
      // Pick the 2nd and 4th players' exchanges
      return {
        selected: [
          { exchangeId: `${players[1]!.id}:1`, reason: "Secretly plotting against Player1." },
          { exchangeId: `${players[3]!.id}:1`, reason: "Paranoid reaction after the vote." },
        ],
      };
    };

    const diaryRoom = new DiaryRoom(gameState, logger, contextBuilder, agents, config, house);
    await diaryRoom.runDiaryRoom(Phase.FORMAT_RESOLVE);

    const prc = {
      gameState,
      agents,
      config,
      logger,
      contextBuilder,
      diaryRoom,
      houseInterviewer: house,
      mingleInbox: [],
      formatKernelState: { offeredFormats: null, selectedFormat: null, pressure: null, lastSelectedFormat: null },
      eliminationOrder: [],
      eliminationOrderPlayerIds: [],
      random: () => 0.5,
    } as unknown as PhaseRunnerContext;

    const selected = await diaryRoom.curateAndEmitHighlights(prc, Phase.FORMAT_RESOLVE);
    expect(seenCandidateCount).toBe(6);
    expect(seenMaxSelections).toBe(2);
    expect(selected).toEqual([`${players[1]!.id}:1`, `${players[3]!.id}:1`]);

    // Raw diary rows remain for all 6 players (6 Q + 6 A = 12)
    const rawDiaryRows = logger.transcript.filter((e) => e.scope === "diary");
    expect(rawDiaryRows).toHaveLength(12);

    // Only 2 curated highlights (2 Q + 2 A = 4 rows) entered the viewer dialogue stream
    const highlightRows = logger.transcript.filter((e) => Boolean(e.dialogueContext?.diaryHighlight));
    expect(highlightRows).toHaveLength(4);
    expect(highlightRows.map((r) => r.dialogueContext!.diaryHighlight!.role)).toEqual([
      "question",
      "answer",
      "question",
      "answer",
    ]);
    expect(highlightRows[0]!.speakerPlayerId).toBeNull();
    expect(highlightRows[1]!.speakerPlayerId).toBe(players[1]!.id);

    // Contestant context MUST NEVER include another player's diary highlight rows anywhere
    const player0Ctx = contextBuilder.buildPhaseContext(players[0]!.id, Phase.LOBBY);
    const serializedCtx = JSON.stringify(player0Ctx);
    expect(serializedCtx).not.toContain(highlightRows[1]!.text);
    expect(serializedCtx).not.toContain(highlightRows[3]!.text);

    // Seat memory index MUST exclude diary highlight rows
    for (const row of highlightRows) {
      expect(extractSeatMemoryRecord(row, players.map((p) => ({ id: p.id, name: p.name })))).toBeNull();
    }

    // Production catalog exposes ONLY the 2 curated Q&As (4 moments + thinking for answers), never raw diary rows
    const transcripts = logger.transcript.map((row, index) => ({
      id: index + 1,
      timestamp: row.timestamp,
      round: row.round,
      phase: row.phase,
      scope: row.scope,
      entrySequence: row.entrySequence,
      firstDurableEventSequence: 1,
      dialogueKind: row.dialogueKind,
      speakerPlayerId: row.speakerPlayerId,
      fromPlayerId: row.from === "House" || row.from === "SYSTEM" ? null : row.from,
      thinking: row.thinking,
      diaryHighlight: row.dialogueContext?.diaryHighlight,
    }));
    const sources = buildInfluenceProductionSources({
      gameId: gameState.gameId,
      gameKernel: "format",
      transcripts,
      frames: [
        {
          sequence: 1,
          timestamp: Date.now(),
          round: 1,
          phase: "FORMAT_RESOLVE",
          players: players.map((p) => ({ id: p.id, name: p.name, status: "alive" })),
        },
      ],
    });
    const catalog = assembleProductionCatalog({
      gameId: gameState.gameId,
      gameKind: "influence",
      audience: "public",
      sources,
    });
    const transcriptMoments = catalog.moments.filter((m) => m.source.kind === "influence-transcript");
    const nonThinking = transcriptMoments.filter((m) => m.kind !== "thinking");
    expect(nonThinking).toHaveLength(4);
    expect(nonThinking.map((m) => ({ kind: m.kind, actorId: m.actorId ?? null }))).toEqual([
      { kind: "scene", actorId: null },
      { kind: "speech", actorId: players[1]!.id },
      { kind: "scene", actorId: null },
      { kind: "speech", actorId: players[3]!.id },
    ]);
  });

  it("allows The House to select zero highlights cleanly when nothing stands out", async () => {
    const { gameState, logger, agents, contextBuilder, config } = setupDiaryHarness(4);
    const house = new TemplateHouseInterviewer();
    house.selectDiaryHighlights = async () => ({ selected: [] });

    const diaryRoom = new DiaryRoom(gameState, logger, contextBuilder, agents, config, house);
    await diaryRoom.runDiaryRoom(Phase.FORMAT_RESOLVE);
    const prc = {
      gameState,
      agents,
      config,
      logger,
      contextBuilder,
      diaryRoom,
      houseInterviewer: house,
      mingleInbox: [],
      formatKernelState: { offeredFormats: null, selectedFormat: null, pressure: null, lastSelectedFormat: null },
      eliminationOrder: [],
      eliminationOrderPlayerIds: [],
      random: () => 0.5,
    } as unknown as PhaseRunnerContext;

    const selected = await diaryRoom.curateAndEmitHighlights(prc, Phase.FORMAT_RESOLVE);
    expect(selected).toEqual([]);
    expect(logger.transcript.some((e) => Boolean(e.dialogueContext?.diaryHighlight))).toBe(false);
  });

  it("gracefully returns null when LLMHouseInterviewer exhausts malformed output without failing the game", async () => {
    const malformedOpenAI = {
      responses: {
        create: async () => ({
          id: "bad-diary-highlights",
          object: "response",
          status: "completed",
          output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "not valid json" }] }],
        }),
      },
    } as unknown as OpenAI;
    const llm = new LLMHouseInterviewer(malformedOpenAI, "gpt-4o-mini", { structuredOutputTimeoutMs: 5000 });
    const result = await llm.selectDiaryHighlights({
      round: 1,
      precedingPhase: Phase.FORMAT_RESOLVE,
      alivePlayerCount: 6,
      maxSelections: 2,
      canonicalHead: 10,
      dialogueHead: 5,
      players: [{ id: "p1", name: "Atlas", status: "alive", gender: null }],
      candidates: [
        {
          exchangeId: "p1:1",
          playerId: "p1",
          playerName: "Atlas",
          isJuror: false,
          exchangeIndex: 1,
          question: "Who do you trust?",
          answer: "No one.",
        },
      ],
      priorSelectedHighlights: [],
    });
    expect(result).toBeNull();
  });
});
