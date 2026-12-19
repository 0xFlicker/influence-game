import type {
  Response as OpenAIResponse,
  ResponseCreateParamsNonStreaming,
} from "openai/resources/responses/responses";
import type {
  AgentCreationAction,
  CharacterField,
} from "@influence/engine/agent-creation-assistant";
import { normalizeProviderSafetyId } from "@influence/engine/provider-safety-id";
import { decodeGenerationOutput } from "./generation-output-error.js";
import { describeAgentCreationTraits, type AgentCreationTraitId } from "@influence/engine/agent-creation-traits";
import { resolveAgentCreationLlm } from "../lib/openai-budget-generation-llm.js";
import { decodeCharacterProfile, type GeneratedCharacterProfile } from "./character-profile-contract.js";
import type { CharacterNaming } from "./generated-agent-names.js";
import { GenerationAdmissionError } from "./generation-admission-error.js";
import { USER_SELECTABLE_AGENT_ARCHETYPE_KEYS } from "./agent-archetypes.js";
import { runAgentCreationTurn } from "./agent-creation-turn.js";
import type { TextProviderAttempt } from "./text-provider-attempts.js";

export interface AnonymousCreationInput {
  message: string;
  creationTraitIds: AgentCreationTraitId[];
  history?: string[];
  draft?: Partial<Record<CharacterField, string>>;
  sections?: CharacterField[];
  stage?: "soul" | "full";
  continuationToken?: string;
  ownerKey?: string;
}

export interface AnonymousCreationTurn {
  action?: AgentCreationAction;
  reply: string;
  profile: GeneratedCharacterProfile | null;
  updatedFields?: CharacterField[];
  continuationToken?: string;
}

export interface AnonymousVisualDesignInput {
  name: string;
  gender: string;
  personaKey: string;
  personality: string;
  backstory: string;
  performanceInstructions?: string;
  existingVisualDesign?: string;
  creationTraitIds: AgentCreationTraitId[];
  visualNote?: string;
}

export interface AnonymousVisualDesignResult {
  visualDesign: string;
}

export function decodeAnonymousCreationTurn(
  content: string,
  naming: CharacterNaming,
  editFields?: readonly CharacterField[],
): AnonymousCreationTurn {
  const value: unknown = JSON.parse(content);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid House preview");
  const fields = value as Record<string, unknown>;
  if (
    Object.keys(fields).length !== 2
    || typeof fields.reply !== "string"
    || !fields.reply.trim()
    || fields.reply.length > 650
    || !("profile" in fields)
  ) {
    throw new Error("Invalid House preview fields");
  }
  return {
    reply: fields.reply,
    profile:
      fields.profile === null
        ? null
        : decodeCharacterProfile(
            JSON.stringify(fields.profile),
            naming,
            USER_SELECTABLE_AGENT_ARCHETYPE_KEYS,
            editFields,
          ),
  };
}

const VISUAL_DESIGN_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    visualDesign: { type: "string", minLength: 1, maxLength: 8_000 },
  },
  required: ["visualDesign"],
} as const;

const VISUAL_DESIGN_INSTRUCTIONS = `You are the art director for The House. Write a single coherent, vivid full-body visualDesign description for a contestant based on their personality, archetype, chosen visual ingredients, and optional visual note.

Requirements:
- Return strict JSON only: { "visualDesign": "..." }.
- Honor any selected non-human, creature, android, or anthropomorphic form faithfully — never flatten a non-human form into a human in a costume.
- Describe silhouette, build/form, face or defining features, wardrobe/textures, color palette, posture, and 1-2 unmistakable signature details suitable for generating a clean full-body character portrait standing against a neutral backdrop.
- Keep it reproducible, concise (4-7 sentences, under 1800 characters), and grounded in the character's personality.
- Never claim an image has been generated or mention camera framing/UI chrome.`;

