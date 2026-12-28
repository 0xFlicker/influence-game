/**
 * Drizzle Kit and the application load this single catalog. Define tables and
 * their types in schema/<domain>.ts and register each domain exactly once.
 * Within the schema, import foreign keys from the owning module directly.
 * See schema/README.md for the domain map and verification steps.
 */
export * from "./schema/accounts.js";
export * from "./schema/admission.js";
export * from "./schema/agent-editor.js";
export * from "./schema/agents.js";
export * from "./schema/attribution.js";
export * from "./schema/audio.js";
export * from "./schema/authentication.js";
export * from "./schema/championships.js";
export * from "./schema/competition.js";
export * from "./schema/credits.js";
export * from "./schema/cutouts.js";
export * from "./schema/deployment.js";
export * from "./schema/discord.js";
export * from "./schema/execution.js";
export * from "./schema/free-queue.js";
export * from "./schema/game-assets.js";
export * from "./schema/game-evidence.js";
export * from "./schema/game-memory.js";
export * from "./schema/games.js";
export * from "./schema/inference.js";
export * from "./schema/learning-applications.js";
export * from "./schema/moderation.js";
export * from "./schema/notifications.js";
export * from "./schema/oauth.js";
export * from "./schema/owner-learning.js";
export * from "./schema/permissions.js";
export * from "./schema/postgame-media.js";
export * from "./schema/production.js";
export * from "./schema/provider-costs.js";
export * from "./schema/provider-health.js";
export * from "./schema/provider-journal.js";
export * from "./schema/settlement.js";
export * from "./schema/sharing.js";
export * from "./schema/transcripts.js";
export * from "./schema/visuals.js";
export * from "./schema/watch.js";

export { werewolfEvents, werewolfTurns, werewolfLobbySeats } from "./werewolf-schema.js";
export * from "./puzzler-schema";
export * from "./puzzler-package-jobs";
export * from "./billing-schema";
export * from "./agent-memory-schema";
