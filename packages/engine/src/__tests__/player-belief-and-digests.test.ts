import { describe, expect, it } from "bun:test";
import type OpenAI from "openai";
import { InfluenceAgent } from "../agent";
import { assertGameExecutionStateV1 } from "../durable-game-turn";
import { GameState } from "../game-state";
import type {
  PhaseContext,
  PrivateDecisionTrace,
  TranscriptEntry,
} from "../game-runner.types";
import {
  applyCognitionTurnUpdate,
  createOpeningBeliefLedger,
  renderBeliefLedgerAndNotesSection,
} from "../player-belief-ledger";
import {
  LEGACY_ENGINE_DRAINED_CUTOVER_CODE,
  LegacyEngineDrainedCutoverError,
  parsePlayerContinuityCapsule,
  validatePlayerContinuitySetForRecovery,
} from "../player-continuity";
import {
  compileCompletedRoundDigests,
  renderCompletedRoundDigestsSection,
} from "../round-digest";
import { Phase } from "../types";

const PLAYERS = [
  { id: "atlas-id", name: "Atlas" },
  { id: "mira-id", name: "Mira" },
  { id: "vera-id", name: "Vera" },
  { id: "sage-id", name: "Sage" },
  { id: "nyx-id", name: "Nyx" },
] as const;

function makePhaseStub(): {
  openai: OpenAI;
  requests: Array<{ instructions?: string; input?: unknown }>;
} {
  const requests: Array<{ instructions?: string; input?: unknown }> = [];
  const openai = {
    responses: {
      create: async (params: Record<string, unknown>) => {
        requests.push({
          instructions: typeof params.instructions === "string" ? params.instructions : undefined,
          input: params.input,
        });
        const format = (params.text as { format?: { name?: string } } | undefined)?.format;
        const name = format?.name ?? "";
        let payload: Record<string, unknown>;
        if (name === "cast_votes") {
          payload = {
            message: "Mira.",
            empower: "Mira",
            posture: null,
            tacticalNote: null,
            beliefUpdates: [],
          };
        } else if (name === "use_power") {
          payload = {
            thinking: "Pass to Council.",
            action: "pass",
            target: "Vera",
            shieldPullUpCandidates: [],
            posture: null,
            tacticalNote: null,
            beliefUpdates: [],
          };
        } else if (name === "council_vote") {
          payload = {
            message: "Vera.",
            target: "Vera",
            posture: null,
            tacticalNote: null,
            beliefUpdates: [],
          };
        } else {
          payload = {
            thinking: "Observe.",
            message: "Let us compare notes.",
            posture: null,
            tacticalNote: null,
            beliefUpdates: [],
          };
        }
        const text = JSON.stringify(payload);
        return {
          id: `resp-${requests.length}`,
          object: "response",
          status: "completed",
          output_text: text,
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text }],
            },
          ],
        };
      },
    },
  } as unknown as OpenAI;
  return { openai, requests };
}

