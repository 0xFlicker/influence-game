import { objectSchema } from "./schemas";

export interface CompetitionContext { system: string; user: string; compactableHistory: string[] }
const text = { type: "string" };
export const competitionContextSchema = objectSchema({ system: text, user: text, compactableHistory: { type: "array", items: text } });
