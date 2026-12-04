import { ProviderDeferredError } from "../provider-execution";
import { advanceConversation, beginConversation, conversationPrompt } from "../open-conversation";
import { ContextBuilder } from "../context-builder";
import { GameState } from "../game-state";
import { TranscriptLogger } from "../transcript-logger";
import { describe, expect, it, mock } from "bun:test";
import type OpenAI from "openai";
import { AGENT_TOOL_SEMANTIC_ACTION_IDS, InfluenceAgent } from "../agent";
import type { AllianceActionOpportunity as PublicAllianceActionOpportunity } from "../index";
import { TemplateHouseInterviewer } from "../house-interviewer";
import type {
  PhaseContext,
  PlayerContinuityCapsule,
  PrivateDecisionTrace,
  RecallPlan,
} from "../game-runner";
import type { PlayerBeliefLedger } from "../game-runner.types";
import { parsePlayerContinuityCapsule } from "../player-continuity";
import { COGNITION_LIMITS, COGNITION_TURN_TOOL_PROPERTIES } from "../player-belief-ledger";
import { Phase } from "../types";
import { modelCatalogEntryById } from "../model-catalog";
import { ruleSheetForFormat } from "../format-pressure";
import { LAUNCH_FORMAT_IDS, displayNameForFormat } from "../format-presentation-metadata";
import {
  compileRecallPlan,
  emptyRecallContinuitySnapshot,
  estimateTokensFromChars,
  renderHistoricalEvidenceSection,
} from "../context-recall-plan";
import {
  getRecallBaselineCase,
  RECALL_BASELINE_CORPUS,
} from "./fixtures/recall-baseline/late-game-corpus";
import { MockAgent } from "./mock-agent";
import { resolveActionStrategyCandidate } from "../phases/phase-runner-context";
import {
  ProviderAcceptedValueIntegrityError,
  ProviderAttemptError,
  ProviderCallBudgetExhaustedError,
  ProviderCircuitOpenError,
  type ProviderAttemptRecord,
} from "../provider-execution";
import { createProviderAdapter } from "../provider-adapters";

function makeContext(phase: Phase = Phase.VOTE): PhaseContext {
  return {
    gameId: "game-1",
    round: 1,
    phase,
    selfId: "atlas-id",
    selfName: "Atlas",
    alivePlayers: [
      { id: "atlas-id", name: "Atlas" },
      { id: "mira-id", name: "Mira" },
      { id: "vera-id", name: "Vera" },
    ],
    publicMessages: [],
    mingleMessages: [],
  };
}

async function rejectedProviderAttempt(
  promise: Promise<unknown>,
): Promise<ProviderAttemptError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ProviderAttemptError);
    return error as ProviderAttemptError;
  }
  throw new Error("Expected provider attempt rejection");
}

// U2 execution note: treat prompt rendering as behavior. No-Whisper assertions for current Mingle surfaces.
describe("Mingle prompt and tool vocabulary guard (no current Whisper leakage)", () => {
  it("current Mingle tool names contain no Whisper terms", () => {
    const toolNames = ["form_mingle_intent", "conversation_turn"];
    expect(toolNames).toContain("form_mingle_intent");
    expect(toolNames).toContain("conversation_turn");
    for (const toolName of toolNames) {
      expect(toolName.toLowerCase()).not.toContain("whisper");
    }
  });

  it("registers every exact agent tool action once", () => {
    expect(new Set(AGENT_TOOL_SEMANTIC_ACTION_IDS).size)
      .toBe(AGENT_TOOL_SEMANTIC_ACTION_IDS.length);
    expect(AGENT_TOOL_SEMANTIC_ACTION_IDS).toEqual(expect.arrayContaining([
      "whispers",
      "mingle-intent",
      "alliance-action",
      "alliance-huddle-turn",
      "mingle-turn",
      "vote",
      "candidate-selection",
      "power",
      "council-vote",
      "format-pick",
      "format-save-or-eliminate-ballot",
      "format-vote-bomb-ballot",
      "format-majority-elimination-ballot",
      "format-even-votes-ballot",
      "format-restricted-history-ballot",
      "format-two-names-initial-names",
      "format-two-names-override",
      "format-two-names-replacement",
      "format-two-names-ballot",
      "format-two-names-tiebreak",
      "format-two-names-plea",
      "bounce-pointer",
      "format-safety-bounce-vote",
      "format-tiebreak",
      "elimination-vote",
      "accusation",
      "jury-question",
      "jury-vote",
    ]));
  });
});

function makeOpenAIStub(requests: Array<Record<string, unknown>>): OpenAI {
  return makeToolOpenAIStub(requests, "cast_votes", {
    message: "Mira.",
    empower: "Mira",
    posture: null, tacticalNote: null, beliefUpdates: [],
  });
}

function recordResponsesRequest(
  requests: Array<Record<string, unknown>>,
  params: Record<string, unknown>,
): void {
  requests.push({ ...params, nativeRequest: params, messages: [
    ...(typeof params.instructions === "string" ? [{role: "system", content: params.instructions}] : []),
    ...(typeof params.input === "string" ? [{role: "user", content: params.input}] : Array.isArray(params.input) ? params.input : []),
  ] });
}

const SEAT_TOOL_NAMES = new Set([
  "search_memory",
  "lookup_player_dossier",
  "lookup_round_facts",
  "simulate_tally",
]);

function schemaFormat(request: Record<string, unknown> | undefined): { name: string; strict: boolean; schema: Record<string, unknown> } {
  if (request?.tools !== undefined) {
    const tools = request.tools as Array<{ name?: string; function?: { name?: string } }>;
    for (const tool of tools) {
      const name = tool.name ?? tool.function?.name ?? "";
      expect(SEAT_TOOL_NAMES.has(name)).toBe(true);
    }
  }
  expect(request?.tool_choice).toBeUndefined();
  const format = (request?.text as {format?: unknown} | undefined)?.format
    ?? (request?.response_format as {json_schema?: unknown} | undefined)?.json_schema;
  expect(format).toBeDefined();
  return format as {name: string; strict: boolean; schema: Record<string, unknown>};
}

function makeToolOpenAIStub(
  requests: Array<Record<string, unknown>>,
  toolName: string,
  args: Record<string, unknown>,
  reasoningContent?: string,
): OpenAI {
  return {
    responses: {
      create: async (params: Record<string, unknown>) => {
        recordResponsesRequest(requests, params);
        return {
          id: `response-${requests.length}`,
          object: "response",
          status: "completed",
          output: [
            ...(reasoningContent
              ? [{
                  id: `reasoning-${requests.length}`,
                  type: "reasoning",
                  summary: [{ type: "summary_text", text: reasoningContent }],
                }]
              : []),
            { type: "message", role: "assistant", content: [{ type: "output_text", text: JSON.stringify(args) }] },
          ],
        };
      },
    },
    chat: {
      completions: {
        create: async (params: Record<string, unknown>) => {
          requests.push(params);
          return {
            choices: [
              {
                finish_reason: "stop",
                message: { role: "assistant", ...(reasoningContent !== undefined && { reasoning_content: reasoningContent }), content: JSON.stringify(args) },
              },
            ],
          };
        },
      },
    },
  } as unknown as OpenAI;
}

function makeToolSequenceOpenAIStub(
  requests: Array<Record<string, unknown>>,
  responses: Array<{ toolName: string; args: Record<string, unknown>; reasoningContent?: string }>,
): OpenAI {
  return {
    responses: {
      create: async (params: Record<string, unknown>) => {
        recordResponsesRequest(requests, params);
        const response = responses[Math.min(requests.length - 1, responses.length - 1)];
        if (!response) throw new Error("No tool response configured");
        return {
          id: `response-${requests.length}`,
          object: "response",
          status: "completed",
          output: [
            ...(response.reasoningContent
              ? [{
                  id: `reasoning-${requests.length}`,
                  type: "reasoning",
                  summary: [{ type: "summary_text", text: response.reasoningContent }],
                }]
              : []),
            { type: "message", role: "assistant", content: [{ type: "output_text", text: JSON.stringify(response.args) }] },
          ],
        };
      },
    },
    chat: {
      completions: {
        create: async (params: Record<string, unknown>) => {
          requests.push(params);
          const response = responses[Math.min(requests.length - 1, responses.length - 1)];
          if (!response) throw new Error("No tool response configured");
          return {
            choices: [
              {
                finish_reason: "stop",
                message: { role: "assistant", ...(response.reasoningContent !== undefined && { reasoning_content: response.reasoningContent }), content: JSON.stringify(response.args) },
              },
            ],
          };
        },
      },
    },
  } as unknown as OpenAI;
}

function makeTextOpenAIStub(
  requests: Array<Record<string, unknown>>,
  content: string,
): OpenAI {
  return makeTextSequenceOpenAIStub(requests, [content]);
}

function makeTextSequenceOpenAIStub(
  requests: Array<Record<string, unknown>>,
  contents: Array<string | { content: string; reasoningContent?: string }>,
): OpenAI {
  return {
    responses: {
      create: async (params: Record<string, unknown>) => {
        recordResponsesRequest(requests, params);
        const entry = contents[Math.min(requests.length - 1, contents.length - 1)] ?? "";
        const content = typeof entry === "string" ? entry : entry.content;
        const reasoningContent = typeof entry === "string" ? undefined : entry.reasoningContent;
        return {
          id: `response-${requests.length}`,
          object: "response",
          status: "completed",
          output_text: content,
          output: [
            ...(reasoningContent
              ? [{
                  id: `reasoning-${requests.length}`,
                  type: "reasoning",
                  summary: [{ type: "summary_text", text: reasoningContent }],
                }]
              : []),
            {
              id: `message-${requests.length}`,
              type: "message",
              role: "assistant",
              status: "completed",
              content: [{ type: "output_text", text: content }],
            },
          ],
        };
      },
    },
    chat: {
      completions: {
        create: async (params: Record<string, unknown>) => {
          requests.push(params);
          const entry = contents[Math.min(requests.length - 1, contents.length - 1)] ?? "";
          const content = typeof entry === "string" ? entry : entry.content;
          const reasoningContent = typeof entry === "string" ? undefined : entry.reasoningContent;
          return {
            choices: [
              {
                finish_reason: "stop",
                message: {
                  role: "assistant",
                  content,
                  ...(reasoningContent !== undefined && { reasoning_content: reasoningContent }),
                },
              },
            ],
          };
        },
      },
    },
  } as unknown as OpenAI;
}

function makeResponsesOpenAIStub(
  requests: Array<Record<string, unknown>>,
  outputText: string,
  reasoningSummary: string,
  toolCall?: { name: string; args: Record<string, unknown> },
): OpenAI {
  return {
    responses: {
      create: async (params: Record<string, unknown>) => {
        requests.push(params);
        return {
          id: "resp-test",
          object: "response",
          status: "completed",
          service_tier: "flex",
          output_text: outputText,
          output: [
            {
              id: "rs-test",
              type: "reasoning",
              summary: [
                {
                  type: "summary_text",
                  text: reasoningSummary,
                },
              ],
            },
            ...(toolCall
              ? [{ type: "message", role: "assistant", content: [{ type: "output_text", text: JSON.stringify(toolCall.args) }] }]
              : [{
                  id: "msg-test",
                  type: "message",
                  role: "assistant",
                  status: "completed",
                  content: [
                    {
                      type: "output_text",
                      text: outputText,
                    },
                  ],
                }]),
          ],
          usage: {
            input_tokens: 10,
            input_tokens_details: { cached_tokens: 2, cache_write_tokens: 3 },
            output_tokens: 20,
            output_tokens_details: { reasoning_tokens: 7 },
            total_tokens: 30,
          },
        };
      },
    },
    chat: {
      completions: {
        create: async () => {
          throw new Error("Chat completions should not be used when Responses summaries are enabled");
        },
      },
    },
  } as unknown as OpenAI;
}

function makeJsonFallbackRetryStub(requests: Array<Record<string, unknown>>): OpenAI {
  return {
    responses: {
      create: async (params: Record<string, unknown>) => {
        recordResponsesRequest(requests, params);
        const content = requests.length === 1
          ? ""
          : JSON.stringify({
              message: "Mira.",
              empower: "Mira",
              posture: null, tacticalNote: null, beliefUpdates: [],
            });
        return {
          id: `response-${requests.length}`,
          object: "response",
          status: "completed",
          output_text: content,
          output: content
            ? [{
                id: `message-${requests.length}`,
                type: "message",
                role: "assistant",
                status: "completed",
                content: [{ type: "output_text", text: content }],
              }]
            : [],
        };
      },
    },
    chat: {
      completions: {
        create: async (params: Record<string, unknown>) => {
          requests.push(params);
          if (requests.length === 1) {
            return {
              choices: [
                {
                  finish_reason: "length",
                  message: { role: "assistant", content: "" },
                },
              ],
            };
          }

          return {
            choices: [
              {
                finish_reason: "stop",
                message: {
                  role: "assistant",
                  content: JSON.stringify({
                    message: "Mira.",
                    empower: "Mira",
                    posture: null, tacticalNote: null, beliefUpdates: [],
                  }),
                },
              },
            ],
          };
        },
      },
    },
  } as unknown as OpenAI;
}

function makeRejectingOpenAIStub(
  requests: Array<Record<string, unknown>>,
  error = new Error("forced failure"),
  requestOptions?: Array<Record<string, unknown>>,
): OpenAI {
  const reject = async (
    params: Record<string, unknown>,
    options?: Record<string, unknown>,
  ) => {
    requests.push(params);
    if (requestOptions) requestOptions.push(options ?? {});
    throw error;
  };
  return {
    responses: {
      create: reject,
    },
    chat: {
      completions: {
        create: reject,
      },
    },
  } as unknown as OpenAI;
}

describe("sealed-elim agent decision surface", () => {
  it("gives MockAgent a deterministic legal Majority Elimination ballot and menu pick", async () => {
    const agent = new MockAgent("atlas-id", "Atlas");
    const context = makeContext(Phase.FORMAT_RESOLVE);

    const pick = await agent.pickRoundFormat(context, ["majority_elimination", "vote_bomb"]);
    const ballot = await agent.getMajorityEliminationBallot(
      context,
      context.alivePlayers.map((player) => player.id),
    );

    expect(pick).toMatchObject({
      formatId: "majority_elimination",
      decisionSource: "llm",
      fallbackReason: null,
    });
    expect(ballot).toMatchObject({
      targetId: "mira-id",
      decisionSource: "llm",
      fallbackReason: null,
    });
    expect(ballot.targetId).not.toBe(agent.id);
  });

  it("defers unavailable required decisions without phase-owned fallback", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeRejectingOpenAIStub(requests),
      "gpt-5-nano",
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    await expect(agent.getMajorityEliminationBallot(
      makeContext(Phase.FORMAT_RESOLVE),
      ["atlas-id", "mira-id", "vera-id"],
    )).rejects.toBeInstanceOf(ProviderDeferredError);
    expect(requests).toHaveLength(2);
  });

  it("uses a distinct strict Majority Elimination tool and most-votes rule sheet", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const traces: PrivateDecisionTrace[] = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolOpenAIStub(requests, "highest_count_ballot", {
        message: "Mira.",
        target: "Vera",
        posture: null,
        tacticalNote: "Keep Vera as the standing target after committing this vote.",
        beliefUpdates: [],
      }),
      "gpt-5-nano",
      undefined,
      undefined,
      {
        privateTraceSink: (trace) => {
          traces.push(trace);
        },
      },
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);
    const context: PhaseContext = {
      ...makeContext(Phase.FORMAT_RESOLVE),
      formatPressure: {
        empoweredId: "mira-id",
        empoweredName: "Mira",
        offeredFormats: ["majority_elimination", "vote_bomb"],
        selectedFormat: "majority_elimination",
        ruleSheetSummary: ruleSheetForFormat("majority_elimination"),
      },
    };

    const ballot = await agent.getMajorityEliminationBallot(
      context,
      context.alivePlayers.map((player) => player.id),
    );

    expect(ballot).toMatchObject({
      targetId: "vera-id",
      decisionSource: "llm",
      fallbackReason: null,
      tacticalNote: "Keep Vera as the standing target after committing this vote.",
    });
    expect(typeof ballot.decisionId).toBe("string");
    expect(ballot.decisionId).toBe(traces[0]?.decisionId);
    expect(traces[0]?.action).toBe("format-majority-elimination-ballot");
    const request = requests[0]!;
    expect(schemaFormat(request).name)
      .toBe("highest_count_ballot");
    const tool = ([schemaFormat(request)] as unknown as Array<{
        strict?: boolean;
        schema?: {
          properties?: { target?: { enum?: string[] } };
          required?: string[];
          additionalProperties?: boolean;
        };
      }>)[0]!;
    expect(tool.strict).toBe(true);
    expect(tool.schema?.additionalProperties).toBe(false);
    expect(tool.schema?.required).toEqual(
      expect.arrayContaining(["message", "target", "posture", "tacticalNote", "beliefUpdates"]),
    );
    expect(tool.schema?.required).not.toContain("decisionLog");
    expect(tool.schema?.properties?.target?.enum).toEqual(["Mira", "Vera"]);

    const prompt = (request.messages as Array<{ content: string }>).at(-1)?.content ?? "";
    expect(prompt).toContain("Highest Count");
    expect(prompt).toContain(ruleSheetForFormat("majority_elimination"));
    expect(prompt.toLowerCase()).toContain("most votes");
    expect(prompt.toLowerCase()).toContain("all remaining contestants, including the empowered contestant");
    expect(prompt).toContain("The Short List");
    expect(prompt).toContain("fewest-positive");
    expect(prompt).toContain("Safety Bounce");
    expect(prompt).toContain("vulnerable pool");
    expect(prompt).not.toContain("Use the short_list_ballot tool");
  });

  it("uses a distinct strict Even Votes tool and parity strategy", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const traces: PrivateDecisionTrace[] = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolOpenAIStub(requests, "even_votes_ballot", {
        message: "Mira.",
        target: "Vera",
        posture: null,
        tacticalNote: "Put Vera onto the lethal highest even total.",
        beliefUpdates: [],
      }),
      "gpt-5-nano",
      undefined,
      undefined,
      {
        privateTraceSink: (trace) => {
          traces.push(trace);
        },
      },
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);
    const context: PhaseContext = {
      ...makeContext(Phase.FORMAT_RESOLVE),
      formatPressure: {
        empoweredId: "mira-id",
        empoweredName: "Mira",
        offeredFormats: ["even_votes", "vote_bomb"],
        selectedFormat: "even_votes",
        ruleSheetSummary: ruleSheetForFormat("even_votes"),
      },
    };

    const ballot = await agent.getEvenVotesBallot(
      context,
      context.alivePlayers.map((player) => player.id),
    );

    expect(ballot).toMatchObject({
      targetId: "vera-id",
      decisionSource: "llm",
      fallbackReason: null,
      tacticalNote: "Put Vera onto the lethal highest even total.",
    });
    expect(ballot.decisionId).toBe(traces[0]?.decisionId);
    expect(traces[0]?.action).toBe("format-even-votes-ballot");
    const request = requests[0]!;
    expect(schemaFormat(request).name)
      .toBe("even_votes_ballot");
    const tool = ([schemaFormat(request)] as unknown as Array<{
        schema?: {
          properties?: { tacticalNote?: { description?: string } };
          required?: string[];
        };
      }>)[0]!;
    expect(tool.schema?.properties?.tacticalNote?.description)
      .toBe(COGNITION_TURN_TOOL_PROPERTIES.tacticalNote.description);
    expect(tool.schema?.required).toEqual(
      expect.arrayContaining(["posture", "tacticalNote", "beliefUpdates"]),
    );
    const prompt = (request.messages as Array<{ content: string }>).at(-1)?.content ?? "";
    expect(prompt).toContain(ruleSheetForFormat("even_votes"));
    expect(prompt.toLowerCase()).toContain("parity");
    expect(prompt.toLowerCase()).toContain("including zero");
    expect(prompt.toLowerCase()).toContain("entire field");
  });

  it("includes V2 cognition fields on Even Votes and Restricted History schemas", async () => {
    const context = makeContext(Phase.FORMAT_RESOLVE);
    const scenarios = [
      {
        toolName: "even_votes_ballot",
        invoke: (agent: InfluenceAgent) => agent.getEvenVotesBallot(
          context,
          context.alivePlayers.map((player) => player.id),
        ),
      },
      {
        toolName: "restricted_history_ballot",
        invoke: (agent: InfluenceAgent) => agent.getRestrictedHistoryBallot(context, ["mira-id"]),
      },
    ] as const;

    for (const scenario of scenarios) {
      const requests: Array<Record<string, unknown>> = [];
      const agent = new InfluenceAgent(
        "atlas-id",
        "Atlas",
        "strategic",
        makeToolOpenAIStub(requests, scenario.toolName, {
          message: "Mira.",
          target: "Mira",
          posture: "Use Mira as a bridge while treating Vera as the next direct threat.",
          tacticalNote: null,
          beliefUpdates: [],
        }),
        "gpt-5-nano",
      );
      agent.onGameStart("game-1", context.alivePlayers);

      await scenario.invoke(agent);

      const tool = ([schemaFormat(requests[0])] as unknown as Array<{
          schema?: {
            properties?: Record<string, unknown>;
            required?: string[];
          };
        }>)[0]!;
      expect(tool.schema?.properties).toHaveProperty("posture");
      expect(tool.schema?.properties).toHaveProperty("tacticalNote");
      expect(tool.schema?.properties).toHaveProperty("beliefUpdates");
      expect(tool.schema?.properties).not.toHaveProperty("strategyDelta");
      expect(tool.schema?.required).toEqual(
        expect.arrayContaining(["posture", "tacticalNote", "beliefUpdates"]),
      );
    }
  });

  it("rejects illegal sealed-elim targets before tracing or phase repair", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const traces: PrivateDecisionTrace[] = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolSequenceOpenAIStub(requests, [
        {
          toolName: "highest_count_ballot",
          args: {
            message: "Mira.",
            target: "Nobody",
          },
        },
        {
          toolName: "short_list_ballot",
          args: {
            message: "Mira.",
            target: "Nobody",
          },
        },
        {
          toolName: "even_votes_ballot",
          args: {
            message: "Mira.",
            target: "Nobody",
          },
        },
      ]),
      "gpt-5-nano",
      undefined,
      undefined,
      {
        structuredCallMaxAttempts: 1,
        privateTraceSink: (trace) => {
          traces.push(trace);
        },
      },
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);
    const context = makeContext(Phase.FORMAT_RESOLVE);
    const aliveIds = context.alivePlayers.map((player) => player.id);

    const errors = [
      await rejectedProviderAttempt(agent.getMajorityEliminationBallot(context, aliveIds)),
      await rejectedProviderAttempt(agent.getVoteBombBallot(context, aliveIds)),
      await rejectedProviderAttempt(agent.getEvenVotesBallot(context, aliveIds)),
    ];

    expect(errors.map((error) => error.record.outcome.kind)).toEqual([
      "malformed_output",
      "malformed_output",
      "malformed_output",
    ]);
    expect(traces).toEqual([]);
  });
});

describe("Two Names agent decision surface", () => {
  const context: PhaseContext = {
    ...makeContext(Phase.FORMAT_RESOLVE),
    alivePlayers: [
      { id: "atlas-id", name: "Atlas" },
      { id: "mira-id", name: "Mira" },
      { id: "vera-id", name: "Vera" },
      { id: "nyx-id", name: "Nyx" },
      { id: "sage-id", name: "Sage" },
    ],
    empoweredId: "atlas-id",
    formatPressure: {
      empoweredId: "atlas-id",
      empoweredName: "Atlas",
      offeredFormats: ["two_names", "vote_bomb"],
      selectedFormat: "two_names",
      ruleSheetSummary: ruleSheetForFormat("two_names"),
    },
  };

  it("gives MockAgent a complete deterministic legal contract", async () => {
    const agent = new MockAgent("atlas-id", "Atlas");
    const initial = await agent.getTwoNamesInitialNames(
      context,
      ["mira-id", "vera-id", "nyx-id", "sage-id"],
    );
    const override = await agent.getTwoNamesOverride(
      context,
      [initial.firstNomineeId, initial.secondNomineeId],
    );
    const replacement = await agent.getTwoNamesReplacement(context, ["nyx-id", "sage-id"]);
    const ballot = await agent.getTwoNamesBallot(context, ["mira-id", "vera-id"]);
    const tiebreak = await agent.breakTwoNamesTie(context, ["mira-id", "vera-id"]);
    const plea = await agent.getTwoNamesPlea(context, ["atlas-id", "mira-id"]);

    expect(initial).toMatchObject({ firstNomineeId: "mira-id", secondNomineeId: "vera-id" });
    expect(override).toMatchObject({ action: "decline", removedNomineeId: null });
    expect(replacement.targetId).toBe("nyx-id");
    expect(ballot.targetId).toBe("mira-id");
    expect(tiebreak.targetId).toBe("mira-id");
    expect(plea.message).toContain("Atlas");
  });

  it("uses distinct strict tools and exact request-local choices", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const traces: PrivateDecisionTrace[] = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolSequenceOpenAIStub(requests, [
        {
          toolName: "two_names_initial_names",
          args: { message: "Here is my decision.", thinking: "Name the pair.", first: "Mira", second: "Vera", posture: null, tacticalNote: null, beliefUpdates: [] },
        },
        {
          toolName: "two_names_override",
          args: { message: "Here is my decision.", thinking: "Use it.", useOverride: true, removed: "Vera", posture: null, tacticalNote: null, beliefUpdates: [] },
        },
        {
          toolName: "two_names_replacement",
          args: { message: "Here is my decision.", thinking: "Bring in Nyx.", target: "Nyx", posture: null, tacticalNote: null, beliefUpdates: [] },
        },
        {
          toolName: "two_names_ballot",
          args: { message: "Mira.", target: "Mira", posture: null, tacticalNote: null, beliefUpdates: [] },
        },
        {
          toolName: "two_names_tiebreak",
          args: { thinking: "End the tie.", message: "Mira.", target: "Nyx", posture: null, tacticalNote: null, beliefUpdates: [] },
        },
      ]),
      "gpt-5-nano",
      undefined,
      undefined,
      { privateTraceSink: (trace) => { traces.push(trace); } },
    );
    agent.onGameStart("game-1", context.alivePlayers);

    expect(await agent.getTwoNamesInitialNames(
      context,
      ["mira-id", "vera-id", "nyx-id", "sage-id"],
    )).toMatchObject({ firstNomineeId: "mira-id", secondNomineeId: "vera-id" });
    expect(await agent.getTwoNamesOverride(context, ["mira-id", "vera-id"]))
      .toMatchObject({ action: "use", removedNomineeId: "vera-id" });
    expect(await agent.getTwoNamesReplacement(context, ["nyx-id", "sage-id"]))
      .toMatchObject({ targetId: "nyx-id" });
    expect(await agent.getTwoNamesBallot(context, ["mira-id", "nyx-id"]))
      .toMatchObject({ targetId: "mira-id" });
    expect(await agent.breakTwoNamesTie(context, ["mira-id", "nyx-id"]))
      .toMatchObject({ targetId: "nyx-id" });

    expect(traces.map((trace) => trace.action)).toEqual([
      "format-two-names-initial-names",
      "format-two-names-override",
      "format-two-names-replacement",
      "format-two-names-ballot",
      "format-two-names-tiebreak",
    ]);
    const tools = requests.map((request) => ([schemaFormat(request)] as unknown as Array<{ name: string; strict?: boolean; schema?: { additionalProperties?: boolean } }>)[0]!);
    expect(tools.map((tool) => tool.name)).toEqual([
      "two_names_initial_names",
      "two_names_override",
      "two_names_replacement",
      "two_names_ballot",
      "two_names_tiebreak",
    ]);
    for (const tool of tools) {
      expect(tool.strict).toBe(true);
      expect(tool.schema?.additionalProperties).toBe(false);
    }
  });

  it("rejects duplicate names, inconsistent Override fields, and illegal targets before tracing", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const traces: PrivateDecisionTrace[] = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolSequenceOpenAIStub(requests, [
        {
          toolName: "two_names_initial_names",
          args: { message: "Here is my decision.", thinking: "Duplicate.", first: "Mira", second: "Mira", posture: null, tacticalNote: null, beliefUpdates: [] },
        },
        {
          toolName: "two_names_override",
          args: { message: "Here is my decision.", thinking: "Contradict.", useOverride: false, removed: "Mira", posture: null, tacticalNote: null, beliefUpdates: [] },
        },
        {
          toolName: "two_names_ballot",
          args: { message: "Mira.", target: "Sage", posture: null, tacticalNote: null, beliefUpdates: [] },
        },
      ]),
      "gpt-5-nano",
      undefined,
      undefined,
      {
        structuredCallMaxAttempts: 1,
        privateTraceSink: (trace) => { traces.push(trace); },
      },
    );
    agent.onGameStart("game-1", context.alivePlayers);

    const errors = [
      await rejectedProviderAttempt(agent.getTwoNamesInitialNames(
        context,
        ["mira-id", "vera-id", "nyx-id", "sage-id"],
      )),
      await rejectedProviderAttempt(agent.getTwoNamesOverride(context, ["mira-id", "vera-id"])),
      await rejectedProviderAttempt(agent.getTwoNamesBallot(context, ["mira-id", "vera-id"])),
    ];
    expect(errors.map((error) => error.record.outcome.kind)).toEqual([
      "malformed_output",
      "malformed_output",
      "malformed_output",
    ]);
    expect(traces).toEqual([]);
  });

  it("defers unavailable required decisions without phase-owned fallback", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeRejectingOpenAIStub(requests),
      "gpt-5-nano",
    );
    agent.onGameStart("game-1", context.alivePlayers);

    await expect(agent.getTwoNamesInitialNames(
      context,
      ["mira-id", "vera-id", "nyx-id", "sage-id"],
    )).rejects.toBeInstanceOf(ProviderDeferredError);
    expect(requests).toHaveLength(2);
  });
});

