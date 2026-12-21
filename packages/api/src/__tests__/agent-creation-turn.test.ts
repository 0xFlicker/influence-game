import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Response as OpenAIResponse } from "openai/resources/responses/responses";
import {
  AGENT_CREATOR_SYSTEM_INSTRUCTIONS,
  clearAgentCreationContinuityCache,
  decodeAgentCreationTurn,
  runAgentCreationTurn,
} from "../services/agent-creation-turn.js";
import { textProviderAttempts } from "../services/text-provider-attempts.js";
import * as budgetLlm from "../lib/openai-budget-generation-llm.js";

const baseProfile = {
  name: "Mira Vale",
  gender: "female" as const,
  personaKey: "diplomat",
  backstory: "Mira spent ten years negotiating trade truces between rival port cities.",
  personality: "Mira is warm, observant, and quietly skeptical of loud promises.",
  strategyStyle: "Mira builds early trust, risking hesitation when alliances fracture.",
  werewolfStrategyStyle: "Mira cross-checks daytime voting patterns as village and plays steady as wolf.",
  performanceInstructions: "Keep posture composed with unhurried gestures.",
  visualDesign: "",
  introQuips: ["Trust is earned.", "I remember every promise.", "Let us talk."],
};

function makeResponse(
  output: OpenAIResponse["output"],
  overrides: Partial<OpenAIResponse> = {},
): OpenAIResponse {
  return {
    id: `resp_${Math.random().toString(36).slice(2, 10)}`,
    object: "response",
    created_at: 0,
    status: "completed",
    error: null,
    incomplete_details: null,
    instructions: null,
    max_output_tokens: 5500,
    model: "gpt-6-luna",
    output,
    output_text: "",
    parallel_tool_calls: true,
    temperature: null,
    tool_choice: "auto",
    tools: [],
    top_p: null,
    usage: {
      input_tokens: 1200,
      input_tokens_details: { cached_tokens: 900 },
      output_tokens: 240,
      output_tokens_details: { reasoning_tokens: 60 },
      total_tokens: 1440,
    },
    ...overrides,
  } as unknown as OpenAIResponse;
}

function makeMessageItem(jsonPayload: unknown) {
  return {
    type: "message",
    id: "msg_1",
    role: "assistant",
    status: "completed",
    content: [
      {
        type: "output_text",
        text: JSON.stringify(jsonPayload),
        annotations: [],
      },
    ],
  } as unknown as OpenAIResponse["output"][number];
}

function makeReasoningItem(encryptedContent: string) {
  return {
    type: "reasoning",
    id: "rs_1",
    summary: [],
    encrypted_content: encryptedContent,
  } as unknown as OpenAIResponse["output"][number];
}

