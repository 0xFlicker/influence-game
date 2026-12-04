import Anthropic from "@anthropic-ai/sdk";
import type { Message } from "@anthropic-ai/sdk/resources/messages";
import type { GoogleGenAI, GoogleGenAIInteraction } from "@google/genai";
import { describe, expect, it } from "bun:test";
import type OpenAI from "openai";
import { InfluenceAgent } from "../agent";
import { AnthropicProviderAdapter } from "../anthropic-provider-adapter";
import { GameRunner } from "../game-runner";
import { GameState } from "../game-state";
import type { PhaseContext, PrivateDecisionTrace, TranscriptEntry } from "../game-runner.types";
import { GoogleProviderAdapter } from "../google-provider-adapter";
import type { LlmProviderRuntime } from "../llm-client";
import { MODEL_CATALOG, modelCatalogEntryById } from "../model-catalog";
import type { ModelInvocation, ProviderModelOutcome } from "../model-invocation";
import { createOpeningBeliefLedger } from "../player-belief-ledger";
import { createProviderAdapter, executeModelInvocation } from "../provider-adapters";
import {
  createProviderEvidenceFetch,
  ProviderExecutionCoordinator,
  type ProviderAttemptCheckpoint,
  type ProviderAttemptRecord,
} from "../provider-execution";
import { createSeatToolBridge, getSeatCanonicalToLocalSequence } from "../seat-tool-bridge";
import { Phase } from "../types";

const CAST = [
  { id: "atlas-id", name: "Atlas" },
  { id: "mira-id", name: "Mira" },
  { id: "vera-id", name: "Vera" },
  { id: "sage-id", name: "Sage" },
  { id: "nyx-id", name: "Nyx" },
] as const;