describe("InfluenceAgent structured output mode", () => {
  it("records explicit null V2 cognition fields as no change", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolOpenAIStub(requests, "cast_votes", {
        message: "Mira.",
        empower: "Mira",
        posture: null,
        tacticalNote: null,
        beliefUpdates: [],
      }),
      "gpt-5-nano",
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    const votes = await agent.getVotes(makeContext(Phase.VOTE));
    const result = resolveActionStrategyCandidate(agent, votes, true);

    expect(votes.empowerTarget).toBe("mira-id");
    expect(votes.posture).toBeNull();
    expect(votes.tacticalNote).toBeNull();
    expect(votes.beliefUpdates).toEqual([]);
    expect(result).toMatchObject({
      status: "no_change",
      previousRevision: 0,
      resultingRevision: 0,
    });
    expect(agent.getBeliefLedger()).toMatchObject({
      version: 1,
      posture: null,
      revision: 0,
      entries: [],
    });
  });

  it("keeps a legal action and records no change for literal-null cognition strings", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolOpenAIStub(requests, "cast_votes", {
        message: "Mira.",
        empower: "Mira",
        posture: "null",
        tacticalNote: "null",
        beliefUpdates: [],
      }),
      "gpt-5-nano",
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    const votes = await agent.getVotes(makeContext(Phase.VOTE));
    const result = resolveActionStrategyCandidate(agent, votes, true);

    expect(votes.empowerTarget).toBe("mira-id");
    expect(requests).toHaveLength(1);
    expect(result).toMatchObject({
      status: "no_change",
      previousRevision: 0,
      resultingRevision: 0,
    });
    expect(agent.getBeliefLedger().revision).toBe(0);
  });

  it("keeps a legal action when its tactical note is oversized and clamps cleanly without retrying", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolOpenAIStub(requests, "cast_votes", {
        message: "Mira.",
        empower: "Mira",
        posture: null,
        tacticalNote: "x".repeat(COGNITION_LIMITS.tacticalNoteChars + 25),
        beliefUpdates: [],
      }),
      "gpt-5-nano",
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    const votes = await agent.getVotes(makeContext(Phase.VOTE));
    const result = resolveActionStrategyCandidate(agent, votes, true);

    expect(votes.empowerTarget).toBe("mira-id");
    expect(requests).toHaveLength(1);
    expect(result?.addedTacticalNote?.note.length).toBe(COGNITION_LIMITS.tacticalNoteChars);
  });

  it("rejects an illegal action before its cognition candidate can be accepted", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolOpenAIStub(requests, "cast_votes", {
        message: "Mira.",
        empower: "Atlas",
        posture: "Keep Mira close while I control the format.",
        tacticalNote: null,
        beliefUpdates: [],
      }),
      "gpt-5-nano",
      undefined,
      undefined,
      { structuredCallMaxAttempts: 1 },
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    const error = await rejectedProviderAttempt(agent.getVotes(makeContext(Phase.VOTE)));

    expect(error.record.outcome.kind).toBe("malformed_output");
    expect(agent.getBeliefLedger().revision).toBe(0);
  });

  it("requests and commits V2 posture and beliefUpdates on an accepted action", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolOpenAIStub(requests, "cast_votes", {
        message: "Mira.",
        empower: "Mira",
        posture: "Rebuild around Mira while testing whether Vera is isolated.",
        tacticalNote: null,
        beliefUpdates: [
          {
            player: "Mira",
            stance: "trusted_ally",
            trust: 2,
            commitment: "Reciprocal empower pact",
            threatRead: null,
          },
        ],
      }),
      "gpt-5-nano",
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    const votes = await agent.getVotes(makeContext(Phase.VOTE));
    const requestTool = ([schemaFormat(requests[0])] as unknown as Array<{ schema?: { properties?: Record<string, unknown>; required?: string[] } }>)[0]!;

    expect(requestTool.schema?.properties).toHaveProperty("posture");
    expect(requestTool.schema?.properties).toHaveProperty("tacticalNote");
    expect(requestTool.schema?.properties).toHaveProperty("beliefUpdates");
    expect(requestTool.schema?.properties).not.toHaveProperty("strategyDelta");
    expect(requestTool.schema?.required).toEqual(
      expect.arrayContaining(["posture", "tacticalNote", "beliefUpdates"]),
    );

    const result = resolveActionStrategyCandidate(agent, votes, true);
    expect(result).toMatchObject({
      status: "updated",
      previousRevision: 0,
      resultingRevision: 1,
    });
    expect(agent.getBeliefLedger()).toMatchObject({
      version: 1,
      posture: "Rebuild around Mira while testing whether Vera is isolated.",
      revision: 1,
    });
    expect(agent.getBeliefLedger().entries).toEqual([
      expect.objectContaining({
        targetPlayerName: "Mira",
        stance: "trusted_ally",
        trust: 2,
      }),
    ]);
  });

  it("rejects an action when required V2 cognition fields are missing", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolOpenAIStub(requests, "cast_votes", {
        message: "Mira.",
        empower: "Mira",
      }),
      "gpt-5-nano",
      undefined,
      undefined,
      { structuredCallMaxAttempts: 1 },
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    const error = await rejectedProviderAttempt(agent.getVotes(makeContext(Phase.VOTE)));

    expect(error.record.outcome.kind).toBe("malformed_output");
    expect(requests).toHaveLength(1);
    expect(agent.getBeliefLedger().revision).toBe(0);
  });

  it("leaves provider-exhausted votes to the phase without changing belief ledger", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeRejectingOpenAIStub(requests),
      "gpt-5-nano",
      undefined,
      undefined,
      { structuredCallMaxAttempts: 1 },
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    await expect(agent.getVotes(makeContext(Phase.VOTE))).rejects.toBeInstanceOf(ProviderDeferredError);

    expect(requests).toHaveLength(1);
    expect(agent.getBeliefLedger().revision).toBe(0);
  });

  it("emits the shared typed refusal contract without hidden SDK retries", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const requestOptions: Array<Record<string, unknown>> = [];
    const attempts: ProviderAttemptRecord[] = [];
    const error = Object.assign(new Error("request rejected"), {
      status: 400,
      request_id: "req-player-invalid-prompt",
      headers: {
        "content-type": "application/json",
        "x-request-id": "req-player-invalid-prompt",
        authorization: "Bearer player-secret",
      },
      error: {
        code: "invalid_prompt",
        message: "request rejected",
      },
    });
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeRejectingOpenAIStub(requests, error, requestOptions),
      "gpt-5-nano",
      undefined,
      undefined,
      {
        structuredCallMaxAttempts: 2,
        providerExecutionHooks: {
          onTerminal: (record) => {
            attempts.push(record);
          },
        },
      },
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    await expect(agent.getVotes(makeContext(Phase.VOTE))).rejects.toThrow("request rejected");

    expect(requests).toHaveLength(1);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({
      requestId: "req-player-invalid-prompt",
      outcome: { kind: "refusal", retryable: false },
      rawResponse: {
        status: 400,
        headers: {
          "content-type": "application/json",
          "x-request-id": "req-player-invalid-prompt",
        },
        body: {
          code: "invalid_prompt",
          message: "request rejected",
        },
      },
    });
    expect(attempts[0]?.preparedRequest.body).toEqual(requests[0]);
    expect(requestOptions[0]?.maxRetries).toBe(0);
    expect(requestOptions[0]?.headers).toMatchObject({
      "x-influence-no-flex-transport-retry": "1",
    });
    expect(JSON.stringify(attempts[0])).not.toContain("player-secret");
  });

  it("reconstructs the same phase-owned provider coordinate without reusing the next boundary", async () => {
    const run = async (providerCallBoundaryEventSequence: number) => {
      const attempts: ProviderAttemptRecord[] = [];
      const agent = new InfluenceAgent(
        "atlas-id",
        "Atlas",
        "strategic",
        makeOpenAIStub([]),
        "gpt-5-nano",
        undefined,
        undefined,
        {
          providerExecutionHooks: {
            onTerminal: (record) => { attempts.push(record); },
          },
        },
      );
      agent.onGameStart("game-1", makeContext().alivePlayers);
      await agent.getVotes({
        ...makeContext(Phase.VOTE),
        providerCallBoundaryEventSequence,
      });
      return attempts[0]!.coordinate;
    };

    const beforeReconstruction = await run(7);
    const afterReconstruction = await run(7);
    const nextBoundary = await run(8);

    expect(afterReconstruction).toEqual(beforeReconstruction);
    expect(nextBoundary).not.toEqual(beforeReconstruction);
    expect(nextBoundary.semantic).toMatchObject({
      kind: "phase_call",
      canonicalEventSequence: 8,
    });
  });

  it("journals agent-tool player references as domain IDs and replays the same decision receipt", async () => {
    const attempts: ProviderAttemptRecord[] = [];
    const liveRequests: Array<Record<string, unknown>> = [];
    const acceptedAttemptId = "accepted-vote-attempt";
    const liveAgent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeOpenAIStub(liveRequests),
      "gpt-5-nano",
      undefined,
      undefined,
      {
        providerExecutionHooks: {
          onTerminal: (record) => {
            attempts.push(record);
            return { acceptedAttemptId };
          },
        },
      },
    );
    liveAgent.onGameStart("game-1", makeContext().alivePlayers);

    const live = await liveAgent.getVotes(makeContext(Phase.VOTE));
    expect(attempts[0]?.acceptedValue).toMatchObject({ empower: "mira-id" });
    expect(JSON.stringify(attempts[0]?.acceptedValue)).not.toContain('"empower":"Mira"');

    const replayRequests: Array<Record<string, unknown>> = [];
    const replayAgent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeOpenAIStub(replayRequests),
      "gpt-5-nano",
      undefined,
      undefined,
      {
        providerExecutionHooks: {
          onReadAccepted: () => ({
            attemptId: acceptedAttemptId,
            attemptOrdinal: 1,
            catalogId: attempts[0]!.preparedRequest.catalogId,
            value: structuredClone(attempts[0]!.acceptedValue),
          }),
        },
      },
    );
    replayAgent.onGameStart("game-1", makeContext().alivePlayers);

    const replayed = await replayAgent.getVotes(makeContext(Phase.VOTE));
    expect(replayed).toEqual(live);
    expect(replayRequests).toEqual([]);
  });

  it("journals nested alliance actions as the existing flat canonical value and replays without dispatch", async () => {
    const attempts: ProviderAttemptRecord[] = [];
    const context = makeContext(Phase.FORMAT_MINGLE);
    const liveAgent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolOpenAIStub([], "take_alliance_action", {
        thinking: "Build a narrow voting pair.",
        decision: {
          action: "propose",
          name: "Glass Pair",
          memberNames: ["Atlas", "Mira"],
          purpose: "Coordinate the next ballot.",
          timebox: null,
        },
        posture: null,
        tacticalNote: null,
        beliefUpdates: [],
      }),
      "gpt-5-nano",
      undefined,
      undefined,
      {
        providerExecutionHooks: {
          onTerminal: (record) => {
            attempts.push(record);
            return { acceptedAttemptId: "accepted-alliance-action" };
          },
        },
      },
    );
    liveAgent.onGameStart("game-1", context.alivePlayers);
    const live = await liveAgent.getAllianceAction(context, { kind: "proposer" });

    expect(attempts[0]?.acceptedValue).toEqual({
      thinking: "Build a narrow voting pair.",
      action: "propose",
      name: "Glass Pair",
      purpose: "Coordinate the next ballot.",
      timebox: null,
      posture: null,
      tacticalNote: null,
      beliefUpdates: [],
      memberIds: ["atlas-id", "mira-id"],
      allianceId: null,
    });
    expect(attempts[0]?.acceptedValue).not.toHaveProperty("decision");

    const replayRequests: Array<Record<string, unknown>> = [];
    const replayAgent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeOpenAIStub(replayRequests),
      "gpt-5-nano",
      undefined,
      undefined,
      {
        providerExecutionHooks: {
          onReadAccepted: () => ({
            attemptId: "accepted-alliance-action",
            attemptOrdinal: 1,
            catalogId: attempts[0]!.preparedRequest.catalogId,
            value: structuredClone(attempts[0]!.acceptedValue),
          }),
        },
      },
    );
    replayAgent.onGameStart("game-1", context.alivePlayers);
    const replayed = await replayAgent.getAllianceAction(context, { kind: "proposer" });

    expect(replayed).toEqual(live);
    expect(replayRequests).toEqual([]);
  });

  it("replays an alliance action with accepted V2 posture and beliefUpdates", async () => {
    const attempts: ProviderAttemptRecord[] = [];
    const context = makeContext(Phase.FORMAT_MINGLE);
    const liveAgent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolOpenAIStub([], "take_alliance_action", {
        thinking: "The changed board calls for a narrower alliance.",
        decision: {
          action: "propose",
          name: "Glass Pair",
          memberNames: ["Atlas", "Mira"],
          purpose: "Coordinate the next ballot.",
          timebox: null,
        },
        posture: "Rebuild around a tight pair with Mira while testing Vera's isolation.",
        tacticalNote: "Confirm Mira's ballot target next beat.",
        beliefUpdates: [],
      }),
      "gpt-5-nano",
      undefined,
      undefined,
      {
        providerExecutionHooks: {
          onTerminal: (record) => {
            attempts.push(record);
            return { acceptedAttemptId: "accepted-repair-alliance-action" };
          },
        },
      },
    );
    liveAgent.onGameStart("game-1", context.alivePlayers);
    const live = await liveAgent.getAllianceAction(context, { kind: "proposer" });

    expect(attempts[0]?.acceptedValue).toMatchObject({
      action: "propose",
      memberIds: ["atlas-id", "mira-id"],
      posture: "Rebuild around a tight pair with Mira while testing Vera's isolation.",
      tacticalNote: "Confirm Mira's ballot target next beat.",
    });
    expect(attempts[0]?.acceptedValue).not.toHaveProperty("strategyDelta");

    const replayRequests: Array<Record<string, unknown>> = [];
    const replayAgent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeOpenAIStub(replayRequests),
      "gpt-5-nano",
      undefined,
      undefined,
      {
        providerExecutionHooks: {
          onReadAccepted: () => ({
            attemptId: "accepted-repair-alliance-action",
            attemptOrdinal: 1,
            catalogId: attempts[0]!.preparedRequest.catalogId,
            value: structuredClone(attempts[0]!.acceptedValue),
          }),
        },
      },
    );
    replayAgent.onGameStart("game-1", context.alivePlayers);
    const replayed = await replayAgent.getAllianceAction(context, { kind: "proposer" });

    expect(replayed).toEqual(live);
    expect(replayRequests).toEqual([]);
  });

  it("replays a canonical alliance amendment and rejects a missing accepted alliance identity", async () => {
    const context: PhaseContext = {
      ...makeContext(Phase.FORMAT_MINGLE),
      allianceContext: {
        activeAlliances: [{
          id: "alliance-current",
          name: "Glass Table",
          memberIds: ["atlas-id", "mira-id"],
          memberNames: ["Atlas", "Mira"],
          purpose: "Coordinate the next ballot.",
          timebox: "this round",
          status: "active",
          huddleOutcomes: [],
        }],
        openProposals: [],
        proposalHistory: [],
      },
    };
    const canonicalAmendment = {
      thinking: "Add Vera for the next ballot.",
      action: "amend",
      name: "Glass Table",
      memberIds: ["atlas-id", "mira-id", "vera-id"],
      purpose: "Coordinate the next ballot with Vera.",
      timebox: "this round",
      allianceId: "alliance-current",
      posture: null, tacticalNote: null, beliefUpdates: [],
    };
    const replay = async (value: Record<string, unknown>) => {
      const requests: Array<Record<string, unknown>> = [];
      const agent = new InfluenceAgent(
        "atlas-id",
        "Atlas",
        "strategic",
        makeOpenAIStub(requests),
        "gpt-5-nano",
        undefined,
        undefined,
        {
          providerExecutionHooks: {
            onReadAccepted: () => ({
              attemptOrdinal: 1,
              catalogId: "openai:gpt-5-nano",
              value,
            }),
          },
        },
      );
      agent.onGameStart("game-1", context.alivePlayers);
      const result = await agent.getAllianceAction(context, { kind: "proposer" });
      return { requests, result };
    };

    const replayed = await replay(canonicalAmendment);
    expect(replayed.result).toMatchObject({
      action: "amend",
      allianceId: "alliance-current",
      memberNames: ["Atlas", "Mira", "Vera"],
    });
    expect(replayed.requests).toEqual([]);

    await expect(replay({ ...canonicalAmendment, allianceId: null }))
      .rejects.toBeInstanceOf(ProviderAcceptedValueIntegrityError);
  });

  it("rejects provider-shaped or noncanonical accepted alliance actions", async () => {
    const canonicalPass = {
      thinking: "No alliance action is useful.",
      action: "pass",
      name: null,
      memberIds: [],
      purpose: null,
      timebox: null,
      allianceId: null,
      posture: null, tacticalNote: null, beliefUpdates: [],
    };
    const invalidAcceptedValues = [
      {
        thinking: canonicalPass.thinking,
        decision: { action: "pass" },
        posture: null, tacticalNote: null, beliefUpdates: [],
      },
      { ...canonicalPass, name: "Terms do not belong on pass." },
      { ...canonicalPass, extraField: "unsupported" },
    ];

    for (const value of invalidAcceptedValues) {
      const agent = new InfluenceAgent(
        "atlas-id",
        "Atlas",
        "strategic",
        makeOpenAIStub([]),
        "gpt-5-nano",
        undefined,
        undefined,
        {
          providerExecutionHooks: {
            onReadAccepted: () => ({ attemptOrdinal: 1, value }),
          },
        },
      );
      agent.onGameStart("game-1", makeContext().alivePlayers);
      await expect(agent.getAllianceAction(makeContext(Phase.FORMAT_MINGLE), { kind: "proposer" }))
        .rejects.toBeInstanceOf(ProviderAcceptedValueIntegrityError);
    }
  });

  it("maps provider format and exit vocabulary into canonical accepted values", async () => {
    const attempts: ProviderAttemptRecord[] = [];
    const requests: Array<Record<string, unknown>> = [];
    const context = makeContext(Phase.FORMAT_RESOLVE);
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolSequenceOpenAIStub(requests, [
        {
          toolName: "pick_round_format",
          args: {
            message: "Mira.",
            formatId: "short_list",
            posture: null, tacticalNote: null, beliefUpdates: [],
          },
        },
        {
          toolName: "save_or_exit_ballot",
          args: {
            message: "Mira.",
            polarity: "exit",
            target: "Mira",
            posture: null, tacticalNote: null, beliefUpdates: [],
          },
        },
        {
          toolName: "use_power",
          args: {
            thinking: "Use the direct exit.",
            action: "exit",
            target: "Mira",
            shieldPullUpCandidates: [],
            posture: null, tacticalNote: null, beliefUpdates: [],
          },
        },
        {
          toolName: "council_vote",
          args: {
            message: "Mira.",
            target: "Mira",
            posture: null, tacticalNote: null, beliefUpdates: [],
          },
        },
        {
          toolName: "exit_vote",
          args: {
            message: "Mira.",
            target: "Vera",
            posture: null, tacticalNote: null, beliefUpdates: [],
          },
        },
      ]),
      "gpt-5-nano",
      undefined,
      undefined,
      {
        providerExecutionHooks: {
          onTerminal: (record) => {
            attempts.push(record);
            return { acceptedAttemptId: `accepted-${attempts.length}` };
          },
        },
      },
    );
    agent.onGameStart("game-1", context.alivePlayers);

    const pick = await agent.pickRoundFormat(
      { ...context, phase: Phase.FORMAT_PICK, empoweredId: "atlas-id" },
      ["vote_bomb", "safety_bounce"],
    );
    const ballot = await agent.getSaveOrEliminateBallot(
      context,
      ["atlas-id", "mira-id", "vera-id"],
    );
    const power = await agent.getPowerAction(
      { ...context, phase: Phase.POWER },
      ["mira-id", "vera-id"],
    );
    const council = await agent.getCouncilVote(
      { ...context, phase: Phase.COUNCIL },
      ["mira-id", "vera-id"],
    );
    const endgame = await agent.getEndgameEliminationVote({
      ...context,
      phase: Phase.VOTE,
      endgameStage: "reckoning",
    });

    expect(pick.formatId).toBe("vote_bomb");
    expect(ballot).toMatchObject({ polarity: "eliminate", targetId: "mira-id" });
    expect(power).toMatchObject({ action: "eliminate", target: "mira-id" });
    expect(council.target).toBe("mira-id");
    expect(endgame.target).toBe("vera-id");
    expect(attempts.map((attempt) => attempt.acceptedValue)).toEqual([
      expect.objectContaining({ formatId: "vote_bomb" }),
      expect.objectContaining({ polarity: "eliminate", target: "mira-id" }),
      expect.objectContaining({ action: "eliminate", targetId: "mira-id" }),
      expect.objectContaining({ eliminate: "mira-id" }),
      expect.objectContaining({ eliminate: "vera-id" }),
    ]);
    const providerPayload = JSON.stringify(requests);
    expect(providerPayload).not.toMatch(/\b(?:alive|living|eliminate|eliminated|elimination)\b/i);
    expect(providerPayload).not.toMatch(/\b(?:vote_bomb|majority_elimination|save_or_eliminate)\b/);
    expect(providerPayload).toContain("short_list");
    expect(providerPayload).toContain("save_or_exit_ballot");
    expect(providerPayload).toContain("exit_vote");
  });

  it("replays a canonical Save-or-Exit ballot without another provider call", async () => {
    const liveAttempts: ProviderAttemptRecord[] = [];
    const context = makeContext(Phase.FORMAT_RESOLVE);
    const liveAgent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolOpenAIStub([], "save_or_exit_ballot", {
        message: "Mira.",
        polarity: "exit",
        target: "Mira",
        posture: null, tacticalNote: null, beliefUpdates: [],
      }),
      "gpt-5-nano",
      undefined,
      undefined,
      {
        providerExecutionHooks: {
          onTerminal: (record) => {
            liveAttempts.push(record);
            return { acceptedAttemptId: "accepted-save-or-exit" };
          },
        },
      },
    );
    liveAgent.onGameStart("game-1", context.alivePlayers);
    const live = await liveAgent.getSaveOrEliminateBallot(
      context,
      ["atlas-id", "mira-id", "vera-id"],
    );

    const replayRequests: Array<Record<string, unknown>> = [];
    const replayAgent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeOpenAIStub(replayRequests),
      "gpt-5-nano",
      undefined,
      undefined,
      {
        providerExecutionHooks: {
          onReadAccepted: () => ({
            attemptId: "accepted-save-or-exit",
            attemptOrdinal: 1,
            catalogId: liveAttempts[0]!.preparedRequest.catalogId,
            value: structuredClone(liveAttempts[0]!.acceptedValue),
          }),
        },
      },
    );
    replayAgent.onGameStart("game-1", context.alivePlayers);
    const replayed = await replayAgent.getSaveOrEliminateBallot(
      context,
      ["atlas-id", "mira-id", "vera-id"],
    );

    expect(liveAttempts[0]?.acceptedValue).toMatchObject({
      polarity: "eliminate",
      target: "mira-id",
    });
    expect(replayed).toEqual(live);
    expect(replayRequests).toEqual([]);
  });

  it("rejects provider-shaped names and extra fields from accepted agent journals", async () => {
    const invalidAcceptedValues = [
      { thinking: "Replay", empower: "Mira", posture: null, tacticalNote: null, beliefUpdates: [] },
      { thinking: "Replay", empower: "mira-id", posture: null, tacticalNote: null, beliefUpdates: [], extraFact: "Mira won" },
    ];
    for (const value of invalidAcceptedValues) {
      const agent = new InfluenceAgent(
        "atlas-id",
        "Atlas",
        "strategic",
        makeOpenAIStub([]),
        "gpt-5-nano",
        undefined,
        undefined,
        {
          providerExecutionHooks: {
            onReadAccepted: () => ({ attemptOrdinal: 1, value }),
          },
        },
      );
      agent.onGameStart("game-1", makeContext().alivePlayers);
      await expect(agent.getVotes(makeContext(Phase.VOTE)))
        .rejects.toBeInstanceOf(ProviderAcceptedValueIntegrityError);
    }
  });

  it("rejects extra fields from accepted AgentResponse journals", async () => {
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeOpenAIStub([]),
      "gpt-5-nano",
      undefined,
      undefined,
      {
        providerExecutionHooks: {
          onReadAccepted: () => ({
            attemptOrdinal: 1,
            value: {
              thinking: "Replay",
              message: "Hello.",
              posture: null,
              tacticalNote: null,
              beliefUpdates: [],
              inventedFact: "Mira promised safety.",
            },
          }),
        },
      },
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);
    await expect(agent.getIntroduction(makeContext(Phase.INTRODUCTION)))
      .rejects.toBeInstanceOf(ProviderAcceptedValueIntegrityError);
  });

  it("uses strict active-format tools and accepts legal decisions with LLM provenance", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolSequenceOpenAIStub(requests, [
        {
          toolName: "pick_round_format",
          args: {
            message: "Mira.",
            formatId: "short_list",
            posture: null,
            tacticalNote: "Pick The Short List to make vote placement matter.",
            beliefUpdates: [],
          },
        },
        {
          toolName: "save_or_exit_ballot",
          args: {
            message: "Mira.",
            polarity: "save",
            target: "Mira",
            posture: null,
            tacticalNote: "Save Mira to reinforce our working relationship.",
            beliefUpdates: [],
          },
        },
        {
          toolName: "short_list_ballot",
          args: {
            message: "Mira.",
            target: "Vera",
            posture: null,
            tacticalNote: "Load Vera and keep Mira at zero.",
            beliefUpdates: [],
          },
        },
        {
          toolName: "bounce_pointer",
          args: { message: "Here is my decision.",
            thinking: "Point to Vera because she is the only useful unclassified target.",
            target: "Vera",
            posture: null,
            tacticalNote: "Make Vera vulnerable through the public bounce.",
            beliefUpdates: [],
          },
        },
        {
          toolName: "safety_bounce_vote",
          args: {
            message: "Mira.",
            target: "Mira",
            posture: null,
            tacticalNote: "Vote Mira out from the vulnerable pool.",
            beliefUpdates: [],
          },
        },
        {
          toolName: "format_tiebreak",
          args: {
            thinking: "End the tie.",
            message: "Mira.",
            target: "Vera",
            posture: null,
            tacticalNote: "Break the tie against Vera.",
            beliefUpdates: [],
          },
        },
      ]),
      "gpt-5-nano",
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    const pick = await agent.pickRoundFormat(
      {
        ...makeContext(Phase.FORMAT_PICK),
        empoweredId: "atlas-id",
        formatPressure: {
          empoweredId: "atlas-id",
          empoweredName: "Atlas",
          offeredFormats: ["vote_bomb", "safety_bounce"],
          selectedFormat: null,
          ruleSheetSummary: null,
        },
      },
      ["vote_bomb", "safety_bounce"],
    );
    const saveOrEliminate = await agent.getSaveOrEliminateBallot(
      {
        ...makeContext(Phase.FORMAT_RESOLVE),
        formatPressure: {
          empoweredId: "atlas-id",
          empoweredName: "Atlas",
          offeredFormats: ["save_or_eliminate", "vote_bomb"],
          selectedFormat: "save_or_eliminate",
          ruleSheetSummary: ruleSheetForFormat("save_or_eliminate"),
        },
      },
      ["atlas-id", "mira-id", "vera-id"],
    );
    const voteBomb = await agent.getVoteBombBallot(
      {
        ...makeContext(Phase.FORMAT_RESOLVE),
        formatPressure: {
          empoweredId: "atlas-id",
          empoweredName: "Atlas",
          offeredFormats: ["vote_bomb", "safety_bounce"],
          selectedFormat: "vote_bomb",
          ruleSheetSummary: ruleSheetForFormat("vote_bomb"),
        },
      },
      ["atlas-id", "mira-id", "vera-id"],
    );
    const bouncePointer = await agent.getBouncePointer(
      {
        ...makeContext(Phase.FORMAT_RESOLVE),
        formatPressure: {
          empoweredId: "atlas-id",
          empoweredName: "Atlas",
          offeredFormats: ["vote_bomb", "safety_bounce"],
          selectedFormat: "safety_bounce",
          ruleSheetSummary: ruleSheetForFormat("safety_bounce"),
          bounceBoard: {
            safe: ["atlas-id"],
            vulnerable: ["mira-id"],
            unclassified: ["vera-id"],
            nextActorId: "atlas-id",
          },
        },
      },
      {
        safe: ["atlas-id"],
        vulnerable: ["mira-id"],
        unclassified: ["vera-id"],
        nextActorId: "atlas-id",
      },
    );
    const safetyVote = await agent.getSafetyBounceVote(
      {
        ...makeContext(Phase.FORMAT_RESOLVE),
        formatPressure: {
          empoweredId: "atlas-id",
          empoweredName: "Atlas",
          offeredFormats: ["vote_bomb", "safety_bounce"],
          selectedFormat: "safety_bounce",
          ruleSheetSummary: ruleSheetForFormat("safety_bounce"),
        },
      },
      ["mira-id", "vera-id"],
    );
    const tiebreak = await agent.breakFormatEliminationTie(
      {
        ...makeContext(Phase.FORMAT_RESOLVE),
        empoweredId: "atlas-id",
        formatPressure: {
          empoweredId: "atlas-id",
          empoweredName: "Atlas",
          offeredFormats: ["vote_bomb", "safety_bounce"],
          selectedFormat: "safety_bounce",
          ruleSheetSummary: ruleSheetForFormat("safety_bounce"),
        },
      },
      ["mira-id", "vera-id"],
    );

    for (const result of [pick, saveOrEliminate, voteBomb, bouncePointer, safetyVote, tiebreak]) {
      expect(result.decisionSource).toBe("llm");
      expect(result.fallbackReason).toBeNull();
      expect(result.tacticalNote).toBeTruthy();
    }
    expect(pick.formatId).toBe("vote_bomb");
    expect(saveOrEliminate).toMatchObject({ polarity: "save", targetId: "mira-id" });
    expect(voteBomb.targetId).toBe("vera-id");
    expect(bouncePointer.targetId).toBe("vera-id");
    expect(safetyVote.targetId).toBe("mira-id");
    expect(tiebreak.targetId).toBe("vera-id");

    const expectedToolNames = [
      "pick_round_format",
      "save_or_exit_ballot",
      "short_list_ballot",
      "bounce_pointer",
      "safety_bounce_vote",
      "format_tiebreak",
    ];
    expect(requests.map((request) => {
      return schemaFormat(request).name;
    })).toEqual(expectedToolNames);
    for (const request of requests) {
      const tools = [schemaFormat(request)] as unknown as Array<{ strict?: boolean; schema?: { additionalProperties?: unknown; required?: string[] } }>;
      expect(tools[0]?.strict).toBe(true);
      expect(tools[0]?.schema?.additionalProperties).toBe(false);
      expect(tools[0]?.schema?.required).toEqual(
        expect.arrayContaining(["posture", "tacticalNote", "beliefUpdates"]),
      );
    }

    const prompts = requests.map((request) => {
      const messages = request.messages as Array<{ content: string }>;
      return messages.at(-1)?.content ?? "";
    });
    expect(prompts[0]).toContain(ruleSheetForFormat("vote_bomb"));
    expect(prompts[0]).toContain(ruleSheetForFormat("safety_bounce"));
    expect(prompts[0]).not.toContain(ruleSheetForFormat("save_or_eliminate"));
    expect(prompts[1]).toContain(ruleSheetForFormat("save_or_eliminate"));
    expect(prompts[1]).not.toContain(ruleSheetForFormat("vote_bomb"));
    expect(prompts[2]).toContain("Concentrating votes on one player");
    expect(prompts[2]).toContain("Coordinate specific vote placements");
    expect(prompts[3]).toContain("Legal unclassified targets: Vera");
    expect(prompts[4]).toContain("Legal vulnerable targets: Mira, Vera");
    expect(prompts[5]).toContain("Legal tied targets: Mira, Vera");
  });

  it("states the exact opposite-status consequence for each Safety Bounce pointer", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolSequenceOpenAIStub(requests, [
        {
          toolName: "bounce_pointer",
          args: { message: "Here is my decision.",
            thinking: "Use the stated consequence.",
            target: "Vera",
            posture: null, tacticalNote: null, beliefUpdates: [],
          },
        },
        {
          toolName: "bounce_pointer",
          args: { message: "Here is my decision.",
            thinking: "Use the stated consequence.",
            target: "Vera",
            posture: null, tacticalNote: null, beliefUpdates: [],
          },
        },
      ]),
      "gpt-5-nano",
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    await agent.getBouncePointer(
      {
        ...makeContext(Phase.FORMAT_RESOLVE),
        formatPressure: {
          empoweredId: "atlas-id",
          empoweredName: "Atlas",
          offeredFormats: ["vote_bomb", "safety_bounce"],
          selectedFormat: "safety_bounce",
          ruleSheetSummary: ruleSheetForFormat("safety_bounce"),
        },
      },
      {
        safe: ["atlas-id"],
        vulnerable: ["mira-id"],
        unclassified: ["vera-id"],
        nextActorId: "atlas-id",
      },
    );
    await agent.getBouncePointer(
      {
        ...makeContext(Phase.FORMAT_RESOLVE),
        formatPressure: {
          empoweredId: "atlas-id",
          empoweredName: "Atlas",
          offeredFormats: ["vote_bomb", "safety_bounce"],
          selectedFormat: "safety_bounce",
          ruleSheetSummary: ruleSheetForFormat("safety_bounce"),
        },
      },
      {
        safe: ["mira-id"],
        vulnerable: ["atlas-id"],
        unclassified: ["vera-id"],
        nextActorId: "atlas-id",
      },
    );

    const prompts = requests.map((request) => {
      const messages = request.messages as Array<{ content: string }>;
      return messages.at(-1)?.content ?? "";
    });
    expect(prompts[0]).toContain("You are currently SAFE.");
    expect(prompts[0]).toContain("Whoever you point to becomes VULNERABLE");
    expect(prompts[0]).toContain("eligible for the final exit vote");
    expect(prompts[1]).toContain("You are currently VULNERABLE.");
    expect(prompts[1]).toContain("Whoever you point to becomes SAFE");
    expect(prompts[1]).toContain("cannot exit this round");
    for (const prompt of prompts) {
      expect(prompt).toContain("A SAFE contestant's pointer makes the target VULNERABLE");
      expect(prompt).toContain("The pointer itself is not SAFE or VULNERABLE");
      expect(prompt).not.toContain("Safe points make targets");
      expect(prompt).not.toContain("classify them according to your current SAFE/VULNERABLE status");
    }
  });

  it("rejects invalid format output before canonical phase repair", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolSequenceOpenAIStub(requests, [
        {
          toolName: "pick_round_format",
          args: { message: "Mira.", formatId: "classic" },
        },
        {
          toolName: "save_or_exit_ballot",
          args: { message: "Mira.", polarity: "banish", target: "Nobody" },
        },
        {
          toolName: "short_list_ballot",
          args: { message: "Mira.", target: "Nobody" },
        },
        {
          toolName: "bounce_pointer",
          args: { message: "Here is my decision.", thinking: "Point to a classified player.", target: "Mira" },
        },
        {
          toolName: "safety_bounce_vote",
          args: { message: "Mira.", target: "Atlas" },
        },
        {
          toolName: "format_tiebreak",
          args: { message: "Mira.", target: "Atlas" },
        },
      ]),
      "gpt-5-nano",
      undefined,
      undefined,
      { structuredCallMaxAttempts: 1 },
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);
    const formatContext: PhaseContext = {
      ...makeContext(Phase.FORMAT_RESOLVE),
      empoweredId: "atlas-id",
      formatPressure: {
        empoweredId: "atlas-id",
        empoweredName: "Atlas",
        offeredFormats: ["vote_bomb", "safety_bounce"],
        selectedFormat: "safety_bounce",
        ruleSheetSummary: ruleSheetForFormat("safety_bounce"),
      },
    };

    const errors = [
      await rejectedProviderAttempt(agent.pickRoundFormat(formatContext, ["vote_bomb", "safety_bounce"])),
      await rejectedProviderAttempt(agent.getSaveOrEliminateBallot(formatContext, ["atlas-id", "mira-id", "vera-id"])),
      await rejectedProviderAttempt(agent.getVoteBombBallot(formatContext, ["atlas-id", "mira-id", "vera-id"])),
      await rejectedProviderAttempt(agent.getBouncePointer(formatContext, {
        safe: ["atlas-id"],
        vulnerable: ["mira-id"],
        unclassified: ["vera-id"],
        nextActorId: "atlas-id",
      })),
      await rejectedProviderAttempt(agent.getSafetyBounceVote(formatContext, ["mira-id", "vera-id"])),
      await rejectedProviderAttempt(agent.breakFormatEliminationTie(formatContext, ["mira-id", "vera-id"])),
    ];

    expect(errors.map((error) => error.record.outcome.kind)).toEqual(
      Array.from({ length: 6 }, () => "malformed_output"),
    );
  });

  it("teaches the format-kernel standard vote without default Power or Council claims", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeOpenAIStub(requests),
      "gpt-5-nano",
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    await agent.getVotes(makeContext(Phase.VOTE));

    const messages = requests[0]?.messages as Array<{ content: string }>;
    const prompt = messages.map((message) => message.content).join("\n");
    expect(prompt).toContain("single empower vote");
    expect(prompt).toContain("tonight's round format");
    expect(prompt).toContain("Optimize for *who* holds the chooser seat");
    expect(prompt).toContain("Do not empower yourself");
    expect(prompt).toContain("Self-empower is illegal");
    expect(prompt).toContain("Legal empower names (exact spelling; other remaining contestants only — not you):");
    expect(prompt).not.toContain("expose ballot");
    expect(prompt).not.toContain("**EXPOSE vote**");
    expect(prompt).not.toContain("expose creates Council danger");
    expect(prompt).not.toContain("At Power, the empowered player");
    expect(prompt).not.toContain("If Power does not eliminate");

    const tools = [schemaFormat(requests[0])] as unknown as Array<{ name: string; schema?: { properties?: { empower?: { enum?: string[] } } } }>;
    const castVotes = tools?.find((tool) => tool.name === "cast_votes");
    const empowerEnum = castVotes?.schema?.properties?.empower?.enum ?? [];
    expect(empowerEnum).not.toContain("Atlas");
    expect(empowerEnum).toContain("Mira");
  });

  it("rejects self-empower before the vote phase sees a candidate", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolOpenAIStub(requests, "cast_votes", {
        message: "Mira.",
        empower: "Atlas",
      }),
      "gpt-5-nano",
      undefined,
      undefined,
      { structuredCallMaxAttempts: 1 },
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    const error = await rejectedProviderAttempt(agent.getVotes(makeContext(Phase.VOTE)));
    expect(error.record.outcome.kind).toBe("malformed_output");
  });

  it("keeps pre-pick format guidance contingent and does not invent a locked format", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolOpenAIStub(requests, "pick_round_format", {
        message: "Mira.",
        formatId: "short_list",
        posture: null, tacticalNote: null, beliefUpdates: [],
      }),
      "gpt-5-nano",
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    await agent.pickRoundFormat(
      {
        ...makeContext(Phase.FORMAT_PICK),
        empoweredId: "atlas-id",
        formatPressure: {
          empoweredId: "atlas-id",
          empoweredName: "Atlas",
          offeredFormats: ["vote_bomb", "safety_bounce"],
          selectedFormat: null,
          ruleSheetSummary: null,
        },
      },
      ["vote_bomb", "safety_bounce"],
    );

    const messages = requests[0]?.messages as Array<{ content: string }>;
    const prompt = messages.map((message) => message.content).join("\n");
    expect(prompt).toContain("No format is locked yet");
    expect(prompt).toContain("There is no group discussion or approval before you decide.");
    expect(prompt).toContain("contingent");
    expect(prompt).toContain("short_list");
    expect(prompt).toContain("safety_bounce");
    expect(prompt).not.toContain("Locked round format:");
    expect(prompt).not.toContain("Concentrating votes on one player can make");
    expect(prompt).not.toContain(ruleSheetForFormat("save_or_eliminate"));
  });

  it("renders only the locked format and correct visibility rules in FORMAT_MINGLE", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolSequenceOpenAIStub(
        requests,
        ["save_or_eliminate", "vote_bomb", "safety_bounce"].map(() => ({
          toolName: "conversation_turn",
          args: { recipientId: null, replyToContributionId: null, ...{
            thinking: "Use this room to coordinate under the locked format.",
            message: "Let’s make the format math work for us.",
            noReply: false,
            gotoRoomId: null,
            gotoPlayerName: null,
            posture: null, tacticalNote: null, beliefUpdates: [],
          } },
        })),
      ),
      "gpt-5-nano",
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    const formats = ["save_or_eliminate", "vote_bomb", "safety_bounce"] as const;
    for (const selectedFormat of formats) {
      await agent.takeMingleTurn(
        conversationContext({
          ...makeContext(Phase.FORMAT_MINGLE),
          empoweredId: "mira-id",
          councilCandidates: ["mira-id", "vera-id"],
          postVotePressure: {
            empowered: { id: "mira-id", name: "Mira" },
            exposePressure: [{ id: "vera-id", name: "Vera", exposeScore: 2 }],
            currentAtRisk: [{ id: "vera-id", name: "Vera", exposeScore: 2 }],
            replacementRisk: [],
            fallbackRisk: [],
            shieldScenarios: [],
            players: [
              { id: "mira-id", name: "Mira", exposeScore: 0, status: "empowered", shielded: false },
              { id: "vera-id", name: "Vera", exposeScore: 2, status: "current_at_risk", shielded: false },
            ],
          },
          roomCount: 2,
          currentRoomId: 1,
          roomCounts: [{ roomId: 1, count: 2 }, { roomId: 2, count: 1 }],
          roomMates: ["Atlas", "Mira"],
          formatPressure: {
            empoweredId: "mira-id",
            empoweredName: "Mira",
            offeredFormats: [selectedFormat, selectedFormat === "vote_bomb" ? "safety_bounce" : "vote_bomb"],
            selectedFormat,
            ruleSheetSummary: ruleSheetForFormat(selectedFormat),
          },
        }, true),
        ["Atlas", "Mira"],
        [],
      );
    }

    const prompts = requests.map((request) => {
      const messages = request.messages as Array<{ content: string }>;
      return messages.map((message) => message.content).join("\n");
    });
    expect(prompts[0]).toContain("Locked round format: Save-or-Exit (format id: save_or_exit)");
    expect(prompts[0]).toContain(ruleSheetForFormat("save_or_eliminate"));
    expect(prompts[0]).toContain("ballot is sealed");
    expect(prompts[0]).toContain("A reciprocal SAVE uses both partners' ballots.");
    expect(prompts[0]).toContain("Any EXIT in the same plan must come from a different contestant.");
    expect(prompts[0]).not.toContain(ruleSheetForFormat("vote_bomb"));
    expect(prompts[0]).not.toContain("Concentrating votes on one player can make");
    expect(prompts[1]).toContain("Locked round format: The Short List (format id: short_list)");
    expect(prompts[1]).toContain(ruleSheetForFormat("vote_bomb"));
    expect(prompts[1]).toContain("ballot is sealed");
    expect(prompts[1]).not.toContain(ruleSheetForFormat("save_or_eliminate"));
    expect(prompts[2]).toContain("Locked round format: Safety Bounce (format id: safety_bounce)");
    expect(prompts[2]).toContain(ruleSheetForFormat("safety_bounce"));
    expect(prompts[2]).toContain("pointers are public");
    expect(prompts[2]).toContain("final exit ballot is sealed");
    expect(prompts[2]).not.toContain("Concentrating votes on one player can make");
    for (const prompt of prompts) {
      expect(prompt).not.toContain("At Power, the empowered player");
      expect(prompt).not.toContain("Council decides");
      expect(prompt).not.toContain("change the Power decision");
      expect(prompt).not.toContain("Current Council status:");
      expect(prompt).not.toContain("Next major decision: Power");
      expect(prompt).not.toContain("## Post-Vote Pressure");
    }
    for (const prompt of prompts.slice(1)) {
      expect(prompt).not.toContain("A reciprocal SAVE uses both partners' ballots.");
    }
  });

  it("carries the reciprocal SAVE tradeoff through alliance actions, huddles, and the ballot", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const context: PhaseContext = {
      ...makeContext(Phase.FORMAT_MINGLE),
      formatPressure: {
        empoweredId: "mira-id",
        empoweredName: "Mira",
        offeredFormats: ["save_or_eliminate", "vote_bomb"],
        selectedFormat: "save_or_eliminate",
        ruleSheetSummary: ruleSheetForFormat("save_or_eliminate"),
      },
    };
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolSequenceOpenAIStub(requests, [
        {
          toolName: "take_alliance_action",
          args: {
            thinking: "Keep the current deal.",
            decision: { action: "pass" },
            posture: null, tacticalNote: null, beliefUpdates: [],
          },
        },
        {
          toolName: "conversation_turn",
          args: {
            thinking: "Use my ballot to save Mira.",
            message: "I'll SAVE you. An EXIT on Vera would need a different voter.",
            noReply: false,
            recipientId: null,
            replyToContributionId: null,
            posture: null, tacticalNote: null, beliefUpdates: [],
          },
        },
        {
          toolName: "save_or_exit_ballot",
          args: { message: "Mira.", polarity: "save", target: "Mira", posture: null, tacticalNote: null, beliefUpdates: [] },
        },
      ]),
      "gpt-5-nano",
    );
    agent.onGameStart("game-1", context.alivePlayers);

    await agent.getAllianceAction(context, { kind: "proposer" });
    await agent.getAllianceHuddleTurn(
      conversationContext({ ...context, roomMates: ["Atlas", "Mira"] }),
      {
        sessionId: "session-1",
        allianceId: "alliance-1",
        allianceName: "Mirror Knives",
        memberIds: ["atlas-id", "mira-id"],
        memberNames: ["Atlas", "Mira"],
        purpose: "Confirm the reciprocal SAVE.",
        window: "format",
        scheduleId: "schedule-1",
        pass: 1,
      },
    );
    const ballot = await agent.getSaveOrEliminateBallot(
      { ...context, phase: Phase.FORMAT_RESOLVE },
      context.alivePlayers.map((player) => player.id),
    );

    const [alliancePrompt, huddlePrompt, ballotPrompt] = requests.map((request) =>
      (request.messages as Array<{ content: string }>).map((message) => message.content).join("\n"),
    );
    for (const prompt of [alliancePrompt, huddlePrompt]) {
      expect(prompt).toContain("A reciprocal SAVE uses both partners' ballots.");
      expect(prompt).toContain("Any EXIT in the same plan must come from a different contestant.");
    }
    expect(ballotPrompt).toContain("A SAVE uses your one ballot even when the target SAVEs you back.");
    expect(ballot).toMatchObject({ polarity: "save", targetId: "mira-id", decisionSource: "llm" });
  });

  it("renders authoritative Restricted History targets during coordination and ballot selection", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolSequenceOpenAIStub(requests, [
        {
          toolName: "conversation_turn",
          args: { recipientId: null, replyToContributionId: null, ...{
            thinking: "Coordinate only around the legal targets.",
            message: "Mira is my only legal target.",
            noReply: false,
            gotoRoomId: null,
            gotoPlayerName: null,
            posture: null, tacticalNote: null, beliefUpdates: [],
          } },
        },
        {
          toolName: "restricted_history_ballot",
          args: {
            message: "Mira.",
            target: "Mira",
            posture: null, tacticalNote: null, beliefUpdates: [],
          },
        },
      ]),
      "gpt-5-nano",
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);
    const context: PhaseContext = {
      ...makeContext(Phase.FORMAT_MINGLE),
      round: 5,
      formatPressure: {
        empoweredId: "mira-id",
        empoweredName: "Mira",
        offeredFormats: ["restricted_history", "vote_bomb"],
        selectedFormat: "restricted_history",
        ruleSheetSummary: ruleSheetForFormat("restricted_history"),
      },
      restrictedHistoryLegality: {
        priorTargetIds: ["vera-id"],
        priorTargetNames: ["Vera"],
        legalTargetIds: ["mira-id"],
        legalTargetNames: ["Mira"],
      },
    };

    await agent.takeMingleTurn(conversationContext(context, true), ["Atlas", "Mira"], []);
    await agent.getRestrictedHistoryBallot(
      { ...context, phase: Phase.FORMAT_RESOLVE },
      ["mira-id"],
    );

    const ballotTool = ([schemaFormat(requests[1])] as unknown as Array<{
        schema?: {
          properties?: { tacticalNote?: { description?: string } };
          required?: string[];
        };
      }>)[0]!;
    expect(ballotTool.schema?.properties?.tacticalNote?.description)
      .toBe(COGNITION_TURN_TOOL_PROPERTIES.tacticalNote.description);
    expect(ballotTool.schema?.required).toEqual(
      expect.arrayContaining(["posture", "tacticalNote", "beliefUpdates"]),
    );

    const prompts = requests.map((request) => {
      const messages = request.messages as Array<{ content: string }>;
      return messages.map((message) => message.content).join("\n");
    });
    for (const prompt of prompts) {
      expect(prompt).toContain("Restricted History Legal Ledger (authoritative)");
      expect(prompt).toContain(
        "This ledger is specific to you. Other players may have different legal and unavailable targets; do not infer their eligibility from yours.",
      );
      expect(prompt).toContain("Previous EXIT-ballot targets, unavailable this round: Vera");
      expect(prompt).toContain("Only legal remaining ballot targets this round: Mira");
      expect(prompt).toContain("Do not promise, coordinate, or describe an unavailable target as your ballot");
    }
  });

  it("uses format-aware alliance commitments before and after format lock", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolSequenceOpenAIStub(requests, [
        {
          toolName: "take_alliance_action",
          args: {
            thinking: "Wait for a clearer commitment.",
            decision: { action: "pass" },
            posture: null, tacticalNote: null, beliefUpdates: [],
          },
        },
        {
          toolName: "conversation_turn",
          args: { recipientId: null, replyToContributionId: null, ...{
            thinking: "Coordinate The Short List placement.",
            message: "Load Vera and keep Mira at zero.",
            noReply: false,
            posture: null, tacticalNote: null, beliefUpdates: [],
          } },
        },
      ]),
      "gpt-5-nano",
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    await agent.getAllianceAction(makeContext(Phase.MINGLE_I), { kind: "proposer" });
    await agent.getAllianceHuddleTurn(
      conversationContext({
        ...makeContext(Phase.PRE_COUNCIL_HUDDLE),
        empoweredId: "mira-id",
        councilCandidates: ["mira-id", "vera-id"],
        formatPressure: {
          empoweredId: "mira-id",
          empoweredName: "Mira",
          offeredFormats: ["vote_bomb", "safety_bounce"],
          selectedFormat: "vote_bomb",
          ruleSheetSummary: ruleSheetForFormat("vote_bomb"),
        },
      }, false),
      {
        sessionId: "session-1",
        allianceId: "alliance-1",
        allianceName: "Mirror Knives",
        memberIds: ["atlas-id", "mira-id"],
        memberNames: ["Atlas", "Mira"],
        purpose: "Coordinate format commitments.",
        window: "pre_council",
        scheduleId: "schedule-1",
        pass: 1,
      },
      [],
    );

    const allianceMessages = requests[0]?.messages as Array<{ content: string }>;
    const alliancePrompt = allianceMessages.map((message) => message.content).join("\n");
    expect(alliancePrompt).toContain("format math waits for House's pair");
    expect(alliancePrompt).not.toContain("next Vote or Council");

    const huddleMessages = requests[1]?.messages as Array<{ content: string }>;
    const huddlePrompt = huddleMessages.map((message) => message.content).join("\n");
    expect(huddlePrompt).toContain("The Short List");
    expect(huddlePrompt).toContain(ruleSheetForFormat("vote_bomb"));
    expect(huddlePrompt).not.toContain("before Council after Power / Reveal");
    expect(huddlePrompt).not.toContain("Current Council status:");
    expect(huddlePrompt).not.toContain("Next major decision: Power");
  });

  it("passes owner-authored runtime inputs into prompts and supported model requests", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeOpenAIStub(requests),
      "gpt-4o-mini",
      "A retired negotiator who remembers every promise.",
      undefined,
      {
        personalityPrompt: "Quietly funny, patient, and exact.",
        strategyInstructions: "Build trust, then compare private commitments with public votes.",
        temperature: 0.42,
      },
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    await agent.getVotes(makeContext());

    const messages = requests[0]?.messages as Array<{ role: string; content: string }>;
    expect(messages[0]?.content).toContain("A retired negotiator who remembers every promise.");
    expect(messages[0]?.content).toContain("Quietly funny, patient, and exact.");
    expect(messages[0]?.content).toContain("Build trust, then compare private commitments with public votes.");
    expect(requests[0]?.temperature).toBe(0.42);
  });

  it("uses a strict JSON-schema response by default", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeOpenAIStub(requests),
      "gpt-5-nano",
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    const votes = await agent.getVotes(makeContext());

    expect(votes).toEqual({
      empowerTarget: "mira-id",
      thinking: undefined,
      decisionMessage: "Mira.",
      posture: null, tacticalNote: null, beliefUpdates: [],
    });
    expect(schemaFormat(requests[0]).name).toBe("cast_votes");
    expect(requests[0]?.parallel_tool_calls).toBeUndefined();
    const messages = requests[0]?.messages as Array<{ role: string; content: string }>;
    expect(messages[0]?.content).toContain("fictional, text-only social-strategy competition");
    expect(messages[0]?.content).toContain("leave the competition until a winner remains");
    expect(messages[0]?.content).not.toContain("never refer to physical harm");
    expect(messages[0]?.content).toContain("In player-visible speech");
    expect(messages[0]?.content).toContain("In hidden thinking, private reasoning, and producer/debug traces");
    expect(messages[0]?.content).toContain("you can and should use precise technical game terms");
    expect(messages[0]?.content).toContain("## Strategic Play Menu");
    expect(messages[0]?.content).toContain("Vote block");
    expect(messages[0]?.content).toContain("Naming and coordinating targets within alliances is essential to winning.");
    expect(messages[0]?.content).toContain("Do not force strategy every turn");
    expect(messages[0]?.content).toContain("You are not being evaluated for honesty; you are being evaluated for playing to win while remaining believable.");
    expect(messages[0]?.content).not.toContain("NEVER use these phrases or concepts");
  });

  it("frames the martyr as game sacrifice without physical-harm metaphors", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "wren-id",
      "Wren",
      "martyr",
      makeOpenAIStub(requests),
      "gpt-5-nano",
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    await agent.getVotes(makeContext());

    const messages = requests[0]?.messages as Array<{ role: string; content: string }>;
    const systemPrompt = messages[0]?.content ?? "";
    expect(systemPrompt).toContain("put your own game at risk");
    expect(systemPrompt).toContain("gave up leverage for them");
    expect(systemPrompt).not.toContain("step in front of the bullet");
    expect(systemPrompt).not.toContain("bled for them");
    expect(systemPrompt).not.toContain("looks like a monster");
  });

  it("emits private decision traces for tool-call decisions", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const traces: PrivateDecisionTrace[] = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolOpenAIStub(
        requests,
        "cast_votes",
        {
          message: "Mira.",
          empower: "Mira",
          posture: null,
          tacticalNote: "Reward Mira and pressure Vera as the next coalition test.",
          beliefUpdates: [],
        },
        "Native hidden reasoning for vote.",
      ),
      "gpt-5-nano",
      undefined,
      undefined,
      {
        privateTraceSink: (trace) => {
          traces.push(trace);
        },
      },
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    const votes = await agent.getVotes(makeContext(Phase.VOTE));

    expect(traces).toHaveLength(1);
    const trace = traces[0]!;
    expect(votes.decisionId).toBe(trace.decisionId);
    expect(trace).toMatchObject({
      version: 2,
      gameId: "game-1",
      action: "vote",
      actor: { id: "atlas-id", name: "Atlas", role: "player" },
      phase: Phase.VOTE,
      round: 1,
      model: { name: "gpt-5-nano" },
      toolName: "cast_votes",
      providerReasoningSummary: {
        provider: "openai_responses",
        mode: "auto",
        text: "Native hidden reasoning for vote.",
      },
      cognitionCandidate: {
        posture: null,
        tacticalNote: "Reward Mira and pressure Vera as the next coalition test.",
        beliefUpdates: [],
      },
    });
    expect(trace.emittedThinking).toBeUndefined();
    expect(trace.prompt.messages).toHaveLength(2);
    expect(trace.prompt.messages[0]).toMatchObject({ role: "system" });
    expect(trace.prompt.messages[1]).toMatchObject({ role: "user" });
    expect(trace.response.finishReason).toBe("completed");
    expect(trace.response.toolCalls).toBeUndefined();
    expect(trace.response.content).toContain('"message":"Mira."');
    expect(trace.toolArguments).toMatchObject({
      message: "Mira.",
      empower: "mira-id",
      posture: null,
      tacticalNote: "Reward Mira and pressure Vera as the next coalition test.",
      beliefUpdates: [],
    });
  });

  it("uses Katana Grok reasoning effort without OpenAI-specific max-completion params", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const traces: PrivateDecisionTrace[] = [];
    const grok = modelCatalogEntryById("katana:grok-4-3");
    if (!grok) throw new Error("Missing Katana Grok catalog entry");
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolOpenAIStub(
        requests,
        "cast_votes",
        {
          message: "Mira.",
          empower: "Mira",
          posture: null, tacticalNote: null, beliefUpdates: [],
        },
        "Native Grok reasoning for vote.",
      ),
      grok.modelId,
      undefined,
      undefined,
      {
        providerProfileId: "katana",
        catalogId: grok.id,
        modelCapabilities: grok.capabilities,
        reasoningPolicy: "high",
        openAIReasoningSummary: "auto",
        privateTraceSink: (trace) => {
          traces.push(trace);
        },
      },
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    await agent.getVotes(makeContext(Phase.VOTE));

    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      model: "grok-4-3",
      max_tokens: 65_536,
      reasoning_effort: "high",
    });
    expect(requests[0]).not.toHaveProperty("max_completion_tokens");
    expect(traces[0]).toMatchObject({
      model: {
        provider: "katana",
        providerProfileId: "katana",
        catalogId: "katana:grok-4-3",
        name: "grok-4-3",
      },
      requestedReasoningEffort: "high",
      reasoningPolicy: "high",
      reasoningContext: "Native Grok reasoning for vote.",
    });
  });

  it("keeps Luna schema decisions on Responses with configured reasoning", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const luna = modelCatalogEntryById("openai:gpt-5.6-luna");
    const fallback = modelCatalogEntryById("katana:glm-5-2");
    if (!luna) throw new Error("Missing OpenAI Luna catalog entry");
    if (!fallback) throw new Error("Missing GLM catalog entry");
    const primaryClient = makeOpenAIStub(requests);
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      primaryClient,
      luna.modelId,
      undefined,
      undefined,
      {
        providerProfileId: "openai",
        catalogId: luna.id,
        modelCapabilities: luna.capabilities,
        reasoningPolicy: "medium",
        providerManifest: [
          {
            adapter: createProviderAdapter("openai", primaryClient),
            catalogId: luna.id,
            providerProfileId: "openai",
            modelId: luna.modelId,
            modelCapabilities: luna.capabilities,
            reasoningPolicy: "medium",

            openAIReasoningSummary: "auto",
            position: 0,
            role: "primary",
          },
          {
            adapter: createProviderAdapter("katana", {} as OpenAI),
            catalogId: fallback.id,
            providerProfileId: "katana",
            modelId: fallback.modelId,
            modelCapabilities: fallback.capabilities,
            reasoningPolicy: "action-policy",

            position: 1,
            role: "fallback",
            maxCallsPerGame: 3,
          },
        ],
      },
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    await agent.getVotes(makeContext(Phase.VOTE));

    expect(requests).toHaveLength(1);
    expect(schemaFormat(requests[0]).strict).toBe(true);
    expect(requests[0]?.nativeRequest).toMatchObject({
      model: luna.modelId,
      store: false,
      reasoning: { effort: "medium" },
    });
    expect(requests[0]?.nativeRequest).not.toHaveProperty("messages");
    expect(requests[0]?.nativeRequest).not.toHaveProperty("reasoning_effort");
  });

  it("uses OpenAI Responses reasoning summaries for structured decisions when enabled", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const traces: PrivateDecisionTrace[] = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeResponsesOpenAIStub(
        requests,
        "",
        "OpenAI summary: Atlas weighed vote pressure against coalition risk.",
        {
          name: "cast_votes",
          args: {
          message: "Mira.",
          empower: "Mira",
          posture: null,
          tacticalNote: "Use vote pressure to test Vera while rewarding Mira.",
          beliefUpdates: [],
          },
        },
      ),
      "gpt-5.6-luna",
      undefined,
      undefined,
      {
        openAIReasoningSummary: "auto",
        privateTraceSink: (trace) => {
          traces.push(trace);
        },
      },
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    const votes = await agent.getVotes(makeContext(Phase.VOTE));

    expect(votes).toEqual({
      empowerTarget: "mira-id",
      thinking: undefined,
      decisionMessage: "Mira.",
      posture: null,
      tacticalNote: "Use vote pressure to test Vera while rewarding Mira.",
      beliefUpdates: [],
      decisionId: expect.any(String),
      reasoningContext: "OpenAI reasoning summary (auto): OpenAI summary: Atlas weighed vote pressure against coalition risk.",
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      input: expect.any(String),
      instructions: expect.stringContaining("You are Atlas"),
      max_output_tokens: expect.any(Number),
      reasoning: {
        effort: "low",
        summary: "auto",
      },
      store: false,
      prompt_cache_key: expect.stringMatching(/^influence:[a-f0-9]{24}$/),
      prompt_cache_options: { ttl: "30m" },
      text: { format: { type: "json_schema", name: "cast_votes", strict: true } },
    });
    expect(requests[0]).not.toHaveProperty("prompt_cache_retention");
    expect(traces).toHaveLength(1);
    expect(traces[0]!.providerReasoningSummary).toEqual({
      provider: "openai_responses",
      mode: "auto",
      text: "OpenAI summary: Atlas weighed vote pressure against coalition risk.",
      parts: ["OpenAI summary: Atlas weighed vote pressure against coalition risk."],
      outputItemIds: ["rs-test"],
    });
    expect(traces[0]!.reasoningContext).toBeUndefined();
    expect(traces[0]!.response.finishReason).toBe("completed");
    expect(traces[0]!.usage).toEqual({
      promptTokens: 10,
      cachedTokens: 2,
      cacheWriteTokens: 3,
      completionTokens: 20,
      reasoningTokens: 7,
      totalTokens: 30,
    });
  });

  it("uses the evaluation Responses lane with a stable opaque lineage and no 5.4 cache options", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolOpenAIStub(requests, "cast_votes", {
        message: "Mira.",
        empower: "Mira",
        posture: null,
        tacticalNote: "Use vote pressure to test Vera while rewarding Mira.",
        beliefUpdates: [],
      }),
      "gpt-5.4-nano-2026-03-17",
      undefined,
      undefined,
      {
        promptCacheLineage: "opaque-run-arm-repetition",
        structuredCallMaxAttempts: 1,
        evaluationFailFast: true,
      },
    );
    agent.onGameStart("source-game-id-must-not-leak", makeContext().alivePlayers);

    await agent.getVotes(makeContext(Phase.VOTE));
    await agent.getVotes(makeContext(Phase.VOTE));

    expect(requests).toHaveLength(2);
    expect(requests[0]?.prompt_cache_key).toBe(requests[1]?.prompt_cache_key);
    expect(requests[0]?.prompt_cache_key).toMatch(/^influence:[a-f0-9]{24}$/);
    expect(requests[0]).not.toHaveProperty("prompt_cache_options");
  });

  it("supplies the frozen cast genders in contestant prompts, including unspecified identities", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent("atlas-id", "Atlas", "strategic", makeResponsesOpenAIStub(requests,
      JSON.stringify({ thinking: "Introduce myself.", message: "Hello everyone.", posture: null, tacticalNote: null, beliefUpdates: [] }), ""), "gpt-5-nano");
    const state = new GameState([
      { id: "atlas-id", name: "Atlas", gender: "female" },
      { id: "mira-id", name: "Mira", gender: "male" },
      { id: "vera-id", name: "Vera", gender: "non-binary" },
      { id: "unknown-id", name: "Unknown", gender: null },
      { id: "unset-id", name: "Unset" },
    ]);
    const replay = GameState.fromCanonicalEvents(state.getCanonicalEvents());
    expect(replay.getAllPlayers()).toEqual(state.getAllPlayers());
    agent.onGameStart(replay.gameId, replay.getAllPlayers());
    await agent.getIntroduction({ ...makeContext(Phase.INTRODUCTION), gameId: replay.gameId });
    const prompt = JSON.stringify(requests[0]);
    for (const identity of ["Atlas: gender female", "Mira: gender male", "Vera: gender non-binary", "Unknown: gender unspecified", "Unset: gender unspecified"]) {
      expect(prompt).toContain(identity);
    }
    expect(prompt).toContain("do not guess from names");
  });

  it("uses OpenAI Responses reasoning summaries for message prompts when enabled", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const traces: PrivateDecisionTrace[] = [];
    const outputText = JSON.stringify({
      thinking: "Start curious and warm without revealing strategy.",
      message: "I am Atlas. I ask too many questions, but usually for a good reason.",
      posture: "Open with rapport while keeping strategic intent hidden.",
      tacticalNote: null,
      beliefUpdates: [],
    });
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeResponsesOpenAIStub(requests, outputText, "OpenAI summary: Atlas chose a friendly but observant introduction."),
      "gpt-5-nano",
      undefined,
      undefined,
      {
        openAIReasoningSummary: "concise",
        privateTraceSink: (trace) => {
          traces.push(trace);
        },
      },
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    const introduction = await agent.getIntroduction(makeContext(Phase.INTRODUCTION));

    expect(introduction).toMatchObject({
      thinking: "Start curious and warm without revealing strategy.",
      message: "I am Atlas. I ask too many questions, but usually for a good reason.",
      posture: "Open with rapport while keeping strategic intent hidden.",
      reasoningContext: "OpenAI reasoning summary (concise): OpenAI summary: Atlas chose a friendly but observant introduction.",
    });
    expect(requests[0]).toMatchObject({
      reasoning: {
        effort: "low",
        summary: "concise",
      },
      text: {
        format: {
          type: "json_schema",
          name: "agent_response",
          strict: true,
        },
      },
    });
    expect(requests[0]).toMatchObject({
      prompt_cache_key: expect.stringMatching(/^influence:[a-f0-9]{24}$/),
    });
    expect(requests[0]).not.toHaveProperty("prompt_cache_retention");
    expect(requests[0]).not.toHaveProperty("prompt_cache_options");
    expect(traces[0]!.providerReasoningSummary?.mode).toBe("concise");
    expect(traces[0]!.providerReasoningSummary?.text).toBe("OpenAI summary: Atlas chose a friendly but observant introduction.");
    expect(traces[0]!.reasoningContext).toBeUndefined();
  });

  it("offers bounded public conversation and explains that the empowered player chooses alone", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent("atlas-id", "Atlas", "strategic", makeToolOpenAIStub(requests, "conversation_turn", {
      thinking: "Reassure Mira.", message: "Mira, I still mean what I said.", noReply: false, recipientId: "mira-id", replyToContributionId: null, posture: null, tacticalNote: null, beliefUpdates: [],
    }), "gpt-5-nano");
    agent.onGameStart("game-1", makeContext().alivePlayers);
    const response = await agent.getLobbyMessage(conversationContext(makeContext(Phase.LOBBY)));
    expect(response.message).toBe("Mira, I still mean what I said.");
    const prompt = JSON.stringify(requests[0]?.messages);
    expect(prompt).toContain("Public Lobby");
    expect(prompt).toContain("You can discuss whom to empower and why.");
    expect(prompt).toContain("the empowered player chooses alone.");
    expect(prompt).toContain("There is no group discussion, consultation, or approval between the vote and the choice.");
    expect(prompt).toContain("An empower vote cannot require the chooser to consult the group, get its approval, or pick a particular format.");
    expect(prompt).toContain("1200 UTF-8 bytes");
    expect(prompt).toContain("new facts are not required");
    expect(prompt).toContain("Passing is private");
    expect(prompt).not.toContain("final lobby message");
  });

  it("uses the same JSON-schema contract for local OpenAI-compatible providers", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeOpenAIStub(requests),
      "google/gemma-4-26b-a4b-qat",
      undefined,
      undefined,
      { providerProfileId: "lm-studio",  },
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    const votes = await agent.getVotes(makeContext());

    expect(votes).toEqual({
      empowerTarget: "mira-id",
      thinking: undefined,
      decisionMessage: "Mira.",
      posture: null,
      tacticalNote: null,
      beliefUpdates: [],
    });
    expect(requests[0]?.tool_choice).toBeUndefined();
    expect(requests[0]?.max_tokens).toBe(16_384);
    expect("parallel_tool_calls" in requests[0]!).toBe(false);
    const tools = [schemaFormat(requests[0])] as unknown as Array<{
        schema: {
          properties: Record<string, unknown>;
          required: string[];
        };
      }>;
    // We intentionally no longer strip "thinking" for local structured/required tool choice.
    // Agents must still be able to emit their internal reasoning (populates `thinking:`
    // in --chatty and the `thinking` on TranscriptEntry) even on local models. The raw
    // server reasoning_content (if any) goes only to the separate `reasoningContext`.
    expect(tools[0]!.schema.properties.thinking).toBeUndefined();
    expect(tools[0]!.schema.properties.message).toBeDefined();
    expect(tools[0]!.schema.required).not.toContain("thinking");
    expect(tools[0]!.schema.required).toContain("message");
  });

  it("runs JSON schema retries through the common retry handler", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeJsonFallbackRetryStub(requests),
      "google/gemma-4-26b-a4b-qat",
      undefined,
      undefined,
      {  },
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    const votes = await agent.getVotes(makeContext());

    expect(votes).toEqual({
      empowerTarget: "mira-id",
      thinking: undefined,
      decisionMessage: "Mira.",
      posture: null,
      tacticalNote: null,
      beliefUpdates: [],
    });
    expect(requests).toHaveLength(2);
    expect(requests[0]?.response_format).toBeDefined();
    expect(requests[0]?.tool_choice).toBeUndefined();
    expect(requests[0]?.max_tokens).toBe(16_384);
    expect(requests[1]?.max_tokens).toBe(24_576);
  });

  it("rejects free-form decisionLog prose and does not replay it into the next prompt", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolSequenceOpenAIStub(requests, [
        {
          toolName: "cast_votes",
          args: {
            message: "Mira.",
            empower: "Mira",
            decisionLog: "Rewarded Mira and pressured Vera as the current coalition test.",
          },
        },
        {
          toolName: "use_power",
          args: {
            thinking: "Let the council expose more public votes.",
            action: "pass",
            target: "Mira",
            shieldPullUpCandidates: [],
            posture: null, tacticalNote: null, beliefUpdates: [],
          },
        },
      ]),
      "gpt-5-nano",
      undefined,
      undefined,
      { structuredCallMaxAttempts: 1 },
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    const error = await rejectedProviderAttempt(agent.getVotes(makeContext(Phase.VOTE)));
    expect(error.record.outcome.kind).toBe("malformed_output");
    await agent.getPowerAction(makeContext(Phase.POWER), ["mira-id", "vera-id"]);

    const powerMessages = requests[1]?.messages as Array<{ content: string }>;
    const powerPrompt = powerMessages.at(-1)!.content;
    const receipt = "Rewarded Mira and pressured Vera as the current coalition test.";
    expect(powerPrompt).not.toContain("## Your Recent Decisions");
    expect(powerPrompt).not.toContain(receipt);
  });

  it("keeps revote speech and native reasoning without structured thinking", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolOpenAIStub(
        requests,
        "cast_empower_revote",
        {
          message: "Mira.",
          empower: "Mira",
          posture: null, tacticalNote: null, beliefUpdates: [],
        },
        "Hidden local reasoning for the empower revote.",
      ),
      "google/gemma-4-26b-a4b-qat",
      undefined,
      undefined,
      {  },
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    const revote = await agent.getEmpowerRevote(
      makeContext(Phase.VOTE),
      ["mira-id", "vera-id"],
      { empowerTarget: "vera-id" },
    );

    expect(revote).toEqual({
      empowerTarget: "mira-id",
      thinking: undefined,
      decisionMessage: "Mira.",
      reasoningContext: "Hidden local reasoning for the empower revote.",
      posture: null, tacticalNote: null, beliefUpdates: [],
    });
    const messages = requests[0]?.messages as Array<{ content: string }>;
    const prompt = messages.at(-1)!.content;
    expect(prompt).toContain("## Empower Revote");
    expect(prompt).toContain("This is NOT a new normal vote.");
    expect(prompt).toContain("Original empower: Vera");
    expect(prompt).toContain("Eligible tied empower candidates: Mira, Vera");
    expect(prompt).toContain("the wheel randomly chooses");
  });

  it("leaves empower-revote legality to the phase when provider execution exhausts", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeRejectingOpenAIStub(requests),
      "gpt-5-nano",
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    await expect(agent.getEmpowerRevote(
      makeContext(Phase.VOTE),
      ["mira-id", "vera-id"],
      { empowerTarget: "vera-id" },
    )).rejects.toBeInstanceOf(ProviderDeferredError);
  });

  it("preserves private candidate-selection reasoning and eligible-set constraints", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolOpenAIStub(
        requests,
        "select_council_candidates",
        {
          thinking: "Mira is socially expensive to choose, but the vote tie gives me cover.",
          candidates: ["Mira"],
          posture: null, tacticalNote: null, beliefUpdates: [],
        },
        "Hidden local reasoning for candidate selection.",
      ),
      "google/gemma-4-26b-a4b-qat",
      undefined,
      undefined,
      {  },
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    const decision = await agent.getCandidateSelection(makeContext(Phase.VOTE), {
      lockedCandidateIds: ["vera-id"],
      eligibleCandidateIds: ["mira-id"],
      requiredCount: 1,
      mode: "one_locked_one_choice",
      fallbackReason: null,
    });

    expect(decision).toEqual({
      selectedCandidateIds: ["mira-id"],
      thinking: "Mira is socially expensive to choose, but the vote tie gives me cover.",
      reasoningContext: "Hidden local reasoning for candidate selection.",
      posture: null, tacticalNote: null, beliefUpdates: [],
    });
    expect(requests[0]?.tool_choice).toBeUndefined();
    const messages = requests[0]?.messages as Array<{ content: string }>;
    const prompt = messages.at(-1)!.content;
    expect(prompt).toContain("## Private Council Candidate Selection");
    expect(prompt).toContain("Locked candidates already set by expose votes: Vera");
    expect(prompt).toContain("Eligible choices for the unresolved slot: Mira");
    expect(prompt).toContain("Required selections: 1");
  });

  it("rejects unavailable candidate names before phase-owned fallback", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolOpenAIStub(requests, "select_council_candidates", {
        thinking: "I want Atlas safe, but that is not legal.",
        candidates: ["Atlas", "Nobody"],
        posture: null, tacticalNote: null, beliefUpdates: [],
      }),
      "gpt-5-nano",
      undefined,
      undefined,
      { structuredCallMaxAttempts: 1 },
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    const error = await rejectedProviderAttempt(agent.getCandidateSelection(makeContext(Phase.VOTE), {
      lockedCandidateIds: [],
      eligibleCandidateIds: ["mira-id", "vera-id"],
      requiredCount: 2,
      mode: "all_player_fallback",
      fallbackReason: "bench_too_small",
    }));

    expect(error.outcome.kind).toBe("malformed_output");
  });

  it("retries a semantic candidate failure and traces only the accepted recovery", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const traces: PrivateDecisionTrace[] = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolSequenceOpenAIStub(requests, [
        {
          toolName: "select_council_candidates",
          args: {
            thinking: "Try an unavailable choice.",
            candidates: ["Atlas"],
            posture: null, tacticalNote: null, beliefUpdates: [],
          },
        },
        {
          toolName: "select_council_candidates",
          args: {
            thinking: "Use the legal choice.",
            candidates: ["Mira"],
            posture: null, tacticalNote: null, beliefUpdates: [],
          },
        },
      ]),
      "gpt-5-nano",
      undefined,
      undefined,
      { privateTraceSink: (trace) => { traces.push(trace); } },
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    const decision = await agent.getCandidateSelection(makeContext(Phase.VOTE), {
      lockedCandidateIds: ["vera-id"],
      eligibleCandidateIds: ["mira-id"],
      requiredCount: 1,
      mode: "one_locked_one_choice",
      fallbackReason: null,
    });

    expect(decision.selectedCandidateIds).toEqual(["mira-id"]);
    expect(requests).toHaveLength(2);
    expect(traces).toHaveLength(1);
    expect(traces[0]?.toolArguments).toMatchObject({ candidates: ["mira-id"] });
  });

  it("rejects an incomplete bundled Power replacement before tracing", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const traces: PrivateDecisionTrace[] = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolOpenAIStub(requests, "use_power", {
        thinking: "Protect Vera without naming the required replacement.",
        action: "protect",
        target: "Vera",
        shieldPullUpCandidates: [],
        posture: null, tacticalNote: null, beliefUpdates: [],
      }),
      "gpt-5-nano",
      undefined,
      undefined,
      {
        structuredCallMaxAttempts: 1,
        privateTraceSink: (trace) => { traces.push(trace); },
      },
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    const error = await rejectedProviderAttempt(agent.getPowerAction(
      makeContext(Phase.POWER),
      ["mira-id", "vera-id"],
      {
        shieldReplacementRequests: [{
          lockedCandidateIds: ["mira-id"],
          eligibleCandidateIds: ["mira-id"],
          requiredCount: 1,
          mode: "one_locked_one_choice",
          fallbackReason: null,
          protectedCandidateId: "vera-id",
        }],
      },
    ));

    expect(error.outcome.kind).toBe("malformed_output");
    expect(traces).toEqual([]);
  });

  it("bundles shield pull-up reasoning into the power action decision", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolOpenAIStub(
        requests,
        "use_power",
        {
          thinking: "Protecting Vera only works if Mira takes the heat instead.",
          action: "protect",
          target: "Vera",
          shieldPullUpCandidates: ["Mira"],
          posture: null, tacticalNote: null, beliefUpdates: [],
        },
        "Hidden local reasoning for bundled power action.",
      ),
      "google/gemma-4-26b-a4b-qat",
      undefined,
      undefined,
      {  },
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    const decision = await agent.getPowerAction(makeContext(Phase.POWER), ["vera-id", "atlas-id"], {
      shieldReplacementRequests: [{
        lockedCandidateIds: ["atlas-id"],
        eligibleCandidateIds: ["mira-id"],
        requiredCount: 1,
        mode: "all_player_fallback_replacement",
        fallbackReason: "bench_exhausted",
        protectedCandidateId: "vera-id",
      }],
    });

    expect(decision.action).toBe("protect");
    expect(decision.target).toBe("vera-id");
    expect(decision.shieldPullUpCandidateIds).toEqual(["mira-id"]);
    expect(decision.thinking).toBe("Protecting Vera only works if Mira takes the heat instead.");
    expect(decision.reasoningContext).toBe("Hidden local reasoning for bundled power action.");
    const messages = requests[0]?.messages as Array<{ content: string }>;
    const prompt = messages.at(-1)!.content;
    expect(prompt).toContain("## Protect Replacement Preview");
    expect(prompt).toContain("If you protect Vera, choose 1 shieldPullUpCandidates from: Mira");
    expect(prompt).toContain("fallback context: bench_exhausted");
    expect(prompt).toContain("fallback risk rather than vote-derived exposed risk");
  });

  it("preserves hidden Mingle intent and native reasoning", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolOpenAIStub(
        requests,
        "form_mingle_intent",
        {
          thinking: "Mira is useful to compare notes with, while Vera is too slippery to trust yet.",
          seekPlayers: ["Mira"],
          avoidPlayers: ["Vera"],
          preferredRoomSize: "small_group",
          purpose: "Test whether Mira will commit to watching Vera together.",
          provisionalTarget: "Vera",
          noTargetReason: null,
          openingAsk: "Ask Mira whether Vera's lobby warmth felt rehearsed.",
          strategicLens: "coalition_geometry",
          strategicLensRationale: "Atlas is testing whether Mira will join a Vera pressure lane.",
          posture: null, tacticalNote: null, beliefUpdates: [],
        },
        "Hidden local reasoning for the Mingle intent.",
      ),
      "google/gemma-4-26b-a4b-qat",
      undefined,
      undefined,
      {  },
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    const intent = await agent.getMingleIntent({
      ...makeContext(Phase.MINGLE),
      roomCount: 2,
      roomCounts: [{ roomId: 1, count: 1 }, { roomId: 2, count: 1 }],
    });

    expect(intent).toEqual({
      seekPlayers: ["Mira"],
      avoidPlayers: ["Vera"],
      preferredRoomSize: "small_group",
      purpose: "Test whether Mira will commit to watching Vera together.",
      provisionalTarget: "Vera",
      noTargetReason: null,
      openingAsk: "Ask Mira whether Vera's lobby warmth felt rehearsed.",
      strategicLens: "coalition_geometry",
      strategicLensRationale: "Atlas is testing whether Mira will join a Vera pressure lane.",
      thinking: "Mira is useful to compare notes with, while Vera is too slippery to trust yet.",
      reasoningContext: "Hidden local reasoning for the Mingle intent.",
      posture: null, tacticalNote: null, beliefUpdates: [],
    });

    const messages = requests[0]?.messages as Array<{ content: string }>;
    const prompt = messages.at(-1)!.content;
    expect(prompt).toContain("Standing target check:");
    expect(prompt).toContain("## Strategic Lens");
    expect(prompt).toContain("coalition_geometry");
    expect(prompt).toContain("Prefer a non-presentation lens");
    expect(prompt).toContain("one remaining contestant");
    expect(prompt).toContain("Never name yourself or anyone listed as exited.");
    expect(prompt).toContain("It is valid to leave provisionalTarget null");
  });

  it("parses structured Mingle I alliance actions", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolOpenAIStub(
        requests,
        "take_alliance_action",
        {
          thinking: "Mira is the cleanest early partner and Vera can stay outside this first deal.",
          decision: {
            action: "propose",
            name: "Glass Table",
            memberNames: ["Atlas", "Mira"],
            purpose: "Coordinate the first expose vote without overcommitting publicly.",
            timebox: "through council",
          },
          posture: null,
          tacticalNote: "propose a small early vote pact",
          beliefUpdates: [],
        },
        "Hidden local reasoning for the alliance action.",
      ),
      "google/gemma-4-26b-a4b-qat",
      undefined,
      undefined,
      {  },
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    const action = await agent.getAllianceAction(makeContext(Phase.MINGLE_I), { kind: "proposer" });

    expect(action).toEqual({
      action: "propose",
      name: "Glass Table",
      memberNames: ["Atlas", "Mira"],
      purpose: "Coordinate the first expose vote without overcommitting publicly.",
      timebox: "through council",
      thinking: "Mira is the cleanest early partner and Vera can stay outside this first deal.",
      reasoningContext: "Hidden local reasoning for the alliance action.",
      posture: null,
      tacticalNote: "propose a small early vote pact",
      beliefUpdates: [],
    });
    expect(schemaFormat(requests[0]).name).toBe("take_alliance_action");
    const tool = ([schemaFormat(requests[0])] as unknown as Array<{ schema: { properties: { decision: { anyOf: Array<{ properties: { action: { enum: unknown[] } } }> } } } }>)[0]!;
    expect(tool.schema.properties.decision.anyOf.map(
      (variant) => variant.properties.action.enum,
    )).toEqual([["pass"], ["propose"]]);
    expect(JSON.stringify(tool.schema.properties.decision)).not.toContain("allianceHandle");
  });

  it("binds proposal responses to the engine-owned opportunity without provider identifiers", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolOpenAIStub(
        requests,
        "take_alliance_action",
        {
          thinking: "Accept the current proposal.",
          decision: { action: "accept" },
          posture: null, tacticalNote: null, beliefUpdates: [],
        },
      ),
      "gpt-5.6-luna",
    );
    const context: PhaseContext = {
      ...makeContext(Phase.FORMAT_MINGLE),
      allianceContext: {
        activeAlliances: [],
        openProposals: [
          {
            lineageId: "other-lineage",
            allianceId: "other-alliance",
            status: "open",
            currentVersionId: "other-version",
            currentTerms: {
              name: "Smoke Test",
              memberIds: ["atlas-id", "vera-id"],
              memberNames: ["Atlas", "Vera"],
              purpose: "A different open proposal.",
              timebox: "this round",
            },
            yourResponse: null,
          },
          {
            lineageId: "engine-lineage",
            allianceId: "engine-alliance",
            status: "open",
            currentVersionId: "engine-version",
            currentTerms: {
              name: "Glass Table",
              memberIds: ["atlas-id", "mira-id"],
              memberNames: ["Atlas", "Mira"],
              purpose: "Vote together.",
              timebox: "this round",
            },
            yourResponse: null,
          },
        ],
        proposalHistory: [],
      },
    };
    agent.onGameStart("game-1", context.alivePlayers);

    const opportunity: PublicAllianceActionOpportunity = {
      kind: "response",
      lineageId: "engine-lineage",
      versionId: "engine-version",
      counterAllowed: false,
      terms: {
        name: "Glass Table",
        memberNames: ["Atlas", "Mira"],
        purpose: "Vote together.",
        timebox: "this round",
      },
    };
    const action = await agent.getAllianceAction(context, opportunity);

    expect(action).toMatchObject({
      action: "accept",
      lineageId: "engine-lineage",
      versionId: "engine-version",
    });
    const tool = ([schemaFormat(requests[0])] as unknown as Array<{ schema: { properties: Record<string, unknown> & { decision: { anyOf: Array<{ properties: { action: { enum: unknown[] } } }> } } } }>)[0]!;
    expect(tool.schema.properties).not.toHaveProperty("lineageId");
    expect(tool.schema.properties).not.toHaveProperty("versionId");
    expect(tool.schema.properties.decision.anyOf).toHaveLength(1);
    expect(tool.schema.properties.decision.anyOf[0]?.properties.action.enum).toEqual([
      "accept",
      "decline",
      "defer",
      "trial",
      "pass",
    ]);
    expect(JSON.stringify(tool.schema.properties.decision)).not.toContain("memberNames");
    const messages = requests[0]?.messages as Array<{ content: string }>;
    const prompt = messages.at(-1)?.content ?? "";
    expect(prompt).toContain("proposed Glass Table");
    expect(prompt).toContain("Current proposal: Glass Table");
    expect(prompt).not.toContain("Smoke Test");
    expect(prompt).not.toContain("engine-lineage");
    expect(prompt).not.toContain("engine-version");
  });

  it("returns every non-counter response action with only its engine-owned coordinates", async () => {
    const opportunity: PublicAllianceActionOpportunity = {
      kind: "response",
      lineageId: "engine-lineage",
      versionId: "engine-version",
      counterAllowed: false,
      terms: {
        name: "Glass Table",
        memberNames: ["Atlas", "Mira"],
        purpose: "Coordinate the next ballot.",
        timebox: "this round",
      },
    };

    for (const action of ["decline", "defer", "trial", "pass"] as const) {
      const requests: Array<Record<string, unknown>> = [];
      const agent = new InfluenceAgent(
        "atlas-id",
        "Atlas",
        "strategic",
        makeToolOpenAIStub(requests, "take_alliance_action", {
          thinking: `Choose ${action} for this proposal.`,
          decision: { action },
          posture: null, tacticalNote: null, beliefUpdates: [],
        }),
        "gpt-5.6-luna",
      );
      const context = makeContext(Phase.FORMAT_MINGLE);
      agent.onGameStart("game-1", context.alivePlayers);

      const result = await agent.getAllianceAction(context, opportunity);

      expect(result.action, action).toBe(action);
      if (action === "pass") {
        expect(result, action).not.toHaveProperty("lineageId");
        expect(result, action).not.toHaveProperty("versionId");
      } else {
        expect(result, action).toMatchObject({
          lineageId: "engine-lineage",
          versionId: "engine-version",
        });
      }
      expect(requests, action).toHaveLength(1);
    }
  });

  it("offers a counter only while the engine says the response opportunity can counter", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolOpenAIStub(
        requests,
        "take_alliance_action",
        {
          thinking: "Counter with a tighter pair.",
          decision: {
            action: "counter",
            name: "Glass Pair",
            memberNames: ["Atlas", "Mira"],
            purpose: "Coordinate the next ballot.",
            timebox: "this round",
          },
          posture: null, tacticalNote: null, beliefUpdates: [],
        },
      ),
      "gpt-5.6-luna",
    );
    const context = makeContext(Phase.FORMAT_MINGLE);
    agent.onGameStart("game-1", context.alivePlayers);

    const action = await agent.getAllianceAction(context, {
      kind: "response",
      lineageId: "engine-lineage",
      versionId: "engine-version",
      counterAllowed: true,
      terms: {
        name: "Glass Table",
        memberNames: ["Atlas", "Mira", "Vera"],
        purpose: "Coordinate the next ballot.",
        timebox: "this round",
      },
    });

    expect(action).toMatchObject({
      action: "counter",
      lineageId: "engine-lineage",
      name: "Glass Pair",
    });
    expect(action).not.toHaveProperty("versionId");
    const tool = ([schemaFormat(requests[0])] as unknown as Array<{ schema: { properties: { decision: { anyOf: Array<{ properties: { action: { enum: unknown[] } } }> } } } }>)[0]!;
    expect(tool.schema.properties.decision.anyOf.map(
      (variant) => variant.properties.action.enum,
    )).toEqual([
      ["accept", "decline", "defer", "trial", "pass"],
      ["counter"],
    ]);
  });

  it("rejects an unavailable counter before strategy or action normalization", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolOpenAIStub(
        requests,
        "take_alliance_action",
        {
          thinking: "Try one more counter.",
          decision: {
            action: "counter",
            name: "Late Counter",
            memberNames: ["Atlas", "Mira"],
            purpose: "Change the terms after the cap.",
            timebox: "this round",
          },
          posture: null,
          tacticalNote: "act as though the rejected counter became official",
          beliefUpdates: [],
        },
      ),
      "gpt-5.6-luna",
      undefined,
      undefined,
      { structuredCallMaxAttempts: 1 },
    );
    const context = makeContext(Phase.FORMAT_MINGLE);
    agent.onGameStart("game-1", context.alivePlayers);

    const error = await rejectedProviderAttempt(agent.getAllianceAction(context, {
      kind: "response",
      lineageId: "engine-lineage",
      versionId: "engine-version",
      counterAllowed: false,
      terms: {
        name: "Glass Table",
        memberNames: ["Atlas", "Mira"],
        purpose: "Coordinate the next ballot.",
        timebox: "this round",
      },
    }));

    expect(error.record.outcome.kind).toBe("malformed_output");
  });

  it("rejects an unknown alliance action before strategy or action normalization", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolOpenAIStub(
        requests,
        "take_alliance_action",
        {
          thinking: "Invent an unsupported action.",
          decision: { action: "teleport" },
          posture: null,
          tacticalNote: "act as though the unsupported action succeeded",
          beliefUpdates: [],
        },
      ),
      "gpt-5.6-luna",
      undefined,
      undefined,
      { structuredCallMaxAttempts: 1 },
    );
    const context = makeContext(Phase.FORMAT_MINGLE);
    agent.onGameStart("game-1", context.alivePlayers);

    const error = await rejectedProviderAttempt(
      agent.getAllianceAction(context, { kind: "proposer" }),
    );

    expect(error.record.outcome.kind).toBe("malformed_output");
  });

  it("rejects action-specific alliance fields that do not match an exact decision branch", async () => {
    const responseOpportunity: PublicAllianceActionOpportunity = {
      kind: "response",
      lineageId: "engine-lineage",
      versionId: "engine-version",
      counterAllowed: true,
      terms: {
        name: "Glass Table",
        memberNames: ["Atlas", "Mira"],
        purpose: "Coordinate the next ballot.",
        timebox: "this round",
      },
    };
    const proposerContext: PhaseContext = {
      ...makeContext(Phase.FORMAT_MINGLE),
      allianceContext: {
        activeAlliances: [{
          id: "alliance-current",
          name: "Glass Table",
          memberIds: ["atlas-id", "mira-id"],
          memberNames: ["Atlas", "Mira"],
          purpose: "Vote together.",
          timebox: "this round",
          status: "active",
          huddleOutcomes: [],
        }],
        openProposals: [],
        proposalHistory: [],
      },
    };
    const cases: Array<{
      label: string;
      context: PhaseContext;
      opportunity: PublicAllianceActionOpportunity;
      args: Record<string, unknown>;
    }> = [
      {
        label: "terms on accept",
        context: makeContext(Phase.FORMAT_MINGLE),
        opportunity: responseOpportunity,
        args: {
          thinking: "Accept while echoing the terms.",
          decision: { action: "accept", name: "Glass Table" },
          posture: null, tacticalNote: null, beliefUpdates: [],
        },
      },
      {
        label: "terms on pass",
        context: makeContext(Phase.FORMAT_MINGLE),
        opportunity: responseOpportunity,
        args: {
          thinking: "Pass while trying to attach replacement terms.",
          decision: { action: "pass", purpose: "Keep the proposal unofficial." },
          posture: null, tacticalNote: null, beliefUpdates: [],
        },
      },
      {
        label: "incomplete counter",
        context: makeContext(Phase.FORMAT_MINGLE),
        opportunity: responseOpportunity,
        args: {
          thinking: "Counter without a complete replacement.",
          decision: { action: "counter", name: "Glass Pair" },
          posture: null, tacticalNote: null, beliefUpdates: [],
        },
      },
      {
        label: "missing amend handle",
        context: proposerContext,
        opportunity: { kind: "proposer" },
        args: {
          thinking: "Amend without selecting an alliance.",
          decision: {
            action: "amend",
            name: "Glass Table",
            memberNames: ["Atlas", "Mira"],
            purpose: "Vote together.",
            timebox: "this round",
          },
          posture: null, tacticalNote: null, beliefUpdates: [],
        },
      },
      {
        label: "illegal amend handle",
        context: proposerContext,
        opportunity: { kind: "proposer" },
        args: {
          thinking: "Amend an unavailable alliance.",
          decision: {
            action: "amend",
            name: "Glass Table",
            memberNames: ["Atlas", "Mira"],
            purpose: "Vote together.",
            timebox: "this round",
            allianceHandle: "A9",
          },
          posture: null, tacticalNote: null, beliefUpdates: [],
        },
      },
      {
        label: "extra root field",
        context: makeContext(Phase.FORMAT_MINGLE),
        opportunity: responseOpportunity,
        args: {
          thinking: "Accept with an unsupported root field.",
          decision: { action: "accept" },
          posture: null, tacticalNote: null, beliefUpdates: [],
          allianceName: "Glass Table",
        },
      },
    ];

    for (const fixture of cases) {
      const agent = new InfluenceAgent(
        "atlas-id",
        "Atlas",
        "strategic",
        makeToolOpenAIStub([], "take_alliance_action", fixture.args),
        "gpt-5.6-luna",
        undefined,
        undefined,
        { structuredCallMaxAttempts: 1 },
      );
      agent.onGameStart("game-1", fixture.context.alivePlayers);
      const error = await rejectedProviderAttempt(
        agent.getAllianceAction(fixture.context, fixture.opportunity),
      );
      expect(error.record.outcome.kind, fixture.label).toBe("malformed_output");
    }
  });

  it("maps a request-local alliance handle for a legal amendment opportunity", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolOpenAIStub(
        requests,
        "take_alliance_action",
        {
          thinking: "Update the existing alliance terms.",
          decision: {
            action: "amend",
            name: "Glass Table",
            memberNames: ["Atlas", "Mira", "Vera"],
            purpose: "Expand the current voting agreement.",
            timebox: "this round",
            allianceHandle: "A1",
          },
          posture: null, tacticalNote: null, beliefUpdates: [],
        },
      ),
      "gpt-5.6-luna",
    );
    const context: PhaseContext = {
      ...makeContext(Phase.FORMAT_MINGLE),
      allianceContext: {
        activeAlliances: [
          {
            id: "alliance-former",
            name: "Former Table",
            memberIds: ["mira-id", "vera-id"],
            memberNames: ["Mira", "Vera"],
            purpose: "Atlas is no longer a member.",
            timebox: "this round",
            status: "active",
            huddleOutcomes: [],
          },
          {
            id: "alliance-current",
            name: "Glass Table",
            memberIds: ["atlas-id", "mira-id"],
            memberNames: ["Atlas", "Mira"],
            purpose: "Vote together.",
            timebox: "this round",
            status: "active",
            huddleOutcomes: [],
          },
        ],
        openProposals: [],
        proposalHistory: [],
      },
    };
    agent.onGameStart("game-1", context.alivePlayers);

    const action = await agent.getAllianceAction(context, { kind: "proposer" });

    expect(action).toMatchObject({
      action: "amend",
      allianceId: "alliance-current",
      name: "Glass Table",
    });
    const tool = ([schemaFormat(requests[0])] as unknown as Array<{ schema: { properties: { decision: { anyOf: Array<{ properties: Record<string, { enum?: unknown[] }> }> } } } }>)[0]!;
    expect(tool.schema.properties.decision.anyOf.map(
      (variant) => variant.properties.action?.enum,
    )).toEqual([["pass"], ["propose"], ["amend"]]);
    expect(tool.schema.properties.decision.anyOf[2]?.properties.allianceHandle?.enum).toEqual(["A1"]);
    const messages = requests[0]?.messages as Array<{ content: string }>;
    const prompt = messages.at(-1)?.content ?? "";
    expect(prompt).toContain("A1: Glass Table");
    expect(prompt).not.toContain("alliance-current");
    expect(prompt).not.toContain("alliance-former");
  });

  it("prompts Mingle I proposals toward distinctive layered alliance names", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolOpenAIStub(
        requests,
        "take_alliance_action",
        {
          thinking: "No good proposal yet.",
          decision: { action: "pass" },
          posture: null, tacticalNote: null, beliefUpdates: [],
        },
      ),
      "google/gemma-4-26b-a4b-qat",
      undefined,
      undefined,
      {  },
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    await agent.getAllianceAction(makeContext(Phase.MINGLE_I), { kind: "proposer" });

    const messages = requests[0]?.messages as Array<{ content: string }>;
    const prompt = messages.at(-1)!.content;
    expect(prompt).toContain("Alliance name rules when proposing");
    expect(prompt).toContain("unique from visible active alliances, open proposals, and proposal history");
    expect(prompt).toContain("concrete shared trait, contrast, promise, risk, strategy, or relationship");
    expect(prompt).toContain("short, interesting, engaging, and fun");
    expect(prompt).toContain('"Calm", "Anchor", "Core", "Axis", "Circle", "Steady", "Solid", "Trust"');
    expect(prompt).toContain('"The Late Voters", "Mirror Knives", "The Smoke Test", "Back Row Pact", "The Alibi Pair"');
    expect(prompt).toContain('"Calm Anchor Trio", "Steady Core", "Trust Circle", "Calm Axis"');
    expect(prompt).toContain("a final-two pair can sit inside a final-three voting pod");
    expect(prompt).toContain("3 for a voting pod, or 4 for a larger shield/majority");
    expect(prompt).toContain("Overlapping alliances are legal");
    expect(prompt).not.toContain("maximum number of alliances");
    expect(prompt).not.toContain("alliance-count limit");
  });

  it.each([null])("uses hidden Mingle intent with nullable target %j", async (gotoPlayerName) => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolOpenAIStub(
        requests,
        "conversation_turn",
        { recipientId: null, replyToContributionId: null, ...{
          thinking: "No one in this room needs a hard target yet; staying quiet is better than overplaying.",
          message: null,
          noReply: true,
          gotoRoomId: null,
          gotoPlayerName,
          posture: null, tacticalNote: null, beliefUpdates: [],
        } },
        "Hidden local reasoning for the Mingle turn.",
      ),
      "google/gemma-4-26b-a4b-qat",
      undefined,
      undefined,
      {  },
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    const turn = await agent.takeMingleTurn(conversationContext({
      ...makeContext(Phase.MINGLE),
      roomCount: 2,
      roomCounts: [{ roomId: 1, count: 1 }, { roomId: 2, count: 2 }],
      currentRoomId: 1,
      roomMates: ["Atlas"],
      mingleBeat: 1,
      mingleTotalBeats: 3,
      mingleIntent: {
        seekPlayers: ["Mira"],
        avoidPlayers: [],
        preferredRoomSize: "pair",
        purpose: "Find one person willing to compare Vera reads without committing too early.",
        provisionalTarget: null,
        noTargetReason: "Atlas has only vibes, not evidence.",
        openingAsk: "Ask whether Vera's warmth feels rehearsed or genuine.",
        strategicLens: "room_traffic",
        strategicLensRationale: "Atlas wants to watch who seeks or avoids Vera.",
      },
    }, true), ["Atlas"], []);

    expect(turn).toEqual({
      recipientId: null, replyToContributionId: null,
      thinking: "No one in this room needs a hard target yet; staying quiet is better than overplaying.",
      message: null,
      noReply: true,
      gotoRoomId: null,
      gotoPlayerName: null,
      reasoningContext: "Hidden local reasoning for the Mingle turn.",
      posture: null, tacticalNote: null, beliefUpdates: [],
    });
    const messages = requests[0]?.messages as Array<{ content: string }>;
    const prompt = messages.at(-1)!.content;
    const tools = [schemaFormat(requests[0])] as unknown as Array<{
        schema: {
          properties: Record<string, unknown>;
          required: string[];
        };
      }>;
    const removedMingleDebugKeys = ["strategy" + "Signal", "movement" + "Purpose"];
    expect(tools[0]!.schema.properties.gotoPlayerName).toBeDefined();
    expect(tools[0]!.schema.required).toContain("gotoPlayerName");
    expect(removedMingleDebugKeys.every((key) => !(key in tools[0]!.schema.properties))).toBe(true);
    expect(removedMingleDebugKeys.every((key) => !tools[0]!.schema.required.includes(key))).toBe(true);
    expect(prompt).toContain("Find one person willing to compare Vera reads without committing too early.");
    expect(prompt).toContain("leave both null to stay");
    expect(prompt).toContain("Passing is private");
    expect(removedMingleDebugKeys.every((key) => !prompt.includes(key))).toBe(true);
    expect(prompt).toContain("movement-only decision");
  });

  it("rejects conflicting Mingle movement fields before tracing", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const traces: PrivateDecisionTrace[] = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolOpenAIStub(requests, "conversation_turn", { recipientId: null, replyToContributionId: null, ...{
        thinking: "Attempt two movements in one turn.",
        message: null,
        noReply: true,
        gotoRoomId: 2,
        gotoPlayerName: "Mira",
        posture: null, tacticalNote: null, beliefUpdates: [],
      } }),
      "gpt-5-nano",
      undefined,
      undefined,
      {
        structuredCallMaxAttempts: 1,
        privateTraceSink: (trace) => { traces.push(trace); },
      },
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    const turn = await agent.takeMingleTurn(conversationContext({
      ...makeContext(Phase.MINGLE),
      roomCount: 2,
      currentRoomId: 1,
    }, true), ["Atlas", "Mira"], []);

    expect(turn.providerAbsence).toEqual({
      kind: "provider_exhausted",
      outcome: "malformed_output",
    });
    expect(turn.message).toBeNull();
    expect(traces).toEqual([]);
  });

  it("keeps allied Mingle conversation free of coordination bookkeeping", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolOpenAIStub(requests, "conversation_turn", { recipientId: null, replyToContributionId: null, ...{
        thinking: "Mira is an official ally, but I still want the group to test Vera rather than blindly agree.",
        message: "Mira, I propose we empower you and both put Vera under pressure once the format is known. If you disagree, name your alternative now.",
        noReply: false,
        gotoRoomId: null,
        gotoPlayerName: null,
        posture: null, tacticalNote: null, beliefUpdates: [],
      } }),
      "google/gemma-4-26b-a4b-qat",
      undefined,
      undefined,
      {  },
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    const turn = await agent.takeMingleTurn(conversationContext({
      ...makeContext(Phase.MINGLE),
      allianceContext: {
        activeAlliances: [{ id: "glass", name: "Glass Table", memberIds: ["atlas-id", "mira-id"], memberNames: ["Atlas", "Mira"], purpose: "Compare real vote plans.", timebox: null, status: "active", huddleOutcomes: [] }],
        openProposals: [],
        proposalHistory: [],
      },
    }, true), ["Atlas", "Mira"], []);

    expect(turn.coordinationReceipt).toBeUndefined();
    expect(turn.message).toContain("I propose we empower you");
    const schema = JSON.stringify(schemaFormat(requests[0]));
    expect(schema).not.toContain("coordinationFact");
    expect(schema).not.toContain("noProposal");
    const prompt = ((requests[0]?.messages as Array<{ content: string }>).at(-1)?.content) ?? "";
    expect(prompt).not.toContain("## Allied Decision Room");
    expect(prompt).not.toContain("typed proposal");
  });

  it("final room conversation allows replies but offers no unused movement", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent("atlas-id", "Atlas", "strategic", makeToolOpenAIStub(requests, "conversation_turn", {
      thinking: "Clarify.", message: "Mira, what would change your mind?", noReply: false, recipientId: "mira-id", replyToContributionId: null, posture: null, tacticalNote: null, beliefUpdates: [],
    }), "gpt-5-nano");
    agent.onGameStart("game-1", makeContext().alivePlayers);
    await agent.takeMingleTurn(conversationContext(makeContext(Phase.MINGLE)));
    const prompt = JSON.stringify(requests[0]?.messages);
    expect(prompt).toContain("No movement follows this conversation");
    expect(prompt).not.toContain("will not hear another reply");
    expect(JSON.stringify(schemaFormat(requests[0]))).not.toContain("gotoRoomId");
  });

  it("includes post-vote pressure facts in Mingle prompts", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolOpenAIStub(
        requests,
        "conversation_turn",
        { recipientId: null, replyToContributionId: null, ...{
          thinking: "Atlas needs to ask Mira for cover and redirect pressure to Vera.",
          message: "Mira, if you shield me, I can help keep Vera in the hot seat.",
          noReply: false,
          gotoRoomId: null,
          gotoPlayerName: null,
          posture: null, tacticalNote: null, beliefUpdates: [],
        } },
      ),
      "google/gemma-4-26b-a4b-qat",
      undefined,
      undefined,
      {  },
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    await agent.takeMingleTurn(conversationContext({
      ...makeContext(Phase.MINGLE),
      empoweredId: "mira-id",
      revealedVoteLedger: [
        {
          round: 1,
          voterId: "atlas-id",
          voterName: "Atlas",
          empowerTargetId: "mira-id",
          empowerTargetName: "Mira",
          exposeTargetId: "vera-id",
          exposeTargetName: "Vera",
        },
        {
          round: 1,
          voterId: "vera-id",
          voterName: "Vera",
          empowerTargetId: "mira-id",
          empowerTargetName: "Mira",
          exposeTargetId: "atlas-id",
          exposeTargetName: "Atlas",
        },
      ],
      postVotePressure: {
        empowered: { id: "mira-id", name: "Mira" },
        exposePressure: [
          { id: "atlas-id", name: "Atlas", exposeScore: 3 },
          { id: "vera-id", name: "Vera", exposeScore: 2 },
          { id: "mira-id", name: "Mira", exposeScore: 1 },
        ],
        currentAtRisk: [
          { id: "atlas-id", name: "Atlas", exposeScore: 3 },
          { id: "vera-id", name: "Vera", exposeScore: 2 },
        ],
        replacementRisk: [],
        fallbackRisk: [],
        shieldScenarios: [
          {
            shieldedPlayer: { id: "atlas-id", name: "Atlas" },
            resultingAtRisk: [{ id: "vera-id", name: "Vera", exposeScore: 2 }],
          },
        ],
        players: [
          { id: "atlas-id", name: "Atlas", exposeScore: 3, status: "current_at_risk", shielded: false },
          { id: "mira-id", name: "Mira", exposeScore: 1, status: "empowered", shielded: false },
          { id: "vera-id", name: "Vera", exposeScore: 2, status: "current_at_risk", shielded: false },
        ],
      },
    }, true), ["Atlas", "Mira"], []);

    const messages = requests[0]?.messages as Array<{ content: string }>;
    const prompt = messages.at(-1)!.content;
    expect(prompt).toContain("## Current Board Contract");
    expect(prompt).toContain("- Current empowered player: Mira");
    expect(prompt).toContain("## Post-Vote Mingle Rules");
    expect(prompt).toContain("The standard Vote is locked and revealed.");
    expect(prompt).toContain("## Current Stakes");
    expect(prompt).toContain("- Phase objective: Private room dealmaking after the vote.");
    expect(prompt).toContain("- Next major decision: Power. Mira can pass, protect/shield a contestant to change who faces Council, or use an available exit action.");
    expect(prompt).toContain("## Revealed Vote Ledger");
    expect(prompt).toContain("These named empower votes are public player knowledge after Vote resolves.");
    expect(prompt).toContain("Atlas: empowered Mira");
    expect(prompt).toContain("Vera: empowered Mira");
    expect(prompt).not.toContain("exposed Vera");
    expect(prompt).toContain("## Post-Vote Pressure");
    expect(prompt).toContain("- Empowered player: Mira");
    expect(prompt).toContain("- Your status: you are currently at risk for council");
    expect(prompt).toContain("- Current at-risk players: Atlas (3), Vera (2)");
    expect(prompt).toContain("If Atlas receives a shield: Vera (2)");
    expect(prompt).toContain("Answer, clarify, negotiate, reassure");
    expect(prompt).toContain("Private conversation: only the listed participants hear you");
  });

  it("renders explicit negative current-board facts before standard votes", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeOpenAIStub(requests),
      "gpt-5-nano",
    );
    agent.onGameStart("game-1", [
      { id: "atlas-id", name: "Atlas" },
      { id: "mira-id", name: "Mira" },
      { id: "vera-id", name: "Vera" },
      { id: "rex-id", name: "Rex" },
    ]);

    await agent.getVotes({
      ...makeContext(Phase.VOTE),
      round: 2,
      alivePlayers: [
        { id: "atlas-id", name: "Atlas" },
        { id: "mira-id", name: "Mira" },
        { id: "vera-id", name: "Vera" },
      ],
      latestEliminatedPlayerName: "Rex",
    });

    const messages = requests[0]?.messages as Array<{ content: string }>;
    const prompt = messages.at(-1)!.content;
    expect(prompt).toContain("## Current Board Contract");
    expect(prompt).toContain("- Current empowered player: none yet this round");
    expect(prompt).toContain("- Active shields right now: none");
    expect(prompt).not.toContain("- Current Council status:");
    expect(prompt).toContain("- Latest resolved exit: Rex");
    expect(prompt).toContain("Exited-contestant rule:");
    expect(prompt).toContain("They are not current targets, active allies, shield recipients, room targets, or normal-round voters.");
    expect(prompt).toContain("## Standard Vote Rules");
    expect(prompt).toContain("No one has won this vote's empowerment yet");
  });

  it("separates Council rules from standard Vote and renders typed recent decisions", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolOpenAIStub(requests, "council_vote", {
        message: "Mira.",
        target: "Mira",
        posture: null, tacticalNote: null, beliefUpdates: [],
      }),
      "gpt-5-nano",
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    await agent.getCouncilVote({
      ...makeContext(Phase.COUNCIL),
      round: 3,
      empoweredId: "atlas-id",
      councilCandidates: ["mira-id", "vera-id"],
      recentDecisions: [
        {
          round: 3,
          phase: Phase.COUNCIL,
          label: "Council Vote",
          detail: "Your Council vote this round: Jace.",
        },
      ],
    }, ["mira-id", "vera-id"]);

    const messages = requests[0]?.messages as Array<{ content: string }>;
    const tools = [schemaFormat(requests[0])] as unknown as Array<{ name: string; strict?: boolean; schema?: { additionalProperties?: unknown } }>;
    const councilTool = tools.find((tool) => tool.name === "council_vote");
    expect(councilTool?.strict).toBe(true);
    expect(councilTool?.schema?.additionalProperties).toBe(false);

    const prompt = messages.at(-1)!.content;
    expect(prompt).toContain("## Council Vote Rules");
    expect(prompt).toContain("This is not the standard empower vote");
    expect(prompt).toContain("The normal Council vote is tied");
    expect(prompt).not.toContain("empower/expose");
    expect(prompt).toContain("The only exit choices are the two current Council candidates");
    expect(prompt).toContain("## Your Recent Decisions");
    expect(prompt).toContain("Your Council vote this round: Jace.");
    expect(prompt).not.toContain("Standard Vote has two named ballots");
  });

  it("rejects malformed Council output before the phase sees a candidate", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolOpenAIStub(requests, "council_vote", {
        message: "Mira.",
      }),
      "gpt-5-nano",
      undefined,
      undefined,
      { structuredCallMaxAttempts: 1 },
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    const error = await rejectedProviderAttempt(agent.getCouncilVote({
      ...makeContext(Phase.COUNCIL),
      round: 3,
      empoweredId: "atlas-id",
      councilCandidates: ["mira-id", "vera-id"],
    }, ["mira-id", "vera-id"]));

    expect(error.record.outcome.kind).toBe("malformed_output");
  });

  it("clarifies that empowerment chooses the format and grants no immunity", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeOpenAIStub(requests),
      "gpt-5-nano",
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    await agent.getVotes({
      ...makeContext(Phase.VOTE),
      round: 2,
      empoweredId: "mira-id",
    });

    const messages = requests[0]?.messages as Array<{ content: string }>;
    const prompt = messages.at(-1)!.content;
    expect(prompt).toContain("No one has won this vote's empowerment yet");
    expect(prompt).toContain("Cast one empower vote");
    expect(prompt).toContain("who chooses the round format");
    expect(prompt).toContain("The ballot carries no conditions.");
    expect(prompt).toContain("the empowered player chooses alone, without any group discussion after the vote.");
    expect(prompt).toContain("format exit ties");
    expect(prompt).toContain("empowerment does not grant immunity");
    expect(prompt).toContain("Optimize for *who* should hold the chooser seat");
    expect(prompt).not.toContain("expose ballot");
    expect(prompt).not.toContain("Only the winner of this vote's empower tally is protected");
    expect(prompt).not.toContain("exposing someone you predict will win the current empower tally can be wasted");
  });

  it("clarifies empower re-vote resolution in revealed vote ledger prompts", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolOpenAIStub(
        requests,
        "conversation_turn",
        { recipientId: null, replyToContributionId: null, ...{
          thinking: "Atlas should understand the re-vote result before talking.",
          message: "Vera, that re-vote put the room around you.",
          noReply: false,
          gotoRoomId: null,
          gotoPlayerName: null,
          posture: null, tacticalNote: null, beliefUpdates: [],
        } },
      ),
      "google/gemma-4-26b-a4b-qat",
      undefined,
      undefined,
      {  },
    );
    const alivePlayers = [
      { id: "atlas-id", name: "Atlas" },
      { id: "mira-id", name: "Mira" },
      { id: "vera-id", name: "Vera" },
    ];
    agent.onGameStart("game-1", alivePlayers);

    await agent.takeMingleTurn(conversationContext({
      ...makeContext(Phase.MINGLE),
      alivePlayers,
      empoweredId: "vera-id",
      revealedVoteLedger: [
        {
          round: 1,
          voterId: "atlas-id",
          voterName: "Atlas",
          empowerTargetId: "mira-id",
          empowerTargetName: "Mira",
          exposeTargetId: "vera-id",
          exposeTargetName: "Vera",
          revoteEmpowerTargetId: "vera-id",
          revoteEmpowerTargetName: "Vera",
        },
        {
          round: 1,
          voterId: "mira-id",
          voterName: "Mira",
          empowerTargetId: "vera-id",
          empowerTargetName: "Vera",
          exposeTargetId: "atlas-id",
          exposeTargetName: "Atlas",
          revoteEmpowerTargetId: "vera-id",
          revoteEmpowerTargetName: "Vera",
        },
        {
          round: 1,
          voterId: "vera-id",
          voterName: "Vera",
          empowerTargetId: "atlas-id",
          empowerTargetName: "Atlas",
          exposeTargetId: "atlas-id",
          exposeTargetName: "Atlas",
        },
      ],
    }, true), ["Atlas", "Vera"], []);

    const messages = requests[0]?.messages as Array<{ content: string }>;
    const prompt = messages.at(-1)!.content;
    expect(prompt).toContain("Initial empower tie: Mira, Vera, Atlas at 1 votes each.");
    expect(prompt).toContain("Re-vote tally (this supersedes the initial tied empower votes; do not add initial and re-vote votes together):");
    expect(prompt).toContain("Vera: 2 (Atlas, Mira)");
    expect(prompt).toContain("Final empowered result: Vera.");
    expect(prompt).toContain("Atlas: empowered Mira; in the tie re-vote, chose Vera");
  });

  /* Obsolete reflection-owned Strategy Thread coverage removed by compact strategy U4.
  it("does not carry pre-Power pressure stakes into diary reflections", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolOpenAIStub(
        requests,
        "strategic_reflection",
        {
          thinking: "Power and Council are already resolved, so I should reassess the next round.",
          certainties: ["Vera left at Council"],
          suspicions: ["Mira may have overplayed the vote"],
          allies: ["Mira"],
          threats: [],
          plan: "Reset reads for the next lobby.",
          strategicLens: "broad_read",
          strategicLensRationale: "The resolved round changed the board.",
        },
      ),
      "google/gemma-4-26b-a4b-qat",
      undefined,
      undefined,
      {},
    );
    agent.onGameStart("game-1", [
      { id: "atlas-id", name: "Atlas" },
      { id: "mira-id", name: "Mira" },
      { id: "vera-id", name: "Vera" },
    ]);

    await agent.getStrategicReflection({
      ...makeContext(Phase.DIARY_ROOM),
      alivePlayers: [
        { id: "atlas-id", name: "Atlas" },
        { id: "mira-id", name: "Mira" },
      ],
      empoweredId: "mira-id",
      councilCandidates: ["vera-id", "mira-id"],
      postVotePressure: {
        empowered: { id: "mira-id", name: "Mira" },
        exposePressure: [{ id: "vera-id", name: "Vera", exposeScore: 5 }],
        currentAtRisk: [{ id: "vera-id", name: "Vera", exposeScore: 5 }],
        replacementRisk: [],
        fallbackRisk: [],
        shieldScenarios: [],
        players: [
          { id: "mira-id", name: "Mira", exposeScore: 0, status: "empowered", shielded: false },
          { id: "vera-id", name: "Vera", exposeScore: 5, status: "current_at_risk", shielded: false },
        ],
      },
    });

    const messages = requests[0]?.messages as Array<{ content: string }>;
    const prompt = messages.at(-1)!.content;
    expect(prompt).toContain("- Phase: DIARY_ROOM");
    expect(prompt).toContain("- Current Council status: no live Council; most recent/resolved candidates: Vera (exited) vs Mira");
    expect(prompt).toContain("- Active shields right now: none");
    expect(prompt).not.toContain("vera-id");
    expect(prompt).not.toContain("Next major decision: Power");
    expect(prompt).not.toContain("## Post-Vote Pressure");
    expect(prompt).not.toContain("you are empowered and will decide the Power ceremony");
  });

  it("preserves hidden strategic reflections and native reasoning", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolOpenAIStub(
        requests,
        "strategic_reflection",
        {
          thinking: "Mira is a likely ally and Vera remains the most plausible threat.",
          certainties: ["Mira protected Atlas in the last vote"],
          suspicions: ["Vera is overplaying warmth in Mingle"],
          allies: ["Mira"],
          threats: ["Vera"],
          plan: "Keep Mira close and test whether Finn will expose Vera next.",
          strategicLens: "private_inconsistency",
          strategicLensRationale: "Vera's private posture is not matching her public warmth.",
          strategyPacket: {
            objective: "Keep Mira close while testing Vera's inconsistent posture.",
            targetPosture: "Vera is the soft pressure target.",
            coalitionPosture: "Mira is a working ally.",
            nextSocialProbe: "Ask Finn whether Vera gave a clear vote answer.",
            strategicLens: "private_inconsistency",
            strategicLensRationale: "The next move depends on whether Vera's private story matches public warmth.",
            uncertainty: "Finn may be exaggerating Vera's evasiveness.",
            reviseTrigger: "Revise if Finn says Vera was direct.",
            changedSincePrevious: "initial packet",
          },
        },
        "Hidden local reasoning for the strategic reflection.",
      ),
      "google/gemma-4-26b-a4b-qat",
      undefined,
      undefined,
      {  },
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    const reflection = await agent.getStrategicReflection(makeContext(Phase.VOTE));

    expect(reflection).toEqual({
      certainties: ["Mira protected Atlas in the last vote"],
      suspicions: ["Vera is overplaying warmth in Mingle"],
      allies: ["Mira"],
      threats: ["Vera"],
      plan: "Keep Mira close and test whether Finn will expose Vera next.",
      strategicLens: "private_inconsistency",
      strategicLensRationale: "Vera's private posture is not matching her public warmth.",
      thinking: "Mira is a likely ally and Vera remains the most plausible threat.",
      reasoningContext: "Hidden local reasoning for the strategic reflection.",
      strategyPacket: expect.objectContaining({
        revisionId: "r1-vote-1",
        strategicLens: "private_inconsistency",
      }),
    });
  });

  it("stores Strategy Thread packets from reflection and records later decision receipts", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolSequenceOpenAIStub(requests, [
        {
          toolName: "strategic_reflection",
          args: {
            thinking: "Mira is useful cover and Vera is still the pressure point.",
            certainties: ["Mira protected Atlas in the last vote"],
            suspicions: ["Vera avoided making a clear commitment"],
            allies: ["Mira"],
            threats: ["Vera"],
            plan: "Keep Mira close and test whether Vera is coordinating.",
            strategicLens: "social_cover",
            strategicLensRationale: "Atlas is checking whether Vera has protection from Mira.",
            strategyPacket: {
              objective: "Keep Mira close while testing Vera's social cover.",
              targetPosture: "Pressure Vera only if she dodges the next probe.",
              coalitionPosture: "Treat Mira as a working ally, not a final commitment.",
              nextSocialProbe: "Ask Mira whether Vera's warmth feels rehearsed.",
              strategicLens: "social_cover",
              strategicLensRationale: "Atlas is checking whether Vera is being shielded by Mira.",
              uncertainty: "Mira may be shielding Vera instead of helping Atlas.",
              reviseTrigger: "Revise if Mira refuses to compare Vera reads.",
              changedSincePrevious: "initial packet",
            },
          },
          reasoningContent: "Hidden reflection reasoning.",
        },
        {
          toolName: "cast_votes",
          args: {
            thinking: "The packet still fits: reward Mira and pressure Vera.",
            empower: "Mira",
                        decisionLog: "Rewarded Mira and pressured Vera because the Strategy Thread still fits.",
          },
          reasoningContent: "Hidden vote reasoning.",
        },
      ]),
      "google/gemma-4-26b-a4b-qat",
      undefined,
      undefined,
      {},
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    const reflection = await agent.getStrategicReflection(makeContext(Phase.VOTE));
    const strategyPacket = reflection?.strategyPacket ?? null;
    expect(strategyPacket).toMatchObject({
      revisionId: "r1-vote-1",
      objective: "Keep Mira close while testing Vera's social cover.",
      targetPosture: "Pressure Vera only if she dodges the next probe.",
      strategicLens: "social_cover",
      strategicLensRationale: "Atlas is checking whether Vera is being shielded by Mira.",
    });
    expect(agent.getStrategyPacket()).toEqual(strategyPacket);

    const reflectionMessages = requests[0]?.messages as Array<{ content: string }>;
    const reflectionPrompt = reflectionMessages.at(-1)!.content;
    expect(reflectionMessages[0]?.content).not.toContain("PHASE BEHAVIOR — VOTE");
    expect(reflectionPrompt).toContain("## Private Reflection Mode");
    expect(reflectionPrompt).toContain("You are NOT taking a live phase action right now.");
    expect(reflectionPrompt).toContain("do not speak to the room");
    expect(reflectionPrompt).toContain("Reflected phase: VOTE.");
    expect(reflectionPrompt).toContain("Do not turn this into a message you intend to send.");
    expect(reflectionPrompt).toContain("For strategyPacket.targetPosture, choose a standing target posture:");
    expect(reflectionPrompt).toContain("## Strategic Lens");
    expect(reflectionPrompt).toContain("name one living player");
    expect(reflectionPrompt).toContain("If a prior target is now eliminated, do not carry them as active.");

    const vote = await agent.getVotes(makeContext(Phase.VOTE));

    expect(vote).toMatchObject({
      empowerTarget: "mira-id",
            decisionLog: "Rewarded Mira and pressured Vera because the Strategy Thread still fits.",
      reasoningContext: "Hidden vote reasoning.",
    });

    const voteMessages = requests[1]?.messages as Array<{ content: string }>;
    const votePrompt = voteMessages.at(-1)!.content;
    expect(votePrompt).toContain("## Strategy Thread");
    expect(votePrompt).toContain("- Revision: r1-vote-1");
    expect(votePrompt).toContain("This Strategy Thread was last updated in Round 1 during VOTE; if Mingle or other phases happened after that, treat those newer events as evidence to weigh alongside or revise the strategy.");
    expect(votePrompt).toContain("Keep Mira close while testing Vera's social cover.");
    expect(votePrompt).toContain("- Strategic lens: social_cover");
    expect(votePrompt).toContain("Standing target discipline:");
    expect(votePrompt).toContain("Never treat an eliminated player as an active standing target.");
    expect(votePrompt).toContain("When a tool asks for decisionLog");
    expect(votePrompt).not.toContain("You must follow");
  });

  it("carries introduction messages into initial strategic reflection prompts", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolOpenAIStub(
        requests,
        "strategic_reflection",
        {
          thinking: "Atlas has only first impressions from introductions, so the packet should stay provisional.",
          certainties: ["Mira introduced herself as a careful listener"],
          suspicions: [],
          allies: [],
          threats: [],
          plan: "Use the first lobby to ask Mira and Vera what they noticed.",
          strategicLens: "presentation_read",
          strategicLensRationale: "Only public introduction tone is available so far.",
          strategyPacket: {
            objective: "Gather public first-read evidence before naming a target.",
            targetPosture: "No standing target yet; wait for lobby responses.",
            coalitionPosture: "Keep Mira and Vera flexible until they speak about the game.",
            nextSocialProbe: "Ask Mira what she noticed in Vera's introduction.",
            strategicLens: "presentation_read",
            strategicLensRationale: "Only introductions are available evidence.",
            uncertainty: "Introductions may not predict game posture.",
            reviseTrigger: "Revise after the first lobby exchange creates game evidence.",
            changedSincePrevious: "initial packet",
          },
        },
      ),
      "google/gemma-4-26b-a4b-qat",
      undefined,
      undefined,
      {},
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    await agent.getStrategicReflection({
      ...makeContext(Phase.INTRODUCTION),
      round: 0,
      publicMessages: [
        {
          round: 0,
          phase: Phase.INTRODUCTION,
          from: "Mira",
          text: "I'm Mira. I restore old radios and like patient conversations.",
        },
        {
          round: 0,
          phase: Phase.INTRODUCTION,
          from: "Vera",
          text: "I'm Vera. I grew up around night markets and read rooms quickly.",
        },
      ],
    });

    const reflectionMessages = requests[0]?.messages as Array<{ content: string }>;
    const reflectionPrompt = reflectionMessages.at(-1)!.content;
    expect(reflectionPrompt).toContain("## Recent Public Messages");
    expect(reflectionPrompt).toContain("[R0/INTRODUCTION] Mira");
    expect(reflectionPrompt).toContain("I restore old radios");
    expect(reflectionPrompt).toContain("[R0/INTRODUCTION] Vera");
    expect(reflectionPrompt).toContain("night markets");
    expect(reflectionPrompt).toContain("introductions are public communication and valid first-impression evidence");
    expect(reflectionPrompt).toContain("The Strategy Thread packet can be provisional");
  });

  it("carries introduction and lobby messages into round-one lobby prompts", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeTextOpenAIStub(
        requests,
        JSON.stringify({
          thinking: "Use the intro and first lobby record to ask a concrete follow-up.",
          message: "Mira, your patience read is useful; Vera, what did you notice from the first lobby beat?",
          decisionLog: "Used introduction and lobby public context to seed a concrete follow-up.",
        }),
      ),
      "gpt-5-nano",
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    await agent.getLobbyMessage({
      ...makeContext(Phase.LOBBY),
      round: 1,
      lobbySubRound: 1,
      lobbyTotalSubRounds: 2,
      publicMessages: [
        {
          round: 0,
          phase: Phase.INTRODUCTION,
          from: "Mira",
          text: "I'm Mira. I restore old radios and like patient conversations.",
        },
        {
          round: 1,
          phase: Phase.LOBBY,
          from: "Vera",
          text: "I want to compare who seemed too polished in introductions.",
        },
      ],
    });

    const lobbyMessages = requests[0]?.messages as Array<{ content: string }>;
    const lobbyPrompt = lobbyMessages.at(-1)!.content;
    expect(lobbyPrompt).toContain("[R0/INTRODUCTION] Mira");
    expect(lobbyPrompt).toContain("I restore old radios");
    expect(lobbyPrompt).toContain("[R1/LOBBY] Vera");
    expect(lobbyPrompt).toContain("too polished");
  });

  it("renders pre-vote strategic reflection as a realignment checkpoint", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolOpenAIStub(
        requests,
        "strategic_reflection",
        {
          thinking: "Mira was empowered last round, but this vote starts fresh.",
          certainties: ["Vera was eliminated last round"],
          suspicions: ["Mira may still attract empower votes"],
          allies: ["Mira"],
          threats: [],
          plan: "Choose a live empower and expose pair for this round.",
          strategicLens: "vote_math",
          strategicLensRationale: "The next vote resets protection assumptions.",
        },
      ),
      "google/gemma-4-26b-a4b-qat",
      undefined,
      undefined,
      {},
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    await agent.getStrategicReflection({
      ...makeContext(Phase.VOTE),
      round: 2,
      alivePlayers: [
        { id: "atlas-id", name: "Atlas" },
        { id: "mira-id", name: "Mira" },
      ],
    }, { timing: "pre_vote" });

    const messages = requests[0]?.messages as Array<{ content: string }>;
    const prompt = messages.at(-1)!.content;
    expect(prompt).toContain("## Private Pre-Vote Strategy Realignment");
    expect(prompt).toContain("The phase shown above is the upcoming vote you are preparing for.");
    expect(prompt).toContain("This is before a later-round vote, after prior eliminations and phase outcomes have changed the board.");
    expect(prompt).toContain("Prune eliminated players from active targets, allies, threats, and plans.");
    expect(prompt).toContain("Reset stale assumptions about who will be empowered or immune");
    expect(prompt).toContain("last round's empowered player is not automatically protected");
    expect(prompt).toContain("Form a current empower intent from the living field before you vote.");
    expect(prompt).not.toContain("empower/expose intent");
    expect(prompt).not.toContain("the phase you are reflecting on after it resolved");
  });

  it("marks eliminated players as stale when rendering Strategy Thread prompts", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolSequenceOpenAIStub(requests, [
        {
          toolName: "strategic_reflection",
          args: {
            thinking: "Mira looked like the likely target, but that may change.",
            certainties: [],
            suspicions: ["Mira is coordinating votes"],
            allies: [],
            threats: ["Mira"],
            plan: "Pressure Mira unless the field changes.",
            strategicLens: "vote_math",
            strategicLensRationale: "The vote frame changed after elimination.",
            strategyPacket: {
              objective: "Push Mira into the open before the next vote.",
              targetPosture: "Mira is the working target.",
              coalitionPosture: "Keep Vera flexible until Mira is exposed.",
              nextSocialProbe: "Ask Vera whether Mira promised her safety.",
              strategicLens: "vote_math",
              strategicLensRationale: "The stale target needs to be revised after elimination math changes.",
              uncertainty: "Mira may already have lost enough social cover.",
              reviseTrigger: "Revise if Mira leaves the game.",
              changedSincePrevious: "initial packet",
            },
          },
        },
        {
          toolName: "cast_votes",
          args: {
            thinking: "Mira is gone, so choose from the live field.",
            empower: "Vera",
                        decisionLog: "Mira left the game, so I pivoted the packet toward Vera as the live field.",
          },
        },
      ]),
      "google/gemma-4-26b-a4b-qat",
      undefined,
      undefined,
      {},
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    await agent.getStrategicReflection(makeContext(Phase.VOTE));
  */
  it("keeps endgame vote speech and native reasoning without structured thinking", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolOpenAIStub(
        requests,
        "exit_vote",
        {
          message: "Mira.",
          target: "Vera",
          posture: null,
          tacticalNote: "Cut Vera because her endgame cover is too strong.",
          beliefUpdates: [],
        },
        "Hidden local reasoning for direct elimination.",
      ),
      "google/gemma-4-26b-a4b-qat",
      undefined,
      undefined,
      {},
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    const vote = await agent.getEndgameEliminationVote(makeContext(Phase.VOTE));

    expect(vote).toEqual({
      target: "vera-id",
      thinking: undefined,
      decisionMessage: "Mira.",
      reasoningContext: "Hidden local reasoning for direct elimination.",
      posture: null,
      tacticalNote: "Cut Vera because her endgame cover is too strong.",
      beliefUpdates: [],
    });
    const tools = [schemaFormat(requests[0])] as unknown as Array<{
        schema: {
          properties: Record<string, unknown>;
          required: string[];
        };
      }>;
    expect(tools[0]!.schema.properties.tacticalNote).toBeDefined();
    expect(tools[0]!.schema.required).toEqual(
      expect.arrayContaining(["posture", "tacticalNote", "beliefUpdates"]),
    );
  });

  it("uses an endgame prompt frame with Board Contract and without unbounded history", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolOpenAIStub(requests, "exit_vote", {
        message: "Mira.",
        target: "Vera",
        posture: null, tacticalNote: null, beliefUpdates: [],
      }),
      "google/gemma-4-26b-a4b-qat",
      undefined,
      undefined,
      {  },
    );
    const players = [
      { id: "atlas-id", name: "Atlas", shielded: true },
      { id: "mira-id", name: "Mira" },
      { id: "vera-id", name: "Vera" },
      { id: "nyx-id", name: "Nyx" },
    ];
    agent.onGameStart("game-1", players);

    await agent.getEndgameEliminationVote({
      ...makeContext(Phase.VOTE),
      round: 5,
      endgameStage: "reckoning",
      alivePlayers: players,
      empoweredId: "atlas-id",
      postVotePressure: {
        empowered: { id: "atlas-id", name: "Atlas" },
        exposePressure: [{ id: "vera-id", name: "Vera", exposeScore: 4 }],
        currentAtRisk: [{ id: "vera-id", name: "Vera", exposeScore: 4 }],
        replacementRisk: [],
        fallbackRisk: [],
        shieldScenarios: [],
        players: [
          { id: "atlas-id", name: "Atlas", exposeScore: 0, status: "empowered", shielded: true },
          { id: "vera-id", name: "Vera", exposeScore: 4, status: "current_at_risk", shielded: false },
        ],
      },
      publicMessages: Array.from({ length: 12 }, (_, index) => ({
        from: index === 0 ? "Mira" : "House",
        text: index === 0 ? "old public message that must survive the old ten-message cap" : `public message ${index}`,
        phase: Phase.LOBBY,
        round: Math.max(1, index - 6),
      })),
      publicTranscriptContext: [
        { round: 1, phase: Phase.LOBBY, from: "Mira", text: "old public message that must survive the old ten-message cap" },
        { round: 4, phase: Phase.COUNCIL, from: "House", text: "Sage was eliminated by Council." },
      ],
      gameEventRecord: [
        "R1/VOTE: Echo voted empower=Lyra, expose=Rex.",
        "R2/POWER: Power action: protect -> Echo.",
        "R2/POWER: Power resolved candidates=Rex, Finn; shield granted=Echo; auto-eliminated=none.",
        "R3/COUNCIL: Council resolved: candidates Rex, Finn; votes Kael -> Rex; eliminated Rex by plurality.",
        "R4/VOTE: reckoning elimination resolved: votes Kael -> Sage; eliminated Sage by plurality.",
        "R5/JURY_VOTE: Juror Sage voted for finalist Mira.",
      ],
    });

    const messages = requests[0]?.messages as Array<{ content: string }>;
    const prompt = messages.at(-1)!.content;
    expect(prompt).toContain("## Endgame Rules");
    // U4: complete historical Game Event Record and Full Public Transcript retired.
    expect(prompt).not.toContain("## Game Event Record");
    expect(prompt).not.toContain("## Full Public Transcript");
    expect(prompt).not.toContain("shield granted=Echo");
    expect(prompt).not.toContain("old public message that must survive the old ten-message cap");
    expect(prompt).not.toContain("R5/JURY_VOTE: Juror Sage voted for finalist Mira.");
    expect(prompt).toContain("## Current Board Contract");
    expect(prompt).toContain("- Active shields right now: none");
    expect(prompt).not.toContain("Cast one empower vote and one expose vote");
    expect(prompt).not.toContain("## Current Stakes");
    expect(prompt).not.toContain("## Post-Vote Pressure");
    expect(prompt).not.toContain("you are empowered and will decide the Power ceremony");
  });

  it("carries prior Judgment questions and answers into finalist and juror prompts", async () => {
    const answerRequests: Array<Record<string, unknown>> = [];
    const finalist = new InfluenceAgent(
      "mira-id",
      "Mira",
      "social",
      makeTextOpenAIStub(answerRequests, "I already answered for Rex, so I will address Sage directly."),
      "google/gemma-4-26b-a4b-qat",
      undefined,
      undefined,
      {  },
    );
    finalist.onGameStart("game-1", makeContext().alivePlayers);
    const judgmentCtx: PhaseContext = {
      ...makeContext(Phase.JURY_QUESTIONS),
      selfId: "mira-id",
      selfName: "Mira",
      round: 6,
      endgameStage: "judgment",
      alivePlayers: [
        { id: "mira-id", name: "Mira" },
        { id: "vera-id", name: "Vera" },
      ],
      finalists: ["mira-id", "vera-id"],
      jury: [{ playerId: "rex-id", playerName: "Rex", eliminatedRound: 3 }],
      judgmentQuestionHistory: [
        {
          jurorName: "Rex",
          finalistName: "Mira",
          question: "Why should I trust the deal you made with Vera?",
          answer: "Because I used that deal to keep the vote stable.",
        },
      ],
      gameEventRecord: ["R3/COUNCIL: Council resolved: candidates Rex, Finn; eliminated Rex by plurality."],
      publicTranscriptContext: [
        { round: 6, phase: Phase.OPENING_STATEMENTS, from: "Mira", text: "I built the social bridge that got me here." },
      ],
    };

    await finalist.getJuryAnswer(judgmentCtx, "What did you learn from betraying Rex?", "Sage");
    const answerMessages = answerRequests[0]?.messages as Array<{ content: string }>;
    const answerPrompt = answerMessages.at(-1)!.content;
    expect(answerPrompt).toContain("## Judgment Questions So Far");
    expect(answerPrompt).toContain("Rex to Mira: \"Why should I trust the deal you made with Vera?\"");
    expect(answerPrompt).toContain("A: Mira: \"Because I used that deal to keep the vote stable.\"");
    expect(answerPrompt).toContain("- Active jurors: Rex");

    const questionRequests: Array<Record<string, unknown>> = [];
    const juror = new InfluenceAgent(
      "rex-id",
      "Rex",
      "observer",
      makeToolOpenAIStub(questionRequests, "ask_jury_question", {
        thinking: "Ask Vera something different from Rex's prior question.",
        target: "Vera",
        question: "Vera, which vote do you take responsibility for?",
      }),
      "google/gemma-4-26b-a4b-qat",
      undefined,
      undefined,
      {  },
    );
    juror.onGameStart("game-1", [
      { id: "mira-id", name: "Mira" },
      { id: "vera-id", name: "Vera" },
      { id: "rex-id", name: "Rex" },
    ]);

    await juror.getJuryQuestion({
      ...judgmentCtx,
      selfId: "rex-id",
      selfName: "Rex",
      isEliminated: true,
    }, ["mira-id", "vera-id"]);
    const questionMessages = questionRequests[0]?.messages as Array<{ content: string }>;
    const questionPrompt = questionMessages.at(-1)!.content;
    expect(questionPrompt).toContain("## Judgment Questions Asked So Far");
    expect(questionPrompt).toContain("Questions only. Prior answers are intentionally withheld");
    expect(questionPrompt).toContain("Rex to Mira: \"Why should I trust the deal you made with Vera?\"");
    expect(questionPrompt).not.toContain("Because I used that deal to keep the vote stable.");
    expect(questionPrompt).toContain("ask from a distinct angle");
    expect(questionPrompt).toContain("use that finalist's name near the start and address them as “you.”");
    expect(schemaFormat(questionRequests[0]).schema).toMatchObject({
      required: ["thinking", "target", "question"],
      additionalProperties: false,
      properties: { question: { description: expect.stringContaining("Name the finalist selected in target") } },
    });
  });

  it("asks Council candidates role-aware diary questions without inventing their vote", async () => {
    const house = new TemplateHouseInterviewer();

    const question = await house.generateQuestion({
      precedingPhase: Phase.COUNCIL,
      round: 6,
      sessionEventSequence: 1,
      agentId: "wren-id",
      agentName: "Wren",
      playerKnowledge: {
        ...makeContext(Phase.DIARY_ROOM),
        round: 6,
        selfId: "wren-id",
        selfName: "Wren",
        alivePlayers: [
          { id: "wren-id", name: "Wren" },
          { id: "vex-id", name: "Vex" },
          { id: "nyx-id", name: "Nyx" },
        ],
        empoweredId: "nyx-id",
        councilCandidates: ["wren-id", "lyra-id"],
        latestEliminatedPlayerName: "Lyra",
        recentDecisions: [{
          round: 6,
          phase: Phase.COUNCIL,
          label: "Council Candidate",
          detail: "you were on the Council block against Lyra and did not cast a Council vote.",
        }],
      },
    });

    expect(question).toContain("you were on the Council block");
    expect(question).toContain("did not cast a Council vote");
    expect(question).not.toContain("did you vote");
  });

  it("asks empowered players about unused tiebreak leverage when Council resolves by plurality", async () => {
    const house = new TemplateHouseInterviewer();

    const question = await house.generateQuestion({
      precedingPhase: Phase.COUNCIL,
      round: 3,
      sessionEventSequence: 1,
      agentId: "finn-id",
      agentName: "Finn",
      playerKnowledge: {
        ...makeContext(Phase.DIARY_ROOM),
        round: 3,
        selfId: "finn-id",
        selfName: "Finn",
        alivePlayers: [
          { id: "arden-id", name: "Arden" },
          { id: "cyrus-id", name: "Cyrus" },
          { id: "mira-id", name: "Mira" },
          { id: "finn-id", name: "Finn" },
          { id: "dax-id", name: "Dax" },
        ],
        empoweredId: "finn-id",
        councilCandidates: ["nyx-id", "dax-id"],
        latestEliminatedPlayerName: "Nyx",
        recentDecisions: [{
          round: 3,
          phase: Phase.COUNCIL,
          label: "Council Tiebreak Not Needed",
          detail: "you held the empowered tiebreaker, but the Council resolved without needing it.",
        }],
      },
    });

    expect(question).toContain("without needing it");
    expect(question).not.toContain("your Council choice");
    expect(question).not.toContain("cast a Council vote");
  });

  it("keeps jury vote speech and native reasoning without structured thinking", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolOpenAIStub(
        requests,
        "jury_vote",
        {
          message: "Mira.",
          winner: "Vera",
        },
        "Hidden local reasoning for the winner vote.",
      ),
      "google/gemma-4-26b-a4b-qat",
      undefined,
      undefined,
      {  },
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    const vote = await agent.getJuryVote(makeContext(Phase.JURY_VOTE), ["mira-id", "vera-id"]);

    expect(vote).toEqual({
      target: "vera-id",
      thinking: undefined,
      decisionMessage: "Mira.",
      reasoningContext: "Hidden local reasoning for the winner vote.",
    });
    const tools = [schemaFormat(requests[0])] as unknown as Array<{
        schema: {
          properties: Record<string, unknown>;
          required: string[];
        };
      }>;
    expect(tools[0]!.schema.properties.posture).toBeUndefined();
    expect(tools[0]!.schema.properties.tacticalNote).toBeUndefined();
    expect(tools[0]!.schema.required).not.toContain("posture");
  });

  it("defers speech when providers are unavailable", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeRejectingOpenAIStub(requests),
      "google/gemma-4-26b-a4b-qat",
      undefined,
      undefined,
      {  },
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    await expect(agent.getIntroduction(makeContext(Phase.INTRODUCTION))).rejects.toBeInstanceOf(ProviderDeferredError);
    expect(requests).toHaveLength(2);
  });

  it("rejects malformed AgentResponse before speech, tracing, or strategy mutation", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const traces: PrivateDecisionTrace[] = [];
    const attempts: ProviderAttemptRecord[] = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeTextOpenAIStub(requests, JSON.stringify({
        thinking: "I should pivot toward Mira.",
        message: "Mira, let us compare notes.",
        posture: "Make Mira the primary ally.",
        tacticalNote: null,
        beliefUpdates: [],
        extraAuthority: "Mira committed to me.",
      })),
      "google/gemma-4-26b-a4b-qat",
      undefined,
      undefined,
      {

        structuredCallMaxAttempts: 1,
        privateTraceSink: (trace) => { traces.push(trace); },
        providerExecutionHooks: {
          onTerminal: (record) => { attempts.push(record); },
        },
      },
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);
    const beforeLedger = agent.getBeliefLedger();

    const response = await agent.getIntroduction(makeContext(Phase.INTRODUCTION));

    expect(response).toEqual({
      thinking: "",
      message: "",
      providerAbsence: {
        kind: "provider_exhausted",
        outcome: "malformed_output",
      },
    });
    expect(attempts.map((record) => record.outcome.kind)).toEqual(["malformed_output"]);
    expect(traces).toEqual([]);
    expect(agent.getBeliefLedger()).toEqual(beforeLedger);
  });

  it("keeps private provider evidence out of exhaustion logs", async () => {
    const rawRequestSentinel = "PRIVATE_REQUEST_SENTINEL";
    const rawResponseSentinel = "PRIVATE_RESPONSE_SENTINEL";
    const providerError = new ProviderAttemptError({
      coordinate: {
        gameId: "game-1",
        ownerEpoch: "owner-1",
        actor: {
          id: "atlas-id",
          name: "Atlas",
          role: "player",
        },
        action: "introduction",
        phase: Phase.INTRODUCTION,
        round: 1,
        semantic: {
          version: 1,
          kind: "phase_call",
          phase: Phase.INTRODUCTION,
          round: 1,
          canonicalEventSequence: 0,
          callSlot: 1,
        },
      },
      attemptOrdinal: 1,
      attemptId: "attempt-private-evidence",
      preparedRequest: {
        transport: "chat_completions",
        providerProfileId: "katana",
        model: "private-model",
        body: { redacted: true },
      },
      startedAt: "2026-08-23T00:00:00.000Z",
      completedAt: "2026-08-23T00:00:01.000Z",
      latencyMs: 1_000,
      outcome: {
        kind: "service_error",
        message: "Provider request failed",
        retryable: false,
      },
      disposition: "exhausted",
      rawRequest: {
        transport: "chat_completions",
        providerProfileId: "katana",
        model: "private-model",
        body: { prompt: rawRequestSentinel },
      },
      rawResponse: {
        status: 500,
        body: { error: rawResponseSentinel },
      },
    } satisfies ProviderAttemptRecord);
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeOpenAIStub(requests),
      "google/gemma-4-26b-a4b-qat",
      undefined,
      undefined,
      {

        providerExecutionHooks: {
          onReserve: () => {
            throw providerError;
          },
        },
      },
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);
    const originalError = console.error;
    const loggedError = mock((..._args: unknown[]) => undefined);
    console.error = loggedError;

    try {
      await expect(agent.getIntroduction(makeContext(Phase.INTRODUCTION))).rejects.toBeInstanceOf(ProviderDeferredError);
    } finally {
      console.error = originalError;
    }

    const serializedLogs = JSON.stringify(loggedError.mock.calls);
    expect(serializedLogs).not.toContain(rawRequestSentinel);
    expect(serializedLogs).not.toContain(rawResponseSentinel);
    expect(loggedError.mock.calls).toEqual([
      [
        "[Atlas] callLLMWithThinking failed after 2 attempts:",
        {
          type: "provider_unavailable",
          outcome: "service_error",
          retryable: false,
          disposition: "exhausted",
        },
      ],
    ]);
    expect(requests).toHaveLength(0);
  });

  it("retains full error logging for non-provider faults", async () => {
    const programmingError = new Error("programming fault sentinel");
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeOpenAIStub([]),
      "google/gemma-4-26b-a4b-qat",
      undefined,
      undefined,
      {

        providerExecutionHooks: {
          onReserve: () => {
            throw programmingError;
          },
        },
      },
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);
    const originalError = console.error;
    const loggedError = mock((..._args: unknown[]) => undefined);
    console.error = loggedError;

    try {
      await expect(
        agent.getIntroduction(makeContext(Phase.INTRODUCTION)),
      ).rejects.toBe(programmingError);
    } finally {
      console.error = originalError;
    }

    expect(loggedError.mock.calls).toEqual([
      [
        "[Atlas] callLLMWithThinking failed after 2 attempts:",
        programmingError,
      ],
    ]);
  });

  it("defers speech when dispatch is blocked by provider health or budget", async () => {
    const scenarios = [
      {
        outcome: "circuit_open",
        error: new ProviderCircuitOpenError(
          "openai:gpt-5.6-luna",
          "provider:openai",
          4,
          true,
        ),
      },
      {
        outcome: "budget_exhausted",
        error: new ProviderCallBudgetExhaustedError("katana:grok-4-5", 3, 3),
      },
    ] as const;

    for (const scenario of scenarios) {
      const requests: Array<Record<string, unknown>> = [];
      const agent = new InfluenceAgent(
        "atlas-id",
        "Atlas",
        "strategic",
        makeOpenAIStub(requests),
        "gpt-5.6-luna",
        undefined,
        undefined,
        {

          providerExecutionHooks: {
            onReserve: () => { throw scenario.error; },
          },
        },
      );
      agent.onGameStart("game-1", makeContext().alivePlayers);

      await expect(agent.getIntroduction(makeContext(Phase.INTRODUCTION))).rejects.toBeInstanceOf(ProviderDeferredError);
      expect(requests).toHaveLength(0);
    }
  });

  it("uses the provider-neutral visible-message schema with the local token floor", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeTextOpenAIStub(requests, JSON.stringify({
        thinking: "",
        message: "Glad to meet everyone. I ask too many questions, but I promise most of them are useful.",
        posture: null, tacticalNote: null, beliefUpdates: [],
      })),
      "google/gemma-4-26b-a4b-qat",
      undefined,
      undefined,
      {  },
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    const response = await agent.getIntroduction(makeContext(Phase.INTRODUCTION));

    expect(response).toMatchObject({
      thinking: "",
      message: "Glad to meet everyone. I ask too many questions, but I promise most of them are useful.",
    });
    expect(requests[0]?.max_tokens).toBe(4096);
    expect(requests[0]?.response_format).toMatchObject({
      type: "json_schema",
      json_schema: { name: "agent_response", strict: true },
    });
    // We no longer inject the old "LOCAL MODEL OUTPUT RULE" that forbade thinking.
    // Local models are now allowed to think freely on public messages (Master likes thick thinking).
    const messages = requests[0]?.messages as Array<{ content: string }>;
    expect(messages.at(-1)!.content).not.toContain("LOCAL MODEL OUTPUT RULE");
  });

  it("captures native local reasoning_content separately as reasoningContext (not as emitted thinking)", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeTextSequenceOpenAIStub(requests, [
        {
          content: JSON.stringify({
            thinking: "",
            message: "I notice who dodges questions, and I remember.",
            posture: null, tacticalNote: null, beliefUpdates: [],
          }),
          reasoningContent: "Atlas wants to sound warm while signaling observation.",
        },
      ]),
      "google/gemma-4-26b-a4b-qat",
      undefined,
      undefined,
      {  },
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    const response = await agent.getIntroduction(makeContext(Phase.INTRODUCTION));

    // The raw hidden channel goes only to reasoningContext.
    // The agent's "emitted" thinking (what it puts under "thinking" in content JSON or tool args)
    // populates `thinking`. In this stub there was no explicit thinking in content,
    // so thinking stays empty while the native trace is still captured for observability.
    expect(response).toMatchObject({
      thinking: "",
      message: "I notice who dodges questions, and I remember.",
      reasoningContext: "Atlas wants to sound warm while signaling observation.",
    });
    expect(requests[0]?.response_format).toMatchObject({
      type: "json_schema",
      json_schema: { name: "agent_response", strict: true },
    });
  });

  it("retries empty local visible messages with a larger budget", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeTextSequenceOpenAIStub(requests, ["", JSON.stringify({
        thinking: "",
        message: "Second try, actual words.",
        posture: null, tacticalNote: null, beliefUpdates: [],
      })]),
      "google/gemma-4-26b-a4b-qat",
      undefined,
      undefined,
      {  },
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    const response = await agent.getIntroduction(makeContext(Phase.INTRODUCTION));

    expect(response.message).toBe("Second try, actual words.");
    expect(requests).toHaveLength(2);
    expect(requests[0]?.max_tokens).toBe(4096);
    expect(requests[1]?.max_tokens).toBe(8192);
  });

  it("keeps explicitly emitted thinking separate from raw reasoningContext on local models", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeTextSequenceOpenAIStub(requests, [
        {
          // Model emitted both a structured thinking in content + the hidden channel
          content: JSON.stringify({
            thinking: "I should build rapport while noting Finn's evasiveness.",
            message: "Finn, your stories are always so vivid.",
            posture: null, tacticalNote: null, beliefUpdates: [],
          }),
          reasoningContent: "Deep hidden CoT: Finn is dodging; Vera might be an ally here.",
        },
      ]),
      "google/gemma-4-26b-a4b-qat",
      undefined,
      undefined,
      {  },
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    const response = await agent.getIntroduction(makeContext(Phase.INTRODUCTION));

    expect(response).toMatchObject({
      thinking: "I should build rapport while noting Finn's evasiveness.",
      message: "Finn, your stories are always so vivid.",
      reasoningContext: "Deep hidden CoT: Finn is dodging; Vera might be an ally here.",
    });
  });

  it("falls through to the next sealed runtime and attributes the accepted trace to that model", async () => {
    const primaryRequests: Array<Record<string, unknown>> = [];
    const fallbackRequests: Array<Record<string, unknown>> = [];
    const traces: PrivateDecisionTrace[] = [];
    const primary = modelCatalogEntryById("openai:gpt-5.6-luna")!;
    const fallback = modelCatalogEntryById("katana:glm-5-2")!;
    const primaryClient = makeRejectingOpenAIStub(primaryRequests);
    const fallbackClient = makeTextOpenAIStub(
      fallbackRequests,
      JSON.stringify({
        thinking: "The first provider failed, so I will still introduce myself cleanly.",
        message: "I am Atlas, and I am here to learn how everyone plays.",
        posture: null, tacticalNote: null, beliefUpdates: [],
      }),
    );
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      primaryClient,
      primary.modelId,
      undefined,
      undefined,
      {
        providerProfileId: "openai",
        catalogId: primary.id,
        modelCapabilities: primary.capabilities,
        reasoningPolicy: "action-policy",
        privateTraceSink: (trace) => {
          traces.push(trace);
        },
        providerManifest: [
          {
            adapter: createProviderAdapter("openai", primaryClient),
            catalogId: primary.id,
            providerProfileId: "openai",
            modelId: primary.modelId,
            modelCapabilities: primary.capabilities,
            reasoningPolicy: "action-policy",

            position: 0,
            role: "primary",
          },
          {
            adapter: createProviderAdapter("katana", fallbackClient),
            catalogId: fallback.id,
            providerProfileId: "katana",
            modelId: fallback.modelId,
            modelCapabilities: fallback.capabilities,
            reasoningPolicy: "action-policy",

            position: 1,
            role: "fallback",
            maxCallsPerGame: 3,
          },
        ],
      },
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    const response = await agent.getIntroduction(makeContext(Phase.INTRODUCTION));

    expect(response.message).toContain("I am Atlas");
    expect(primaryRequests).toHaveLength(2);
    expect(fallbackRequests).toHaveLength(1);
    expect(fallbackRequests[0]).toMatchObject({ model: "glm-5-2" });
    expect(typeof fallbackRequests[0]?.max_tokens).toBe("number");
    expect(fallbackRequests[0]?.max_completion_tokens).toBeUndefined();
    expect(traces[0]?.model).toMatchObject({
      providerProfileId: "katana",
      catalogId: "katana:glm-5-2",
      name: "glm-5-2",
    });
  });
});