describe("decodeAgentCreationTurn strict structured validation", () => {
  const naming = { shortlist: ["Mira Vale", "Koji Sato"], userText: ["Make her sharper"] };

  test("rejects malformed, empty, or illegal action payloads", () => {
    expect(() =>
      decodeAgentCreationTurn("{}", {
        allowedActions: ["update_character", "clarify"],
        naming,
        hasCharacter: false,
      }),
    ).toThrow("Invalid agent creation turn fields");

    expect(() =>
      decodeAgentCreationTurn(
        JSON.stringify({
          action: "bring_to_life",
          reply: "Stepping onto the stage.",
          updatedFields: ["visualDesign"],
          profile: { ...baseProfile, name: { source: "shortlist", value: "Mira Vale" }, visualDesign: "Blue coat." },
        }),
        {
          allowedActions: ["update_character", "clarify"],
          naming,
          hasCharacter: false,
        },
      ),
    ).toThrow("Invalid agent creation turn fields");

    expect(() =>
      decodeAgentCreationTurn(
        JSON.stringify({
          action: "clarify",
          reply: "Here is how empowerment works.",
          updatedFields: ["personality"],
          profile: null,
        }),
        {
          allowedActions: ["update_character", "clarify"],
          naming,
          hasCharacter: false,
        },
      ),
    ).toThrow("must not return profile mutations");

    expect(() =>
      decodeAgentCreationTurn(
        JSON.stringify({
          action: "bring_to_life",
          reply: "Ready!",
          updatedFields: ["visualDesign"],
          profile: { ...baseProfile, name: { source: "fixed", value: "Mira Vale" }, visualDesign: "   " },
        }),
        {
          allowedActions: ["update_character", "bring_to_life", "clarify"],
          naming: { shortlist: ["Mira Vale"], userText: [], currentName: "Mira Vale" },
          editFields: [
            "name",
            "backstory",
            "personality",
            "strategyStyle",
            "werewolfStrategyStyle",
            "personaKey",
            "gender",
            "performanceInstructions",
          ],
          draft: baseProfile,
          hasCharacter: true,
        },
      ),
    ).toThrow("requires a non-empty visualDesign");

    expect(() =>
      decodeAgentCreationTurn(
        JSON.stringify({
          action: "update_character",
          reply: "Tweaked Mira.",
          updatedFields: [],
          profile: { ...baseProfile, name: { source: "fixed", value: "Mira Vale" }, visualDesign: "Blue coat." },
        }),
        {
          allowedActions: ["update_character", "bring_to_life", "clarify"],
          naming: { shortlist: ["Mira Vale"], userText: [], currentName: "Mira Vale" },
          draft: baseProfile,
          hasCharacter: true,
        },
      ),
    ).toThrow("requires at least one updatedField");
  });

  test("focused strategy edit preserves empty fields outside the selected strategy", () => {
    const partialDraft = {
      name: "Mira Vale",
      gender: "female",
      personaKey: "diplomat",
      personality: "Warm and observant.",
      backstory: "",
      strategyStyle: "Build trust early.",
      werewolfStrategyStyle: "",
      performanceInstructions: "",
      visualDesign: "",
    };
    const decoded = decodeAgentCreationTurn(
      JSON.stringify({
        action: "update_character",
        reply: "Added a sharp Werewolf strategy without touching other fields.",
        updatedFields: ["werewolfStrategyStyle"],
        profile: {
          ...baseProfile,
          name: { source: "fixed", value: "Mira Vale" },
          backstory: "UNREQUESTED BACKSTORY",
          performanceInstructions: "UNREQUESTED PERFORMANCE",
          visualDesign: "UNREQUESTED VISUAL",
          werewolfStrategyStyle: "Test claims calmly as village and echo steady voices as wolf.",
        },
      }),
      {
        allowedActions: ["update_character", "bring_to_life", "clarify"],
        naming: { shortlist: ["Mira Vale"], userText: [], currentName: "Mira Vale" },
        editFields: ["werewolfStrategyStyle"],
        draft: partialDraft,
        hasCharacter: true,
        sections: ["werewolfStrategyStyle"],
      },
    );

    expect(decoded.profile?.werewolfStrategyStyle).toBe(
      "Test claims calmly as village and echo steady voices as wolf.",
    );
    expect(decoded.profile?.backstory).toBe("");
    expect(decoded.profile?.performanceInstructions).toBe("");
    expect(decoded.profile?.visualDesign).toBe("");
    expect(decoded.profile?.strategyStyle).toBe("Build trust early.");
  });

  test("bring_to_life preserves populated soul fields verbatim even if model mutates them", () => {
    const decoded = decodeAgentCreationTurn(
      JSON.stringify({
        action: "bring_to_life",
        reply: "Mira steps into the velvet spotlight.",
        updatedFields: ["visualDesign"],
        profile: {
          ...baseProfile,
          name: { source: "fixed", value: "Mira Vale" },
          personality: "MUTATED PERSONALITY THAT SHOULD NOT OVERWRITE",
          strategyStyle: "MUTATED STRATEGY",
          visualDesign: "A tailored midnight-blue coat over silver filigree lapels and sharp amber eyes.",
        },
      }),
      {
        allowedActions: ["update_character", "bring_to_life", "clarify"],
        naming: { shortlist: ["Koji Sato"], userText: ["midnight blue coat"], currentName: "Mira Vale" },
        draft: baseProfile,
        hasCharacter: true,
      },
    );

    expect(decoded.action).toBe("bring_to_life");
    expect(decoded.profile?.personality).toBe(baseProfile.personality);
    expect(decoded.profile?.strategyStyle).toBe(baseProfile.strategyStyle);
    expect(decoded.profile?.visualDesign).toBe(
      "A tailored midnight-blue coat over silver filigree lapels and sharp amber eyes.",
    );
  });

  test("mixed personality + visual update stays in chat and preserves unselected fields", () => {
    const decoded = decodeAgentCreationTurn(
      JSON.stringify({
        action: "update_character",
        reply: "Made Mira more ruthless and noted the cracked brass monocle for her portrait.",
        updatedFields: ["personality", "visualDesign"],
        profile: {
          ...baseProfile,
          name: { source: "fixed", value: "Mira Vale" },
          personality: "Mira smiles warmly while quietly engineering ruthless betrayals.",
          backstory: "UNREQUESTED BACKSTORY REWRITE",
          visualDesign: "Wears a cracked brass monocle.",
        },
      }),
      {
        allowedActions: ["update_character", "bring_to_life", "clarify"],
        naming: { shortlist: ["Koji Sato"], userText: ["more ruthless with a cracked brass monocle"], currentName: "Mira Vale" },
        draft: baseProfile,
        hasCharacter: true,
      },
    );

    expect(decoded.action).toBe("update_character");
    expect(decoded.profile?.personality).toBe("Mira smiles warmly while quietly engineering ruthless betrayals.");
    expect(decoded.profile?.visualDesign).toBe("Wears a cracked brass monocle.");
    expect(decoded.profile?.backstory).toBe(baseProfile.backstory);
  });

  test("authenticated revise_image applies requested mixed soul + visual edits while preserving untouched fields", () => {
    const decoded = decodeAgentCreationTurn(
      JSON.stringify({
        action: "revise_image",
        reply: "Sharpened Mira's strategy and updating her hair to pastel lavender-blue.",
        updatedFields: ["strategyStyle", "visualDesign"],
        profile: {
          ...baseProfile,
          name: { source: "fixed", value: "Mira Vale" },
          strategyStyle: "Control the swing vote quietly and flip alliances late.",
          personality: "UNREQUESTED PERSONALITY REWRITE",
          backstory: "UNREQUESTED BACKSTORY REWRITE",
          visualDesign: "Pastel lavender-blue bob with playful hairclips.",
        },
      }),
      {
        allowedActions: ["update_character", "bring_to_life", "revise_image", "clarify"],
        naming: { shortlist: ["Koji Sato"], userText: ["more strategic and pastel lavender-blue hair"], currentName: "Mira Vale" },
        draft: baseProfile,
        hasCharacter: true,
        authenticated: true,
      },
    );

    expect(decoded.action).toBe("revise_image");
    expect(decoded.updatedFields).toEqual(["strategyStyle", "visualDesign"]);
    expect(decoded.profile?.strategyStyle).toBe("Control the swing vote quietly and flip alliances late.");
    expect(decoded.profile?.visualDesign).toBe("Pastel lavender-blue bob with playful hairclips.");
    expect(decoded.profile?.personality).toBe(baseProfile.personality);
    expect(decoded.profile?.backstory).toBe(baseProfile.backstory);
  });

  test("anonymous bring_to_life keeps soul fields verbatim even if model lists them in updatedFields", () => {
    const decoded = decodeAgentCreationTurn(
      JSON.stringify({
        action: "bring_to_life",
        reply: "Mira steps onto the stage.",
        updatedFields: ["strategyStyle", "visualDesign"],
        profile: {
          ...baseProfile,
          name: { source: "fixed", value: "Mira Vale" },
          strategyStyle: "SHOULD NOT APPLY ANONYMOUSLY",
          visualDesign: "Tailored cobalt jacket.",
        },
      }),
      {
        allowedActions: ["update_character", "bring_to_life", "clarify"],
        naming: { shortlist: ["Koji Sato"], userText: ["cobalt jacket"], currentName: "Mira Vale" },
        draft: baseProfile,
        hasCharacter: true,
        authenticated: false,
      },
    );

    expect(decoded.action).toBe("bring_to_life");
    expect(decoded.updatedFields).toEqual(["visualDesign"]);
    expect(decoded.profile?.strategyStyle).toBe(baseProfile.strategyStyle);
    expect(decoded.profile?.visualDesign).toBe("Tailored cobalt jacket.");
  });

  test("system instructions route broad wardrobe/theme overhauls to bring_to_life and forbid timid conflicting descriptions", () => {
    expect(AGENT_CREATOR_SYSTEM_INSTRUCTIONS).toContain("broad wardrobe, theme, silhouette, or style overhaul");
    expect(AGENT_CREATOR_SYSTEM_INSTRUCTIONS).toContain("boldly replace old garments, silhouette, colors, and props");
    expect(AGENT_CREATOR_SYSTEM_INSTRUCTIONS).toContain("never water a look change down into a tiny accent");
  });
});