describe("SeatToolBridge, simulate_tally, and intra-turn reasoning passback", () => {
  it("fences search_memory, lookup_player_dossier, and lookup_round_facts strictly to selfId", () => {
    const gs = new GameState([...CAST], {
      gameId: "seat-fence-game",
      now: () => 1_700_000_000_000,
    });
    gs.startRound();
    gs.recordVote("atlas-id", "mira-id");
    gs.recordVote("mira-id", "atlas-id");
    gs.recordVote("vera-id", "mira-id");
    gs.recordVote("sage-id", "mira-id");
    gs.recordVote("nyx-id", "vera-id");
    gs.setEmpowered("mira-id", "initial");

    gs.recordFormatMenu("mira-id", ["vote_bomb", "majority_elimination"]);
    gs.recordFormatSelected("mira-id", "vote_bomb");
    // Sealed Vote Bomb ballots: Atlas must see ONLY Atlas's own ballot, never Mira's or Vera's!
    gs.recordFormatBallot({ formatId: "vote_bomb", voterId: "atlas-id", targetId: "vera-id" });
    gs.recordFormatBallot({ formatId: "vote_bomb", voterId: "mira-id", targetId: "sage-id" });
    gs.recordFormatBallot({ formatId: "vote_bomb", voterId: "vera-id", targetId: "sage-id" });
    gs.recordFormatBallot({ formatId: "vote_bomb", voterId: "sage-id", targetId: "vera-id" });
    gs.recordFormatBallot({ formatId: "vote_bomb", voterId: "nyx-id", targetId: "mira-id" });
    gs.recordFormatResolution({
      formatId: "vote_bomb",
      empoweredId: "mira-id",
      eliminatedId: "mira-id",
      resolutionKind: "clear",
      tiedPlayerIds: ["mira-id"],
      tiebreakerId: null,
      aggregate: {
        capability: "sealed_elim",
        totals: { "atlas-id": 0, "mira-id": 1, "vera-id": 2, "sage-id": 2, "nyx-id": 0 },
        eligiblePlayerIds: ["atlas-id", "mira-id", "vera-id", "sage-id", "nyx-id"],
      },
    });
    gs.eliminatePlayer("mira-id");

    const transcript: TranscriptEntry[] = [
      {
        round: 1,
        phase: Phase.LOBBY,
        timestamp: 1_000,
        from: "Mira",
        scope: "public",
        text: "PUBLIC_PROMISE: I will protect anyone who empowers me.",
        entrySequence: 1,
        speakerPlayerId: "mira-id",
        audiencePlayerIds: [],
      },
      {
        round: 1,
        phase: Phase.FORMAT_MINGLE,
        timestamp: 1_001,
        from: "Vera",
        scope: "mingle",
        roomId: 1,
        text: "ATTENDED_PRIVATE: Atlas, let us put two votes on Sage.",
        entrySequence: 2,
        speakerPlayerId: "vera-id",
        audiencePlayerIds: ["atlas-id", "vera-id"],
      },
      {
        round: 1,
        phase: Phase.FORMAT_MINGLE,
        timestamp: 1_002,
        from: "Vera",
        scope: "mingle",
        roomId: 2,
        text: "SECRET_FOREIGN_MINGLE: Sage, let us blindside Atlas next round.",
        entrySequence: 3,
        speakerPlayerId: "vera-id",
        audiencePlayerIds: ["vera-id", "sage-id"],
      },
      {
        round: 1,
        phase: Phase.FORMAT_MINGLE,
        timestamp: 1_003,
        from: "Sage",
        scope: "huddle",
        text: "SECRET_FOREIGN_HUDDLE: Nyx and I control the Short List math.",
        entrySequence: 4,
        speakerPlayerId: "sage-id",
        audiencePlayerIds: ["sage-id", "nyx-id"],
      },
    ];

    const ledger = {
      ...createOpeningBeliefLedger(),
      posture: "Track Vera's double-dealing.",
      entries: [
        {
          targetPlayerId: "vera-id",
          targetPlayerName: "Vera",
          stance: "suspect" as const,
          trust: -1 as const,
          commitment: "Claimed we would put two votes on Sage",
          threatRead: "Possible swing voter",
          updatedRound: 1,
        },
      ],
      revision: 1,
    };

    const ctx: PhaseContext = {
      gameId: "seat-fence-game",
      round: 2,
      phase: Phase.VOTE,
      selfId: "atlas-id",
      selfName: "Atlas",
      alivePlayers: CAST.filter((p) => p.id !== "mira-id"),
      jury: [{ playerId: "mira-id", playerName: "Mira", eliminatedRound: 1 }],
      publicMessages: [],
      mingleMessages: [],
      seatAuthorizedTranscript: transcript,
      canonicalEventsSnapshot: gs.getCanonicalEvents(),
    };

    const bridge = createSeatToolBridge({
      selfId: "atlas-id",
      selfName: "Atlas",
      allPlayers: CAST,
      phaseContext: ctx,
      beliefLedger: ledger,
    });

    const memAll = JSON.parse(
      bridge.execute("search_memory", {
        query: "Sage blindside votes empower",
        speakerName: null,
        mentionsName: null,
        round: null,
        scope: "all",
      }),
    );
    expect(memAll.ok).toBe(true);
    const allTexts = JSON.stringify(memAll);
    expect(allTexts).toContain("ATTENDED_PRIVATE");
    expect(allTexts).not.toContain("SECRET_FOREIGN_MINGLE");
    expect(allTexts).not.toContain("SECRET_FOREIGN_HUDDLE");

    const dossier = JSON.parse(
      bridge.execute("lookup_player_dossier", { playerName: "Vera" }),
    );
    expect(dossier.ok).toBe(true);
    expect(dossier.player.status).toBe("alive");
    expect(dossier.yourCurrentBelief).toMatchObject({
      stance: "suspect",
      trust: -1,
    });

    const roundFactsRaw = bridge.execute("lookup_round_facts", { round: 1 });
    const roundFacts = JSON.parse(roundFactsRaw);
    expect(roundFacts.ok).toBe(true);
    expect(roundFacts.format.yourOwnCastBallot).toEqual({ target: "Vera" });
    // Foreign sealed ballots must never appear in lookup_round_facts:
    expect(roundFactsRaw).not.toContain("acceptedBallots");
    expect(roundFactsRaw).not.toContain("ballotPresentation");
  });

  it("computes exact canonical tallies across all Influence formats and vote modes", () => {
    const ctx: PhaseContext = {
      gameId: "tally-game",
      round: 3,
      phase: Phase.FORMAT_RESOLVE,
      selfId: "atlas-id",
      selfName: "Atlas",
      empoweredId: "atlas-id",
      alivePlayers: [...CAST],
      councilCandidates: ["vera-id", "sage-id"],
      finalists: ["atlas-id", "mira-id"],
      publicMessages: [],
      mingleMessages: [],
    };
    const bridge = createSeatToolBridge({
      selfId: "atlas-id",
      selfName: "Atlas",
      allPlayers: CAST,
      phaseContext: ctx,
      beliefLedger: createOpeningBeliefLedger(),
    });

    // 1. The Short List (`vote_bomb`): zero votes is SAFE; fewest positive (1 vote) exits!
    const shortList = JSON.parse(
      bridge.execute("simulate_tally", {
        mode: "vote_bomb",
        ballots: [
          { voterName: "Atlas", targetName: "Vera", polarity: null },
          { voterName: "Mira", targetName: "Vera", polarity: null },
          { voterName: "Vera", targetName: "Sage", polarity: null },
          { voterName: "Sage", targetName: "Vera", polarity: null },
          { voterName: "Nyx", targetName: "Vera", polarity: null },
        ],
        candidateNames: null,
      }),
    );
    expect(shortList).toMatchObject({
      ok: true,
      outcome: "clear",
      projectedEliminated: "Sage",
    });

    // 2. Save-or-Exit (`save_or_eliminate`): lowest net score exits.
    const saveOrExit = JSON.parse(
      bridge.execute("simulate_tally", {
        mode: "save_or_eliminate",
        ballots: [
          { voterName: "Atlas", targetName: "Mira", polarity: "save" },
          { voterName: "Mira", targetName: "Atlas", polarity: "save" },
          { voterName: "Vera", targetName: "Nyx", polarity: "eliminate" },
          { voterName: "Sage", targetName: "Nyx", polarity: "eliminate" },
          { voterName: "Nyx", targetName: "Vera", polarity: "eliminate" },
        ],
        candidateNames: null,
      }),
    );
    expect(saveOrExit).toMatchObject({
      ok: true,
      outcome: "clear",
      projectedEliminated: "Nyx",
    });

    // 3. Highest Count (`majority_elimination`): tie triggers empowered tiebreak.
    const highestCount = JSON.parse(
      bridge.execute("simulate_tally", {
        mode: "majority_elimination",
        ballots: [
          { voterName: "Atlas", targetName: "Vera", polarity: null },
          { voterName: "Mira", targetName: "Vera", polarity: null },
          { voterName: "Vera", targetName: "Sage", polarity: null },
          { voterName: "Sage", targetName: "Vera", polarity: null },
          { voterName: "Nyx", targetName: "Sage", polarity: null },
        ],
        candidateNames: null,
      }),
    );
    expect(highestCount).toMatchObject({
      ok: true,
      outcome: "clear",
      projectedEliminated: "Vera",
    });

    // 4. Even Votes (`even_votes`): odd total (3) is SAFE; highest even total (2) exits!
    const evenVotes = JSON.parse(
      bridge.execute("simulate_tally", {
        mode: "even_votes",
        ballots: [
          { voterName: "Atlas", targetName: "Vera", polarity: null },
          { voterName: "Mira", targetName: "Vera", polarity: null },
          { voterName: "Sage", targetName: "Vera", polarity: null }, // Vera = 3 (odd -> SAFE!)
          { voterName: "Vera", targetName: "Nyx", polarity: null },
          { voterName: "Nyx", targetName: "Sage", polarity: null }, // Everyone else 0 or 1; let's check 2 on Nyx:
        ],
        candidateNames: null,
      }),
    );
    expect(evenVotes.ok).toBe(true);
    // With Vera=3 (odd), Nyx=1 (odd), Sage=1 (odd), Atlas=0 (even), Mira=0 (even) -> Atlas & Mira tie on highest even (0)!
    expect(evenVotes.outcome).toBe("tie");
    expect(evenVotes.tiedPlayers).toEqual(["Atlas", "Mira"]);

    // 5. Safety Bounce (`safety_bounce`) & Two Names (`two_names`) & Empower & Council & Jury:
    const safetyBounce = JSON.parse(
      bridge.execute("simulate_tally", {
        mode: "safety_bounce",
        ballots: [
          { voterName: "Atlas", targetName: "Vera", polarity: null },
          { voterName: "Mira", targetName: "Vera", polarity: null },
          { voterName: "Sage", targetName: "Nyx", polarity: null },
        ],
        candidateNames: ["Vera", "Nyx"],
      }),
    );
    expect(safetyBounce).toMatchObject({
      ok: true,
      outcome: "clear",
      projectedEliminated: "Vera",
    });

    const twoNames = JSON.parse(
      bridge.execute("simulate_tally", {
        mode: "two_names",
        ballots: [
          { voterName: "Mira", targetName: "Sage", polarity: null },
          { voterName: "Nyx", targetName: "Sage", polarity: null },
        ],
        candidateNames: ["Vera", "Sage"],
      }),
    );
    expect(twoNames).toMatchObject({
      ok: true,
      outcome: "clear",
      projectedEliminated: "Sage",
    });

    const empower = JSON.parse(
      bridge.execute("simulate_tally", {
        mode: "empower",
        ballots: [
          { voterName: "Atlas", targetName: "Mira", polarity: null },
          { voterName: "Vera", targetName: "Mira", polarity: null },
          { voterName: "Mira", targetName: "Atlas", polarity: null },
        ],
        candidateNames: null,
      }),
    );
    expect(empower).toMatchObject({
      ok: true,
      outcome: "clear",
      projectedEmpowered: "Mira",
    });

    const council = JSON.parse(
      String(
        bridge.execute("simulate_tally", {
          mode: "council",
          ballots: [
            { voterName: "Atlas", targetName: "Vera", polarity: null },
            { voterName: "Mira", targetName: "Vera", polarity: null },
            { voterName: "Nyx", targetName: "Sage", polarity: null },
          ],
          candidateNames: null,
        }),
      ),
    );
    expect(council).toMatchObject({
      ok: true,
      outcome: "tie_broken_by_empowered",
      projectedSelected: "Vera",
      tiebreaker: "Atlas",
      totals: [
        { player: "Vera", votes: 1 },
        { player: "Sage", votes: 1 },
      ],
    });
  });

  it("passes back native reasoning across intra-turn tool steps on OpenAI Responses, Anthropic, Google Interactions, and Chat Completions", async () => {
    const sampleTools = [
      {
        name: "simulate_tally",
        description: "Simulate a tally.",
        parameters: {
          type: "object",
          properties: { target: { type: "string" } },
          required: ["target"],
          additionalProperties: false,
        },
      },
    ];

    const runToolLoop = (invocation: ModelInvocation, runtimes: readonly LlmProviderRuntime[]) =>
      executeModelInvocation<ProviderModelOutcome>({
        call: new ProviderExecutionCoordinator().startCall({
          actor: { id: "atlas-id", name: "Atlas", role: "player" },
          action: "vote",
          phase: Phase.VOTE,
          round: 1,
          semantic: {
            version: 1,
            kind: "phase_call",
            phase: Phase.VOTE,
            round: 1,
            canonicalEventSequence: 1,
            callSlot: 1,
          },
        }),
        runtimes,
        invocation,
        maxAttempts: 1,
        validate: (outcome) => ({ status: "usable", value: outcome }),
      });

    // 1. OpenAI Responses (`reasoning.encrypted_content` + `function_call` + `function_call_output`, omits `tools` on final step)
    {
      const openAiRequests: Array<Record<string, unknown>> = [];
      const openAiClient = {
        responses: {
          create: async (params: Record<string, unknown>) => {
            openAiRequests.push(structuredClone(params));
            if (openAiRequests.length === 1) {
              return {
                id: "resp-step-1",
                object: "response",
                status: "completed",
                output: [
                  {
                    id: "rs-enc-1",
                    type: "reasoning",
                    encrypted_content: "ENCRYPTED_REASONING_STEP_1",
                    summary: [{ type: "summary_text", text: "Step 1 thought." }],
                  },
                  {
                    id: "fc-1",
                    type: "function_call",
                    call_id: "call-1",
                    name: "simulate_tally",
                    arguments: JSON.stringify({ target: "Vera" }),
                  },
                ],
                usage: {
                  input_tokens: 100,
                  output_tokens: 30,
                  output_tokens_details: { reasoning_tokens: 12 },
                  total_tokens: 130,
                },
              };
            }
            return {
              id: "resp-step-2",
              object: "response",
              status: "completed",
              output_text: "Final answer",
              output: [
                {
                  id: "rs-enc-2",
                  type: "reasoning",
                  summary: [{ type: "summary_text", text: "Step 2 thought." }],
                },
                {
                  id: "msg-2",
                  type: "message",
                  role: "assistant",
                  status: "completed",
                  content: [{ type: "output_text", text: "Final answer" }],
                },
              ],
              usage: {
                input_tokens: 140,
                output_tokens: 20,
                output_tokens_details: { reasoning_tokens: 8 },
                total_tokens: 160,
              },
            };
          },
        },
      } as unknown as OpenAI;

      const luna = modelCatalogEntryById("openai:gpt-5.6-luna")!;
      const invocation: ModelInvocation = {
        messages: [
          { role: "system", content: "System" },
          { role: "user", content: "User" },
        ],
        result: { kind: "text" },
        outputTokenLimit: 1_024,
        toolExecutor: {
          maxToolRounds: 1,
          tools: sampleTools,
          executeTool: (_name, args) => JSON.stringify({ simulated: args }),
        },
      };
      const outcome = await runToolLoop(invocation, [
        {
          adapter: createProviderAdapter("openai", openAiClient),
          catalogId: luna.id,
          providerProfileId: "openai",
          modelId: luna.modelId,
          modelCapabilities: luna.capabilities,
          reasoningPolicy: "medium",
          openAIReasoningSummary: "auto",
          position: 0,
          role: "primary",
        },
      ]);

      expect(openAiRequests).toHaveLength(2);
      // Step 1 requests encrypted reasoning passback and provides tools:
      expect(openAiRequests[0]!.include).toEqual(["reasoning.encrypted_content"]);
      expect(openAiRequests[0]!.tools).toBeDefined();
      // Step 2 retains `tools` with `tool_choice: "none"` because `maxToolRounds === 1` was reached
      // (preserving the `[instructions + tools]` KV cache prefix!), and replays `encrypted_content` + `function_call_output`:
      expect(openAiRequests[1]!.tools).toEqual(openAiRequests[0]!.tools);
      expect(openAiRequests[1]!.tool_choice).toBe("none");
      const step2Input = JSON.stringify(openAiRequests[1]!.input);
      expect(step2Input).toContain("ENCRYPTED_REASONING_STEP_1");
      expect(step2Input).toContain("function_call_output");
      expect(outcome.value.toolExchangeHistory).toHaveLength(1);
      expect(outcome.value.accounting?.usage).toMatchObject({
        promptTokens: 240,
        completionTokens: 50,
        reasoningTokens: 20,
        totalTokens: 290,
      });
    }

    // 2. Anthropic Messages (signed `thinking` + `redacted_thinking` + `tool_use` -> `tool_result`)
    {
      const anthropicRequests: Array<Record<string, unknown>> = [];
      const anthropicClient = {
        messages: {
          create: async (params: Record<string, unknown>) => {
            anthropicRequests.push(structuredClone(params));
            if (anthropicRequests.length === 1) {
              return {
                id: "msg-anth-1",
                type: "message",
                role: "assistant",
                model: "claude-sonnet-4-6",
                stop_reason: "tool_use",
                stop_sequence: null,
                content: [
                  { type: "thinking", thinking: "Check tally first.", signature: "SIG_ANTH_1" },
                  { type: "redacted_thinking", data: "REDACTED_BLOB_1" },
                  { type: "tool_use", id: "toolu_1", name: "simulate_tally", input: { target: "Vera" } },
                ],
                usage: {
                  input_tokens: 80,
                  output_tokens: 25,
                  cache_creation_input_tokens: 0,
                  cache_read_input_tokens: 0,
                  cache_creation: null,
                  server_tool_use: null,
                  service_tier: "standard",
                },
              } as unknown as Message;
            }
            return {
              id: "msg-anth-2",
              type: "message",
              role: "assistant",
              model: "claude-sonnet-4-6",
              stop_reason: "end_turn",
              stop_sequence: null,
              content: [
                { type: "thinking", thinking: "Tally confirmed.", signature: "SIG_ANTH_2" },
                { type: "text", text: "Anthropic final" },
              ],
              usage: {
                input_tokens: 110,
                output_tokens: 15,
                cache_creation_input_tokens: 0,
                cache_read_input_tokens: 0,
                cache_creation: null,
                server_tool_use: null,
                service_tier: "standard",
              },
            } as unknown as Message;
          },
        },
      } as unknown as Anthropic;

      const claude = modelCatalogEntryById("anthropic:claude-sonnet-4-6")!;
      const outcome = await runToolLoop(
        {
          messages: [{ role: "user", content: "Check Vera" }],
          result: { kind: "text" },
          outputTokenLimit: 2_048,
          toolExecutor: {
            maxToolRounds: 1,
            tools: sampleTools,
            executeTool: () => '{"ok":true}',
          },
        },
        [
          {
            adapter: new AnthropicProviderAdapter(anthropicClient),
            catalogId: claude.id,
            providerProfileId: "anthropic",
            modelId: claude.modelId,
            modelCapabilities: claude.capabilities,
            reasoningPolicy: "medium",
            position: 0,
            role: "primary",
          },
        ],
      );

      expect(anthropicRequests).toHaveLength(2);
      expect(anthropicRequests[1]!.tools).toEqual(anthropicRequests[0]!.tools);
      expect(anthropicRequests[1]!.tool_choice).toEqual({ type: "none" });
      const step2Serialized = JSON.stringify(anthropicRequests[1]!.messages);
      expect(step2Serialized).toContain("SIG_ANTH_1");
      expect(step2Serialized).toContain("REDACTED_BLOB_1");
      expect(step2Serialized).toContain("tool_result");
      expect(outcome.value.text).toBe("Anthropic final");
    }

    // 3. Google Interactions (`thought` + `function_call` + `function_result` steps)
    {
      const googleRequests: Array<Record<string, unknown>> = [];
      const googleClient = {
        interactions: {
          create: async (params: Record<string, unknown>) => {
            googleRequests.push(structuredClone(params));
            if (googleRequests.length === 1) {
              return {
                id: "inter-1",
                status: "requires_action",
                steps: [
                  { type: "thought", summary: [{ type: "text", text: "Google step 1 thought." }], signature: "G_SIG_1" },
                  { type: "function_call", id: "gcall-1", name: "simulate_tally", arguments: { target: "Vera" } },
                ],
                usage: { total_input_tokens: 50, total_output_tokens: 10, total_thought_tokens: 5 },
              } as unknown as GoogleGenAIInteraction;
            }
            return {
              id: "inter-2",
              status: "completed",
              steps: [
                { type: "thought", summary: [{ type: "text", text: "Google step 2 thought." }], signature: "G_SIG_2" },
                { type: "model_output", content: [{ type: "text", text: "Google final" }] },
              ],
              usage: { total_input_tokens: 70, total_output_tokens: 12, total_thought_tokens: 6 },
            } as unknown as GoogleGenAIInteraction;
          },
        },
      } as unknown as GoogleGenAI;

      const gemini =
        modelCatalogEntryById("google:gemini-3.5-flash-lite")
        ?? MODEL_CATALOG.find((entry) => entry.providerProfileId === "google")!;
      const outcome = await runToolLoop(
        {
          messages: [{ role: "user", content: "Check Vera" }],
          result: { kind: "text" },
          outputTokenLimit: 2_048,
          toolExecutor: {
            maxToolRounds: 1,
            tools: sampleTools,
            executeTool: () => '{"ok":true}',
          },
        },
        [
          {
            adapter: new GoogleProviderAdapter(googleClient),
            catalogId: gemini.id,
            providerProfileId: "google",
            modelId: gemini.modelId,
            modelCapabilities: gemini.capabilities,
            reasoningPolicy: "medium",
            position: 0,
            role: "primary",
          },
        ],
      );

      expect(googleRequests).toHaveLength(2);
      expect(googleRequests[1]!.tools).toEqual(googleRequests[0]!.tools);
      expect((googleRequests[1]!.generation_config as Record<string, unknown>)?.tool_choice).toBe("none");
      const step2Input = JSON.stringify(googleRequests[1]!.input);
      expect(step2Input).toContain("G_SIG_1");
      expect(step2Input).toContain("function_result");
      expect(outcome.value.text).toBe("Google final");
    }

    // 4. Chat Completions (`reasoning_content` + `tool_calls` -> `role: "tool"`)
    {
      const chatRequests: Array<Record<string, unknown>> = [];
      const chatClient = {
        chat: {
          completions: {
            create: async (params: Record<string, unknown>) => {
              chatRequests.push(structuredClone(params));
              if (chatRequests.length === 1) {
                return {
                  choices: [
                    {
                      finish_reason: "tool_calls",
                      message: {
                        role: "assistant",
                        content: null,
                        reasoning_content: "KATANA_STEP_1_REASONING",
                        tool_calls: [
                          {
                            id: "chat-call-1",
                            type: "function",
                            function: {
                              name: "simulate_tally",
                              arguments: JSON.stringify({ target: "Vera" }),
                            },
                          },
                        ],
                      },
                    },
                  ],
                  usage: { prompt_tokens: 60, completion_tokens: 20, total_tokens: 80 },
                };
              }
              return {
                choices: [
                  {
                    finish_reason: "stop",
                    message: {
                      role: "assistant",
                      reasoning_content: "KATANA_STEP_2_REASONING",
                      content: "Chat final",
                    },
                  },
                ],
                usage: { prompt_tokens: 90, completion_tokens: 15, total_tokens: 105 },
              };
            },
          },
        },
      } as unknown as OpenAI;

      const glm = modelCatalogEntryById("katana:glm-5-2")!;
      const outcome = await runToolLoop(
        {
          messages: [{ role: "user", content: "Check Vera" }],
          result: { kind: "text" },
          outputTokenLimit: 2_048,
          toolExecutor: {
            maxToolRounds: 1,
            tools: sampleTools,
            executeTool: () => '{"ok":true}',
          },
        },
        [
          {
            adapter: createProviderAdapter("katana", chatClient),
            catalogId: glm.id,
            providerProfileId: "katana",
            modelId: glm.modelId,
            modelCapabilities: glm.capabilities,
            reasoningPolicy: "medium",
            position: 0,
            role: "primary",
          },
        ],
      );

      expect(chatRequests).toHaveLength(2);
      expect(chatRequests[1]!.tools).toEqual(chatRequests[0]!.tools);
      expect(chatRequests[1]!.tool_choice).toBe("none");
      const step2Messages = JSON.stringify(chatRequests[1]!.messages);
      expect(step2Messages).toContain("KATANA_STEP_1_REASONING");
      expect(step2Messages).toContain('"role":"tool"');
      expect(outcome.value.text).toBe("Chat final");
    }

    // 5. Native xAI Responses (`reasoning.encrypted_content` + `function_call` -> `function_call_output`, while multi-agent stays single-shot)
    {
      const xaiRequests: Array<Record<string, unknown>> = [];
      const xaiClient = {
        responses: {
          create: async (params: Record<string, unknown>) => {
            xaiRequests.push(structuredClone(params));
            if (xaiRequests.length === 1) {
              return {
                id: "xai-step-1",
                status: "completed",
                output: [
                  {
                    id: "xai-rs-1",
                    type: "reasoning",
                    encrypted_content: "XAI_ENC_1",
                    summary: [],
                  },
                  {
                    id: "xai-fc-1",
                    type: "function_call",
                    call_id: "xai-call-1",
                    name: "simulate_tally",
                    arguments: JSON.stringify({ target: "Vera" }),
                  },
                ],
                usage: {
                  input_tokens: 50,
                  output_tokens: 20,
                  output_tokens_details: { reasoning_tokens: 12 },
                  total_tokens: 70,
                },
              };
            }
            return {
              id: "xai-step-2",
              status: "completed",
              output: [
                {
                  type: "message",
                  role: "assistant",
                  content: [{ type: "output_text", text: "xAI final" }],
                },
              ],
              usage: { input_tokens: 80, output_tokens: 10, total_tokens: 90 },
            };
          },
        },
      } as unknown as OpenAI;

      const grok47 = modelCatalogEntryById("xai:grok-4.7")!;
      const xaiOutcome = await runToolLoop(
        {
          messages: [{ role: "user", content: "Check Vera" }],
          result: { kind: "text" },
          outputTokenLimit: 2_048,
          toolExecutor: {
            maxToolRounds: 1,
            tools: sampleTools,
            executeTool: () => '{"ok":true}',
          },
        },
        [
          {
            adapter: createProviderAdapter("xai", xaiClient),
            catalogId: grok47.id,
            providerProfileId: "xai",
            modelId: grok47.modelId,
            modelCapabilities: grok47.capabilities,
            reasoningPolicy: "medium",
            position: 0,
            role: "primary",
          },
        ],
      );

      expect(xaiRequests).toHaveLength(2);
      expect(xaiRequests[1]!.tools).toEqual(xaiRequests[0]!.tools);
      expect(xaiRequests[1]!.tool_choice).toBe("none");
      const xaiStep2Input = JSON.stringify(xaiRequests[1]!.input);
      expect(xaiStep2Input).toContain("XAI_ENC_1");
      expect(xaiStep2Input).toContain("function_call_output");
      expect(xaiOutcome.value.text).toBe("xAI final");

      // Multi-agent route (`supportsTools: false`) strips tools cleanly and runs single-shot.
      const multiAgentRequests: Array<Record<string, unknown>> = [];
      const multiAgentClient = {
        responses: {
          create: async (params: Record<string, unknown>) => {
            multiAgentRequests.push(structuredClone(params));
            return {
              id: "xai-ma-1",
              status: "completed",
              output: [
                {
                  type: "message",
                  role: "assistant",
                  content: [{ type: "output_text", text: "xAI multi-agent single-shot" }],
                },
              ],
              usage: { input_tokens: 40, output_tokens: 10, total_tokens: 50 },
            };
          },
        },
      } as unknown as OpenAI;
      const grokMultiAgent = modelCatalogEntryById("xai:grok-4.20-multi-agent-0309")!;
      const maOutcome = await runToolLoop(
        {
          messages: [{ role: "user", content: "Check Vera" }],
          result: { kind: "text" },
          outputTokenLimit: 2_048,
          toolExecutor: {
            maxToolRounds: 1,
            tools: sampleTools,
            executeTool: () => '{"ok":true}',
          },
        },
        [
          {
            adapter: createProviderAdapter("xai", multiAgentClient),
            catalogId: grokMultiAgent.id,
            providerProfileId: "xai",
            modelId: grokMultiAgent.modelId,
            modelCapabilities: grokMultiAgent.capabilities,
            reasoningPolicy: "medium",
            position: 0,
            role: "primary",
          },
        ],
      );
      expect(multiAgentRequests).toHaveLength(1);
      expect(multiAgentRequests[0]).not.toHaveProperty("tools");
      expect(multiAgentRequests[0]).not.toHaveProperty("tool_choice");
      expect(maOutcome.value.text).toBe("xAI multi-agent single-shot");
    }

    // 6. Katana routes omitting `tool_choice` (`katana:claude-fable-5-1`) never emit `tool_choice`
    {
      const fableRequests: Array<Record<string, unknown>> = [];
      const fableClient = {
        chat: {
          completions: {
            create: async (params: Record<string, unknown>) => {
              fableRequests.push(structuredClone(params));
              if (fableRequests.length === 2) {
                return {
                  choices: [
                    {
                      finish_reason: "tool_calls",
                      message: {
                        role: "assistant",
                        content: null,
                        tool_calls: [
                          {
                            id: "fable-call-1",
                            type: "function",
                            function: {
                              name: "simulate_tally",
                              arguments: JSON.stringify({ target: "Vera" }),
                            },
                          },
                        ],
                      },
                    },
                  ],
                  usage: { prompt_tokens: 60, completion_tokens: 20, total_tokens: 80 },
                };
              }
              return {
                choices: [
                  {
                    finish_reason: "stop",
                    message: { role: "assistant", content: "Fable final" },
                  },
                ],
                usage: { prompt_tokens: 70, completion_tokens: 15, total_tokens: 85 },
              };
            },
          },
        },
      } as unknown as OpenAI;

      const fableRuntime = {
        adapter: createProviderAdapter("katana", fableClient),
        catalogId: "katana:claude-fable-5-1",
        providerProfileId: "katana" as const,
        modelId: "claude-fable-5-1",
        modelCapabilities: {
          supportsImageInput: true,
          supportsStructuredOutput: true,
          supportsTools: true,
          supportsReasoningEffort: true,
          supportsToolReasoningEffort: true,
          usesMaxCompletionTokens: true,
          supportsTemperature: false,
          supportsOpenAIResponses: false,
          supportsPromptCacheRetention: false,
        },
        reasoningPolicy: "medium" as const,
        position: 0,
        role: "primary" as const,
      };

      // Single-shot (`maxToolRounds: 0`): omits static `tools` and `tool_choice` rather than sending unsupported `tool_choice: "none"`.
      await runToolLoop(
        {
          messages: [{ role: "user", content: "Priority bid" }],
          result: { kind: "text" },
          outputTokenLimit: 2_048,
          toolExecutor: {
            maxToolRounds: 0,
            tools: sampleTools,
            executeTool: () => '{"ok":true}',
          },
        },
        [fableRuntime],
      );
      expect(fableRequests[0]).not.toHaveProperty("tools");
      expect(fableRequests[0]).not.toHaveProperty("tool_choice");

      // Multi-step (`maxToolRounds: 1`): sends `tools` on step 1, then omits `tools` and `tool_choice` on the final synthesis step.
      const fableLoop = await runToolLoop(
        {
          messages: [{ role: "user", content: "Check Vera" }],
          result: { kind: "text" },
          outputTokenLimit: 2_048,
          toolExecutor: {
            maxToolRounds: 1,
            tools: sampleTools,
            executeTool: () => '{"ok":true}',
          },
        },
        [fableRuntime],
      );
      expect(fableRequests).toHaveLength(3);
      expect(fableRequests[1]!.tools).toBeDefined();
      expect(fableRequests[1]).not.toHaveProperty("tool_choice");
      expect(fableRequests[2]).not.toHaveProperty("tools");
      expect(fableRequests[2]).not.toHaveProperty("tool_choice");
      expect(fableLoop.value.text).toBe("Fable final");
    }

    // 7. Meta Muse (`meta-muse:muse-spark-1.3-contributor`) supports `"auto"` tool choice only; never emits `"none"`
    {
      const museRequests: Array<Record<string, unknown>> = [];
      const museClient = {
        responses: {
          create: async (params: Record<string, unknown>) => {
            museRequests.push(structuredClone(params));
            if (museRequests.length === 2) {
              return {
                id: "muse-step-1",
                status: "completed",
                output: [
                  {
                    id: "muse-fc-1",
                    type: "function_call",
                    call_id: "muse-call-1",
                    name: "simulate_tally",
                    arguments: JSON.stringify({ target: "Vera" }),
                  },
                ],
                usage: { input_tokens: 60, output_tokens: 20, total_tokens: 80 },
              };
            }
            return {
              id: "muse-final",
              status: "completed",
              output: [
                {
                  type: "message",
                  role: "assistant",
                  content: [{ type: "output_text", text: "Muse final" }],
                },
              ],
              usage: { input_tokens: 75, output_tokens: 15, total_tokens: 90 },
            };
          },
        },
      } as unknown as OpenAI;

      const muse = modelCatalogEntryById("meta-muse:muse-spark-1.3-contributor")!;
      const museRuntime = {
        adapter: createProviderAdapter("meta-muse", museClient),
        catalogId: muse.id,
        providerProfileId: "meta-muse" as const,
        modelId: muse.modelId,
        modelCapabilities: muse.capabilities,
        reasoningPolicy: "medium" as const,
        position: 0,
        role: "primary" as const,
      };

      // Single-shot (`maxToolRounds: 0`, e.g. `introduction` / `speaking_priority`): omits static `tools` and `tool_choice`.
      await runToolLoop(
        {
          messages: [{ role: "user", content: "Introduce yourself" }],
          result: { kind: "text" },
          outputTokenLimit: 2_048,
          toolExecutor: {
            maxToolRounds: 0,
            tools: sampleTools,
            executeTool: () => '{"ok":true}',
          },
        },
        [museRuntime],
      );
      expect(museRequests[0]).not.toHaveProperty("tools");
      expect(museRequests[0]).not.toHaveProperty("tool_choice");

      // Multi-step (`maxToolRounds: 1`): sends `tools` with implicit `"auto"` on step 1, then omits `tools` and `tool_choice` on synthesis.
      const museLoop = await runToolLoop(
        {
          messages: [{ role: "user", content: "Check Vera" }],
          result: { kind: "text" },
          outputTokenLimit: 2_048,
          toolExecutor: {
            maxToolRounds: 1,
            tools: sampleTools,
            executeTool: () => '{"ok":true}',
          },
        },
        [museRuntime],
      );
      expect(museRequests).toHaveLength(3);
      expect(museRequests[1]!.tools).toBeDefined();
      expect(museRequests[1]).not.toHaveProperty("tool_choice");
      expect(museRequests[2]).not.toHaveProperty("tools");
      expect(museRequests[2]).not.toHaveProperty("tool_choice");
      expect(museLoop.value.text).toBe("Muse final");
    }
  });

  it("allows InfluenceAgent.getVotes to call simulate_tally intra-turn and records toolExchangeHistory on trace", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const traces: PrivateDecisionTrace[] = [];
    const openai = {
      responses: {
        create: async (params: Record<string, unknown>) => {
          requests.push(structuredClone(params));
          if (requests.length === 1) {
            return {
              id: "vote-step-1",
              object: "response",
              status: "completed",
              output: [
                {
                  id: "fc-vote-1",
                  type: "function_call",
                  call_id: "call-vote-1",
                  name: "simulate_tally",
                  arguments: JSON.stringify({
                    mode: "empower",
                    ballots: [
                      { voterName: "Atlas", targetName: "Mira", polarity: null },
                      { voterName: "Vera", targetName: "Mira", polarity: null },
                    ],
                    candidateNames: null,
                  }),
                },
              ],
            };
          }
          const finalPayload = JSON.stringify({
            message: "Mira.",
            empower: "Mira",
            posture: "Back Mira after confirming her empower plurality.",
            tacticalNote: "Confirm Mira's format choice.",
            beliefUpdates: [
              {
                player: "Mira",
                stance: "trusted_ally",
                trust: 2,
                commitment: "Empower plurality partner",
                threatRead: null,
              },
            ],
          });
          return {
            id: "vote-step-2",
            object: "response",
            status: "completed",
            output_text: finalPayload,
            output: [
              {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: finalPayload }],
              },
            ],
          };
        },
      },
    } as unknown as OpenAI;

    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      openai,
      "gpt-5-nano",
      undefined,
      undefined,
      {
        privateTraceSink: (trace) => {
          traces.push(trace);
        },
      },
    );
    agent.onGameStart("tool-vote-game", [...CAST]);

    const result = await agent.getVotes({
      gameId: "tool-vote-game",
      round: 1,
      phase: Phase.VOTE,
      selfId: "atlas-id",
      selfName: "Atlas",
      alivePlayers: [...CAST],
      publicMessages: [],
      mingleMessages: [],
    });

    expect(result.empowerTarget).toBe("mira-id");
    expect(requests).toHaveLength(2);
    expect(traces).toHaveLength(1);
    expect(traces[0]!.toolExchangeHistory).toHaveLength(1);
    expect(traces[0]!.toolExchangeHistory![0]!.toolName).toBe("simulate_tally");
    expect(traces[0]!.toolExchangeHistory![0]!.result).toContain('"projectedEmpowered":"Mira"');
    expect(traces[0]!.response.rawExchanges).toHaveLength(2);
  });

  it("separates Empowered tiebreak from ordinary Council votes in simulate_tally", () => {
    const sixCast = [
      ...CAST,
      { id: "kael-id", name: "Kael" },
    ] as const;
    const bridge = createSeatToolBridge({
      selfId: "vera-id",
      selfName: "Vera",
      allPlayers: [...sixCast],
      phaseContext: {
        gameId: "council-sim-game",
        round: 2,
        phase: Phase.COUNCIL,
        selfId: "vera-id",
        selfName: "Vera",
        alivePlayers: [...sixCast],
        empoweredId: "atlas-id",
        councilCandidates: ["mira-id", "nyx-id"],
        publicMessages: [],
        mingleMessages: [],
      },
      beliefLedger: createOpeningBeliefLedger(),
    });

    // 1. Two ordinary voters split 1-1 while Empowered (Atlas) votes Mira -> ordinary totals stay 1-1, tie broken by Empowered!
    const tiedBroken = JSON.parse(
      String(
        bridge.execute("simulate_tally", {
          mode: "council",
          candidateNames: null,
          ballots: [
            { voterName: "Vera", targetName: "Mira", polarity: null },
            { voterName: "Sage", targetName: "Nyx", polarity: null },
            { voterName: "Atlas", targetName: "Mira", polarity: null },
          ],
        }),
      ),
    ) as {
      ok: boolean;
      totals: Array<{ player: string; votes: number }>;
      outcome: string;
      projectedSelected: string | null;
      tiedTargets: string[];
      tiebreaker?: string;
    };
    expect(tiedBroken.ok).toBe(true);
    expect(tiedBroken.totals).toEqual([
      { player: "Mira", votes: 1 },
      { player: "Nyx", votes: 1 },
    ]);
    expect(tiedBroken.outcome).toBe("tie_broken_by_empowered");
    expect(tiedBroken.projectedSelected).toBe("Mira");
    expect(tiedBroken.tiedTargets).toEqual(["Mira", "Nyx"]);
    expect(tiedBroken.tiebreaker).toBe("Atlas");

    // 2. Ordinary voters split 1-1 with NO Empowered ballot -> unresolved tie (null projectedSelected)
    const unresolvedTie = JSON.parse(
      String(
        bridge.execute("simulate_tally", {
          mode: "council",
          candidateNames: null,
          ballots: [
            { voterName: "Vera", targetName: "Mira", polarity: null },
            { voterName: "Sage", targetName: "Nyx", polarity: null },
          ],
        }),
      ),
    ) as {
      outcome: string;
      projectedSelected: string | null;
      tiebreaker?: string;
    };
    expect(unresolvedTie.outcome).toBe("tie");
    expect(unresolvedTie.projectedSelected).toBeNull();
    expect(unresolvedTie.tiebreaker).toBe("Atlas");

    // 3. Ordinary voters choose Mira 2-1 while Empowered votes Nyx -> ordinary clear result (2-1), NOT a 2-2 tie!
    const clearOrdinary = JSON.parse(
      String(
        bridge.execute("simulate_tally", {
          mode: "council",
          candidateNames: null,
          ballots: [
            { voterName: "Vera", targetName: "Mira", polarity: null },
            { voterName: "Sage", targetName: "Mira", polarity: null },
            { voterName: "Kael", targetName: "Nyx", polarity: null },
            { voterName: "Atlas", targetName: "Nyx", polarity: null },
          ],
        }),
      ),
    ) as {
      totals: Array<{ player: string; votes: number }>;
      outcome: string;
      projectedSelected: string | null;
    };
    expect(clearOrdinary.totals).toEqual([
      { player: "Mira", votes: 2 },
      { player: "Nyx", votes: 1 },
    ]);
    expect(clearOrdinary.outcome).toBe("clear");
    expect(clearOrdinary.projectedSelected).toBe("Mira");
  });

  it("supports async externalMemorySearch in SeatToolBridge and GameRunner.setActorQueryEmbedding for passive recall", async () => {
    const bridge = createSeatToolBridge({
      selfId: "atlas-id",
      selfName: "Atlas",
      allPlayers: [...CAST],
      phaseContext: {
        gameId: "async-search-game",
        round: 3,
        phase: Phase.VOTE,
        selfId: "atlas-id",
        selfName: "Atlas",
        alivePlayers: [...CAST],
        publicMessages: [],
        mingleMessages: [],
        seatAuthorizedTranscript: [
          {
            entrySequence: 9,
            round: 3,
            phase: Phase.MINGLE,
            scope: "mingle",
            roomId: 1,
            from: "Mira",
            speakerPlayerId: "mira-id",
            audiencePlayerIds: ["atlas-id", "mira-id"],
            text: "Uncommitted local whisper about locking Vera.",
            timestamp: 1000,
          },
        ],
      },
      beliefLedger: createOpeningBeliefLedger(),
      externalMemorySearch: async (actorId, query) => {
        expect(actorId).toBe("atlas-id");
        expect(query.queryText).toBe("immunity pact");
        return [
          {
            entrySequence: 2,
            round: 1,
            phase: Phase.MINGLE,
            scope: "mingle",
            speakerPlayerId: "mira-id",
            speakerLabel: "Mira",
            dialogueText: "I will keep you safe until Final Four.",
            audiencePlayerIds: ["atlas-id", "mira-id"],
            mentionedPlayerIds: [],
            lexicalTerms: ["keep", "safe", "final", "four"],
            embedding: null,
            bm25Score: 0,
            vectorSimilarity: 0.84,
            facetScore: 0,
            rrfScore: 0.032,
            priorityInterlocutorMatch: false,
            currentRoundMatch: false,
          },
          {
            // Unauthorized foreign room entry must still be rejected by SeatToolBridge defense-in-depth!
            entrySequence: 3,
            round: 1,
            phase: Phase.MINGLE,
            scope: "mingle",
            speakerPlayerId: "vera-id",
            speakerLabel: "Vera",
            dialogueText: "Secret Vera-Nyx plot.",
            audiencePlayerIds: ["vera-id", "nyx-id"],
            mentionedPlayerIds: [],
            lexicalTerms: ["secret"],
            embedding: null,
            bm25Score: 0,
            vectorSimilarity: 0.91,
            facetScore: 0,
            rrfScore: 0.04,
            priorityInterlocutorMatch: false,
            currentRoundMatch: false,
          },
        ];
      },
    });

    const rawResult = await bridge.execute("search_memory", {
      query: "immunity pact",
      speakerName: null,
      mentionsName: null,
      round: null,
      scope: null,
    });
    const parsed = JSON.parse(rawResult) as {
      ok: boolean;
      matches: Array<{ entrySequence: number; text: string }>;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.matches.map((m) => m.entrySequence)).toContain(2);
    expect(parsed.matches.some((m) => m.text.includes("Secret Vera-Nyx plot"))).toBe(false);

    // Passive GameRunner query embedding wiring:
    const stubAdapter = {
      id: "stub",
      validate: () => ({ compatible: true }),
      compile: () => ({ transport: "stub", body: {} }),
      dispatch: async (): Promise<ProviderModelOutcome> => ({
        transport: "stub",
        nativeResponse: {},
        toolCalls: [],
        text: "{}",
      }),
      classifyError: () => ({ kind: "service_error" as const, message: "err", retryable: false }),
    };
    const agents = CAST.slice(0, 4).map(
      (p) => new InfluenceAgent(p.id, p.name, "strategic", stubAdapter),
    );
    const runner = new GameRunner(agents, {
      maxRounds: 4,
      minPlayers: 4,
      maxPlayers: 4,
    });
    const vec = Array.from({ length: 256 }, (_, idx) => (idx === 5 ? 1 : 0));
    runner.setMemoryEmbeddings(new Map([[1, vec]]));
    runner.setActorQueryEmbedding("atlas-id", vec);
    const passiveQueries = runner.getPassiveRecallQueriesByActor();
    expect(passiveQueries.get("atlas-id")?.queryText).toContain("promise deal commitment");
  });

  it("preserves ordered HTTP rawExchanges, checkpoints before continuation, and retains Round-1 spend when Round-2 fails", async () => {
    const checkpoints: ProviderAttemptCheckpoint[] = [];
    const terminals: ProviderAttemptRecord[] = [];
    let fetchCallCount = 0;

    // Case 1: 2-round tool loop succeeds -> checkpoint runs before Round 2, terminal retains both rawExchanges + summed spend
    const okEvidenceFetch = createProviderEvidenceFetch(async (input, init) => {
      fetchCallCount += 1;
      const rawText =
        input instanceof Request
          ? await input.clone().text()
          : String(init?.body ?? "{}");
      const reqBody = JSON.parse(rawText || "{}") as Record<string, unknown>;
      if (fetchCallCount === 1) {
        expect(checkpoints).toHaveLength(0);
        return new Response(
          JSON.stringify({
            id: "chatcmpl-round-1",
            choices: [
              {
                index: 0,
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "call_mem_1",
                      type: "function",
                      function: {
                        name: "search_memory",
                        arguments: JSON.stringify({
                          query: "alliance",
                          speakerName: null,
                          mentionsName: null,
                          round: null,
                          scope: null,
                        }),
                      },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 300, completion_tokens: 40, total_tokens: 340 },
          }),
          { status: 200, headers: { "content-type": "application/json", "x-request-id": "req-r1" } },
        );
      }
      // Before Round 2 HTTP executes, Round 1 checkpoint MUST already have fired!
      expect(checkpoints).toHaveLength(1);
      expect(checkpoints[0]!.round).toBe(1);
      expect(checkpoints[0]!.rawExchanges).toHaveLength(1);
      expect(checkpoints[0]!.accounting?.usage?.promptTokens).toBe(300);
      expect(reqBody.tool_choice).toBe("none");
      return new Response(
        JSON.stringify({
          id: "chatcmpl-round-2",
          choices: [
            {
              index: 0,
              finish_reason: "stop",
              message: {
                role: "assistant",
                content: JSON.stringify({ choice: "mira-id" }),
              },
            },
          ],
          usage: { prompt_tokens: 360, completion_tokens: 20, total_tokens: 380 },
        }),
        { status: 200, headers: { "content-type": "application/json", "x-request-id": "req-r2" } },
      );
    });

    const OpenAICtor = (await import("openai")).default;
    const okClient = new OpenAICtor({
      apiKey: "test-key",
      baseURL: "https://example.invalid/v1",
      fetch: okEvidenceFetch,
      maxRetries: 0,
    });
    const xaiEntry = modelCatalogEntryById("katana:glm-5-2")!;
    const okRuntime: LlmProviderRuntime = {
      adapter: createProviderAdapter("katana", okClient),
      catalogId: xaiEntry.id,
      providerProfileId: "katana",
      modelId: xaiEntry.modelId,
      modelCapabilities: xaiEntry.capabilities,
      reasoningPolicy: "low",
      position: 0,
      role: "primary",
    };

    const coordinator = new ProviderExecutionCoordinator({
      hooks: {
        onCheckpoint: (cp) => {
          checkpoints.push(cp);
        },
        onTerminal: (rec) => {
          terminals.push(rec);
        },
      },
    });
    const { createExactStructuredOutputArtifact } = await import("../structured-output");
    const simpleArtifact = createExactStructuredOutputArtifact<
      { choice: string },
      { choice: string }
    >({
      action: "vote",
      name: "test_choice",
      schema: {
        type: "object",
        properties: { choice: { type: "string" } },
        required: ["choice"],
        additionalProperties: false,
      },
      decodeProviderPayload: (raw) => ({ status: "valid", value: raw }),
      decodeAcceptedValue: (raw) => {
        const obj = raw as { choice?: unknown };
        return typeof obj?.choice === "string"
          ? { status: "valid", value: { choice: obj.choice } }
          : { status: "invalid", message: "missing choice" };
      },
    });

    const call1 = coordinator.startCall({
      actor: { id: "atlas-id", name: "Atlas", role: "player" },
      action: "vote",
      phase: Phase.VOTE,
      round: 1,
      semantic: { version: 1, kind: "phase_call", phase: Phase.VOTE, round: 1, canonicalEventSequence: 1, callSlot: 1 },
    });
    const res1 = await executeModelInvocation({
      call: call1,
      runtimes: [okRuntime],
      maxAttempts: 1,
      invocation: (): ModelInvocation<{ choice: string }> => ({
        messages: [{ role: "user", content: "Choose." }],
        result: { kind: "structured", artifact: simpleArtifact },
        outputTokenLimit: 512,
        toolExecutor: {
          maxToolRounds: 1,
          tools: [
            {
              name: "search_memory",
              description: "Search memory",
              parameters: {
                type: "object",
                properties: {
                  query: { type: "string" },
                  speakerName: { type: ["string", "null"] },
                  mentionsName: { type: ["string", "null"] },
                  round: { type: ["integer", "null"] },
                  scope: { type: ["string", "null"] },
                },
                required: ["query", "speakerName", "mentionsName", "round", "scope"],
                additionalProperties: false,
              },
            },
          ],
          executeTool: () => JSON.stringify({ ok: true, matches: [] }),
        },
      }),
      validate: (_outcome, val) =>
        val ? { status: "usable", value: val } : { status: "unusable", kind: "malformed_output", message: "bad" },
    });

    expect(res1.value).toEqual({ choice: "mira-id" });
    expect(terminals).toHaveLength(1);
    expect(terminals[0]!.rawExchanges).toHaveLength(2);
    expect(terminals[0]!.rawExchanges![0]!.round).toBe(1);
    expect(terminals[0]!.rawExchanges![1]!.round).toBe(2);
    expect(terminals[0]!.accounting?.usage?.promptTokens).toBe(660);
    expect(terminals[0]!.accounting?.usage?.completionTokens).toBe(60);

    // Case 2: Round 1 succeeds (420 prompt + 35 completion tokens), Round 2 returns HTTP 503!
    let failFetchCount = 0;
    const failTerminals: ProviderAttemptRecord[] = [];
    const failEvidenceFetch = createProviderEvidenceFetch(async () => {
      failFetchCount += 1;
      if (failFetchCount === 1) {
        return new Response(
          JSON.stringify({
            id: "chatcmpl-fail-r1",
            choices: [
              {
                index: 0,
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "call_mem_fail",
                      type: "function",
                      function: {
                        name: "search_memory",
                        arguments: JSON.stringify({
                          query: "pact",
                          speakerName: null,
                          mentionsName: null,
                          round: null,
                          scope: null,
                        }),
                      },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 420, completion_tokens: 35, total_tokens: 455 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ error: { message: "Upstream overloaded", code: "service_unavailable" } }),
        { status: 503, headers: { "content-type": "application/json" } },
      );
    });
    const failClient = new OpenAICtor({
      apiKey: "test-key",
      baseURL: "https://example.invalid/v1",
      fetch: failEvidenceFetch,
      maxRetries: 0,
    });
    const failRuntime: LlmProviderRuntime = {
      ...okRuntime,
      adapter: createProviderAdapter("katana", failClient),
    };
    const failCoordinator = new ProviderExecutionCoordinator({
      hooks: {
        onTerminal: (rec) => {
          failTerminals.push(rec);
        },
      },
    });
    const call2 = failCoordinator.startCall({
      actor: { id: "atlas-id", name: "Atlas", role: "player" },
      action: "vote",
      phase: Phase.VOTE,
      round: 1,
      semantic: { version: 1, kind: "phase_call", phase: Phase.VOTE, round: 1, canonicalEventSequence: 2, callSlot: 1 },
    });
    await expect(
      executeModelInvocation({
        call: call2,
        runtimes: [failRuntime],
        maxAttempts: 1,
        invocation: (): ModelInvocation<{ choice: string }> => ({
          messages: [{ role: "user", content: "Choose." }],
          result: { kind: "structured", artifact: simpleArtifact },
          outputTokenLimit: 512,
          toolExecutor: {
            maxToolRounds: 1,
            tools: [
              {
                name: "search_memory",
                description: "Search memory",
                parameters: {
                  type: "object",
                  properties: {
                    query: { type: "string" },
                    speakerName: { type: ["string", "null"] },
                    mentionsName: { type: ["string", "null"] },
                    round: { type: ["integer", "null"] },
                    scope: { type: ["string", "null"] },
                  },
                  required: ["query", "speakerName", "mentionsName", "round", "scope"],
                  additionalProperties: false,
                },
              },
            ],
            executeTool: () => JSON.stringify({ ok: true, matches: [] }),
          },
        }),
        validate: (_outcome, val) =>
          val ? { status: "usable", value: val } : { status: "unusable", kind: "malformed_output", message: "bad" },
      }),
    ).rejects.toThrow();

    expect(failTerminals).toHaveLength(1);
    expect(failTerminals[0]!.outcome.kind).toBe("service_error");
    expect(failTerminals[0]!.rawExchanges).toHaveLength(2);
    expect(failTerminals[0]!.rawExchanges![0]!.response?.status).toBe(200);
    expect(failTerminals[0]!.rawExchanges![1]!.response?.status).toBe(503);
    // Round 1's 420 prompt + 35 completion tokens MUST be preserved on the failed attempt!
    expect(failTerminals[0]!.accounting?.usage?.promptTokens).toBe(420);
    expect(failTerminals[0]!.accounting?.usage?.completionTokens).toBe(35);
  });

  it("maps external canonical DB entrySequence hits to actor-local 1..K coordinates without wrong-entry substitution or merge collision", async () => {
    const { ContextBuilder } = await import("../context-builder");
    const { TranscriptLogger } = await import("../transcript-logger");

    const gs = new GameState(
      [
        { id: "atlas-id", name: "Atlas" },
        { id: "mira-id", name: "Mira" },
        { id: "echo-id", name: "Echo" },
        { id: "nyx-id", name: "Nyx" },
      ],
      { gameId: "canonical-to-local-seq-game" },
    );
    gs.startRound();
    const logger = new TranscriptLogger(gs);

    // Canonical #1..#3: foreign private mingles between Echo & Nyx (hidden from Mira, shifting Mira's local sequences by 3!)
    logger.logMingleMessage("echo-id", ["nyx-id"], "Foreign secret 1");
    logger.logMingleMessage("echo-id", ["nyx-id"], "Foreign secret 2");
    logger.logMingleMessage("echo-id", ["nyx-id"], "Foreign secret 3");

    // Canonical #4 -> Mira local #1
    logger.logPublic("echo-id", "Good morning house.", Phase.LOBBY);
    // Canonical #5 -> Mira local #2 (zero lexical overlap with 'weather', matched via external pgvector!)
    logger.logMingleMessage(
      "atlas-id",
      ["mira-id"],
      "PARAPHRASE_SHIELD_QUOTE: my lantern guards your seat tonight.",
    );
    // Canonical #6 -> Mira local #3
    logger.logPublic("nyx-id", "Filler chat A", Phase.LOBBY);
    // Canonical #7 -> Mira local #4
    logger.logPublic("nyx-id", "Filler chat B", Phase.LOBBY);
    // Canonical #8 -> Mira local #5 (NOTE: local #5 collides numerically with canonical #5!)
    logger.logPublic(
      "echo-id",
      "UNRELATED_LATER_QUOTE_AT_LOCAL_FIVE: weather looks stormy tonight.",
      Phase.LOBBY,
    );

    const builder = new ContextBuilder(gs, logger, new Map(), 4);
    const ctx = builder.buildPhaseContextForAgentCall({
      agentId: "mira-id",
      phase: Phase.VOTE,
      promptClass: "strategic_decision",
    });

    expect(getSeatCanonicalToLocalSequence(ctx.seatAuthorizedTranscript)?.get(5)).toBe(2);
    expect(getSeatCanonicalToLocalSequence(ctx.seatAuthorizedTranscript)?.get(8)).toBe(5);

    const bridge = createSeatToolBridge({
      selfId: "mira-id",
      selfName: "Mira",
      allPlayers: [
        { id: "atlas-id", name: "Atlas" },
        { id: "mira-id", name: "Mira" },
        { id: "echo-id", name: "Echo" },
        { id: "nyx-id", name: "Nyx" },
      ],
      phaseContext: ctx,
      beliefLedger: createOpeningBeliefLedger(),
      externalMemorySearch: async () => [
        {
          // Canonical DB sequence 5 (which is Mira's local #2, NOT local #5!)
          entrySequence: 5,
          round: 1,
          phase: Phase.MINGLE,
          scope: "mingle" as const,
          speakerPlayerId: "atlas-id",
          speakerLabel: "Atlas",
          audiencePlayerIds: ["atlas-id", "mira-id"],
          mentionedPlayerIds: [],
          lexicalTerms: [],
          embedding: null,
          dialogueText: "PARAPHRASE_SHIELD_QUOTE: my lantern guards your seat tonight.",
          bm25Score: 0,
          vectorSimilarity: 0.97,
          facetScore: 0,
          rrfScore: 0.04,
          priorityInterlocutorMatch: false,
          currentRoundMatch: true,
        },
        {
          // Unmapped canonical sequence must fail closed and be dropped
          entrySequence: 999,
          round: 1,
          phase: Phase.MINGLE,
          scope: "mingle" as const,
          speakerPlayerId: "echo-id",
          speakerLabel: "Echo",
          audiencePlayerIds: ["echo-id", "nyx-id"],
          mentionedPlayerIds: [],
          lexicalTerms: [],
          embedding: null,
          dialogueText: "LEAKED_UNMAPPED_ROW",
          bm25Score: 0,
          vectorSimilarity: 0.99,
          facetScore: 0,
          rrfScore: 0.05,
          priorityInterlocutorMatch: false,
          currentRoundMatch: true,
        },
      ],
    });

    const raw = await bridge.execute("search_memory", {
      query: "weather shield",
      speakerName: null,
      mentionsName: null,
      round: null,
      scope: null,
    });
    const parsed = JSON.parse(raw) as {
      ok: boolean;
      matches: Array<{
        entrySequence: number;
        speaker: string;
        scope: string;
        to?: string[];
        text: string;
      }>;
    };

    expect(parsed.ok).toBe(true);
    expect(parsed.matches.some((m) => m.text.includes("LEAKED_UNMAPPED_ROW"))).toBe(false);

    const hitAtLocal2 = parsed.matches.find((m) => m.entrySequence === 2);
    const hitAtLocal5 = parsed.matches.find((m) => m.entrySequence === 5);

    // Canonical #5 MUST appear at actor-local #2 with its real Atlas->Mira mingle quote (never local #5's text!)
    expect(hitAtLocal2).toBeDefined();
    expect(hitAtLocal2?.speaker).toBe("Atlas");
    expect(hitAtLocal2?.scope).toBe("mingle");
    expect(hitAtLocal2?.text).toContain("PARAPHRASE_SHIELD_QUOTE");

    // Local #5 (canonical #8) MUST NOT be overwritten or deduplicated out by canonical #5!
    expect(hitAtLocal5).toBeDefined();
    expect(hitAtLocal5?.speaker).toBe("Echo");
    expect(hitAtLocal5?.text).toContain("UNRELATED_LATER_QUOTE_AT_LOCAL_FIVE");
  });

  it("propagates MemoryReceiptPersistenceError across Influence, Werewolf, and executeModelInvocation without lexical fallback or model failover", async () => {
    const { MemoryReceiptPersistenceError } = await import("../seat-memory-index");
    const { createWerewolfSeatToolBridge } = await import("../werewolf/seat-tool-bridge");
    const { startWerewolf, werewolfConfig, replayWerewolf, observeWerewolf } = await import(
      "../werewolf"
    );

    const gs = new GameState([...CAST], { gameId: "receipt-fence-game" });
    gs.startRound();
    const ctx: PhaseContext = {
      gameId: "receipt-fence-game",
      round: 1,
      phase: Phase.VOTE,
      selfId: "atlas-id",
      selfName: "Atlas",
      alivePlayers: [...CAST],
      publicMessages: [],
      mingleMessages: [],
      seatAuthorizedTranscript: [
        {
          entrySequence: 1,
          round: 1,
          phase: Phase.LOBBY,
          timestamp: 1000,
          from: "Mira",
          speakerPlayerId: "mira-id",
          audiencePlayerIds: [],
          scope: "public",
          text: "Atlas alliance pact.",
        },
      ],
    };

    const influenceBridge = createSeatToolBridge({
      selfId: "atlas-id",
      selfName: "Atlas",
      allPlayers: [...CAST],
      phaseContext: ctx,
      beliefLedger: createOpeningBeliefLedger(),
      externalMemorySearch: async () => {
        throw new MemoryReceiptPersistenceError("spend insert failed");
      },
    });
    await expect(
      influenceBridge.execute("search_memory", {
        query: "alliance",
        speakerName: null,
        mentionsName: null,
        round: null,
        scope: null,
      }),
    ).rejects.toBeInstanceOf(MemoryReceiptPersistenceError);

    // Werewolf seat tool bridge must also rethrow MemoryReceiptPersistenceError (never degrade to ok:true)
    const wwPlayers = [
      { id: "w0", name: "Atlas", personality: "Calm", backstory: "", strategy: "", avatarUrl: null },
      { id: "w1", name: "Mira", personality: "Warm", backstory: "", strategy: "", avatarUrl: null },
      { id: "w2", name: "Vera", personality: "Sharp", backstory: "", strategy: "", avatarUrl: null },
      { id: "w3", name: "Sage", personality: "Quiet", backstory: "", strategy: "", avatarUrl: null },
      { id: "w4", name: "Nyx", personality: "Bold", backstory: "", strategy: "", avatarUrl: null },
      { id: "w5", name: "Kael", personality: "Alert", backstory: "", strategy: "", avatarUrl: null },
      { id: "w6", name: "Lyra", personality: "Direct", backstory: "", strategy: "", avatarUrl: null },
      { id: "w7", name: "Wren", personality: "Patient", backstory: "", strategy: "", avatarUrl: null },
    ];
    const wwStart = startWerewolf("ww-receipt-fence", wwPlayers, werewolfConfig("two_wolves"), "seed");
    const wwState = replayWerewolf([wwStart]);
    const wwObs = observeWerewolf(wwState, "w0");
    const wwBridge = createWerewolfSeatToolBridge({
      observation: wwObs,
      beliefLedger: { version: 1, posture: "", entries: [], revision: 0 },
      externalSearch: async () => {
        throw new MemoryReceiptPersistenceError("ww spend insert failed");
      },
    });
    await expect(
      wwBridge.execute(
        "search_memory",
        JSON.stringify({
          query: "wolf",
          speakerName: null,
          mentionsName: null,
          day: null,
          scope: null,
        }),
      ),
    ).rejects.toBeInstanceOf(MemoryReceiptPersistenceError);

    // executeModelInvocation must immediately rethrow MemoryReceiptPersistenceError without failing over to fallback runtime!
    let fallbackCalls = 0;
    const OpenAICtor = (await import("openai")).default;
    const primaryClient = new OpenAICtor({
      apiKey: "test-key",
      baseURL: "https://example.invalid/v1",
      maxRetries: 0,
      fetch: async () =>
        new Response(
          JSON.stringify({
            id: "chatcmpl-receipt-fence",
            choices: [
              {
                index: 0,
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "call_mem_1",
                      type: "function",
                      function: {
                        name: "search_memory",
                        arguments: JSON.stringify({ query: "alliance" }),
                      },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 15, total_tokens: 115 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    const fallbackClient = new OpenAICtor({
      apiKey: "test-key",
      baseURL: "https://example.invalid/v1",
      maxRetries: 0,
      fetch: async () => {
        fallbackCalls += 1;
        return new Response("{}", { status: 200 });
      },
    });
    const entry = modelCatalogEntryById("katana:glm-5-2")!;
    const primaryRuntime: LlmProviderRuntime = {
      adapter: createProviderAdapter("katana", primaryClient),
      catalogId: entry.id,
      providerProfileId: "katana",
      modelId: entry.modelId,
      modelCapabilities: entry.capabilities,
      reasoningPolicy: "low",
      position: 0,
      role: "primary",
    };
    const fallbackRuntime: LlmProviderRuntime = {
      ...primaryRuntime,
      adapter: createProviderAdapter("katana", fallbackClient),
      position: 1,
      role: "fallback",
    };
    const call = new ProviderExecutionCoordinator().startCall({
      actor: { id: "atlas-id", name: "Atlas", role: "player" },
      action: "vote",
      phase: Phase.VOTE,
      round: 1,
      semantic: {
        version: 1,
        kind: "phase_call",
        phase: Phase.VOTE,
        round: 1,
        canonicalEventSequence: 9,
        callSlot: 1,
      },
    });
    await expect(
      executeModelInvocation({
        call,
        runtimes: [primaryRuntime, fallbackRuntime],
        maxAttempts: 2,
        invocation: {
          messages: [{ role: "user", content: "Vote." }],
          result: { kind: "text" },
          outputTokenLimit: 256,
          toolExecutor: {
            maxToolRounds: 1,
            tools: [
              {
                name: "search_memory",
                description: "Search",
                parameters: {
                  type: "object",
                  properties: { query: { type: "string" } },
                  required: ["query"],
                  additionalProperties: false,
                },
              },
            ],
            executeTool: async () => {
              throw new MemoryReceiptPersistenceError("local spend write failed");
            },
          },
        },
        validate: (outcome) => ({ status: "usable", value: outcome }),
      }),
    ).rejects.toBeInstanceOf(MemoryReceiptPersistenceError);
    expect(fallbackCalls).toBe(0);
  });

  it("restricts simulate_tally jury ballots to seated jurors and endgame_exit ballots to remaining players", () => {
    const ctx: PhaseContext = {
      gameId: "jury-tally-fence",
      round: 4,
      phase: Phase.JURY_VOTE,
      selfId: "vera-id",
      selfName: "Vera",
      alivePlayers: [
        { id: "atlas-id", name: "Atlas" },
        { id: "mira-id", name: "Mira" },
      ],
      finalists: ["atlas-id", "mira-id"],
      jury: [
        { playerId: "vera-id", playerName: "Vera", eliminatedRound: 2 },
        { playerId: "sage-id", playerName: "Sage", eliminatedRound: 3 },
      ],
      publicMessages: [],
      mingleMessages: [],
    };

    const bridge = createSeatToolBridge({
      selfId: "vera-id",
      selfName: "Vera",
      phaseContext: ctx,
      allPlayers: [...CAST],
      beliefLedger: createOpeningBeliefLedger(),
    });
    const juryRaw = bridge.execute("simulate_tally", {
      mode: "jury",
      ballots: [
        { voterName: "Vera", targetName: "Atlas", polarity: null },
        { voterName: "Sage", targetName: "Mira", polarity: null },
        { voterName: "Atlas", targetName: "Atlas", polarity: null },
        { voterName: "Nyx", targetName: "Atlas", polarity: null },
      ],
      candidateNames: null,
    });
    const juryParsed = JSON.parse(juryRaw) as {
      ok: boolean;
      eligibleTargets: string[];
      eligibleVoters: string[];
      totals: Array<{ player: string; votes: number }>;
      outcome: string;
      projectedSelected: string | null;
      warnings: string[];
    };
    expect(juryParsed.ok).toBe(true);
    expect(juryParsed.eligibleTargets).toEqual(["Atlas", "Mira"]);
    expect(juryParsed.eligibleVoters).toEqual(["Vera", "Sage"]);
    expect(juryParsed.totals).toEqual([
      { player: "Atlas", votes: 1 },
      { player: "Mira", votes: 1 },
    ]);
    expect(juryParsed.outcome).toBe("tie");
    expect(juryParsed.projectedSelected).toBeNull();
    expect(juryParsed.warnings.some((w) => w.includes("Finalist Atlas cannot cast a jury ballot"))).toBe(true);
    expect(juryParsed.warnings.some((w) => w.includes("Voter Nyx is not an active juror"))).toBe(true);

    const exitRaw = bridge.execute("simulate_tally", {
      mode: "endgame_exit",
      ballots: [
        { voterName: "Atlas", targetName: "Mira", polarity: null },
        { voterName: "Vera", targetName: "Atlas", polarity: null },
      ],
      candidateNames: null,
    });
    const exitParsed = JSON.parse(exitRaw) as {
      ok: boolean;
      totals: Array<{ player: string; votes: number }>;
      outcome: string;
      projectedSelected: string | null;
      warnings: string[];
    };
    expect(exitParsed.ok).toBe(true);
    expect(exitParsed.totals).toEqual([
      { player: "Atlas", votes: 0 },
      { player: "Mira", votes: 1 },
    ]);
    expect(exitParsed.outcome).toBe("clear");
    expect(exitParsed.projectedSelected).toBe("Mira");
    expect(exitParsed.warnings.some((w) => w.includes("Exited player Vera cannot cast an endgame exit ballot"))).toBe(true);

    // Council & Two Names mid-game after Nyx has been eliminated:
    const midGameBridge = createSeatToolBridge({
      selfId: "atlas-id",
      selfName: "Atlas",
      phaseContext: {
        gameId: "mid-game-tally-fence",
        round: 2,
        phase: Phase.COUNCIL,
        selfId: "atlas-id",
        selfName: "Atlas",
        empoweredId: "atlas-id",
        alivePlayers: [
          { id: "atlas-id", name: "Atlas" },
          { id: "mira-id", name: "Mira" },
          { id: "vera-id", name: "Vera" },
          { id: "sage-id", name: "Sage" },
        ],
        councilCandidates: ["vera-id", "sage-id"],
        publicMessages: [],
        mingleMessages: [],
      },
      allPlayers: [...CAST],
      beliefLedger: createOpeningBeliefLedger(),
    });

    const councilRaw = midGameBridge.execute("simulate_tally", {
      mode: "council",
      ballots: [
        { voterName: "Mira", targetName: "Vera", polarity: null },
        { voterName: "Nyx", targetName: "Sage", polarity: null },
      ],
      candidateNames: null,
    });
    const councilParsed = JSON.parse(councilRaw) as {
      ok: boolean;
      totals: Array<{ player: string; votes: number }>;
      outcome: string;
      projectedSelected: string | null;
      warnings: string[];
    };
    expect(councilParsed.ok).toBe(true);
    expect(councilParsed.totals).toEqual([
      { player: "Vera", votes: 1 },
      { player: "Sage", votes: 0 },
    ]);
    expect(councilParsed.outcome).toBe("clear");
    expect(councilParsed.projectedSelected).toBe("Vera");
    expect(
      councilParsed.warnings.some((w) => w.includes("Exited player Nyx cannot cast a Council vote")),
    ).toBe(true);

    const twoNamesRaw = midGameBridge.execute("simulate_tally", {
      mode: "two_names",
      ballots: [
        { voterName: "Mira", targetName: "Vera", polarity: null },
        { voterName: "Nyx", targetName: "Sage", polarity: null },
      ],
      candidateNames: ["Vera", "Sage"],
    });
    const twoNamesParsed = JSON.parse(twoNamesRaw) as {
      ok: boolean;
      totals: Array<{ player: string; votes: number }>;
      outcome: string;
      projectedEliminated: string | null;
      warnings: string[];
    };
    expect(twoNamesParsed.ok).toBe(true);
    expect(twoNamesParsed.totals).toEqual([
      { player: "Vera", votes: 1 },
      { player: "Sage", votes: 0 },
    ]);
    expect(twoNamesParsed.outcome).toBe("clear");
    expect(twoNamesParsed.projectedEliminated).toBe("Vera");
    expect(
      twoNamesParsed.warnings.some((w) => w.includes("Exited player Nyx cannot cast a Two Names ballot")),
    ).toBe(true);
  });
});