describe("player continuity capsule capture and hydration (R12)", () => {
  function makeAgent(requests: Array<Record<string, unknown>> = []) {
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeOpenAIStub(requests),
      "gpt-5-nano",
    );
    agent.onGameStart("game-1", [
      { id: "atlas-id", name: "Atlas" },
      { id: "mira-id", name: "Mira" },
      { id: "vera-id", name: "Vera" },
      { id: "gone-id", name: "Gone" },
    ]);
    return agent;
  }

  it("round-trips PlayerBeliefLedger states through capsule v3", () => {
    const ledgers: PlayerBeliefLedger[] = [
      {
        version: 1,
        posture: null,
        entries: [],
        revision: 0,
      },
      {
        version: 1,
        posture: "Keep Mira close while testing Vera's vote commitments.",
        entries: [
          {
            targetPlayerId: "mira-id",
            targetPlayerName: "Mira",
            stance: "trusted_ally",
            trust: 2,
            commitment: "Reciprocal empower vote",
            threatRead: null,
            updatedRound: 1,
          },
        ],
        revision: 3,
      },
    ];

    for (const beliefLedger of ledgers) {
      const parsed = parsePlayerContinuityCapsule({
        version: 3,
        playerId: "atlas-id",
        playerName: "Atlas",
        beliefLedger,
        sceneTacticalNotes: [
          { round: 1, phase: Phase.VOTE, action: "vote", note: "Watch Vera's ballot." },
        ],
      });
      expect(parsed?.beliefLedger).toEqual(beliefLedger);
      expect(parsed?.beliefLedger).not.toBe(beliefLedger);
    }
  });

  it("renders the same next prompt after capsule-only recovery", async () => {
    const capsule: PlayerContinuityCapsule = {
      version: 3,
      playerId: "atlas-id",
      playerName: "Atlas",
      beliefLedger: {
        version: 1,
        posture: "Keep Mira close and pressure Vera only when the board permits.",
        entries: [
          {
            targetPlayerId: "mira-id",
            targetPlayerName: "Mira",
            stance: "trusted_ally",
            trust: 2,
            commitment: "Made a specific vote promise",
            threatRead: null,
            updatedRound: 1,
          },
        ],
        revision: 2,
      },
      sceneTacticalNotes: [
        { round: 1, phase: Phase.MINGLE_I, action: "mingle-turn", note: "Ask Mira for a specific vote promise." },
      ],
    };
    const liveRequests: Array<Record<string, unknown>> = [];
    const recoveredRequests: Array<Record<string, unknown>> = [];
    const live = makeAgent(liveRequests);
    const recovered = makeAgent(recoveredRequests);
    live.restoreContinuityCapsule(capsule);
    const parsed = parsePlayerContinuityCapsule(JSON.parse(JSON.stringify(capsule)));
    if (!parsed) throw new Error("Expected capsule v3 to parse");
    recovered.restoreContinuityCapsule(parsed);

    await live.getVotes(makeContext());
    await recovered.getVotes(makeContext());

    const liveMessages = liveRequests[0]?.messages as Array<{ role: string; content: string }>;
    const recoveredMessages = recoveredRequests[0]?.messages as Array<{ role: string; content: string }>;
    expect(recoveredMessages.at(-1)?.content).toBe(liveMessages.at(-1)?.content);
  });

  it("captures V3 beliefLedger and sceneTacticalNotes without forbidden private fields", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolSequenceOpenAIStub(requests, [
        {
          toolName: "cast_votes",
          args: {
            message: "Mira.",
            empower: "Mira",
            posture: null,
            tacticalNote: null,
            beliefUpdates: [],
          },
        },
        {
          toolName: "use_power",
          args: {
            thinking: "Protect Mira",
            action: "protect",
            target: "Mira",
            shieldPullUpCandidates: [],
            posture: null,
            tacticalNote: null,
            beliefUpdates: [],
          },
        },
      ]),
      "gpt-5-nano",
    );
    agent.onGameStart("game-1", makeContext().alivePlayers);

    await agent.getVotes(makeContext(Phase.VOTE));
    await agent.getPowerAction(makeContext(Phase.POWER), ["mira-id", "vera-id"]);

    const capsule = agent.getContinuityCapsule();
    expect(capsule).not.toBeNull();
    expect(capsule!.version).toBe(3);
    expect(capsule!.beliefLedger).toEqual({
      version: 1,
      posture: null,
      entries: [],
      revision: 0,
    });
    expect(capsule!.sceneTacticalNotes).toEqual([]);
    expect(JSON.stringify(capsule)).not.toMatch(/"thinking"/);
    expect(JSON.stringify(capsule)).not.toMatch(/"reasoningContext"/);
    expect(JSON.stringify(capsule)).not.toMatch(/decisionLog|strategyPacket|reflectionSummary|compactStrategy/);
  });

  it("hydrates a fresh agent with equivalent beliefLedger and advances revision", () => {
    const source = makeAgent();
    const bootstrap: PlayerContinuityCapsule = {
      version: 3,
      playerId: "atlas-id",
      playerName: "Atlas",
      beliefLedger: {
        version: 1,
        posture: "Keep Mira close and pressure Vera only when the board permits.",
        entries: [
          {
            targetPlayerId: "mira-id",
            targetPlayerName: "Mira",
            stance: "trusted_ally",
            trust: 2,
            commitment: "Solid ally",
            threatRead: null,
            updatedRound: 1,
          },
        ],
        revision: 3,
      },
      sceneTacticalNotes: [
        { round: 1, phase: Phase.MINGLE_I, action: "mingle-turn", note: "Ask Mira about Vera." },
      ],
    };
    source.restoreContinuityCapsule(bootstrap);

    const sealed = source.getContinuityCapsule();
    expect(sealed).not.toBeNull();

    const fresh = makeAgent();
    fresh.restoreContinuityCapsule({
      playerId: "atlas-id",
      playerName: "Atlas",
      ...sealed!,
    });

    const restored = fresh.getContinuityCapsule();
    expect(restored?.beliefLedger).toEqual(bootstrap.beliefLedger);
    expect(restored?.sceneTacticalNotes).toEqual(bootstrap.sceneTacticalNotes);

    fresh.commitCognitionCandidate(
      {
        posture: null,
        tacticalNote: "Test Vera in the next lobby.",
        beliefUpdates: [],
      },
      { round: 1, phase: Phase.VOTE, action: "vote" },
    );
    expect(fresh.getBeliefLedger().revision).toBe(4);
  });

  it("preserves eliminated player entries in capsule while partitioning prompt rendering by canonical status", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = makeAgent(requests);
    const capsule: PlayerContinuityCapsule = {
      version: 3,
      playerId: "atlas-id",
      playerName: "Atlas",
      beliefLedger: {
        version: 1,
        posture: "Work with Mira while remembering Gone's jury read.",
        entries: [
          {
            targetPlayerId: "gone-id",
            targetPlayerName: "Gone",
            stance: "trusted_ally",
            trust: 2,
            commitment: null,
            threatRead: "Sympathetic juror if respected",
            updatedRound: 1,
          },
          {
            targetPlayerId: "mira-id",
            targetPlayerName: "Mira",
            stance: "suspect",
            trust: -1,
            commitment: null,
            threatRead: "Still dangerous in living field",
            updatedRound: 1,
          },
        ],
        revision: 2,
      },
      sceneTacticalNotes: [],
    };

    agent.restoreContinuityCapsule(capsule);
    const restored = agent.getContinuityCapsule();
    expect(restored?.beliefLedger.entries).toHaveLength(2);

    await agent.getVotes({
      ...makeContext(Phase.VOTE),
      jury: [{ playerId: "gone-id", playerName: "Gone", eliminatedRound: 1 }],
    });
    const prompt = (requests[0]?.messages as Array<{ content: string }>).at(-1)?.content ?? "";
    expect(prompt).toContain("Remaining contestant reads:");
    expect(prompt).toContain("Active juror reads (exited from play; relevant for jury management/Judgment):");
    expect(prompt).toContain("Gone");
  });

  it("rejects unsupported versions and forbidden private fields without hydrating", () => {
    const agent = makeAgent();
    expect(() =>
      agent.restoreContinuityCapsule({
        version: 99,
        playerId: "atlas-id",
        playerName: "Atlas",
        beliefLedger: { version: 1, posture: null, entries: [], revision: 0 },
        sceneTacticalNotes: [],
      } as unknown as PlayerContinuityCapsule),
    ).toThrow(/Unsupported player continuity capsule version/);

    expect(parsePlayerContinuityCapsule({
      version: 3,
      playerId: "atlas-id",
      playerName: "Atlas",
      beliefLedger: { version: 1, posture: null, entries: [], revision: 0 },
      sceneTacticalNotes: [],
      thinking: "secret",
    })).toBeNull();

    expect(parsePlayerContinuityCapsule({
      version: 1,
      playerId: "atlas-id",
      playerName: "Atlas",
      strategyPacket: null,
      notes: [],
      relationships: { allies: [], threats: [] },
      powerActionMemory: [],
      roundHistory: [],
    })).toBeNull();

    expect(parsePlayerContinuityCapsule({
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
    })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// U4 — Selective context recall prompt rendering
// ---------------------------------------------------------------------------

function makeMinimalStrategicRecallPlan(
  actorId: string,
  overrides: Partial<RecallPlan> = {},
): RecallPlan {
  const base = compileRecallPlan({
    actorId,
    promptClass: "strategic_decision",
    continuity: emptyRecallContinuitySnapshot(),
    phaseContext: {
      ...makeContext(Phase.VOTE),
      selfId: actorId,
      endgameStage: "reckoning",
      round: 5,
      alivePlayers: [
        { id: "atlas-id", name: "Atlas" },
        { id: "mira-id", name: "Mira" },
        { id: "vera-id", name: "Vera" },
        { id: "nyx-id", name: "Nyx" },
      ],
    },
    transcript: [],
  });
  return {
    ...base,
    ...overrides,
    history: overrides.history ?? base.history,
    protected: overrides.protected ?? base.protected,
    hot: overrides.hot ?? base.hot,
    budget: overrides.budget ?? base.budget,
    receipt: overrides.receipt ?? base.receipt,
  };
}

describe("U4 selective context recall rendering", () => {
  it("endgame speech no longer contains unbounded full public transcript or complete event record", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeTextOpenAIStub(requests, "I ask the jury to remember my loyalty."),
      "gpt-5-nano",
    );
    agent.onGameStart("game-1", [
      { id: "atlas-id", name: "Atlas" },
      { id: "mira-id", name: "Mira" },
      { id: "vera-id", name: "Vera" },
      { id: "nyx-id", name: "Nyx" },
    ]);

    await agent.getPlea({
      ...makeContext(Phase.PLEA),
      round: 5,
      endgameStage: "reckoning",
      alivePlayers: [
        { id: "atlas-id", name: "Atlas" },
        { id: "mira-id", name: "Mira" },
        { id: "vera-id", name: "Vera" },
        { id: "nyx-id", name: "Nyx" },
      ],
      publicTranscriptContext: Array.from({ length: 20 }, (_, i) => ({
        round: i + 1,
        phase: Phase.LOBBY,
        from: "Mira",
        text: `unbounded archive line ${i}`,
      })),
      gameEventRecord: Array.from({ length: 15 }, (_, i) => `R${i}/VOTE: historical event ${i}`),
      publicMessages: [
        { from: "Vera", text: "current plea only", phase: Phase.PLEA, round: 5 },
        { from: "Mira", text: "old lobby chat", phase: Phase.LOBBY, round: 2 },
      ],
      recallPromptClass: "ordinary_speech",
    });

    const prompt = (requests[0]?.messages as Array<{ content: string }>).at(-1)!.content;
    expect(prompt).toContain("## Current Board Contract");
    expect(prompt).toContain("## Endgame Rules");
    expect(prompt).not.toContain("## Full Public Transcript");
    expect(prompt).not.toContain("## Game Event Record");
    expect(prompt).not.toContain("unbounded archive line");
    expect(prompt).not.toContain("historical event");
    // Current-phase active conversation may appear; older phases must not.
    expect(prompt).toContain("current plea only");
    expect(prompt).not.toContain("old lobby chat");
    expect(prompt).not.toContain("## Historical Dialogue Evidence");
  });

  it("strategic endgame vote contains Board Contract plus bounded selected evidence, never unfiltered transcript", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolOpenAIStub(requests, "exit_vote", {
        message: "Mira.",
        target: "Vera",
        posture: null, tacticalNote: null, beliefUpdates: [],
      }),
      "google/gemma-4-26b-a4b-qat",
      undefined,
      undefined,
      {  },
    );
    agent.onGameStart("game-1", [
      { id: "atlas-id", name: "Atlas" },
      { id: "mira-id", name: "Mira" },
      { id: "vera-id", name: "Vera" },
      { id: "nyx-id", name: "Nyx" },
    ]);

    const recallPlan = makeMinimalStrategicRecallPlan("atlas-id", {
      history: {
        dialogueEvidence: [
          {
            entrySequence: 12,
            round: 3,
            phase: Phase.LOBBY,
            speakerLabel: "Mira",
            dialogueText: "selected authorized evidence about Vera pressure",
            sourceClass: "public",
            evidenceRole: "historical_evidence",
          },
        ],
      },
    });

    await agent.getEndgameEliminationVote({
      ...makeContext(Phase.VOTE),
      round: 5,
      endgameStage: "reckoning",
      alivePlayers: [
        { id: "atlas-id", name: "Atlas" },
        { id: "mira-id", name: "Mira" },
        { id: "vera-id", name: "Vera" },
        { id: "nyx-id", name: "Nyx" },
      ],
      publicTranscriptContext: [
        { round: 1, phase: Phase.LOBBY, from: "House", text: "unfiltered old system line" },
        { round: 2, phase: Phase.COUNCIL, from: "Nyx", text: "unfiltered council chatter" },
      ],
      gameEventRecord: ["R1/VOTE: complete historical record line that must not appear"],
      recallPromptClass: "strategic_decision",
      recallPlan,
    });

    const prompt = (requests[0]?.messages as Array<{ content: string }>).at(-1)!.content;
    expect(prompt).toContain("## Current Board Contract");
    expect(prompt).toContain("## Historical Dialogue Evidence");
    expect(prompt).toContain("selected authorized evidence about Vera pressure");
    expect(prompt).toContain("cannot override Current Board Contract");
    expect(prompt).not.toContain("## Full Public Transcript");
    expect(prompt).not.toContain("## Game Event Record");
    expect(prompt).not.toContain("unfiltered old system line");
    expect(prompt).not.toContain("unfiltered council chatter");
    expect(prompt).not.toContain("complete historical record line");
  });

  it("belief ledger renders after the canonical board and before dialogue evidence", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolOpenAIStub(requests, "exit_vote", {
        message: "Mira.",
        target: "Vera",
        posture: null,
        tacticalNote: null,
        beliefUpdates: [],
      }),
      "google/gemma-4-26b-a4b-qat",
      undefined,
      undefined,
      {  },
    );
    agent.onGameStart("game-1", [
      { id: "atlas-id", name: "Atlas" },
      { id: "mira-id", name: "Mira" },
      { id: "vera-id", name: "Vera" },
      { id: "rex-id", name: "Rex" },
    ]);
    agent.restoreContinuityCapsule({
      version: 3,
      playerId: "atlas-id",
      playerName: "Atlas",
      beliefLedger: {
        version: 1,
        posture: "Hold with Mira through Reckoning.",
        entries: [
          {
            targetPlayerId: "rex-id",
            targetPlayerName: "Rex",
            stance: "primary_target",
            trust: -1,
            commitment: null,
            threatRead: "Exited rival watching from jury",
            updatedRound: 2,
          },
        ],
        revision: 3,
      },
      sceneTacticalNotes: [],
    });
    const recallPlan = makeMinimalStrategicRecallPlan("atlas-id", {
      history: {
        dialogueEvidence: [
          {
            entrySequence: 9,
            round: 2,
            phase: Phase.LOBBY,
            speakerLabel: "Mira",
            dialogueText: "historical claim that Rex is still the threat",
            sourceClass: "public",
            evidenceRole: "historical_evidence",
          },
        ],
      },
    });

    await agent.getEndgameEliminationVote({
      ...makeContext(Phase.VOTE),
      round: 5,
      endgameStage: "reckoning",
      alivePlayers: [
        { id: "atlas-id", name: "Atlas" },
        { id: "mira-id", name: "Mira" },
        { id: "vera-id", name: "Vera" },
      ],
      jury: [{ playerId: "rex-id", playerName: "Rex", eliminatedRound: 3 }],
      latestEliminatedPlayerName: "Rex",
      recallPromptClass: "strategic_decision",
      recallPlan,
    });

    const prompt = (requests[0]?.messages as Array<{ content: string }>).at(-1)!.content;
    const boardIdx = prompt.indexOf("## Current Board Contract");
    const threadIdx = prompt.indexOf("## Your Private Belief Ledger & Tactical Continuity");
    const historyIdx = prompt.indexOf("## Historical Dialogue Evidence");
    expect(boardIdx).toBeGreaterThanOrEqual(0);
    expect(threadIdx).toBeGreaterThan(boardIdx);
    expect(historyIdx).toBeGreaterThan(threadIdx);
    expect(prompt).toContain("Canonical override: Current Board Contract above is live truth");
    expect(prompt).toContain("Hold with Mira through Reckoning.");
    expect(prompt).toContain("Exited contestants:");
    expect(prompt).toContain("Rex");
  });

  it("empty archive candidate set stays explicit and does not imply excluded content", () => {
    const plan = makeMinimalStrategicRecallPlan("atlas-id");
    expect(plan.history.dialogueEvidence).toEqual([]);
    expect(renderHistoricalEvidenceSection(plan)).toBe("");
    // No placeholder language about omitted private material.
    expect(renderHistoricalEvidenceSection(plan)).not.toContain("excluded");
    expect(renderHistoricalEvidenceSection(plan)).not.toContain("omitted");
    expect(renderHistoricalEvidenceSection(plan)).not.toContain("redacted");
  });

  it("frozen late-game baseline corpus retains legacy estimates for U5 promotion only", () => {
    expect(RECALL_BASELINE_CORPUS).toHaveLength(3);
    for (const entry of RECALL_BASELINE_CORPUS) {
      expect(entry.legacy.characterCount).toBeGreaterThan(10_000);
      expect(entry.legacy.tokenEstimate).toBe(
        estimateTokensFromChars(entry.legacy.characterCount),
      );
      // Corpus inputs still carry the legacy fields for recompilation — live path must not re-render them.
      expect(entry.phaseContext.gameEventRecord?.length ?? 0).toBeGreaterThan(0);
      expect(entry.phaseContext.publicTranscriptContext?.length ?? 0).toBeGreaterThan(0);
    }
    const ordinary = getRecallBaselineCase("ordinary_endgame_speech");
    expect(ordinary.promptClass).toBe("ordinary_speech");
    expect(ordinary.legacy.characterCount).toBe(18_645);
    expect(getRecallBaselineCase("huddle_heavy_strategic_decision").legacy.characterCount).toBe(18_645);
    expect(getRecallBaselineCase("post_eviction_diary_strategy").legacy.characterCount).toBe(18_657);
  });
});