describe("runAgentCreationTurn Responses API, prompt caching, tools, and continuity", () => {
  let capturedRequests: Array<Record<string, unknown>> = [];
  let queuedResponses: OpenAIResponse[] = [];

  beforeEach(() => {
    clearAgentCreationContinuityCache();
    capturedRequests = [];
    queuedResponses = [];
    // Stub resolveAgentCreationLlm on the module via spy-safe env override? No — let's use bun spyOn cleanly.
  });

  afterEach(() => {
    clearAgentCreationContinuityCache();
  });

  test("uses Responses API with static prompt_cache_key, executes get_name_shortlist tool with reasoning passback, and preserves cross-turn continuity per owner", async () => {
    const { spyOn } = await import("bun:test");
    const spy = spyOn(budgetLlm, "resolveAgentCreationLlm").mockImplementation(() => ({
      client: {
        responses: {
          create: async (body: Record<string, unknown>) => {
            capturedRequests.push(body);
            const next = queuedResponses.shift();
            if (!next) throw new Error("No queued mock response");
            return next;
          },
        },
      } as unknown as NonNullable<ReturnType<typeof budgetLlm.resolveAgentCreationLlm>>["client"],
      modelId: "gpt-6-luna",
      providerProfileId: "openai",
      openAIServiceTier: "auto",
      apiKeySource: "OPENAI_API_KEY",
      providerLabel: "OpenAI",
      flexProcessingEnabled: false,
    }));

    try {
      // Round 1: model calls get_name_shortlist({ countries: ["JP"] }) with encrypted reasoning item
      queuedResponses.push(
        makeResponse([
          makeReasoningItem("enc_reasoning_round_1"),
          {
            type: "function_call",
            id: "fc_1",
            call_id: "call_names_1",
            name: "get_name_shortlist",
            arguments: JSON.stringify({ countries: ["JP"] }),
          } as unknown as OpenAIResponse["output"][number],
        ]),
      );

      // Round 2: we dynamically pick the first name from the tool output!
      // Intercept via a small wrapper on responses.create:
      const usageLog: Array<{ promptTokens?: number; completionTokens?: number }> = [];
      const { attempt } = textProviderAttempts(2, async (u) => {
        usageLog.push({ promptTokens: u.promptTokens, completionTokens: u.completionTokens });
      });

      let chosenFromTool = "";
      spy.mockImplementation(() => ({
        client: {
          responses: {
            create: async (body: Record<string, unknown>) => {
              capturedRequests.push(body);
              if (capturedRequests.length === 1) {
                return queuedResponses.shift()!;
              }
              if (capturedRequests.length === 2) {
                const inputItems = body.input as Array<Record<string, unknown>>;
                const toolOut = inputItems.find((item) => item.type === "function_call_output");
                const parsedToolOut = JSON.parse(String(toolOut?.output)) as { shortlist: string[] };
                chosenFromTool = parsedToolOut.shortlist[0]!;
                return makeResponse([
                  makeReasoningItem("enc_reasoning_round_2"),
                  makeMessageItem({
                    action: "update_character",
                    reply: `Meet ${chosenFromTool} — sharp under pressure. Press ↑ to bring them to life or tweak anything.`,
                    updatedFields: ["name", "personality", "backstory", "strategyStyle", "werewolfStrategyStyle", "personaKey", "gender", "performanceInstructions"],
                    profile: {
                      ...baseProfile,
                      name: { source: "shortlist", value: chosenFromTool },
                    },
                  }),
                ]);
              }
              // Turn 2: pure visual description triggers bring_to_life!
              return makeResponse([
                makeReasoningItem("enc_reasoning_turn_2"),
                makeMessageItem({
                  action: "bring_to_life",
                  reply: `${chosenFromTool} steps onto the stage in crimson lacquer armor.`,
                  updatedFields: ["visualDesign"],
                  profile: {
                    ...baseProfile,
                    name: { source: "fixed", value: chosenFromTool },
                    visualDesign: "Sleek crimson lacquer coat with silver trim, calm posture, and amber spectacles.",
                  },
                }),
              ]);
            },
          },
        } as unknown as NonNullable<ReturnType<typeof budgetLlm.resolveAgentCreationLlm>>["client"],
        modelId: "gpt-6-luna",
        providerProfileId: "openai",
        openAIServiceTier: "auto",
        apiKeySource: "OPENAI_API_KEY",
        providerLabel: "OpenAI",
        flexProcessingEnabled: false,
      }));

      const turn1 = await runAgentCreationTurn(
        {
          message: "Create a calm Japanese strategist",
          creationTraitIds: [],
          ownerKey: "user:alice",
        },
        new AbortController().signal,
        attempt,
        new Set(),
      );

      expect(turn1.action).toBe("update_character");
      expect(turn1.profile?.name).toBe(chosenFromTool);
      expect(turn1.continuationToken).toBeTruthy();
      expect(capturedRequests).toHaveLength(2);
      expect(capturedRequests[0]?.instructions).toBe(AGENT_CREATOR_SYSTEM_INSTRUCTIONS);
      expect(capturedRequests[0]?.prompt_cache_key).toBe("house:agent-creator:v1");
      expect(capturedRequests[0]?.store).toBe(false);
      expect(capturedRequests[0]?.include).toEqual(["reasoning.encrypted_content"]);
      expect(capturedRequests[0]?.reasoning).toEqual({ effort: "low" });
      // Tool continuation carried encrypted reasoning + function_call + function_call_output
      const round2Input = capturedRequests[1]?.input as Array<Record<string, unknown>>;
      expect(round2Input.some((item) => item.type === "reasoning" && item.encrypted_content === "enc_reasoning_round_1")).toBe(true);
      expect(round2Input.some((item) => item.type === "function_call" && item.call_id === "call_names_1")).toBe(true);
      expect(round2Input.some((item) => item.type === "function_call_output" && item.call_id === "call_names_1")).toBe(true);
      expect(capturedRequests[1]?.tool_choice).toBe("none");
      // Usage accounted across both Responses API calls
      expect(usageLog.at(-1)?.promptTokens).toBe(2400);
      expect(usageLog.at(-1)?.completionTokens).toBe(480);

      // Turn 2 with same ownerKey + continuationToken passes prior encrypted reasoning + message items!
      const { attempt: attempt2 } = textProviderAttempts(2, async () => {});
      const turn2 = await runAgentCreationTurn(
        {
          message: "Give them a crimson lacquer coat and amber spectacles",
          creationTraitIds: [],
          draft: { ...turn1.profile! },
          continuationToken: turn1.continuationToken,
          ownerKey: "user:alice",
        },
        new AbortController().signal,
        attempt2,
        new Set(),
      );

      expect(turn2.action).toBe("bring_to_life");
      expect(turn2.profile?.visualDesign).toContain("crimson lacquer coat");
      const turn2Input = capturedRequests[2]?.input as Array<Record<string, unknown>>;
      expect(turn2Input.some((item) => item.type === "reasoning" && item.encrypted_content === "enc_reasoning_round_2")).toBe(true);
      expect(turn2Input.some((item) => item.type === "message")).toBe(true);
      expect(capturedRequests[2]?.instructions).toBe(AGENT_CREATOR_SYSTEM_INSTRUCTIONS);
    } finally {
      spy.mockRestore();
    }
  });

  test("trims continuity at complete turn boundaries without orphaned tool outputs and evicts cache on provider error", async () => {
    const { spyOn } = await import("bun:test");
    const seenInputs: Array<Array<Record<string, unknown>>> = [];
    let callCount = 0;
    let shouldFailNext = false;

    const spy = spyOn(budgetLlm, "resolveAgentCreationLlm").mockImplementation(() => ({
      client: {
        responses: {
          create: async (body: Record<string, unknown>) => {
            callCount += 1;
            const items = body.input as Array<Record<string, unknown>>;
            seenInputs.push(items);
            if (shouldFailNext) {
              shouldFailNext = false;
              throw new Error("Simulated upstream 400");
            }
            if (callCount === 1) {
              return makeResponse([
                makeReasoningItem("enc_t1_r1"),
                {
                  type: "function_call",
                  id: "fc_t1",
                  call_id: "call_t1",
                  name: "get_name_shortlist",
                  arguments: JSON.stringify({ countries: [] }),
                } as unknown as OpenAIResponse["output"][number],
              ]);
            }
            if (callCount === 2) {
              const toolOut = items.find((item) => item.type === "function_call_output");
              const drawn = (JSON.parse(String(toolOut?.output)) as { shortlist: string[] }).shortlist[0]!;
              return makeResponse([
                makeReasoningItem("enc_t1_r2"),
                makeMessageItem({
                  action: "update_character",
                  reply: `Created ${drawn}.`,
                  updatedFields: ["name", "personality", "backstory", "strategyStyle", "werewolfStrategyStyle", "personaKey", "gender", "performanceInstructions"],
                  profile: { ...baseProfile, name: { source: "shortlist", value: drawn } },
                }),
              ]);
            }
            return makeResponse([
              makeReasoningItem(`enc_turn_${callCount}`),
              makeMessageItem({
                action: "clarify",
                reply: `Clarified turn ${callCount}.`,
                updatedFields: [],
                profile: null,
              }),
            ]);
          },
        },
      } as unknown as NonNullable<ReturnType<typeof budgetLlm.resolveAgentCreationLlm>>["client"],
      modelId: "gpt-6-luna",
      providerProfileId: "openai",
      openAIServiceTier: "auto",
      apiKeySource: "OPENAI_API_KEY",
      providerLabel: "OpenAI",
      flexProcessingEnabled: false,
    }));

    try {
      const { attempt: a1 } = textProviderAttempts(2, async () => {});
      const first = await runAgentCreationTurn(
        { message: "Build a diplomat", creationTraitIds: [], ownerKey: "user:bob" },
        new AbortController().signal,
        a1,
        new Set(),
      );
      let token = first.continuationToken;
      for (let i = 0; i < 9; i++) {
        const { attempt } = textProviderAttempts(2, async () => {});
        const next = await runAgentCreationTurn(
          {
            message: `Question ${i + 1}`,
            creationTraitIds: [],
            draft: first.profile!,
            continuationToken: token,
            ownerKey: "user:bob",
          },
          new AbortController().signal,
          attempt,
          new Set(),
        );
        token = next.continuationToken;
      }

      for (const reqItems of seenInputs) {
        const callIds = new Set(
          reqItems.filter((item) => item.type === "function_call").map((item) => item.call_id),
        );
        for (const item of reqItems) {
          if (item.type === "function_call_output") {
            expect(callIds.has(item.call_id)).toBe(true);
          }
        }
      }
      const latestInput = seenInputs.at(-1)!;
      expect(latestInput.some((item) => item.type === "function_call_output")).toBe(false);

      shouldFailNext = true;
      const { attempt: failAttempt } = textProviderAttempts(2, async () => {});
      await expect(
        runAgentCreationTurn(
          {
            message: "Trigger failure",
            creationTraitIds: [],
            draft: first.profile!,
            continuationToken: token,
            ownerKey: "user:bob",
          },
          new AbortController().signal,
          failAttempt,
          new Set(),
        ),
      ).rejects.toThrow("Simulated upstream 400");

      const { attempt: retryAttempt } = textProviderAttempts(2, async () => {});
      await runAgentCreationTurn(
        {
          message: "Retry after failure",
          creationTraitIds: [],
          draft: first.profile!,
          history: ["user: Earlier question"],
          continuationToken: token,
          ownerKey: "user:bob",
        },
        new AbortController().signal,
        retryAttempt,
        new Set(),
      );
      const retryInput = seenInputs.at(-1)!;
      expect(retryInput).toHaveLength(1);
      expect(JSON.stringify(retryInput[0])).toContain("Earlier question");
    } finally {
      spy.mockRestore();
    }
  });
});
