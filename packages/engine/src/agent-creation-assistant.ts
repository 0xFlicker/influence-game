/** The assistant selects commands; the application owns every transition and effect. */
export const CREATION_COMMANDS = {
  character: ["revise_character", "clarify", "end_abuse", "end_fatigue"],
  review: ["accept_character", "revise_character", "clarify", "end_abuse", "end_fatigue"],
  appearance: ["generate_appearance", "clarify", "end_abuse", "end_fatigue"],
  portrait: ["generate_appearance", "revise_appearance", "clarify", "end_abuse", "end_fatigue"],
} as const;
export type CreationStage = keyof typeof CREATION_COMMANDS;
export type CreationCommand = (typeof CREATION_COMMANDS)[CreationStage][number];
export type CreationTurn = { command: CreationCommand; reply: string };
export function isCreationStage(value: unknown): value is CreationStage {
  return typeof value === "string" && Object.hasOwn(CREATION_COMMANDS, value);
}
export function creationTurnSchema(stage: CreationStage) {
  return { type: "object", additionalProperties: false, properties: {
    command: { type: "string", enum: [...CREATION_COMMANDS[stage]] },
    reply: { type: "string" },
  }, required: ["command", "reply"] };
}
export function decodeCreationTurn(content: string, stage: CreationStage): CreationTurn {
  const value: unknown = JSON.parse(content);
  if (!value || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).length !== 2 || !("command" in value) || !("reply" in value)
    || typeof value.command !== "string"
    || !(CREATION_COMMANDS[stage] as readonly string[]).includes(value.command)
    || typeof value.reply !== "string"
    || (value.command === "clarify" ? !value.reply.trim() || value.reply.length > 650 : value.reply !== "")) {
    throw new Error("Invalid creation assistant turn");
  }
  return { command: value.command as CreationCommand, reply: value.reply.trim() };
}

export const CHARACTER_FIELDS = ["name", "personaKey", "gender", "personality", "backstory", "strategyStyle", "werewolfStrategyStyle", "performanceInstructions", "visualDesign"] as const;
export type CharacterField = typeof CHARACTER_FIELDS[number];
export const VISUAL_FIELDS: CharacterField[] = ["performanceInstructions", "visualDesign"];

export const AGENT_CREATION_ACTIONS = [
  "clarify",
  "update_character",
  "bring_to_life",
  "revise_image",
  "end_abuse",
  "end_fatigue",
] as const;
export type AgentCreationAction = (typeof AGENT_CREATION_ACTIONS)[number];

export function availableAgentCreationActions(state: {
  hasCharacter: boolean;
  hasImage: boolean;
}): readonly AgentCreationAction[] {
  if (!state.hasCharacter) {
    return ["update_character", "clarify", "end_abuse", "end_fatigue"];
  }
  if (!state.hasImage) {
    return ["update_character", "bring_to_life", "clarify", "end_abuse", "end_fatigue"];
  }
  return ["update_character", "bring_to_life", "revise_image", "clarify", "end_abuse", "end_fatigue"];
}

export function isAgentCreationAction(value: unknown): value is AgentCreationAction {
  return typeof value === "string" && (AGENT_CREATION_ACTIONS as readonly string[]).includes(value);
}
export type CharacterDraftContext = Record<CharacterField, string> & { hasFullBody: boolean };
export type CharacterEditCommand = { tool: "update_character" | "update_visuals"; fields: CharacterField[]; generateImages: boolean } | { tool: "clarify"; message: string };
export function characterEditFields(profile: Partial<Record<CharacterField, string | null>>, selected: CharacterField[]): CharacterField[] {
  // A focused game-strategy edit stays isolated. Other edits can complete empty
  // fields from the character, including either game's missing strategy notes.
  const strategyFields: CharacterField[] = ["strategyStyle", "werewolfStrategyStyle"];
  if (selected.length && selected.every(field => strategyFields.includes(field))) return [...selected];
  return CHARACTER_FIELDS.filter(field => selected.includes(field) || !profile[field]?.trim());
}
export function decodeCharacterEditTool(name: string, args: string): CharacterEditCommand {
  const value: unknown = JSON.parse(args);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid character edit tool");
  if (name === "update_visuals" && Object.keys(value).length === 0) return { tool: name, fields: [...VISUAL_FIELDS], generateImages: true };
  if (name === "clarify" && Object.keys(value).length === 1 && "message" in value && typeof value.message === "string" && value.message.trim() && value.message.length <= 1000) return { tool: name, message: value.message };
  if (name === "update_character" && Object.keys(value).length === 2 && "generateImages" in value && typeof value.generateImages === "boolean" && "fields" in value && Array.isArray(value.fields) && value.fields.length > 0 && value.fields.length <= CHARACTER_FIELDS.length && new Set(value.fields).size === value.fields.length && value.fields.every(field => CHARACTER_FIELDS.includes(field))
    && (!value.generateImages || value.fields.some(field => VISUAL_FIELDS.includes(field)))) return { tool: name, fields: value.fields, generateImages: value.generateImages };
  throw new Error("Invalid character edit tool");
}