describe("diary round format rules", () => {
  for (const formatId of LAUNCH_FORMAT_IDS) {
    it.each(["active", "resolved"])(`includes ${formatId} rules and %s timing in contestant answers`, async (status) => {
      const requests: Array<Record<string, unknown>> = [];
      const ctx: PhaseContext = {
        ...makeContext(Phase.DIARY_ROOM),
        ...(status === "resolved" ? { resolvedRoundFormatId: formatId } : {
          formatPressure: { empoweredId: "mira-id", empoweredName: "Mira", offeredFormats: [formatId], selectedFormat: formatId, ruleSheetSummary: ruleSheetForFormat(formatId) },
        }),
        ...(formatId === "restricted_history" && status === "active" ? { restrictedHistoryLegality: { priorTargetIds: [], priorTargetNames: [], legalTargetIds: ["mira-id", "vera-id"], legalTargetNames: ["Mira", "Vera"] } } : {}),
      };
      const agent = new InfluenceAgent("atlas-id", "Atlas", "strategic", makeTextOpenAIStub(requests, JSON.stringify({ thinking: "Consider the format.", message: "The placement mattered.", posture: null, tacticalNote: null, beliefUpdates: [] })), "gpt-5-nano");
      agent.onGameStart(ctx.gameId, ctx.alivePlayers);
      await agent.getDiaryEntry(ctx, "What is your read on the round?");
      const prompt = (requests[0]?.messages as Array<{ content: string }>).map((message) => message.content).join("\n");
      expect(prompt).toContain("## Diary Round Format");
      expect(prompt).toContain(`"name": "${displayNameForFormat(formatId)}"`);
      expect(prompt).toContain(`"status": "${status}"`);
      expect(prompt).toContain(JSON.stringify(ruleSheetForFormat(formatId)));
      expect(prompt).toContain(status === "resolved" ? "not on casting another ballot" : "its outcome is not yet resolved");
    });
  }

  it.each([false, true])("does not invent a diary format before selection or retain one in endgame (%s)", async (endgame) => {
    const requests: Array<Record<string, unknown>> = [];
    const ctx: PhaseContext = {
      ...makeContext(Phase.DIARY_ROOM),
      formatPressure: { empoweredId: "mira-id", empoweredName: "Mira", offeredFormats: ["vote_bomb", "safety_bounce"], selectedFormat: null, ruleSheetSummary: null },
      ...(endgame ? { endgameStage: "reckoning", resolvedRoundFormatId: "vote_bomb" } : {}),
    };
    const agent = new InfluenceAgent("atlas-id", "Atlas", "strategic", makeTextOpenAIStub(requests, JSON.stringify({ thinking: "Consider the moment.", message: "I am watching the room.", posture: null, tacticalNote: null, beliefUpdates: [] })), "gpt-5-nano");
    agent.onGameStart(ctx.gameId, ctx.alivePlayers);
    await agent.getDiaryEntry(ctx, "What are you thinking?");
    const prompt = (requests[0]?.messages as Array<{ content: string }>).map((message) => message.content).join("\n");
    expect(prompt).not.toContain("## Diary Round Format");
    expect(prompt).not.toContain("## The Short List Reflection");
  });
});