export function decodeAnonymousVisualDesign(content: string): AnonymousVisualDesignResult {
  const value: unknown = JSON.parse(content);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid visual design payload");
  }
  const fields = value as Record<string, unknown>;
  if (
    Object.keys(fields).length !== 1
    || typeof fields.visualDesign !== "string"
    || !fields.visualDesign.trim()
    || fields.visualDesign.length > 8_000
  ) {
    throw new Error("Invalid visual design field");
  }
  return { visualDesign: fields.visualDesign.trim() };
}

function extractVisualDesignText(response: OpenAIResponse): string {
  if (response.status !== "completed") {
    throw new Error("Incomplete visual design generation");
  }
  for (const item of response.output ?? []) {
    if (item.type !== "message") continue;
    for (const part of item.content) {
      if (part.type === "refusal") throw new Error("Visual design generation refused");
      if (part.type === "output_text" && part.text) return part.text;
    }
  }
  if (typeof response.output_text === "string" && response.output_text.trim()) {
    return response.output_text.trim();
  }
  throw new Error("Incomplete visual design generation");
}

/** Answer a question, create/refine a character draft, or synthesize look & trigger reveal in one unified Responses API turn. */
export async function generateAnonymousCreationTurn(
  input: AnonymousCreationInput,
  signal: AbortSignal,
  attempt: TextProviderAttempt,
  occupiedNames: ReadonlySet<string>,
  safetyIdentifier?: string,
): Promise<AnonymousCreationTurn> {
  return runAgentCreationTurn(
    {
      message: input.message,
      creationTraitIds: input.creationTraitIds,
      ...(input.history?.length ? { history: input.history } : {}),
      ...(input.draft ? { draft: input.draft } : {}),
      ...(input.sections?.length ? { sections: input.sections } : {}),
      ...(input.continuationToken ? { continuationToken: input.continuationToken } : {}),
      ...(input.ownerKey ? { ownerKey: input.ownerKey } : {}),
      hasImage: false,
      editing: false,
      authenticated: false,
    },
    signal,
    attempt,
    occupiedNames,
    safetyIdentifier,
  );
}

/** Synthesize a full-body visualDesign brief from an accepted character soul + visual tags (used by empty-↑ direct reveal). */
export async function generateAnonymousVisualDesign(
  input: AnonymousVisualDesignInput,
  signal: AbortSignal,
  attempt: TextProviderAttempt,
  safetyIdentifier?: string,
): Promise<AnonymousVisualDesignResult> {
  const config = resolveAgentCreationLlm();
  if (!config) {
    throw new GenerationAdmissionError("generation_unavailable", "The House preview is unavailable. Try again later.", 503);
  }
  const safetyId = normalizeProviderSafetyId(safetyIdentifier);
  const request = {
    model: config.modelId,
    instructions: VISUAL_DESIGN_INSTRUCTIONS,
    input: JSON.stringify({
      character: {
        name: input.name,
        gender: input.gender,
        personaKey: input.personaKey,
        personality: input.personality,
        backstory: input.backstory,
        ...(input.performanceInstructions?.trim()
          ? { performanceInstructions: input.performanceInstructions.trim() }
          : {}),
        ...(input.existingVisualDesign?.trim()
          ? { priorVisualHints: input.existingVisualDesign.trim() }
          : {}),
      },
      visualIngredients: describeAgentCreationTraits(input.creationTraitIds),
      ...(input.visualNote?.trim() ? { visualNote: input.visualNote.trim() } : {}),
    }),
    max_output_tokens: 1800,
    store: false,
    service_tier: "default",
    prompt_cache_key: "house:agent-visual-design:v1",
    reasoning: { effort: "low" },
    ...(safetyId && { safety_identifier: safetyId }),
    text: {
      format: {
        type: "json_schema",
        name: "house_visual_design",
        strict: true,
        schema: VISUAL_DESIGN_SCHEMA,
      },
    },
  } as unknown as ResponseCreateParamsNonStreaming;
  const response = await attempt(() => config.client.responses.create(request, { signal, maxRetries: 0 }));
  return decodeGenerationOutput(() => decodeAnonymousVisualDesign(extractVisualDesignText(response)));
}