describe("V2 PlayerBeliefLedger, tactical notes, round digests, and cutover guards", () => {
  it("partitions belief entries into Living vs Active Jurors and prunes prior-round tactical notes", () => {
    const opening = createOpeningBeliefLedger();
    const r1 = applyCognitionTurnUpdate(opening, [], {
      selfId: "atlas-id",
      round: 1,
      phase: Phase.MINGLE_I,
      action: "mingle-turn",
      roster: PLAYERS,
      candidate: {
        posture: "Keep Mira close and isolate Vera.",
        tacticalNote: "Confirm Mira's empower target before locking.",
        beliefUpdates: [
          {
            player: "Mira",
            stance: "trusted_ally",
            trust: 2,
            commitment: "Reciprocal empower pact",
            threatRead: "Strong social standing",
          },
          {
            player: "Vera",
            stance: "primary_target",
            trust: -2,
            commitment: null,
            threatRead: "Driving counter-coalition",
          },
          // Self and unknown names are ignored safely without throwing.
          {
            player: "Atlas",
            stance: "trusted_ally",
            trust: 2,
            commitment: "Self",
            threatRead: null,
          },
          {
            player: "Ghost",
            stance: "suspect",
            trust: -1,
            commitment: null,
            threatRead: null,
          },
        ],
      },
    });

    expect(r1.status).toBe("updated");
    expect(r1.ledger.revision).toBe(1);
    expect(r1.ledger.entries.map((e) => e.targetPlayerName)).toEqual(["Mira", "Vera"]);
    expect(r1.sceneTacticalNotes).toHaveLength(1);

    // Suppose Vera was eliminated in Round 1 and is now on the Jury in Round 2.
    const rendered = renderBeliefLedgerAndNotesSection({
      ledger: r1.ledger,
      sceneTacticalNotes: r1.sceneTacticalNotes,
      alivePlayerIds: new Set(["atlas-id", "mira-id", "sage-id"]),
      juryPlayerIds: new Set(["vera-id"]),
      currentRound: 2,
    });

    expect(rendered).toContain("Remaining contestant reads:");
    expect(rendered).toContain("Mira: stance=trusted_ally | trust=+2");
    expect(rendered).toContain("Active juror reads (exited from play; relevant for jury management/Judgment):");
    expect(rendered).toContain("Vera: stance=primary_target | trust=-2");
    // Round 1 tactical note is hidden in Round 2 rendering:
    expect(rendered).not.toContain("Confirm Mira's empower target before locking.");

    // And pruned durably on the first Round 2 commit:
    const r2 = applyCognitionTurnUpdate(r1.ledger, r1.sceneTacticalNotes, {
      selfId: "atlas-id",
      round: 2,
      phase: Phase.LOBBY,
      action: "lobby",
      roster: PLAYERS,
      candidate: { posture: null, tacticalNote: null, beliefUpdates: [] },
    });
    expect(r2.sceneTacticalNotes).toEqual([]);
  });

  it("compiles byte-stable completed round digests without leaking foreign sealed ballots", () => {
    const gs = new GameState([...PLAYERS], {
      gameId: "digest-game",
      now: () => 1_700_000_000_000,
    });
    gs.startRound(); // Round 1
    gs.recordVote("atlas-id", "mira-id");
    gs.recordVote("mira-id", "atlas-id");
    gs.recordVote("vera-id", "mira-id");
    gs.recordVote("sage-id", "mira-id");
    gs.recordVote("nyx-id", "vera-id");
    gs.setEmpowered("mira-id", "initial");

    gs.recordFormatMenu("mira-id", ["vote_bomb", "majority_elimination"]);
    gs.recordFormatSelected("mira-id", "vote_bomb");
    // Sealed Vote Bomb ballots — foreign voter -> target pairs must NEVER leak into Atlas's digest!
    gs.recordFormatBallot({ formatId: "vote_bomb", voterId: "atlas-id", targetId: "vera-id" });
    gs.recordFormatBallot({ formatId: "vote_bomb", voterId: "mira-id", targetId: "sage-id" });
    gs.recordFormatBallot({ formatId: "vote_bomb", voterId: "vera-id", targetId: "sage-id" });
    gs.recordFormatBallot({ formatId: "vote_bomb", voterId: "sage-id", targetId: "vera-id" });
    gs.recordFormatBallot({ formatId: "vote_bomb", voterId: "nyx-id", targetId: "nyx-id" });
    gs.recordFormatResolution({
      formatId: "vote_bomb",
      empoweredId: "mira-id",
      eliminatedId: "nyx-id",
      resolutionKind: "clear",
      tiedPlayerIds: ["nyx-id"],
      tiebreakerId: null,
      aggregate: {
        capability: "sealed_elim",
        totals: { "atlas-id": 0, "mira-id": 0, "vera-id": 2, "sage-id": 2, "nyx-id": 1 },
        eligiblePlayerIds: ["atlas-id", "mira-id", "vera-id", "sage-id", "nyx-id"],
      },
    });
    gs.eliminatePlayer("nyx-id");

    const transcript: TranscriptEntry[] = [
      {
        round: 1,
        phase: Phase.FORMAT_MINGLE,
        timestamp: 1_000,
        from: "Mira",
        scope: "mingle",
        text: "Let us load Vera.",
        entrySequence: 1,
        speakerPlayerId: "mira-id",
        audiencePlayerIds: ["atlas-id", "mira-id"],
      },
      {
        round: 1,
        phase: Phase.FORMAT_MINGLE,
        timestamp: 1_001,
        from: "Vera",
        scope: "mingle",
        text: "SECRET foreign room",
        entrySequence: 2,
        speakerPlayerId: "vera-id",
        audiencePlayerIds: ["vera-id", "sage-id"],
      },
    ];

    gs.startRound(); // Round 2
    const r2Digests = compileCompletedRoundDigests({
      events: gs.getCanonicalEvents(),
      transcript,
      selfId: "atlas-id",
      currentRound: 2,
    });
    expect(r2Digests).toHaveLength(1);
    const renderedR2 = renderCompletedRoundDigestsSection(r2Digests);
    expect(renderedR2).toContain("## Completed Round Digests");
    expect(renderedR2).toContain("### Round 1");
    expect(renderedR2).toContain("Mira");
    expect(renderedR2).toContain("The Short List");
    expect(renderedR2).toContain("Nyx");
    // Never leaks who Mira or Vera voted for in a sealed format:
    expect(renderedR2).not.toContain("Mira->Sage");
    expect(renderedR2).not.toContain("Vera->Sage");
    expect(renderedR2).not.toContain("SECRET foreign room");

    // Advancing to Round 3 appends Round 2 while keeping Round 1's digest lines 100% byte-identical!
    gs.recordVote("atlas-id", "sage-id");
    gs.recordVote("mira-id", "sage-id");
    gs.recordVote("vera-id", "mira-id");
    gs.recordVote("sage-id", "mira-id");
    gs.setEmpowered("sage-id", "initial");
    gs.eliminatePlayer("vera-id");
    gs.startRound(); // Round 3

    const r3Digests = compileCompletedRoundDigests({
      events: gs.getCanonicalEvents(),
      transcript,
      selfId: "atlas-id",
      currentRound: 3,
    });
    expect(r3Digests).toHaveLength(2);
    expect(r3Digests[0]).toEqual(r2Digests[0]);
  });

  it("keeps Block A system prompt 100% byte-identical across all turns and preserves no-op speech-ballot cognition capture", async () => {
    const { openai, requests } = makePhaseStub();
    const traces: PrivateDecisionTrace[] = [];
    const agent = new InfluenceAgent("atlas-id", "Atlas", "strategic", openai, "gpt-5-nano", undefined, {
      privateTraceSink: async (trace: PrivateDecisionTrace) => {
        traces.push(trace);
      },
    });
    agent.onGameStart("cache-game", [...PLAYERS]);

    const baseCtx = (phase: Phase, round: number): PhaseContext => ({
      gameId: "cache-game",
      round,
      phase,
      selfId: "atlas-id",
      selfName: "Atlas",
      alivePlayers: [...PLAYERS],
      publicMessages: [{ from: "Mira", text: "Good morning everyone.", phase: Phase.LOBBY, round }],
      mingleMessages: [],
      revealedVoteLedger: [
        {
          round: 1,
          voterId: "atlas-id",
          voterName: "Atlas",
          empowerTargetId: "mira-id",
          empowerTargetName: "Mira",
        },
      ],
    });

    await agent.getIntroduction(baseCtx(Phase.INTRODUCTION, 0));
    await agent.getVotes(baseCtx(Phase.VOTE, 1));
    await agent.getPowerAction(baseCtx(Phase.POWER, 1), ["vera-id", "sage-id"]);
    await agent.getCouncilVote(baseCtx(Phase.COUNCIL, 2), ["vera-id", "sage-id"]);
    await agent.getPlea(baseCtx(Phase.PLEA, 3));
    await agent.getDiaryEntry(baseCtx(Phase.DIARY_ROOM, 3), "What is your read?");

    expect(requests).toHaveLength(6);
    // Every single call — both thinking-bearing and speech-ballots — shares the exact same Block A instructions:
    const introSystem = requests[0]!.instructions;
    expect(typeof introSystem).toBe("string");
    expect(introSystem!.length).toBeGreaterThan(200);
    for (let i = 1; i < requests.length; i++) {
      expect(requests[i]!.instructions).toBe(introSystem);
    }

    // Speech-ballots with no thinking field and empty belief deltas still emit cognitionCandidate for 100% correlation:
    const voteTrace = traces.find((t) => t.action === "vote");
    const councilTrace = traces.find((t) => t.action === "council-vote");
    expect(voteTrace?.cognitionCandidate).toEqual({
      posture: null,
      tacticalNote: null,
      beliefUpdates: [],
    });
    expect(councilTrace?.cognitionCandidate).toEqual({
      posture: null,
      tacticalNote: null,
      beliefUpdates: [],
    });

    // Static round sections sit above mutable Private Belief Ledger so mid-phase note updates preserve prefix cache:
    const powerUserPrompt = String(
      (traces.find((t) => t.action === "power")?.prompt.messages.at(-1)?.content) ?? "",
    );
    const revealedIdx = powerUserPrompt.indexOf("## Revealed Vote Ledger");
    const publicIdx = powerUserPrompt.indexOf("## Recent Public Messages");
    const ledgerIdx = powerUserPrompt.indexOf("## Your Private Belief Ledger & Tactical Continuity");
    expect(revealedIdx).toBeGreaterThan(0);
    expect(publicIdx).toBeGreaterThan(revealedIdx);
    expect(ledgerIdx).toBeGreaterThan(publicIdx);
  });

  it("explicitly fails closed legacy V1/V2 capsules with legacy_engine_drained_cutover", () => {
    const legacyV2 = {
      version: 2,
      playerId: "atlas-id",
      playerName: "Atlas",
      compactStrategy: {
        lifecycle: "opening",
        baseline: null,
        deltas: [],
        priorEpoch: null,
        revision: 0,
      },
      notes: [],
      relationships: { allies: [], threats: [] },
      powerActionMemory: [],
      roundHistory: [],
    };
    expect(parsePlayerContinuityCapsule(legacyV2)).toBeNull();
    expect(
      validatePlayerContinuitySetForRecovery({
        capsules: [legacyV2],
        expectedPlayers: [{ id: "atlas-id", name: "Atlas" }],
      }),
    ).toEqual({
      ok: false,
      reason: LEGACY_ENGINE_DRAINED_CUTOVER_CODE,
    });

    expect(() =>
      assertGameExecutionStateV1({
        version: 1,
        gameId: "legacy-game",
        ownerEpoch: "owner-1",
        status: "ready",
        heads: {
          version: 1,
          turnSequence: 1,
          eventSequence: 1,
          eventHash: `sha256:${"a".repeat(64)}`,
          dialogueSequence: 0,
          publicationSequence: 0,
        },
        lastPresentationPhase: Phase.VOTE,
        nextPublicationAvailableAt: null,
        xstateSnapshot: { value: "vote" },
        cursor: { version: 1, kind: "phase_enter", actor: "vote" },
        playerContinuityCapsules: [legacyV2],
        houseNarrativeContinuity: null,
        retry: null,
      }),
    ).toThrow(LegacyEngineDrainedCutoverError);
  });
});