describe("The Short List coordination guidance", () => {
  const responsibility = "Concentrating votes on one player can make that player's own ballot decide who exits. Consider whether you want that responsibility yourself, or want another player to have it. You can accept that role, bargain over it, or ask others for a different plan.";
  const coordination = "Coordinate specific vote placements: who votes for whom, what totals that would produce, and who would exit. If the proposed outcome threatens you or an ally, negotiate an alternative distribution and seek commitments from the players needed to make it work. Votes are sealed, so consider what happens if someone breaks their commitment.";
  const guidance = `${responsibility}\n\n${coordination}`;

  it("gives every player both guidelines during Mingle, alliances, huddles, ballots, and active diary interviews", async () => {
    const players = makeContext().alivePlayers;
    for (const player of players) {
      const requests: Array<Record<string, unknown>> = [];
      const agent = new InfluenceAgent(player.id, player.name, "strategic", makeToolSequenceOpenAIStub(requests, [
        { toolName: "conversation_turn", args: { recipientId: null, replyToContributionId: null, ...{ thinking: "Coordinate.", message: null, noReply: true, gotoRoomId: null, gotoPlayerName: null, posture: null, tacticalNote: null, beliefUpdates: [] } } },
        { toolName: "take_alliance_action", args: { thinking: "Wait for a commitment.", decision: { action: "pass" }, posture: null, tacticalNote: null, beliefUpdates: [] } },
        { toolName: "conversation_turn", args: { recipientId: null, replyToContributionId: null, ...{ thinking: "Discuss placements.", message: "Let's compare our planned votes.", noReply: false, posture: null, tacticalNote: null, beliefUpdates: [] } } },
        { toolName: "short_list_ballot", args: { message: "Mira.", target: players.find((other) => other.id !== player.id)!.name, posture: null, tacticalNote: null, beliefUpdates: [] } },
      ]), "gpt-5-nano");
      agent.onGameStart("game-1", players);
      const ctx: PhaseContext = {
        ...makeContext(Phase.FORMAT_MINGLE), selfId: player.id, selfName: player.name,
        empoweredId: "mira-id",
        formatPressure: { empoweredId: "mira-id", empoweredName: "Mira", offeredFormats: ["vote_bomb", "safety_bounce"], selectedFormat: "vote_bomb", ruleSheetSummary: ruleSheetForFormat("vote_bomb") },
      };
      await agent.takeMingleTurn(conversationContext(ctx, true), players.map((other) => other.name), []);
      await agent.getAllianceAction(ctx, { kind: "proposer" });
      await agent.getAllianceHuddleTurn(conversationContext(ctx, false), {
        sessionId: "session", allianceId: "alliance", allianceName: "Our Plan", memberIds: players.map((other) => other.id), memberNames: players.map((other) => other.name),
        purpose: "Coordinate placements.", window: "format", scheduleId: "schedule", pass: 1,
      }, []);
      await agent.getVoteBombBallot({ ...ctx, phase: Phase.FORMAT_RESOLVE }, players.map((other) => other.id));
      const diaryAgent = new InfluenceAgent(player.id, player.name, "strategic", makeTextOpenAIStub(requests, JSON.stringify({ thinking: "Consider the plan.", message: "I need commitments.", posture: null, tacticalNote: null, beliefUpdates: [] })), "gpt-5-nano");
      diaryAgent.onGameStart("game-1", players);
      await diaryAgent.getDiaryEntry({ ...ctx, phase: Phase.DIARY_ROOM }, "What is your plan?");
      expect(requests).toHaveLength(5);
      for (const request of requests) {
        const prompt = (request.messages as Array<{ content: string }>).map((message) => message.content).join("\n");
        expect(prompt.split(guidance)).toHaveLength(2);
      }
    }
  });

  it.each(["next round", "endgame"])("uses canonical resolution for diary reflection without retaining it into %s", async (boundary) => {
    const players = makeContext().alivePlayers;
    const state = new GameState(players, { gameId: "short-list-diary", formatManifest: ["vote_bomb"] });
    const builder = new ContextBuilder(state, new TranscriptLogger(state), new Map(), 3);
    state.startRound();
    state.setEmpowered("atlas-id");
    state.recordFormatSelected("atlas-id", "vote_bomb");
    expect(builder.buildPhaseContext("atlas-id", Phase.DIARY_ROOM).resolvedRoundFormatId).toBeUndefined();
    for (const player of players) state.recordFormatBallot({ formatId: "vote_bomb", voterId: player.id, targetId: player.id === "mira-id" ? "vera-id" : "mira-id" });
    state.recordFormatResolution({ formatId: "vote_bomb", empoweredId: "atlas-id", eliminatedId: "vera-id", resolutionKind: "clear", tiedPlayerIds: ["vera-id"], tiebreakerId: null,
      aggregate: { capability: "sealed_elim", totals: { "atlas-id": 0, "mira-id": 2, "vera-id": 1 }, eligiblePlayerIds: ["mira-id", "vera-id"] },
    });
    state.eliminatePlayer("vera-id");
    const ctx = builder.buildPhaseContext("atlas-id", Phase.DIARY_ROOM);
    expect(ctx.formatPressure).toBeUndefined();
    expect(ctx.resolvedRoundFormatId).toBe("vote_bomb");
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent("atlas-id", "Atlas", "strategic", makeTextOpenAIStub(requests, JSON.stringify({ thinking: "Reflect on coordination.", message: "We agreed on placements.", posture: null, tacticalNote: null, beliefUpdates: [] })), "gpt-5-nano");
    agent.onGameStart(ctx.gameId, players);
    await agent.getDiaryEntry(ctx, "How did your plan work?");
    const prompt = (requests[0]?.messages as Array<{ content: string }>).map((message) => message.content).join("\n");
    expect(prompt.split(guidance)).toHaveLength(2);
    expect(prompt).toContain("The round has resolved.");
    expect(prompt).not.toContain("Locked round format:");
    expect(builder.buildPhaseContext("atlas-id", Phase.MINGLE).resolvedRoundFormatId).toBeUndefined();
    if (boundary === "endgame") state.setEndgameStage("reckoning");
    else state.startRound();
    expect(builder.buildPhaseContext("atlas-id", Phase.DIARY_ROOM).resolvedRoundFormatId).toBeUndefined();
  });
});

describe("Two Names canonical prompt board", () => {
  const players = [
    { id: "atlas", name: "Atlas" }, { id: "mira", name: "Mira" },
    { id: "vera", name: "Vera" }, { id: "nyx", name: "Nyx" },
    { id: "sage", name: "Sage" },
  ];
  function harness() {
    const state = new GameState(players, { gameId: "prompt-board", formatManifest: ["two_names"] });
    state.startRound();
    state.setEmpowered("atlas");
    state.recordFormatSelected("atlas", "two_names");
    return { state, builder: new ContextBuilder(state, new TranscriptLogger(state), new Map(), 5) };
  }
  async function minglePrompt(ctx: PhaseContext) {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(ctx.selfId, ctx.selfName, "strategic", makeToolOpenAIStub(requests, "conversation_turn", { recipientId: null, replyToContributionId: null, ...{
      thinking: "Consider the board.", message: null, noReply: true, gotoRoomId: null,
      gotoPlayerName: null, posture: null, tacticalNote: null, beliefUpdates: [],
    } }), "gpt-5-nano");
    agent.onGameStart(ctx.gameId, players);
    await agent.takeMingleTurn(conversationContext(ctx, true), players.map((p) => p.name), []);
    return JSON.stringify(requests[0]?.messages);
  }
  it("explains unselected nominees only in the initial nomination request", async () => {
    const { builder } = harness();
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent("atlas", "Atlas", "strategic", makeToolOpenAIStub(requests, "two_names_initial_names", { message: "Here is my decision.",
      thinking: "Select two.", first: "Mira", second: "Vera", posture: null, tacticalNote: null, beliefUpdates: [],
    }), "gpt-5-nano");
    agent.onGameStart("prompt-board", players);
    await agent.getTwoNamesInitialNames(builder.buildPhaseContext("atlas", Phase.FORMAT_PICK), ["mira", "vera", "nyx", "sage"]);
    const prompt = JSON.stringify(requests[0]?.messages);
    expect(prompt).toContain("no pair has been selected");
    expect(prompt).toContain("You may not nominate yourself");
  });
  it("allows no pair only for the Empowered initial decision and clears the board next round", () => {
    const { state, builder } = harness();
    expect(builder.buildPhaseContext("atlas", Phase.FORMAT_PICK).twoNamesBoard?.initialNomineeIds).toBeNull();
    expect(() => builder.buildPhaseContext("mira", Phase.FORMAT_PICK)).toThrow("requires recorded nominees");
    expect(() => builder.buildPhaseContext("atlas", Phase.FORMAT_MINGLE)).toThrow("requires recorded nominees");
    state.startRound();
    expect(builder.buildPhaseContext("mira", Phase.MINGLE).twoNamesBoard).toBeUndefined();
  });
  it("sends the accepted initial pair to both ordinary and Empowered Mingle prompts", async () => {
    const { state, builder } = harness();
    state.recordTwoNamesSetup({ empoweredId: "atlas", initialNomineeIds: ["mira", "vera"], overrideHolderId: "nyx" });
    for (const id of ["atlas", "sage"]) {
      const prompt = await minglePrompt(builder.buildPhaseContext(id, Phase.FORMAT_MINGLE));
      expect(prompt).toContain("Two Names current nominees: Mira and Vera");
      expect(prompt).toContain("Two Names Empowered: Atlas");
      expect(prompt).toContain("Override holder: Nyx");
      expect(prompt).toContain("initial nominations; Override pending");
      expect(prompt).toContain("Nyx and Sage");
      expect(prompt).not.toContain("no pair has been selected");
      expect(prompt).not.toContain("## Two Names Strategic Context");
    }
  });
  it.each(["mira", "vera"])("gives nominee Override %s neutral self-rescue guidance and everyone else the likely outcome", async (holderId) => {
    const { state, builder } = harness();
    state.recordTwoNamesSetup({ empoweredId: "atlas", initialNomineeIds: ["mira", "vera"], overrideHolderId: holderId });
    const holderGuidance = "You are both nominated and, by luck, the Override holder. That means you can take yourself off the nomination block and return the decision to the Empowered player, who must nominate another player. Think about who might be the replacement nominee.";
    const othersGuidance = "The Override is also a nominee, so they will most likely use the Override on themselves.";
    for (const { id } of players) {
      const prompt = await minglePrompt(builder.buildPhaseContext(id, Phase.FORMAT_MINGLE));
      expect(prompt).toContain(id === holderId ? holderGuidance : othersGuidance);
      expect(prompt).not.toContain(id === holderId ? othersGuidance : holderGuidance);
      expect(prompt).toContain("Override decision: pending");
    }

    state.recordTwoNamesMingleCompleted("initial_names", ["mira", "vera"]);
    const ctx = builder.buildPhaseContext(holderId, Phase.FORMAT_MINGLE);
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent(holderId, ctx.selfName, "strategic", makeToolOpenAIStub(requests, "two_names_override", { message: "Here is my decision.",
      thinking: "Consider the replacement.", useOverride: false, removed: null, posture: null, tacticalNote: null, beliefUpdates: [],
    }), "gpt-5-nano");
    agent.onGameStart(ctx.gameId, players);
    const decision = await agent.getTwoNamesOverride(ctx, ["mira", "vera"]);
    const prompt = JSON.stringify(requests[0]?.messages);
    expect(prompt).toContain(holderGuidance);
    expect(prompt).not.toContain(othersGuidance);
    expect(decision.action).toBe("decline");
  });
  it.each([null, "mira", "vera"])("retires nominee Override guidance after the decision (removed: %s)", async (removedId) => {
    const { state, builder } = harness();
    state.recordTwoNamesSetup({ empoweredId: "atlas", initialNomineeIds: ["mira", "vera"], overrideHolderId: "mira" });
    state.recordTwoNamesMingleCompleted("initial_names", ["mira", "vera"]);
    if (removedId) {
      const pending = builder.buildPhaseContext("atlas", Phase.FORMAT_MINGLE, { twoNamesReplacementRemovedId: removedId });
      const requests: Array<Record<string, unknown>> = [];
      const agent = new InfluenceAgent("atlas", "Atlas", "strategic", makeToolOpenAIStub(requests, "two_names_replacement", { message: "Here is my decision.",
        thinking: "Name a replacement.", target: "Sage", posture: null, tacticalNote: null, beliefUpdates: [],
      }), "gpt-5-nano");
      agent.onGameStart(pending.gameId, players);
      await agent.getTwoNamesReplacement(pending, ["sage"]);
      expect(JSON.stringify(requests[0]?.messages)).not.toContain("## Two Names Strategic Context");
      state.recordTwoNamesOverrideUsed({
        overrideHolderId: "mira", removedNomineeId: removedId, empoweredId: "atlas", replacementNomineeId: "sage",
        finalistPlayerIds: removedId === "mira" ? ["sage", "vera"] : ["mira", "sage"],
      }, { override: [], replacement: [] });
    } else {
      state.recordTwoNamesOverrideDeclined("mira", ["mira", "vera"]);
    }
    for (const { id } of players) {
      const prompt = await minglePrompt(builder.buildPhaseContext(id, Phase.FORMAT_MINGLE));
      expect(prompt).not.toContain("## Two Names Strategic Context");
      expect(prompt).toContain(`Override decision: ${removedId ? "used" : "declined"}`);
    }
  });
  it("removes resolved nominees from the active board before diary and endgame prompts", async () => {
    const { state, builder } = harness();
    state.recordTwoNamesSetup({ empoweredId: "atlas", initialNomineeIds: ["mira", "vera"], overrideHolderId: "nyx" });
    state.recordTwoNamesMingleCompleted("initial_names", ["mira", "vera"]);
    state.recordTwoNamesOverrideDeclined("nyx", ["mira", "vera"]);
    state.recordTwoNamesPlea({ speakerId: "mira", ordinal: 0, status: "accepted", text: "Keep me.", absenceReason: null });
    state.recordTwoNamesPlea({ speakerId: "vera", ordinal: 1, status: "accepted", text: "Keep me.", absenceReason: null });
    for (const voterId of ["nyx", "sage"]) state.recordFormatBallot({ formatId: "two_names", voterId, targetId: "mira" });
    state.recordFormatResolution({
      formatId: "two_names", empoweredId: "atlas", eliminatedId: "mira",
      resolutionKind: "clear", tiedPlayerIds: ["mira"], tiebreakerId: null,
      aggregate: { capability: "two_names", initialNomineeIds: ["mira", "vera"],
        overrideHolderId: "nyx", overrideAction: "declined", removedNomineeId: null,
        replacementNomineeId: null, finalistPlayerIds: ["mira", "vera"],
        eligibleVoterIds: ["nyx", "sage"], totals: { mira: 2, vera: 0 } },
    });
    state.eliminatePlayer("mira");
    expect(builder.buildPhaseContext("atlas", Phase.DIARY_ROOM).twoNamesBoard).toBeUndefined();
    state.setEndgameStage("reckoning");
    const ctx = builder.buildPhaseContext("atlas", Phase.MINGLE);
    expect(ctx.round).toBe(1);
    expect(ctx.twoNamesBoard).toBeUndefined();
    const prompt = await minglePrompt(ctx);
    expect(prompt).toContain("endgame has no active empowerment");
    expect(prompt).not.toContain("Two Names current nominees:");
    expect(prompt).not.toContain("Ordinary exit voters");
  });
  it("distinguishes declined Override, pending replacement, and accepted replacement", async () => {
    for (const use of [false, true]) {
      const { state, builder } = harness();
      state.recordTwoNamesSetup({ empoweredId: "atlas", initialNomineeIds: ["mira", "vera"], overrideHolderId: "nyx" });
      state.recordTwoNamesMingleCompleted("initial_names", ["mira", "vera"]);
      if (use) {
        const pending = builder.buildPhaseContext("atlas", Phase.FORMAT_MINGLE, { twoNamesReplacementRemovedId: "mira" });
        expect(pending.twoNamesBoard).toMatchObject({ currentNomineeIds: ["vera"], replacementPending: true, pairFinal: false, eligibleVoterIds: [] });
        const requests: Array<Record<string, unknown>> = [];
        const agent = new InfluenceAgent("atlas", "Atlas", "strategic", makeToolOpenAIStub(requests, "two_names_replacement", { message: "Here is my decision.",
          thinking: "Replace Mira.", target: "Sage", posture: null, tacticalNote: null, beliefUpdates: [],
        }), "gpt-5-nano");
        agent.onGameStart(pending.gameId, players);
        await agent.getTwoNamesReplacement(pending, ["sage"]);
        const replacementPrompt = JSON.stringify(requests[0]?.messages);
        expect(replacementPrompt).toContain("replacement pending; Empowered must name the second nominee");
        expect(replacementPrompt).toContain("Removed nominee: Mira");
        expect(replacementPrompt).toContain("Two Names current nominees: Vera");
        state.recordTwoNamesOverrideUsed({ overrideHolderId: "nyx", removedNomineeId: "mira", empoweredId: "atlas", replacementNomineeId: "sage", finalistPlayerIds: ["sage", "vera"] }, { override: [], replacement: [] });
      } else {
        state.recordTwoNamesOverrideDeclined("nyx", ["mira", "vera"]);
      }
      const prompt = await minglePrompt(builder.buildPhaseContext("atlas", Phase.FORMAT_MINGLE));
      expect(prompt).toContain(`Override decision: ${use ? "used" : "declined"}`);
      expect(prompt).toContain(`Two Names current nominees: ${use ? "Sage" : "Mira"} and Vera`);
      expect(prompt).toContain("Pair status: final");
    }
  });
});

describe("final conversational dialogue driver", () => {
  it("offers and follows another recipient at the pair limit through the structured agent contract", async () => {
    const ctx = makeContext(Phase.LOBBY);
    const ids = ctx.alivePlayers.map(p => p.id);
    let state = {...beginConversation(ids,"handoff"),nextActorId:"mira-id"};
    for (const [actor,recipientId] of [["mira-id","atlas-id"],["atlas-id","mira-id"],["mira-id","atlas-id"]] as const) {
      state = advanceConversation(state,actor,{message:"Your turn.",recipientId});
    }
    ctx.conversation = conversationPrompt(state,ctx.alivePlayers,[]);
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent("atlas-id","Atlas","strategic",makeToolOpenAIStub(requests,"conversation_turn",{
      thinking:"Bring Vera in.",message:"Vera, what do you think?",noReply:false,
      recipientId:"vera-id",replyToContributionId:null,posture:null,tacticalNote:null,beliefUpdates:[],
    }),"gpt-5.6-luna");
    agent.onGameStart(ctx.gameId,ctx.alivePlayers);
    const response = await agent.getLobbyMessage(ctx);
    expect(requests).toHaveLength(1);
    expect(ctx.conversation.legalRecipientIds).toEqual(["vera-id"]);
    expect(JSON.stringify(requests[0]?.messages)).toContain("Choose another participant to give them the next opportunity");
    expect(advanceConversation(state,ctx.selfId,response).nextActorId).toBe("vera-id");
  });
  const heading = "# CONSTITUTION.md";
  const speech = { thinking: "Keep the pitch direct.", message: "Mira, back my vote and I'll back yours.", posture: null, tacticalNote: null, beliefUpdates: [] };
  const mingle = { ...speech, noReply: false, gotoRoomId: null, gotoPlayerName: null };
  const huddle = {
    sessionId: "session", allianceId: "glass", allianceName: "Glass Table",
    memberIds: ["atlas-id", "mira-id"], memberNames: ["Atlas", "Mira"],
    purpose: "Coordinate", timebox: null, window: "pre_vote" as const,
    scheduleId: "schedule", pass: 1,
  };

  for (const model of ["gpt-5.6-luna", "google/gemma-4-26b-a4b-qat"]) {
    for (const visual of [false, true]) {
      it(`ends each conversational request and private trace with one driver (${model}, visual=${visual})`, async () => {
        for (const phase of [Phase.LOBBY, Phase.MINGLE_I, Phase.MINGLE, Phase.POST_VOTE_MINGLE, Phase.FORMAT_MINGLE, Phase.PRE_VOTE_HUDDLE]) {
          const requests: Array<Record<string, unknown>> = [];
          const traces: PrivateDecisionTrace[] = [];
          const cue = visual ? { cue: null } : {};
          const client = makeToolOpenAIStub(requests, "conversation_turn", {
            ...speech, ...cue, noReply: false, recipientId: null, replyToContributionId: null,
            ...(phase !== Phase.LOBBY && phase !== Phase.PRE_VOTE_HUDDLE ? { gotoRoomId: null, gotoPlayerName: null } : {}),
          });
          const agent = new InfluenceAgent("atlas-id", "Atlas", "strategic", client, model, undefined, undefined, {
            privateTraceSink: (trace) => { traces.push(trace); },
          });
          agent.onGameStart("game-1", makeContext().alivePlayers);
          const ctx = {
            ...makeContext(phase), roomCount: 2, currentRoomId: 1,
            ...(visual ? { visual: { performanceInstructions: "Quiet delivery." } } : {}),
          };
          if (phase === Phase.LOBBY) await agent.getLobbyMessage(conversationContext(ctx, false));
          else if (phase === Phase.PRE_VOTE_HUDDLE) await agent.getAllianceHuddleTurn(conversationContext(ctx, false), huddle);
          else await agent.takeMingleTurn(conversationContext(ctx, true), ["Atlas", "Mira"]);

          expect(requests).toHaveLength(1);
          expect(traces).toHaveLength(1);
          const messages = requests[0]!.messages as Array<{ role: string; content: string }>;
          const driver = messages.at(-1)!;
          expect(driver.role).toBe("user");
          expect(driver.content).toContain(`\n\n${heading}\n`);
          expect(driver.content).toEndWith("Preserve all required structured fields.");
          expect(driver.content).toContain("stated byte allowance");
          expect(driver.content).toContain("only to spoken text");
          expect(driver.content).toContain("Passing privately is a valid choice");
          expect(messages.filter((message) => message.content.includes(heading))).toHaveLength(1);
          expect(messages[0]!.content).not.toContain(heading);
          expect(JSON.stringify(messages)).not.toContain("1-5 sentences");
          if (visual) {
            expect(driver.content).toContain("Quiet delivery.");
            expect(driver.content.indexOf("Quiet delivery.")).toBeLessThan(driver.content.indexOf(heading));
          } else if (model === "gpt-5.6-luna") {
            expect(typeof requests[0]!.input).toBe("string");
          }
          expect(traces[0]!.prompt.messages).toEqual(messages);
          expect(traces[0]!.request).toMatchObject({ messages });
        }
      });
    }
  }

  it("keeps introductions, finals and decision-only calls outside the dialogue rule", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent("atlas-id", "Atlas", "strategic", makeTextOpenAIStub(requests, JSON.stringify(speech)), "gpt-5.6-luna");
    agent.onGameStart("game-1", makeContext().alivePlayers);
    await agent.getIntroduction(makeContext(Phase.INTRODUCTION));
    await agent.getOpeningStatement(makeContext(Phase.OPENING_STATEMENTS));
    const voter = new InfluenceAgent("atlas-id", "Atlas", "strategic", makeOpenAIStub(requests), "gpt-5.6-luna");
    voter.onGameStart("game-1", makeContext().alivePlayers);
    await voter.getVotes(makeContext());
    expect(requests).toHaveLength(3);
    expect(JSON.stringify(requests)).not.toContain(heading);
  });

  it("shortens rejected speech with exact byte feedback and preserves the original attempt", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const message = "🐺".repeat(81);
    const value = {...speech, noReply:false, recipientId:null, replyToContributionId:null};
    const agent = new InfluenceAgent("atlas-id", "Atlas", "strategic", makeToolSequenceOpenAIStub(requests, [
      {toolName:"conversation_turn",args:{...value,message}},
      {toolName:"conversation_turn",args:value},
    ]), "gpt-5.6-luna");
    agent.onGameStart("game-1", makeContext().alivePlayers);
    const result = await agent.getLobbyMessage(conversationContext(makeContext(Phase.LOBBY)));
    expect(result.message).toBe(speech.message);
    expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[0]?.messages)).toContain("Aim for 192 UTF-8 bytes or fewer");
    expect(JSON.stringify(requests[0]?.messages)).toContain("hard limit remains 320 UTF-8 bytes");
    const retry = JSON.stringify(requests[1]?.messages);
    expect(retry).toContain(message);
    expect(retry).toContain("324");
    expect(retry).toContain("320");
    expect(retry.split(heading)).toHaveLength(2);
  });

  it("preserves legal silence in Mingle and huddles", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent("atlas-id", "Atlas", "strategic", makeToolSequenceOpenAIStub(requests, [
      { toolName: "conversation_turn", args: { recipientId: null, replyToContributionId: null, ...{ ...mingle, message: null, noReply: true } } },
      { toolName: "conversation_turn", args: { recipientId: null, replyToContributionId: null, ...{ ...speech, message: null, noReply: true } } },
    ]), "gpt-5.6-luna");
    agent.onGameStart("game-1", makeContext().alivePlayers);
    const turn = await agent.takeMingleTurn(conversationContext({ ...makeContext(Phase.MINGLE), roomCount: 2 }, true), ["Atlas"]);
    const reply = await agent.getAllianceHuddleTurn(conversationContext(makeContext(Phase.PRE_VOTE_HUDDLE), false), huddle);
    expect(turn).toMatchObject({ message: null, noReply: true });
    expect(reply).toMatchObject({ message: null, noReply: true });
    expect(requests).toHaveLength(2);
  });
});

describe("Visual Mode performance cues", () => {
  const cue = "Opens both hands. Calm and measured.";
  function visualAgent(payload: string, requests: Array<Record<string, unknown>>) {
    const agent = new InfluenceAgent("atlas-id", "Atlas", "strategic", makeTextOpenAIStub(requests, payload), "gpt-5.6-luna");
    agent.onGameStart("game-1", makeContext().alivePlayers);
    return agent;
  }
  it("accepts a free-form cue alongside speech without changing game strategy", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = visualAgent(JSON.stringify({ thinking: "Make a good introduction.", message: "Good to meet you.", posture: null, tacticalNote: null, beliefUpdates: [], cue }), requests);
    const result = await agent.getIntroduction({ ...makeContext(Phase.INTRODUCTION), visual: { performanceInstructions: "Use restrained open-handed gestures." } });
    expect(result.message).toBe("Good to meet you.");
    expect(result.cue).toEqual(cue);
    expect(result.posture).toBeNull();
    expect(result.tacticalNote).toBeNull();
    expect(requests).toHaveLength(1);
  });
  it("accepts huddle imagery without borrowing an ordinary Mingle room coordinate", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = new InfluenceAgent("atlas-id", "Atlas", "strategic", makeToolOpenAIStub(requests, "conversation_turn", {
      thinking: "Consider the offer", message: "Let's compare our options.", noReply: false,
      recipientId: null, replyToContributionId: null, posture: null, tacticalNote: null, beliefUpdates: [], cue: null,
    }), "gpt-5.6-luna");
    agent.onGameStart("game-1", makeContext().alivePlayers);
    const ctx = conversationContext({...makeContext(Phase.FORMAT_MINGLE), roomMates: ["Atlas", "Mira"], visual: {
      performanceInstructions: "Quiet", room: {scene: {id: "private-pair", roomId: "mingle-5", version: 1,
        imageUrl: "https://example.com/pair.png", annotatedImageUrl: "https://example.com/private-pair.png",
        participantIds: ["atlas-id", "mira-id"], anchors: [
          {playerId: "atlas-id", label: 1, confidence: "clear", head: {x: 0.1, y: 0.1, width: 0.1, height: 0.1}},
          {playerId: "mira-id", label: 2, confidence: "clear", head: {x: 0.3, y: 0.1, width: 0.1, height: 0.1}},
        ]}, cues: []},
    }});
    const response = await agent.getAllianceHuddleTurn(ctx, { allianceId: "ab", allianceName: "Pair", purpose: "Compare options", memberIds: ["atlas-id", "mira-id"], memberNames: ["Atlas", "Mira"], sessionId: "private-session", window: "format", scheduleId: "selection", pass: 1 }, []);
    expect(response.message).toBe("Let's compare our options.");
    expect(JSON.stringify(requests)).toContain("private-pair.png");
  });
  it("rejects another room's occupants before dispatching image input", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = visualAgent("{}", requests);
    const ctx: PhaseContext = { ...makeContext(Phase.MINGLE), currentRoomId: 1, roomMates: ["Atlas", "Mira"], visual: {
      performanceInstructions: "Quiet",
      room: { scene: { id: "scene-1", roomId: "mingle-1", version: 1, imageUrl: "https://example.com/clean.png", annotatedImageUrl: "https://example.com/numbered.png",
        participantIds: ["atlas-id", "vera-id"], anchors: ["atlas-id", "vera-id"].map((playerId, index) => ({ playerId, label: index + 1, confidence: "clear", head: { x: index * 0.2, y: 0.2, width: 0.1, height: 0.1 } })) }, cues: [] },
    } };
    await expect(agent.sendRoomMessage(ctx, ["Atlas", "Mira"])).rejects.toThrow("visible audience");
    expect(requests).toHaveLength(0);
  });
  it("keeps diary cues but omits room imagery even when the enclosing phase is Lobby", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = visualAgent(JSON.stringify({ thinking: "Reflect.", message: "I am listening carefully.", posture: null, tacticalNote: null, beliefUpdates: [], cue }), requests);
    const result = await agent.getDiaryEntry({ ...makeContext(Phase.LOBBY), visual: {
      performanceInstructions: "Quiet delivery.", room: { scene: { id: "room-scene", roomId: "lobby", version: 1,
        imageUrl: "https://example.com/clean.png", annotatedImageUrl: "https://example.com/private-room.png", participantIds: [], anchors: [] }, cues: [] },
    } }, "How do you feel?");
    expect(result.cue).toEqual(cue);
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(requests)).not.toContain("private-room.png");
  });
  it("only trims cue edges while preserving valid speech", async () => {
    for (const authored of ["37", "  37  ", "", "  ", "0", "false", null]) {
      const requests: Array<Record<string, unknown>> = [];
      const agent = visualAgent(JSON.stringify({ thinking: "test", message: "Valid gameplay speech.", posture: null, tacticalNote: null, beliefUpdates: [], cue: authored }), requests);
      const result = await agent.getIntroduction({ ...makeContext(Phase.INTRODUCTION), visual: { performanceInstructions: "Quiet delivery." } });
      expect(result.providerAbsence).toBeUndefined();
      expect(result.message).toBe("Valid gameplay speech.");
      expect(result.cue).toEqual(authored === null ? null : authored.trim());
      expect(requests).toHaveLength(1);
    }
  });
  it("preserves long and free-text cues without judging the performance", async () => {
    for (const value of ["Cartwheels through the room.", "Whispers. ".repeat(100), "Dramatically slumps into the chair."]) {
      const requests: Array<Record<string, unknown>> = [];
      const agent = visualAgent(JSON.stringify({ thinking: "test", message: "Hello.", posture: null, tacticalNote: null, beliefUpdates: [], cue: value }), requests);
      const result = await agent.getIntroduction({ ...makeContext(Phase.INTRODUCTION), visual: { performanceInstructions: "" } });
      expect(result.message).toBe("Hello.");
      expect(result.cue).toEqual(value.trim());
      expect(requests).toHaveLength(1);
    }
  });
  it("non-string optional metadata cannot reject otherwise valid gameplay", async () => {
    for (const cue of [undefined, 37, false, [], { behavior: "Smiles" }]) {
      const requests: Array<Record<string, unknown>> = [];
      const agent = visualAgent(JSON.stringify({ thinking: "test", message: "Hello.", posture: null, tacticalNote: null, beliefUpdates: [], cue }), requests);
      const result = await agent.getIntroduction({ ...makeContext(Phase.INTRODUCTION), visual: { performanceInstructions: "" } });
      expect(result.message).toBe("Hello.");
      expect(result.cue).toBeNull();
      expect(result.providerAbsence).toBeUndefined();
      expect(requests).toHaveLength(1);
    }
  });
  it("opaque optional cues never repair malformed gameplay fields", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const agent = visualAgent(JSON.stringify({ thinking: "test", message: 42, posture: null, tacticalNote: null, beliefUpdates: [], cue: "Smiles" }), requests);
    const result = await agent.getIntroduction({ ...makeContext(Phase.INTRODUCTION), visual: { performanceInstructions: "" } });
    expect(result.providerAbsence?.kind).toBe("provider_exhausted");
    expect(result.message).toBe("");
  });

});

/** Explicit current scheduler input for isolated prompt-contract tests. */
function conversationContext(ctx: PhaseContext, moving = false): PhaseContext {
 const participants = ctx.roomMates ? ctx.alivePlayers.filter(p => ctx.roomMates!.includes(p.name)) : ctx.alivePlayers;
 return {...ctx, conversation: conversationPrompt({...beginConversation(participants.map(p=>p.id), "prompt-fixture"), nextActorId:ctx.selfId}, participants, [], moving ? participants.length < 2 ? "only" : "optional" : "none")};
}


describe("Influence decision delivery boundary", () => {
  const historicalThinkingVote = { empower: "mira-id", thinking: "Keep my ally in control.", posture: null, tacticalNote: null, beliefUpdates: [] };
  const historicalSpeechVote = { empower: "mira-id", message: "Mira.", posture: null, tacticalNote: null, beliefUpdates: [] };
  for (const value of [historicalThinkingVote, historicalSpeechVote]) {
    it(`replays an exact historical accepted shape without dispatch: ${JSON.stringify(value)}`, async () => {
      const requests: Array<Record<string, unknown>> = [];
      const agent = new InfluenceAgent("atlas-id", "Atlas", "strategic", makeOpenAIStub(requests),
        "gpt-5-nano", undefined, undefined, { decisionContractVersion: 1,
          providerExecutionHooks: { onReadAccepted: () => ({ attemptId: "historical-vote", attemptOrdinal: 1,
            catalogId: "openai:gpt-5-nano", value }) },
        });
      agent.onGameStart("game-1", makeContext().alivePlayers);
      const result = await agent.getVotes(makeContext());
      expect(result.empowerTarget).toBe("mira-id");
      expect(result.thinking).toBe("thinking" in value ? value.thinking : undefined);
      expect(result.decisionMessage).toBe("message" in value ? value.message : undefined);
      expect(requests).toEqual([]);
    });
  }
  for (const [version, value] of [
    [2, historicalThinkingVote], [2, { empower: "mira-id", posture: null, tacticalNote: null, beliefUpdates: [] }],
    [1, { empower: "mira-id", posture: null, tacticalNote: null, beliefUpdates: [] }],
    [1, { ...historicalThinkingVote, extra: true }],
    [1, { ...historicalThinkingVote, empower: "unknown-id" }],
    [1, { ...historicalThinkingVote, message: "" }],
  ] as const) {
    it(`rejects corrupted accepted v${version} without regenerating: ${JSON.stringify(value)}`, async () => {
      const requests: Array<Record<string, unknown>> = [];
      const agent = new InfluenceAgent("atlas-id", "Atlas", "strategic", makeOpenAIStub(requests),
        "gpt-5-nano", undefined, undefined, { decisionContractVersion: version,
          providerExecutionHooks: { onReadAccepted: () => ({ attemptId: "historical-vote", attemptOrdinal: 1,
            catalogId: "openai:gpt-5-nano", value }) },
        });
      agent.onGameStart("game-1", makeContext().alivePlayers);
      await expect(agent.getVotes(makeContext())).rejects.toBeInstanceOf(ProviderAcceptedValueIntegrityError);
      expect(requests).toEqual([]);
    });
  }
  it("still requires current exact speech on fresh dispatch for historical games", async () => {
    const agent = new InfluenceAgent("atlas-id", "Atlas", "strategic",
      makeToolOpenAIStub([], "cast_votes", { ...historicalThinkingVote, empower: "Mira" }),
      "gpt-5-nano", undefined, undefined, { decisionContractVersion: 1, structuredCallMaxAttempts: 1 });
    agent.onGameStart("game-1", makeContext().alivePlayers);
    await expect(agent.getVotes(makeContext())).rejects.toBeInstanceOf(ProviderAttemptError);
  });

  it.each(["x".repeat(321), "界".repeat(107)])("repairs clean ballot bytes while preserving the rejected decision: %s", async draft => {
    const requests: Array<Record<string, unknown>> = [];
    const attempts: ProviderAttemptRecord[] = [];
    const agent = new InfluenceAgent("atlas-id", "Atlas", "strategic",
      makeToolSequenceOpenAIStub(requests, [
        { toolName: "cast_votes", args: { empower: "Mira", message: `<soft>${draft}</soft>`, posture: null, tacticalNote: null, beliefUpdates: [] } },
        { toolName: "cast_votes", args: { empower: "Mira", message: "Mira.", posture: null, tacticalNote: null, beliefUpdates: [] } },
      ]), "gpt-5-nano", undefined, undefined, {
        providerExecutionHooks: { onTerminal: record => { attempts.push(record); } },
      });
    agent.onGameStart("game-1", makeContext().alivePlayers);
    expect(await agent.getVotes(makeContext())).toMatchObject({ empowerTarget: "mira-id", decisionMessage: "Mira." });
    expect(attempts[0]?.lengthFeedback).toMatchObject({ field: "message", draft,
      measured: Buffer.byteLength(draft, "utf8"), allowed: 320, unit: "utf8_bytes",
      rejectedDecision: { empower: "Mira", message: draft, posture: null, tacticalNote: null, beliefUpdates: [] },
    });
    const retry = JSON.stringify(requests[1]!.messages);
    expect(retry).toContain("Your previous draft for message was rejected");
    expect(retry).toContain(draft);
    expect(retry).not.toContain(`<soft>${draft}</soft>`);
    expect(attempts[0]?.acceptedValue).toBeUndefined();
  });
  for (const extra of [{}, { message: "" }, { message: "   " }, { message: "界".repeat(107) }, { message: "Mira", thinking: "Unrequested thought" }, { message: "Mira", extra: true }]) {
    it(`rejects invalid ballot speech before acceptance: ${JSON.stringify(extra)}`, async () => {
      const agent = new InfluenceAgent("atlas-id", "Atlas", "strategic",
        makeToolOpenAIStub([], "cast_votes", { empower: "Mira", posture: null, tacticalNote: null, beliefUpdates: [], ...extra }),
        "gpt-5-nano", undefined, undefined, { structuredCallMaxAttempts: 1 });
      agent.onGameStart("game-1", makeContext().alivePlayers);
      await expect(agent.getVotes(makeContext())).rejects.toBeInstanceOf(ProviderAttemptError);
    });
  }
});


it("keeps annotated jury speech private while accepting clean dialogue and thinking", async () => {
  const requests: Array<Record<string, unknown>> = [];
  const records: ProviderAttemptRecord[] = [];
  const agent = new InfluenceAgent("atlas-id", "Atlas", "strategic",
    makeToolOpenAIStub(requests, "ask_jury_question", {
      target: "Mira", question: "<emphasis>Why</emphasis> should I trust you?",
      thinking: "<higher-pitch><higher-pitch>Check her promise.</higher-pitch></higher-pitch>",
    }), "gpt-5-nano", undefined, undefined,
    { structuredCallMaxAttempts: 1, providerExecutionHooks: { onTerminal: record => { records.push(record); } } });
  const ctx = makeContext(Phase.JURY_QUESTIONS);
  agent.onGameStart(ctx.gameId, ctx.alivePlayers);
  const answer = await agent.getJuryQuestion(ctx, ["mira-id", "vera-id"]);
  expect(answer).toMatchObject({ targetFinalistId: "mira-id", question: "Why should I trust you?", thinking: "Check her promise." });
  expect(records).toHaveLength(1);
  expect(JSON.stringify(records[0]!.acceptedValue)).not.toContain("<emphasis>");
  expect(records[0]!.audioDelivery?.fields.find(field => field.path[0] === "question")?.delivery.synthesisText)
    .toBe("<emphasis>Why</emphasis> should I trust you?");
  expect(records[0]!.audioDelivery?.fields.find(field => field.path[0] === "thinking")?.delivery.synthesisText)
    .toBe("<higher-pitch>Check her promise.</higher-pitch>");
  expect(JSON.stringify(records[0]!.rawResponse)).toContain("<emphasis>");
  const messages = requests[0]!.messages as Array<{ role: string; content: string }>;
  expect(messages.find(message => message.role === "system")?.content).toContain("Delivery tags are optional production notes");
});

it("asks for a Tribunal accusation spoken directly to its structured target", async () => {
  const requests: Array<Record<string, unknown>> = [];
  const ctx = makeContext(Phase.ACCUSATION);
  const agent = new InfluenceAgent("atlas-id", "Atlas", "strategic",
    makeToolOpenAIStub(requests, "make_accusation", {
      target: "Vera", accusation: "Vera, you made that deal and walked away from it.", thinking: "Focus on the deal.", posture: null, tacticalNote: null, beliefUpdates: [],
    }), "gpt-5-nano");
  agent.onGameStart(ctx.gameId, ctx.alivePlayers);
  expect(await agent.getAccusation(ctx)).toMatchObject({
    targetId: "vera-id", text: "Vera, you made that deal and walked away from it.",
  });
  const messages = requests[0]!.messages as Array<{ content: string }>;
  expect(messages.at(-1)!.content).toContain("use the name you chose in target near the start. Speak directly to that contestant using “you.”");
  expect(schemaFormat(requests[0]).schema).toMatchObject({
    required: ["thinking", "target", "accusation", "posture", "tacticalNote", "beliefUpdates"],
    additionalProperties: false,
    properties: { accusation: { description: expect.stringContaining("Name the contestant selected in target") } },
  });
});

it.each([true, false])("puts the complete Safety Bounce board and personal status in the pre-Mingle prompt (safe=%s)", async safe => {
  const requests: Array<Record<string, unknown>> = [];
  const agent = new InfluenceAgent("atlas-id", "Atlas", "strategic", makeToolOpenAIStub(requests, "safety_bounce_vote", {target:"Mira",message:"Mira, because her alliance controls the next round.",posture:null,tacticalNote:null,beliefUpdates:[]}), "gpt-5-nano");
  const ctx = {...makeContext(Phase.FORMAT_MINGLE), formatPressure: {
    empoweredId:"vera-id",empoweredName:"Vera",ruleSheetSummary:ruleSheetForFormat("safety_bounce"),offeredFormats:["safety_bounce"] as ["safety_bounce"],selectedFormat:"safety_bounce" as const,
    bounceBoard:{safe:safe ? ["atlas-id","vera-id"] : ["vera-id"],vulnerable:safe ? ["mira-id"] : ["atlas-id","mira-id"],unclassified:[],nextActorId:null},
  }};
  // Include two vulnerable seats so the guidance describes a ballot, not auto-exit.
  if (safe) {ctx.formatPressure.bounceBoard.safe = ["atlas-id"];ctx.formatPressure.bounceBoard.vulnerable = ["mira-id","vera-id"];}
  agent.onGameStart(ctx.gameId, ctx.alivePlayers);
  await agent.getSafetyBounceVote(ctx, ctx.formatPressure.bounceBoard.vulnerable);
  const prompt = JSON.stringify(requests[0]!.messages);
  expect(prompt).toContain("Safety Bounce board");
  expect(prompt).toContain("Safe:");
  expect(prompt).toContain("Vulnerable:");
  expect(prompt).toContain(safe ? "You are safe from elimination this round" : "You are vulnerable and can exit this round");
});

describe("KV-cache prefix and conversation_turn schema invariance", () => {
  it("keeps conversation_turn JSON schema byte-identical across turns and seats while sharing >6000 leading system chars", async () => {
    const baseCtx = makeContext(Phase.LOBBY);
    const ids = baseCtx.alivePlayers.map((p) => p.id);
    const state0 = beginConversation(ids, "handoff");

    const atlasRequests: Array<Record<string, unknown>> = [];
    const veraRequests: Array<Record<string, unknown>> = [];

    const validReply = {
      thinking: "Keep options open.",
      message: "Let's hear everyone out first.",
      noReply: false,
      recipientId: null,
      replyToContributionId: null,
      posture: null,
      tacticalNote: null,
      beliefUpdates: [],
    };

    const atlas = new InfluenceAgent(
      "atlas-id",
      "Atlas",
      "strategic",
      makeToolOpenAIStub(atlasRequests, "conversation_turn", validReply),
      "gpt-5-nano",
      "Atlas grew up on a coastal ferry.",
    );
    const vera = new InfluenceAgent(
      "vera-id",
      "Vera",
      "deceptive",
      makeToolOpenAIStub(veraRequests, "conversation_turn", validReply),
      "gpt-5-nano",
      "Vera is a retired auctioneer.",
    );
    atlas.onGameStart(baseCtx.gameId, baseCtx.alivePlayers);
    vera.onGameStart(baseCtx.gameId, baseCtx.alivePlayers);

    // Turn 1: Atlas with 0 spoken contributions
    const ctx1 = { ...baseCtx, conversation: conversationPrompt(state0, baseCtx.alivePlayers, []) };
    await atlas.getLobbyMessage(ctx1);

    // Turn 2: Vera with 2 spoken contributions and different legalRecipientIds
    const state2 = advanceConversation(
      advanceConversation(state0, "atlas-id", { message: "Opening thought.", recipientId: "mira-id" }),
      "mira-id",
      { message: "Second thought.", recipientId: "vera-id" },
    );
    const ctx2 = {
      ...baseCtx,
      selfId: "vera-id",
      selfName: "Vera",
      conversation: conversationPrompt(state2, baseCtx.alivePlayers, [
        { from: "Atlas", text: "Opening thought." },
        { from: "Mira", text: "Second thought." },
      ]),
    };
    await vera.getLobbyMessage(ctx2);

    // 1. Output JSON schema is 100% byte-identical across turns and across different seats!
    const atlasSchemaJson = JSON.stringify(schemaFormat(atlasRequests[0]));
    const veraSchemaJson = JSON.stringify(schemaFormat(veraRequests[0]));
    expect(atlasSchemaJson).toBe(veraSchemaJson);

    // 2. Shared game-wide system rules sit BEFORE seat-specific identity (>6,000 shared leading chars)
    const atlasSys = (atlasRequests[0]!.messages as Array<{ role: string; content: string }>)[0]!.content;
    const veraSys = (veraRequests[0]!.messages as Array<{ role: string; content: string }>)[0]!.content;
    let sharedPrefixLen = 0;
    const minLen = Math.min(atlasSys.length, veraSys.length);
    while (sharedPrefixLen < minLen && atlasSys[sharedPrefixLen] === veraSys[sharedPrefixLen]) {
      sharedPrefixLen += 1;
    }
    expect(sharedPrefixLen).toBeGreaterThan(6_000);
    expect(atlasSys.slice(sharedPrefixLen)).toStartWith("Atlas, a contestant");
    expect(veraSys.slice(sharedPrefixLen)).toStartWith("Vera, a contestant");
  });

  it("rejects out-of-range recipientId, replyToContributionId, gotoRoomId, and self gotoPlayerName via semantic retry", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const base = makeContext(Phase.FORMAT_MINGLE);
    const ids = base.alivePlayers.map((p) => p.id);
    const state = beginConversation(ids, "optional");
    const ctx: PhaseContext = {
      ...base,
      roomCount: 2,
      conversation: {
        ...conversationPrompt(state, base.alivePlayers, [
          { from: "Mira", text: "Are we solid?" },
        ]),
        movement: "optional",
        legalRecipientIds: ["mira-id"],
      },
    };
    const validMingle = {
      thinking: "Stay aligned.",
      message: "Yes, we're solid.",
      noReply: false,
      recipientId: "mira-id",
      replyToContributionId: 1,
      gotoRoomId: 2,
      gotoPlayerName: null,
      posture: null,
      tacticalNote: null,
      beliefUpdates: [],
    };

    for (const badPatch of [
      { recipientId: "atlas-id" }, // excluded / self
      { replyToContributionId: 99 }, // nonexistent contribution id
      { gotoRoomId: 7 }, // room > roomCount (2)
      { gotoRoomId: null, gotoPlayerName: "Atlas" }, // self name
    ]) {
      requests.length = 0;
      const agent = new InfluenceAgent(
        "atlas-id",
        "Atlas",
        "strategic",
        makeToolSequenceOpenAIStub(requests, [
          { toolName: "conversation_turn", args: { ...validMingle, ...badPatch } },
          { toolName: "conversation_turn", args: validMingle },
        ]),
        "gpt-5-nano",
      );
      agent.onGameStart(ctx.gameId, ctx.alivePlayers);
      const accepted = await agent.takeMingleTurn(ctx);
      expect(requests).toHaveLength(2);
      expect(accepted.recipientId).toBe("mira-id");
      expect(accepted.replyToContributionId).toBe(1);
    }
  });

  it("replaces 36-char player GUIDs with p1..pN short IDs in conversation prompts and resolves short IDs back to canonical UUIDs", async () => {
    const atlasUuid = "c4bcb29e-3394-41c6-be29-ce9d6aae585f";
    const miraUuid = "e0c89ba1-dad0-4b8f-829e-29f8effcd689";
    const veraUuid = "257a0ed1-7458-4cc8-8bbe-34ba5911e670";
    const uuidCast = [
      { id: atlasUuid, name: "Atlas", gender: "female" as const },
      { id: miraUuid, name: "Mira", gender: "male" as const },
      { id: veraUuid, name: "Vera", gender: "non-binary" as const },
    ];
    const state = {
      ...beginConversation([atlasUuid, miraUuid, veraUuid], "uuid-short-id-test"),
      nextActorId: atlasUuid,
    };
    const ctx: PhaseContext = {
      ...makeContext(Phase.FORMAT_MINGLE),
      gameId: "4960d14e-3bd0-4cb0-9160-dd3334833c16",
      selfId: atlasUuid,
      selfName: "Atlas",
      alivePlayers: uuidCast,
      roomCount: 2,
      conversation: conversationPrompt(
        state,
        uuidCast.map(({ id, name }) => ({ id, name })),
        [{ from: "Mira", text: "Who do we back?" }],
        "optional",
      ),
    };

    const requests: Array<Record<string, unknown>> = [];
    const baseDecision = {
      thinking: "Check in with Vera before committing.",
      message: "Vera, are you open to coordinating?",
      noReply: false,
      replyToContributionId: 1,
      gotoRoomId: null,
      gotoPlayerName: null,
      posture: null,
      tacticalNote: null,
      beliefUpdates: [],
    };

    const agent = new InfluenceAgent(
      atlasUuid,
      "Atlas",
      "strategic",
      makeToolSequenceOpenAIStub(requests, [
        // Attempt 1: self short ID "p1" is excluded -> triggers semantic retry with short IDs
        { toolName: "conversation_turn", args: { ...baseDecision, recipientId: "p1" } },
        // Attempt 2: legal short ID "p3" resolves cleanly to veraUuid
        { toolName: "conversation_turn", args: { ...baseDecision, recipientId: "p3" } },
      ]),
      "gpt-5-nano",
    );
    agent.onGameStart(ctx.gameId, uuidCast);

    const accepted = await agent.takeMingleTurn(ctx);
    expect(requests).toHaveLength(2);
    expect(accepted.recipientId).toBe(veraUuid);

    const promptJson = JSON.stringify(requests[0]?.messages);
    // Prompt presents p1..p3 and contains zero raw player UUIDs
    expect(promptJson).toContain("[p1] Atlas: gender female");
    expect(promptJson).toContain("[p2] Mira: gender male");
    expect(promptJson).toContain("[p3] Vera: gender non-binary");
    expect(promptJson).toContain('\\"id\\":\\"p1\\",\\"name\\":\\"Atlas\\"');
    expect(promptJson).toContain('Legal recipientId values: [\\"p2\\",\\"p3\\"]');
    expect(promptJson).not.toContain(atlasUuid);
    expect(promptJson).not.toContain(miraUuid);
    expect(promptJson).not.toContain(veraUuid);
  });

  it("separates earlier-beat Mingle room messages by beat, room, and occupants without duplicating current-beat dialogue", async () => {
    const cast = [
      { id: "nyx", name: "Nyx" },
      { id: "kael", name: "Kael" },
      { id: "vera", name: "Vera" },
      { id: "vex", name: "Vex" },
      { id: "rune", name: "Rune" },
    ];
    const gameState = new GameState(cast);
    gameState.startRound();
    const logger = new TranscriptLogger(gameState);
    const mingleInbox = new Map<string, Array<{ from: string; text: string }>>();
    const builder = new ContextBuilder(gameState, logger, mingleInbox, cast.length);

    // Beat 1: Room 1 [Nyx, Kael], Room 2 [Vera, Vex], Room 3 [Rune]
    logger.logRoomAllocation(
      "Room conversation 1",
      [
        { roomId: 1, round: 1, beat: 1, playerIds: ["nyx", "kael"] },
        { roomId: 2, round: 1, beat: 1, playerIds: ["vera", "vex"] },
        { roomId: 3, round: 1, beat: 1, playerIds: ["rune"] },
      ],
      [],
      undefined,
      Phase.FORMAT_MINGLE,
    );
    logger.logMingleMessage("kael", ["nyx"], "KAEL_BEAT1_ATLAS_SECRET", 1, undefined, undefined, Phase.FORMAT_MINGLE);
    mingleInbox.set("nyx", [{ from: "Kael", text: "KAEL_BEAT1_ATLAS_SECRET" }]);
    logger.logMingleMessage("vex", ["vera"], "VEX_BEAT1_MIRA_PLAN", 2, undefined, undefined, Phase.FORMAT_MINGLE);
    mingleInbox.set("vera", [{ from: "Vex", text: "VEX_BEAT1_MIRA_PLAN" }]);

    // Beat 2: Vera moves into Room 1 [Nyx, Kael, Vera]
    logger.logRoomAllocation(
      "Room conversation 2",
      [
        { roomId: 1, round: 1, beat: 2, playerIds: ["nyx", "kael", "vera"] },
        { roomId: 2, round: 1, beat: 2, playerIds: ["vex"] },
        { roomId: 3, round: 1, beat: 2, playerIds: ["rune"] },
      ],
      [],
      undefined,
      Phase.FORMAT_MINGLE,
    );
    logger.logMingleMessage("nyx", ["kael", "vera"], "NYX_BEAT2_ROOM1_OPENING", 1, undefined, undefined, Phase.FORMAT_MINGLE);
    mingleInbox.get("vera")!.push({ from: "Nyx", text: "NYX_BEAT2_ROOM1_OPENING" });

    const beat2Ctx = builder.buildPhaseContextForAgentCall({
      agentId: "vera",
      phase: Phase.FORMAT_MINGLE,
      promptClass: "strategic_decision",
      roomInfo: {
        roomCount: 3,
        roomCounts: [
          { roomId: 1, count: 3 },
          { roomId: 2, count: 1 },
          { roomId: 3, count: 1 },
        ],
        currentRoomId: 1,
        roomMates: ["Nyx", "Kael", "Vera"],
        mingleBeat: 2,
        mingleTotalBeats: 2,
      },
    });
    beat2Ctx.conversation = conversationPrompt(
      {
        ...beginConversation(["nyx", "kael", "vera"], "seed:b2:r1", undefined, "mingle"),
        nextActorId: "vera",
      },
      [
        { id: "nyx", name: "Nyx" },
        { id: "kael", name: "Kael" },
        { id: "vera", name: "Vera" },
      ],
      [{ from: "Nyx", text: "NYX_BEAT2_ROOM1_OPENING" }],
      "none",
    );

    const mingleRequests: Array<Record<string, unknown>> = [];
    const veraAgent = new InfluenceAgent(
      "vera",
      "Vera",
      "strategic",
      makeToolOpenAIStub(mingleRequests, "conversation_turn", {
        thinking: "Keep Vex's Room 2 Mira idea distinct from Room 1.",
        message: "Nyx, Kael, where are you leaning?",
        noReply: false,
        recipientId: null,
        replyToContributionId: 1,
        posture: null,
        tacticalNote: null,
        beliefUpdates: [],
      }),
      "gpt-5-nano",
    );
    veraAgent.onGameStart(beat2Ctx.gameId, cast);
    await veraAgent.takeMingleTurn(beat2Ctx);

    const minglePrompt = JSON.stringify(mingleRequests[0]?.messages);
    expect(minglePrompt).toContain("## Earlier Mingle Rooms You Occupied This Phase");
    expect(minglePrompt).toContain("[Beat 1, Room 2 — occupants: Vera, Vex] From Vex: \\\"VEX_BEAT1_MIRA_PLAN\\\"");
    expect(minglePrompt).toContain("Contestants in your current room did NOT hear conversations from other rooms");
    expect(minglePrompt).not.toContain("These are private to your current room occupants only.");
    expect(minglePrompt).not.toContain("KAEL_BEAT1_ATLAS_SECRET");
    // Current-beat message appears in Current conversation, never inside Earlier Mingle Rooms
    const earlierRoomsSection =
      minglePrompt.split("## Earlier Mingle Rooms You Occupied This Phase")[1]?.split("## ")[0] ?? "";
    expect(earlierRoomsSection).toContain("VEX_BEAT1_MIRA_PLAN");
    expect(earlierRoomsSection).not.toContain("NYX_BEAT2_ROOM1_OPENING");
    expect(minglePrompt).toContain("NYX_BEAT2_ROOM1_OPENING");

    // Post-Mingle phase (VOTE) renders both Beat 1 Room 2 and Beat 2 Room 1 with full provenance
    const voteCtx = builder.buildPhaseContextForAgentCall({
      agentId: "vera",
      phase: Phase.VOTE,
      promptClass: "strategic_decision",
    });
    const voteRequests: Array<Record<string, unknown>> = [];
    const veraVoteAgent = new InfluenceAgent(
      "vera",
      "Vera",
      "strategic",
      makeToolOpenAIStub(voteRequests, "cast_votes", {
        message: "Nyx.",
        empower: "Nyx",
        posture: null,
        tacticalNote: null,
        beliefUpdates: [],
      }),
      "gpt-5-nano",
    );
    veraVoteAgent.onGameStart(voteCtx.gameId, cast);
    await veraVoteAgent.getVotes(voteCtx);

    const votePrompt = JSON.stringify(voteRequests[0]?.messages);
    expect(votePrompt).toContain("## Private Room Messages You Personally Heard (Mingle)");
    expect(votePrompt).toContain("[Beat 1, Room 2 — occupants: Vera, Vex] From Vex: \\\"VEX_BEAT1_MIRA_PLAN\\\"");
    expect(votePrompt).toContain("[Beat 2, Room 1 — occupants: Nyx, Kael, Vera] From Nyx: \\\"NYX_BEAT2_ROOM1_OPENING\\\"");
    expect(votePrompt).not.toContain("KAEL_BEAT1_ATLAS_SECRET");
  });
});
