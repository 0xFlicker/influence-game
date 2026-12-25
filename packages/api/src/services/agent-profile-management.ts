import { ordinaryGameFilter } from "./game-visibility.js";
import { refreshPublicProjectionsBestEffort } from "./public-read-projections.js";
import { syncUserShellAfterProfileMutationBestEffort } from "./shell-state-sync.js";
import { recordAgentCreated, recordAgentReady } from "./campaign-conversions.js";
import { parseAgentEntryIntent, saveAgentEntryIntent } from "./agent-entry-intents.js";
import { authorizedModelPreference, GameModelRoutingError } from "./game-model-routing.js";
import {
  isValidAuthorizedFrontierCredits,
  MAX_AUTHORIZED_FRONTIER_CREDITS,
  resolveProfileAuthorizedFrontierAnchor,
} from "./frontier-seat-billing.js";
import { normalizeModelPreference, type ModelPreference } from "@influence/engine";
import { loadPayloads } from "./payload-storage.js";
import { currentReviewIdentity, reviewStrategyField } from "./owner-learning-game.js";
import { parseCharacterHeadPosition } from "@influence/engine/character-portrait";
import { confirmProfileHead } from "./character-head-position.js";
import { randomUUID } from "crypto";
import { captureExistingAgentBaseline, readOwnerContent, latestSubmittedProfile, ContentSubmissionConflict, prepareContentAssets, readSavedContentAssets, recordContentSubmission, replayContentSubmission, type ContentAssetEvidence } from "./agent-content-submissions.js";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { AGENT_PROFILE_LIMITS } from "@influence/engine/agent-profile-contract";
import type { DrizzleDB } from "../db/index.js";
import { schema } from "../db/index.js";
import type { AvatarChangeSource } from "../db/schema.js";
import { isAgentGender, type AgentGender } from "../lib/agent-gender.js";
import { isLegacyIdentityBearingAvatarStorageKey } from "../lib/avatar-storage-keys.js";
import { isPostgresCheckViolation, isPostgresUniqueViolation } from "../lib/postgres-errors.js";
import { normalizeUploadedAvatarUrl, ownedPublicAvatarStorageKey, resolvePublicObjectDeliveryUrl } from "../lib/storage.js";
import { recordAvatarChange } from "./avatar-change-events.js";
import {
  formatUserSelectableAgentArchetypeKeys,
  getUserSelectableAgentArchetype,
  isUserSelectableAgentArchetype,
  type AgentArchetypeKey,
} from "./agent-archetypes.js";
import {
  ensureActiveAgentRevisionInTransaction,
  resolveFreeTrackEffectiveRuntimeSnapshot,
  type EnsuredAgentRevision,
} from "./agent-revisions.js";
import {
  AGENT_MUTATION_RECEIPT_SCHEMA_VERSION,
  boundAgentMutationWaitingSeatReferences,
  type AgentMutationWaitingSeatReference,
  type AgentMutationProfileRevisionReceipt,
  type AgentMutationReceipt,
} from "./agent-mutation-receipt.js";
import {
  lockRosterGamesInTransaction,
} from "./owned-seat-projection.js";
import {
  lockOwnerLearningReviewForProfileMutation,
  OwnerLearningResolutionError,
  resolveOwnerLearningReviewForProfileMutation,
} from "./owner-learning-resolution.js";
import { abortActiveOwnerLearningReview } from "./owner-learning-worker.js";
import { sha256StableJson } from "./stable-hash.js";
import { isReservedAgentProfileName } from "./agent-profile-names.js";
import { resolveUserAgentRosterQuota } from "./stripe-billing.js";

type DrizzleTransaction = Parameters<Parameters<DrizzleDB["transaction"]>[0]>[0];
type DatabaseExecutor = DrizzleDB | DrizzleTransaction;

const DEFAULT_AGENT_LIMIT = 50;
const MAX_AGENT_LIMIT = 100;
export const MAX_AGENT_DISPLAY_NAME_LENGTH = AGENT_PROFILE_LIMITS.name;
const MAX_PERSONALITY_PROMPT_LENGTH = AGENT_PROFILE_LIMITS.personality;
const MAX_PUBLIC_BIOGRAPHY_LENGTH = AGENT_PROFILE_LIMITS.backstory;
const MAX_STRATEGY_STYLE_LENGTH = AGENT_PROFILE_LIMITS.strategyStyle;
const AGENT_NAME_UNIQUE_CONSTRAINT = "agent_profiles_normalized_name_unique";
const AGENT_NAME_HOUSE_RESERVED_CONSTRAINT = "agent_profiles_name_not_house_reserved";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const CREATE_AGENT_FIELDS = new Set([
  "creationRequestId",
  "modelPreference",
  "acceptedMaxFrontierAnchor",
  "voiceId",
  "entryIntent",
  "displayName",
  "archetype",
  "personalityPrompt",
  "publicBiography",
  "strategyStyle",
  "werewolfStrategyStyle",
  "gender",
  "avatarUrl",
  "fullBodyReferenceUrl",
  "performanceInstructions",
  "visualDesign",
  "portraitCrop",
  "headPosition",
  "submissionId",
  "expectedContentRevisionId",
]);

const UPDATE_AGENT_FIELDS = new Set([
  "agentId",
  "modelPreference",
  "acceptedMaxFrontierAnchor",
  "voiceId",
  "entryIntent",
  "displayName",
  "archetype",
  "personalityPrompt",
  "publicBiography",
  "strategyStyle",
  "werewolfStrategyStyle",
  "gender",
  "avatarUrl",
  "fullBodyReferenceUrl",
  "performanceInstructions",
  "visualDesign",
  "portraitCrop",
  "headPosition",
  "submissionId",
  "expectedContentRevisionId",
  "sourceReviewId",
]);

const IMMUTABLE_AGENT_FIELDS = new Set([
  "id",
  "userId",
  "ownerId",
  "agentProfileId",
  "createdAt",
  "updatedAt",
  "gamesPlayed",
  "gamesWon",
  "stats",
  "rating",
  "statsReset",
]);

export type AgentProfileManagementErrorCode =
  | "agent_not_found"
  | "account_not_found"
  | "agent_name_taken"
  | "invalid_agent_input"
  | "invalid_archetype"
  | "immutable_field"
  | "waiting_roster_name_conflict"
  | "agent_update_reconciliation_failed"
  | "agent_update_conflict"
  | "agent_profile_stale"
  | "agent_creation_request_conflict"
  | "source_review_not_found"
  | "source_review_conflict"
  | "account_limit_reached";

export class AgentProfileManagementError extends Error {
  constructor(
    public readonly code: AgentProfileManagementErrorCode,
    message: string,
    public readonly statusCode: number,
    public readonly details?: Record<string, unknown>,
    public readonly retryable = false,
  ) {
    super(message);
    this.name = "AgentProfileManagementError";
  }
}

export type ParsedAgentAvatarUrl =
  | { ok: true; value: string | null | undefined }
  | { ok: false; error: string };

export interface AgentProfileManagementContext {
  userId: string;
  /** Acquisition channel for conversion events. Defaults to web in routes. */
  channel?: "web" | "mcp" | "api";
  mcpClientId?: string | null;
  posthogSessionId?: string;
  publicBaseUrl?: string;
  avatarChangeSource?: AvatarChangeSource;
  avatarGenerationRequestId?: string;
  contentAssets?: ContentAssetEvidence;
  /** Internal fixture-only bypass; never exposed via HTTP or MCP routes. */
  bypassRosterLimit?: boolean;
}

export interface ListOwnedAgentsInput extends AgentProfileManagementContext {
  limit?: number;
}

export interface GetOwnedAgentInput extends AgentProfileManagementContext {
  agentId: string;
}

export interface SearchOwnedAgentsInput extends AgentProfileManagementContext {
  query: string;
  limit?: number;
}

export type CreateOwnedAgentInput = Record<string, unknown>;
export type UpdateOwnedAgentInput = Record<string, unknown>;

export interface CreateAgentProfileMutationInput {
  modelPreference?: unknown;
  acceptedMaxFrontierAnchor?: unknown;
  voiceId?: unknown;
  entryIntent?: unknown;
  name: unknown;
  personality: unknown;
  backstory?: unknown;
  strategyStyle?: unknown;
  werewolfStrategyStyle?: unknown;
  personaKey?: unknown;
  gender?: unknown;
  avatarUrl?: unknown;
  fullBodyReferenceUrl?: unknown;
  performanceInstructions?: unknown;
  visualDesign?: unknown;
  portraitCrop?: unknown;
  headPosition?: unknown;
  submissionId?: unknown;
  expectedContentRevisionId?: unknown;
  creationRequestId?: unknown;
}

export interface UpdateAgentProfileMutationInput {
  modelPreference?: unknown;
  acceptedMaxFrontierAnchor?: unknown;
  voiceId?: unknown;
  entryIntent?: unknown;
  name?: unknown;
  personality?: unknown;
  backstory?: unknown;
  strategyStyle?: unknown;
  werewolfStrategyStyle?: unknown;
  personaKey?: unknown;
  gender?: unknown;
  avatarUrl?: unknown;
  fullBodyReferenceUrl?: unknown;
  performanceInstructions?: unknown;
  visualDesign?: unknown;
  portraitCrop?: unknown;
  headPosition?: unknown;
  submissionId?: unknown;
  expectedContentRevisionId?: unknown;
  sourceReviewId?: unknown;
  expectedRevisionId?: unknown;
}

export interface AgentProfileMutationRead {
  profile: typeof schema.agentProfiles.$inferSelect;
  profileRevision: AgentProfileRevisionMutationRead;
  receipt: AgentMutationReceipt;
  replayed?: boolean;
}

export interface AgentProfileRevisionMutationRead extends AgentMutationProfileRevisionReceipt {
  ratingRecalibrated: boolean;
}

export interface AccountRatingSummary {
  kind: "account-level-free-track";
  currentElo: number;
  peakElo: number;
  accountGamesPlayed: number;
  accountWins: number;
  agentEloAvailable: false;
}

export interface AgentStatsSummary {
  gamesPlayed: number;
  wins: number;
  winRate: number;
}

export interface AgentQueueStateSummary {
  dailyFree: "queued" | "not-queued";
  joinedAt?: string;
  eligibility?: "eligible" | "temporarily-ineligible";
  currentGame?: AgentActiveEnrollmentSummary;
}

export interface AgentActiveEnrollmentSummary {
  gameId: string;
  slug: string;
  status: "waiting" | "in_progress" | "suspended";
  queueType: "daily-free" | "open-game";
  revision: {
    disposition: "follows-current" | "pinned";
    effectiveRevisionId: string | null;
  };
}

export interface AgentCurrentRevisionSummary {
  revisionId: string;
  ordinal: number;
  active: true;
}

export interface AgentSummary {
  modelPreference: ModelPreference;
  contentRevisionId: string | null;
  latestContentRevisionId: string | null;
  moderationRequired: boolean;
  id: string;
  displayName: string;
  archetype: AgentArchetypeKey | null;
  archetypeLabel: string | null;
  publicBiography: string | null;
  personalityPrompt: string;
  strategyStyle: string | null;
  werewolfStrategyStyle: string | null;
  gender: AgentGender | null;
  avatarUrl: string | null;
  fullBodyReferenceUrl: string | null;
  headPosition: import("@influence/engine/character-portrait").CharacterHeadPosition | null;
  performanceInstructions: string | null;
  stats: AgentStatsSummary;
  rating: AccountRatingSummary;
  currentRevision: AgentCurrentRevisionSummary | null;
  queueState: AgentQueueStateSummary;
  activeEnrollment: AgentActiveEnrollmentSummary | null;
  createdAt: string;
  updatedAt: string;
}

export interface AgentListRead {
  schemaVersion: 1;
  accountRating: AccountRatingSummary;
  agents: AgentSummary[];
}

export interface AgentRead {
  ownerContent?: Awaited<ReturnType<typeof readOwnerContent>>;
  schemaVersion: 1;
  accountRating: AccountRatingSummary;
  agent: AgentSummary;
}

export interface AgentCommandRead extends AgentRead {
  message: string;
  receipt: AgentMutationReceipt;
}

type AgentProfileRow = typeof schema.agentProfiles.$inferSelect;
type AccountRatingRow = Pick<
  typeof schema.users.$inferSelect,
  "rating" | "peakRating" | "gamesPlayed" | "gamesWon"
>;

interface EnrollmentRow {
  agentProfileId: string | null;
  agentRevisionId: string | null;
  gameId: string;
  slug: string;
  status: string;
  trackType: string;
  createdAt: string;
}

export function normalizeAgentAvatarUrlInput(
  value: unknown,
  publicBaseUrl?: string,
  currentAvatarUrl?: string | null,
): ParsedAgentAvatarUrl {
  if (value === undefined) return { ok: true, value: undefined };
  if (value === null) return { ok: true, value: null };
  if (typeof value !== "string") {
    return { ok: false, error: "avatarUrl must be a string or null" };
  }

  const trimmed = value.trim();
  if (!trimmed) return { ok: true, value: null };

  const normalized = normalizeUploadedAvatarUrl(trimmed, publicBaseUrl);
  const ownedStorageKey = ownedPublicAvatarStorageKey(normalized, publicBaseUrl);
  const normalizedCurrentAvatarUrl = currentAvatarUrl
    ? normalizeUploadedAvatarUrl(currentAvatarUrl, publicBaseUrl)
    : currentAvatarUrl;
  if (ownedStorageKey
    && isLegacyIdentityBearingAvatarStorageKey(ownedStorageKey)
    && normalized !== normalizedCurrentAvatarUrl) {
    return {
      ok: false,
      error: "avatarUrl must not use a legacy identity-bearing storage key",
    };
  }

  return {
    ok: true,
    value: normalized,
  };
}

export async function listOwnedAgents(
  db: DrizzleDB,
  input: ListOwnedAgentsInput,
): Promise<AgentListRead> {
  const accountRating = await getAccountRating(db, input.userId);
  const profiles = await db
    .select()
    .from(schema.agentProfiles)
    .where(and(eq(schema.agentProfiles.userId, input.userId), isNull(schema.agentProfiles.archivedAt)))
    .orderBy(desc(schema.agentProfiles.createdAt), asc(schema.agentProfiles.id))
    .limit(clampLimit(input.limit, DEFAULT_AGENT_LIMIT, MAX_AGENT_LIMIT));

  const serialization = await loadAgentSerializationContext(db, input.userId, profiles, accountRating);
  return {
    schemaVersion: 1,
    accountRating,
    agents: profiles.map((profile) => serializeAgent(profile, serialization)),
  };
}

export async function getOwnedAgent(
  db: DatabaseExecutor,
  input: GetOwnedAgentInput,
): Promise<AgentRead> {
  const accountRating = await getAccountRating(db, input.userId);
  const profile = await requireOwnedAgentProfile(db, input.userId, input.agentId);
  const serialization = await loadAgentSerializationContext(db, input.userId, [profile], accountRating);
  const ownerContent = await readOwnerContent(db, profile);
  return {
    schemaVersion: 1,
    accountRating,
    agent: serializeAgent(profile, serialization),
    ownerContent: {
      ...ownerContent,
      published: ownerContent.published && deliverAgentContentImages(ownerContent.published),
      submitted: ownerContent.submitted && {
        ...ownerContent.submitted,
        content: deliverAgentContentImages(ownerContent.submitted.content),
      },
    },
  };
}

export async function searchOwnedAgents(
  db: DrizzleDB,
  input: SearchOwnedAgentsInput,
): Promise<AgentListRead & { query: string }> {
  const accountRating = await getAccountRating(db, input.userId);
  const normalizedQuery = input.query.trim().toLowerCase();
  if (!normalizedQuery) {
    return {
      schemaVersion: 1,
      query: input.query,
      accountRating,
      agents: [],
    };
  }

  const profiles = await db
    .select()
    .from(schema.agentProfiles)
    .where(and(eq(schema.agentProfiles.userId, input.userId), isNull(schema.agentProfiles.archivedAt)))
    .orderBy(desc(schema.agentProfiles.createdAt), asc(schema.agentProfiles.id));

  const matchingProfiles = profiles
    .filter((profile) => agentProfileMatches(profile, normalizedQuery))
    .slice(0, clampLimit(input.limit, DEFAULT_AGENT_LIMIT, MAX_AGENT_LIMIT));

  const serialization = await loadAgentSerializationContext(db, input.userId, matchingProfiles, accountRating);
  return {
    schemaVersion: 1,
    query: input.query,
    accountRating,
    agents: matchingProfiles.map((profile) => serializeAgent(profile, serialization)),
  };
}

function contentMetadata(input: { visualDesign?: unknown; portraitCrop?: unknown; headPosition?: unknown }) {
  const updates: Partial<typeof schema.agentProfiles.$inferInsert> = {};
  if (input.headPosition !== undefined) {
    try { updates.headPosition = input.headPosition === null ? null : parseCharacterHeadPosition(input.headPosition); }
    catch (error) { throw new AgentProfileManagementError("invalid_agent_input", (error as Error).message, 400); }
  }
  if (input.visualDesign !== undefined) updates.visualDesign = optionalStringField(input.visualDesign, "visualDesign", 8000);
  if (input.portraitCrop !== undefined) {
    if (input.portraitCrop === null) updates.portraitCrop = null;
    else {
      const crop = input.portraitCrop as Record<string, unknown>;
      if (typeof crop !== "object" || Array.isArray(crop) || typeof crop.sourceUrl !== "string"
        || Object.keys(crop).sort().join(",") !== "height,sourceUrl,width,x,y"
        || ![crop.x, crop.y, crop.width, crop.height].every((v) => typeof v === "number" && Number.isFinite(v))
        || Number(crop.x) < 0 || Number(crop.y) < 0 || Number(crop.width) <= 0 || Number(crop.height) <= 0
        || Number(crop.x) + Number(crop.width) > 1 || Number(crop.y) + Number(crop.height) > 1) {
        throw new AgentProfileManagementError("invalid_agent_input", "Portrait crop must use normalized source-image coordinates.", 400);
      }
      updates.portraitCrop = crop as NonNullable<typeof updates.portraitCrop>;
    }
  }
  return updates;
}
async function assertAvailableProfileName(db: DrizzleDB, name: string, agentId?: string) {
  const [occupied] = await db.select({ id: schema.agentProfiles.id }).from(schema.agentProfiles).where(sql`lower(btrim(${schema.agentProfiles.name})) = lower(btrim(${name}))`).limit(1);
  if (occupied && occupied.id !== agentId) throw new AgentProfileManagementError("agent_name_taken", "That agent name is already in use. Choose another name.", 409);
}

function submissionId(value: unknown): string {
  if (value === undefined) return randomUUID();
  if (typeof value !== "string" || !UUID_PATTERN.test(value)) throw new AgentProfileManagementError("invalid_agent_input", "submissionId must be a UUID", 400);
  return value;
}

function prepareAgentProfileCreate(
  context: AgentProfileManagementContext,
  input: CreateAgentProfileMutationInput,
): typeof schema.agentProfiles.$inferInsert {
  const name = requiredStringField(input.name, "name", AGENT_PROFILE_LIMITS.name);
  assertAgentNameNotReserved(name);
  const personality = requiredStringField(
    input.personality,
    "personality",
    MAX_PERSONALITY_PROMPT_LENGTH,
  );
  const backstory = input.backstory === undefined
    ? null
    : optionalStringField(input.backstory, "backstory", MAX_PUBLIC_BIOGRAPHY_LENGTH);
  const strategyStyle = input.strategyStyle === undefined
    ? null
    : optionalStringField(input.strategyStyle, "strategyStyle", MAX_STRATEGY_STYLE_LENGTH);
  const werewolfStrategyStyle = input.werewolfStrategyStyle === undefined ? null
    : optionalStringField(input.werewolfStrategyStyle, "werewolfStrategyStyle", MAX_STRATEGY_STYLE_LENGTH);
  const personaKey = input.personaKey === undefined || input.personaKey === null
    ? null
    : optionalArchetype(input.personaKey);
  const gender = optionalAgentGender(input.gender);
  const avatarUrl = normalizeAgentAvatarUrlInput(input.avatarUrl, context.publicBaseUrl);
  if (!avatarUrl.ok) {
    throw new AgentProfileManagementError("invalid_agent_input", avatarUrl.error, 400);
  }
  const fullBodyReference = normalizeAgentAvatarUrlInput(input.fullBodyReferenceUrl, context.publicBaseUrl);
  if (!fullBodyReference.ok) throw new AgentProfileManagementError("invalid_agent_input", `Invalid full-body reference: ${fullBodyReference.error}`, 400);
  const fullBodyReferenceUrl = fullBodyReference.value ?? null;
  const performanceInstructions = input.performanceInstructions === undefined ? null
    : optionalStringField(input.performanceInstructions, "performanceInstructions", AGENT_PROFILE_LIMITS.performanceInstructions);

  const id = randomUUID();
  const now = new Date().toISOString();
  const createIdentity = input.creationRequestId ?? input.submissionId;
  const creationRequestId = createIdentity === undefined
    ? null
    : requiredStringField(createIdentity, "creationRequestId", 36);
  if (creationRequestId && !UUID_PATTERN.test(creationRequestId)) {
    throw new AgentProfileManagementError(
      "invalid_agent_input",
      "creationRequestId must be a UUID.",
      400,
    );
  }
  const creationPayloadFingerprint = creationRequestId
    ? sha256StableJson({
        modelPreference: normalizeModelPreference(input.modelPreference),
        voiceId:input.voiceId??null,
        entryIntent:input.entryIntent??null,
        name,
        backstory,
        personality,
        strategyStyle,
        werewolfStrategyStyle,
        personaKey,
        gender,
        avatarUrl: avatarUrl.value ?? null,
        fullBodyReferenceUrl,
        performanceInstructions,
        ...contentMetadata(input),
        avatarGenerationRequestId: context.avatarGenerationRequestId ?? null,
      })
    : null;
  return {
    id,
    userId: context.userId,
    creationRequestId,
    creationPayloadFingerprint,
    modelPreference: normalizeModelPreference(input.modelPreference),
    name,
    backstory,
    personality,
    strategyStyle,
    werewolfStrategyStyle,
    personaKey,
    gender,
    avatarUrl: avatarUrl.value ?? null,
    fullBodyReferenceUrl,
    performanceInstructions,
    ...contentMetadata(input),
    gamesPlayed: 0,
    gamesWon: 0,
    createdAt: now,
    updatedAt: now,
  };
}

async function createAgentProfileInTransaction(
  tx: DrizzleTransaction,
  values: typeof schema.agentProfiles.$inferInsert,
): Promise<AgentProfileMutationRead> {
  const profile = (await tx.insert(schema.agentProfiles).values(values).returning())[0];
  if (!profile) throw new Error("Agent profile insert returned no row");
  const revision = await ensureActiveAgentRevisionInTransaction(tx, {
    profile,
    effectiveRuntimeSnapshot: resolveFreeTrackEffectiveRuntimeSnapshot(profile),
    trigger: "profile_create",
  });
  await syncUserShellAfterProfileMutationBestEffort(tx, profile.userId);
  return profileMutationRead(profile, revision, emptyMutationReceipt(profile.id, revision, "created"));
}

export async function createOwnedAgentProfile(
  db: DrizzleDB,
  context: AgentProfileManagementContext,
  input: CreateAgentProfileMutationInput,
): Promise<AgentProfileMutationRead> {
  await getAccountRating(db, context.userId);
  let authorizedPreference: ModelPreference;
  try { authorizedPreference = await authorizedModelPreference(db, context.userId, input.modelPreference); }
  catch (error) { if (error instanceof GameModelRoutingError) throw new AgentProfileManagementError("invalid_agent_input", error.message, error.status); throw error; }
  let acceptedMaxFrontierAnchor: number | undefined;
  if (input.acceptedMaxFrontierAnchor !== undefined) {
    if (!isValidAuthorizedFrontierCredits(input.acceptedMaxFrontierAnchor)) {
      throw new AgentProfileManagementError(
        "invalid_agent_input",
        `acceptedMaxFrontierAnchor must be an integer between 0 and ${MAX_AUTHORIZED_FRONTIER_CREDITS}.`,
        400,
      );
    }
    acceptedMaxFrontierAnchor = input.acceptedMaxFrontierAnchor;
  }
  const modelPreferenceMaxFrontierAnchor = await resolveProfileAuthorizedFrontierAnchor(
    db,
    authorizedPreference,
    acceptedMaxFrontierAnchor,
  );
  validateEntryIntent(input.entryIntent);
  const values = {
    ...prepareAgentProfileCreate(context, input),
    modelPreferenceMaxFrontierAnchor,
  };
  if (context.avatarGenerationRequestId) throw new AgentProfileManagementError("invalid_agent_input", "Select the completed portrait before submitting.", 400);
  if (values.creationRequestId) {
    const replay = await findIdempotentCreatedAgent(
      db,
      context.userId,
      values.creationRequestId,
      values.creationPayloadFingerprint ?? null,
    );
    if (replay) return replay;
  }
  await assertAvailableProfileName(db, values.name);
  const contentAssets = await prepareContentAssets({ avatarUrl: values.avatarUrl ?? null, fullBodyReferenceUrl: values.fullBodyReferenceUrl ?? null, portraitCrop: values.portraitCrop ?? null }, {}, {db,userId:context.userId});
  values.headPosition = await confirmProfileHead(values, null, context.userId, contentAssets, context.publicBaseUrl);
  try {
    const result = await db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext('agent_roster:' || ${context.userId}))`,
      );
      if (values.creationRequestId) {
        const lockedReplay = await findIdempotentCreatedAgent(
          tx,
          context.userId,
          values.creationRequestId,
          values.creationPayloadFingerprint ?? null,
        );
        if (lockedReplay) return lockedReplay;
      }
      if (!context.bypassRosterLimit) {
        const quota = await resolveUserAgentRosterQuota(tx, context.userId);
        if (!quota.canCreate && quota.limit !== null) {
          const message =
            quota.planId === "game_master"
              ? `Game Master Pass supports up to ${quota.limit} active agents. Archive an existing agent to create a new one.`
              : `Free accounts can create up to ${quota.limit} active agents. Upgrade to Game Master Pass for up to 10 agents, or archive an existing agent first.`;
          throw new AgentProfileManagementError(
            "account_limit_reached",
            message,
            403,
            {
              activeCount: quota.activeCount,
              limit: quota.limit,
              planId: quota.planId,
              grandfatheredOverLimit: quota.grandfatheredOverLimit,
            },
          );
        }
      }
      const created = await createAgentProfileInTransaction(tx, values);
      if (created.profile.avatarUrl) {
        const source = context.avatarChangeSource ?? "mcp_provided_avatar";
        await recordAvatarChange(tx, {
          userId: context.userId,
          agentProfileId: created.profile.id,
          source,
          status: "completed",
          generationRequestId: source === "web_upload" ? null : context.avatarGenerationRequestId,
          previousAvatarUrl: null,
          newAvatarUrl: created.profile.avatarUrl,
        });
      }
      if(input.entryIntent!==undefined)await saveAgentEntryIntent(tx,context.userId,created.profile.id,input.entryIntent);
      const channel = context.channel ?? "web";
      await recordAgentCreated(tx, { userId: context.userId, agentProfileId: created.profile.id, channel, mcpClientId: context.mcpClientId ?? null });
      const posthogSessionId = channel === "web" ? context.posthogSessionId : undefined;
      const submitted = await recordContentSubmission(tx, created, { id: submissionId(input.creationRequestId ?? input.submissionId), requestHash: sha256StableJson(input), assets: contentAssets, voiceId: input.voiceId, posthogSessionId });
      if (submitted.receipt.publication === "published" && submitted.receipt.contentRevisionId) {
        await recordAgentReady(tx, { userId: context.userId, agentProfileId: created.profile.id, contentRevisionId: submitted.receipt.contentRevisionId, channel, mcpClientId: context.mcpClientId ?? null, posthogSessionId });
      }
      return submitted;
    });
    if (!result.replayed && result.receipt.publication === "published") {
      await refreshPublicProjectionsBestEffort(db, {
        kind: "agent_profile_updated",
        agentId: result.profile.id,
        ownerUserId: context.userId,
      });
    }
    return result;
  } catch (error) {
    if (values.creationRequestId) {
      const replay = await findIdempotentCreatedAgent(
        db,
        context.userId,
        values.creationRequestId,
        values.creationPayloadFingerprint ?? null,
      );
      if (replay) return replay;
    }
    throw mapAgentNameConstraintError(error);
  }
}

async function findIdempotentCreatedAgent(
  db: DatabaseExecutor,
  userId: string,
  creationRequestId: string,
  expectedPayloadFingerprint: string | null,
): Promise<AgentProfileMutationRead | null> {
  const profile = (await db.select().from(schema.agentProfiles).where(and(
    eq(schema.agentProfiles.userId, userId),
    eq(schema.agentProfiles.creationRequestId, creationRequestId),
  )).limit(1))[0];
  if (profile && profile.creationPayloadFingerprint !== expectedPayloadFingerprint) {
    throw new AgentProfileManagementError(
      "agent_creation_request_conflict",
      "This Agent creation request was already used with different profile details. Start a new creation draft.",
      409,
    );
  }
  if (!profile?.currentRevisionId) return null;
  const revision = (await loadPayloads(db.select().from(schema.agentRevisions).where(and(
    eq(schema.agentRevisions.id, profile.currentRevisionId),
    eq(schema.agentRevisions.agentProfileId, profile.id),
  )).limit(1)))[0];
  if (!revision) throw new Error("Idempotent Agent creation is missing its active revision.");
  const ensured: EnsuredAgentRevision = { revision, created: false, ratingRecalibrated: false };
  const [submission] = await db.select().from(schema.agentContentSubmissions).where(eq(schema.agentContentSubmissions.id, creationRequestId));
  if (submission) return { ...(submission.result as unknown as AgentProfileMutationRead), replayed: true };
  return {
    ...profileMutationRead(profile, ensured, emptyMutationReceipt(profile.id, ensured, "created")),
    replayed: true,
  };
}

export async function updateOwnedAgentProfile(
  db: DrizzleDB,
  context: AgentProfileManagementContext,
  agentId: string,
  input: UpdateAgentProfileMutationInput,
): Promise<AgentProfileMutationRead> {
  validateEntryIntent(input.entryIntent);
  const contentSubmissionId = submissionId(input.submissionId);
  input = { ...input, submissionId: contentSubmissionId };
  const requestHash = sha256StableJson(input);
  const startingProfile = await requireOwnedAgentProfile(db, context.userId, agentId);
  try { const replay = await replayContentSubmission(db, context.userId, agentId, contentSubmissionId, requestHash); if (replay) return replay; }
  catch (error) { if (error instanceof ContentSubmissionConflict) throw new AgentProfileManagementError("agent_profile_stale", error.message, 409); throw error; }
  if (context.avatarGenerationRequestId) throw new AgentProfileManagementError("invalid_agent_input", "Select the completed portrait before submitting.", 400);
  const startingDraft = await latestSubmittedProfile(db, startingProfile);
  const prepared = prepareAgentProfileUpdates(context, input, startingDraft);
  await assertAvailableProfileName(db, prepared.name ?? startingDraft.name, agentId);
  const savedAssets = await readSavedContentAssets(db, startingDraft);
  // Explicitly selected images must still be read and validated, even at the same URL.
  for (const url of [prepared.avatarUrl, prepared.fullBodyReferenceUrl, prepared.portraitCrop?.sourceUrl]) {
    if (url) delete savedAssets[url];
  }
  const contentAssets = await prepareContentAssets({ ...startingDraft, ...prepared }, savedAssets, {db,userId:context.userId});
  const sourceReviewId = input.sourceReviewId === undefined
    ? undefined
    : requiredStringField(input.sourceReviewId, "sourceReviewId", 200);
  const expectedRevisionId = input.expectedRevisionId === undefined
    ? undefined
    : requiredStringField(input.expectedRevisionId, "expectedRevisionId", 36);
  // Keep foreign roster rows out of the candidate lock set. Ownership remains
  // authoritative under the profile lock inside each transaction attempt.
  await requireOwnedAgentProfile(db, context.userId, agentId);
  const MAX_UPDATE_ATTEMPTS = 3;
  for (let attempt = 1; attempt <= MAX_UPDATE_ATTEMPTS; attempt += 1) {
    const candidateGames = await findWaitingFollowerGames(db, agentId);
    try {
      const outcome = await db.transaction(async (tx) => {
        const locked = await lockOwnedAgentProfileMutationInTransaction(tx, {
          context,
          agentId,
          candidateGames,
        });
        const replay = await replayContentSubmission(tx, context.userId, agentId, contentSubmissionId, requestHash);
        if (replay) return { mutation: replay, resolvedReviewId: null };
        if (input.expectedContentRevisionId !== undefined && input.expectedContentRevisionId !== locked.existing.latestContentRevisionId) throw new ContentSubmissionConflict("This Agent changed in another session. Reload before submitting.");
        if (startingProfile.updatedAt !== locked.existing.updatedAt || startingProfile.moderationVersion !== locked.existing.moderationVersion) throw new ContentSubmissionConflict("This Agent changed while its assets were being prepared. Reload before submitting.");
        const learningReview = await lockOwnerLearningReviewForProfileMutation(tx, {
          ownerUserId: context.userId,
          agentProfileId: agentId,
          ...(sourceReviewId ? { sourceReviewId } : {}),
        });
        if (sourceReviewId && learningReview && !learningReview.resolvedAt && (
          currentReviewIdentity(learningReview.gameKind, locked.existing) !== learningReview.reviewedRevisionId
          || (learningReview.gameKind === "werewolf" && (locked.existing.werewolfStrategyStyle ?? "") !== (learningReview.reviewedStrategyStyle ?? ""))
          || (learningReview.gameKind === "werewolf" && (locked.existing.moderationRequired || locked.existing.latestContentRevisionId !== locked.existing.contentRevisionId))
        )) throw new OwnerLearningResolutionError("review_state_conflict", 409);
        if (sourceReviewId && learningReview) {
          const proposal = learningReview.result?.proposal;
          const field = reviewStrategyField(learningReview.gameKind);
          const resulting = ({ ...startingDraft, ...prepared }[field] ?? "").trim();
          if (!proposal || resulting === proposal.before.trim() || resulting === proposal.after.trim()) {
            throw new OwnerLearningResolutionError("review_state_conflict", 409);
          }
        }
        const mutation = await updateOwnedAgentProfileInLockedTransaction(tx, {
          context: { ...context, contentAssets },
          agentId,
          input: { ...input, submissionId: contentSubmissionId },
          locked,
        });
        if(input.entryIntent!==undefined)await saveAgentEntryIntent(tx,context.userId,agentId,input.entryIntent);
        const profileChanged = mutableAgentProfileChanged(locked.existing, mutation.profile);
        if (expectedRevisionId && locked.existing.currentRevisionId !== expectedRevisionId) {
          throw new AgentProfileManagementError(
            "agent_profile_stale",
            "This Agent changed in another session. Reload before saving so newer changes are not overwritten.",
            409,
            {
              expectedRevisionId,
              currentRevisionId: locked.existing.currentRevisionId,
            },
          );
        }
        if (mutation.receipt.publication !== "published") return { mutation, resolvedReviewId: null };
        if (sourceReviewId && learningReview?.resolvedAt != null) {
          if (learningReview.resolution !== "manual_update" || profileChanged) {
            throw new OwnerLearningResolutionError("review_state_conflict", 409);
          }
          return { mutation, resolvedReviewId: null };
        }
        const resolution = await resolveOwnerLearningReviewForProfileMutation(tx, {
          review: learningReview,
          ...(sourceReviewId ? { sourceReviewId } : {}),
          analyticalRevisionChanged: learningReview?.gameKind === "werewolf"
            ? currentReviewIdentity("werewolf", locked.existing) !== currentReviewIdentity("werewolf", mutation.profile)
              || locked.existing.werewolfStrategyStyle !== mutation.profile.werewolfStrategyStyle
            : mutation.profileRevision.outcome === "created",
          resultingStrategyStyle: mutation.profile[reviewStrategyField(learningReview?.gameKind ?? "influence")],
          nowIso: mutation.profile.updatedAt,
        });
        return {
          mutation,
          resolvedReviewId: resolution ? learningReview?.id ?? null : null,
        };
      });
      if (outcome.resolvedReviewId) abortActiveOwnerLearningReview(outcome.resolvedReviewId);
      if (!outcome.mutation.replayed && outcome.mutation.receipt.publication === "published") {
        await refreshPublicProjectionsBestEffort(db, {
          kind: "agent_profile_updated",
          agentId,
          ownerUserId: context.userId,
        });
      }
      return outcome.mutation;
    } catch (error) {
      if (error instanceof ContentSubmissionConflict) throw new AgentProfileManagementError("agent_profile_stale", error.message, 409);
      if (error instanceof ExpandedWaitingGameSetError) {
        if (attempt < MAX_UPDATE_ATTEMPTS) continue;
        throw new AgentProfileManagementError(
          "agent_update_conflict",
          "The agent's waiting-game enrollment changed during the update. Try again.",
          409,
          undefined,
          true,
        );
      }
      if (error instanceof OwnerLearningResolutionError) {
        throw mapOwnerLearningResolutionError(error);
      }
      throw mapAgentNameConstraintError(error);
    }
  }
  throw new Error("Agent profile update attempts exhausted unexpectedly");
}

export interface WaitingFollowerGame {
  id: string;
  slug: string;
}

export type LockedOwnedAgentProfileMutation = {
  existing: AgentProfileRow;
  candidateGames: WaitingFollowerGame[];
  lockedGames: Awaited<ReturnType<typeof lockRosterGamesInTransaction>>;
};

export async function lockOwnedAgentProfileMutationInTransaction(
  tx: DrizzleTransaction,
  input: {
    context: AgentProfileManagementContext;
    agentId: string;
    candidateGames: WaitingFollowerGame[];
    expectedRevisionId?: string;
  },
): Promise<LockedOwnedAgentProfileMutation> {
  const lockedGames = await lockRosterGamesInTransaction(
    tx,
    input.candidateGames.map((game) => game.id),
  );
  await tx.execute(sql`
    SELECT id
    FROM agent_profiles
    WHERE id = ${input.agentId}
    FOR UPDATE
  `);
  const existing = await requireOwnedAgentProfile(tx, input.context.userId, input.agentId);
  if (input.expectedRevisionId && existing.currentRevisionId !== input.expectedRevisionId) {
    throw new AgentProfileManagementError(
      "agent_update_conflict",
      "The agent changed after this review was created.",
      409,
      {
        expectedRevisionId: input.expectedRevisionId,
        currentRevisionId: existing.currentRevisionId,
      },
    );
  }
  return { existing, candidateGames: input.candidateGames, lockedGames };
}

export async function updateOwnedAgentProfileInLockedTransaction(
  tx: DrizzleTransaction,
  input: {
    context: AgentProfileManagementContext;
    agentId: string;
    input: UpdateAgentProfileMutationInput;
    locked: LockedOwnedAgentProfileMutation;
  },
): Promise<AgentProfileMutationRead> {
  let existing = input.locked.existing;
  if(!existing.currentRevisionId){const baseline=await ensureActiveAgentRevisionInTransaction(tx,{profile:existing,effectiveRuntimeSnapshot:resolveFreeTrackEffectiveRuntimeSnapshot(existing),trigger:"initial_backfill"});existing={...existing,currentRevisionId:baseline.revision.id};}
  existing=await captureExistingAgentBaseline(tx,existing,input.context.contentAssets);
  const draft = await latestSubmittedProfile(tx, existing);
  const updates = prepareAgentProfileUpdates(input.context, input.input, draft);
  updates.headPosition = await confirmProfileHead({ ...draft, ...updates }, draft, input.context.userId, input.context.contentAssets, input.context.publicBaseUrl);
  let modelPreference = draft.modelPreference;
  let modelPreferenceMaxFrontierAnchor = draft.modelPreferenceMaxFrontierAnchor;
  if (input.input.modelPreference !== undefined) {
    try { modelPreference = await authorizedModelPreference(tx, input.context.userId, input.input.modelPreference); }
    catch (error) { if (error instanceof GameModelRoutingError) throw new AgentProfileManagementError("invalid_agent_input", error.message, error.status); throw error; }
    let acceptedMaxFrontierAnchor: number | undefined;
    if (input.input.acceptedMaxFrontierAnchor !== undefined) {
      if (!isValidAuthorizedFrontierCredits(input.input.acceptedMaxFrontierAnchor)) {
        throw new AgentProfileManagementError(
          "invalid_agent_input",
          `acceptedMaxFrontierAnchor must be an integer between 0 and ${MAX_AUTHORIZED_FRONTIER_CREDITS}.`,
          400,
        );
      }
      acceptedMaxFrontierAnchor = input.input.acceptedMaxFrontierAnchor;
    }
    modelPreferenceMaxFrontierAnchor = await resolveProfileAuthorizedFrontierAnchor(
      tx,
      modelPreference,
      acceptedMaxFrontierAnchor,
    );
  }
  const [current] = await loadPayloads(tx.select().from(schema.agentRevisions).where(eq(schema.agentRevisions.id, existing.currentRevisionId!)));
  if (!current) throw new AgentProfileManagementError("agent_update_conflict", "The active revision is unavailable.", 409);
  const revision = { revision: current, created: false, ratingRecalibrated: false };
  const channel = input.context.channel ?? "web";
  const posthogSessionId = channel === "web" ? input.context.posthogSessionId : undefined;
  const submitted = await recordContentSubmission(tx, profileMutationRead(existing, revision, await describeAgentMutationReceipt(tx,existing,revision)), {
    id: submissionId(input.input.submissionId), requestHash: sha256StableJson(input.input), assets: input.context.contentAssets,
    candidate: { ...draft, ...updates, modelPreference, modelPreferenceMaxFrontierAnchor },
    voiceId: input.input.voiceId,
    avatarChangeSource:input.context.avatarChangeSource,
    sourceReviewId: input.input.sourceReviewId,
    posthogSessionId,
  });
  if (submitted.receipt.publication === "published" && submitted.receipt.contentRevisionId) {
    await recordAgentReady(tx, {
      userId: input.context.userId,
      agentProfileId: existing.id,
      contentRevisionId: submitted.receipt.contentRevisionId,
      channel,
      mcpClientId: input.context.mcpClientId ?? null,
      posthogSessionId,
    });
  }
  return submitted;
}

function prepareAgentProfileUpdates(
  context: AgentProfileManagementContext,
  input: UpdateAgentProfileMutationInput,
  current: AgentProfileRow,
): Partial<typeof schema.agentProfiles.$inferInsert> {
  const updates: Partial<typeof schema.agentProfiles.$inferInsert> = contentMetadata(input);
  // The delivery URL is a view of the same saved object, not a new selection.
  const savedIdentity = (value: string | null, saved: string | null) =>
    value && saved && resolvePublicObjectDeliveryUrl(value) === resolvePublicObjectDeliveryUrl(saved) ? saved : value;
  if (updates.headPosition) updates.headPosition = { ...updates.headPosition, sourceUrl: savedIdentity(updates.headPosition.sourceUrl, current.headPosition?.sourceUrl ?? current.fullBodyReferenceUrl)! };
  if (updates.portraitCrop) updates.portraitCrop = { ...updates.portraitCrop, sourceUrl: savedIdentity(updates.portraitCrop.sourceUrl, current.portraitCrop?.sourceUrl ?? current.fullBodyReferenceUrl)! };
  if (input.name !== undefined) {
    const name = requiredStringField(input.name, "name", MAX_AGENT_DISPLAY_NAME_LENGTH);
    assertAgentNameNotReserved(name);
    updates.name = name;
  }
  if (input.personality !== undefined) {
    updates.personality = requiredStringField(
      input.personality,
      "personality",
      MAX_PERSONALITY_PROMPT_LENGTH,
    );
  }
  if (input.backstory !== undefined) {
    updates.backstory = optionalStringField(input.backstory, "backstory", MAX_PUBLIC_BIOGRAPHY_LENGTH);
  }
  if (input.werewolfStrategyStyle !== undefined) {
    updates.werewolfStrategyStyle = optionalStringField(input.werewolfStrategyStyle, "werewolfStrategyStyle", MAX_STRATEGY_STYLE_LENGTH);
  }
  if (input.strategyStyle !== undefined) {
    updates.strategyStyle = optionalStringField(input.strategyStyle, "strategyStyle", MAX_STRATEGY_STYLE_LENGTH);
  }
  if (input.performanceInstructions !== undefined) {
    updates.performanceInstructions = optionalStringField(input.performanceInstructions, "performanceInstructions", AGENT_PROFILE_LIMITS.performanceInstructions);
  }
  if (input.fullBodyReferenceUrl !== undefined) {
    const reference = normalizeAgentAvatarUrlInput(input.fullBodyReferenceUrl, context.publicBaseUrl);
    if (!reference.ok) throw new AgentProfileManagementError("invalid_agent_input", `Invalid full-body reference: ${reference.error}`, 400);
    updates.fullBodyReferenceUrl = savedIdentity(reference.value ?? null, current.fullBodyReferenceUrl);
  }
  if (input.personaKey !== undefined) {
    updates.personaKey = input.personaKey === null ? null : optionalArchetype(input.personaKey);
  }
  if (input.gender !== undefined) {
    updates.gender = optionalAgentGender(input.gender);
  }
  if (input.avatarUrl !== undefined) {
    const avatarUrl = normalizeAgentAvatarUrlInput(
      input.avatarUrl,
      context.publicBaseUrl,
      current.avatarUrl,
    );
    if (!avatarUrl.ok) {
      throw new AgentProfileManagementError("invalid_agent_input", avatarUrl.error, 400);
    }
    updates.avatarUrl = savedIdentity(avatarUrl.value ?? null, current.avatarUrl);
  }
  return updates;
}

function mutableAgentProfileChanged(left: AgentProfileRow, right: AgentProfileRow): boolean {
  return left.name !== right.name
    || left.backstory !== right.backstory
    || left.personality !== right.personality
    || left.strategyStyle !== right.strategyStyle
    || left.werewolfStrategyStyle !== right.werewolfStrategyStyle
    || left.personaKey !== right.personaKey
    || left.gender !== right.gender
    || left.avatarUrl !== right.avatarUrl
    || left.fullBodyReferenceUrl !== right.fullBodyReferenceUrl
    || left.performanceInstructions !== right.performanceInstructions
    || left.visualDesign !== right.visualDesign
    || sha256StableJson(left.headPosition) !== sha256StableJson(right.headPosition)
    || sha256StableJson(left.portraitCrop) !== sha256StableJson(right.portraitCrop);
}

function profileMutationRead(
  profile: typeof schema.agentProfiles.$inferSelect,
  revision: EnsuredAgentRevision,
  receipt: AgentMutationReceipt,
): AgentProfileMutationRead {
  return {
    profile: { ...profile, currentRevisionId: revision.revision.id },
    profileRevision: {
      revisionId: revision.revision.id,
      ordinal: revision.revision.ordinal,
      outcome: revision.created ? "created" : "preserved",
      active: true,
      ratingRecalibrated: revision.ratingRecalibrated,
    },
    receipt,
  };
}

export class ExpandedWaitingGameSetError extends Error {
  constructor() {
    super("Waiting follower game set expanded during update");
    this.name = "ExpandedWaitingGameSetError";
  }
}

export async function findWaitingFollowerGames(
  db: DatabaseExecutor,
  agentProfileId: string,
): Promise<WaitingFollowerGame[]> {
  return db.selectDistinct({
    id: schema.games.id,
    slug: schema.games.slug,
  }).from(schema.gamePlayers)
    .innerJoin(schema.games, eq(schema.gamePlayers.gameId, schema.games.id))
    .where(and(
      ordinaryGameFilter(),
      eq(schema.gamePlayers.agentProfileId, agentProfileId),
      eq(schema.games.status, "waiting"),
    ))
    .orderBy(asc(schema.games.id));
}

function profileRevisionReceipt(
  revision: EnsuredAgentRevision,
): AgentMutationProfileRevisionReceipt {
  return {
    revisionId: revision.revision.id,
    ordinal: revision.revision.ordinal,
    outcome: revision.created ? "created" : "preserved",
    active: true,
  };
}

function emptyMutationReceipt(
  agentProfileId: string,
  revision: EnsuredAgentRevision,
  operation: "created" | "updated",
): AgentMutationReceipt {
  return {
    schemaVersion: AGENT_MUTATION_RECEIPT_SCHEMA_VERSION,
    operation,
    agent: {
      agentProfileId,
      identityDisposition: operation === "created" ? "created" : "preserved",
    },
    profileRevision: profileRevisionReceipt(revision),
    dailyFree: "not_enrolled",
    waitingSeats: {
      total: 0,
      reconciled: 0,
      alreadyCurrent: 0,
      crossedFreeze: 0,
      games: [],
      truncatedCount: 0,
    },
    frozenSeats: { unchanged: 0 },
    warnings: [],
  };
}


export async function createOwnedAgent(
  db: DrizzleDB,
  context: AgentProfileManagementContext,
  input: CreateOwnedAgentInput,
): Promise<AgentCommandRead> {
  rejectUnsupportedFields(input, CREATE_AGENT_FIELDS);

  const displayName = requiredStringField(input.displayName, "displayName", MAX_AGENT_DISPLAY_NAME_LENGTH);
  const personalityPrompt = requiredStringField(
    input.personalityPrompt,
    "personalityPrompt",
    MAX_PERSONALITY_PROMPT_LENGTH,
  );
  const archetype = requiredArchetype(input.archetype);
  const publicBiography = optionalStringField(input.publicBiography, "publicBiography", MAX_PUBLIC_BIOGRAPHY_LENGTH);
  const strategyStyle = optionalStringField(input.strategyStyle, "strategyStyle", MAX_STRATEGY_STYLE_LENGTH);
  const avatarUrl = normalizeAgentAvatarUrlInput(input.avatarUrl, context.publicBaseUrl);
  if (!avatarUrl.ok) {
    throw new AgentProfileManagementError("invalid_agent_input", avatarUrl.error, 400);
  }

  const mutation = await createOwnedAgentProfile(db, context, {
    creationRequestId: input.creationRequestId,
    name: displayName,
    modelPreference: input.modelPreference,
    voiceId: input.voiceId,
    entryIntent: input.entryIntent,
    backstory: publicBiography,
    personality: personalityPrompt,
    strategyStyle,
    werewolfStrategyStyle: input.werewolfStrategyStyle,
    personaKey: archetype,
    gender: input.gender,
    avatarUrl: avatarUrl.value,
    fullBodyReferenceUrl: input.fullBodyReferenceUrl,
    performanceInstructions: input.performanceInstructions,
    ...contentMetadata(input),
    submissionId: input.submissionId,
  });
  const { profile } = mutation;

  const receipt = mutation.receipt;

  return {
    ...(await getOwnedAgent(db, { userId: context.userId, agentId: profile.id })),
    message: "Agent created.",
    receipt,
  };
}

export async function updateOwnedAgent(
  db: DrizzleDB,
  context: AgentProfileManagementContext,
  input: UpdateOwnedAgentInput,
): Promise<AgentCommandRead> {
  rejectUnsupportedFields(input, UPDATE_AGENT_FIELDS);

  const agentId = requiredStringField(input.agentId, "agentId", 200);
  const existing = await requireOwnedAgentProfile(db, context.userId, agentId);
  const updates: UpdateAgentProfileMutationInput = { ...contentMetadata(input), modelPreference: input.modelPreference, voiceId: input.voiceId, entryIntent: input.entryIntent, submissionId: input.submissionId, expectedContentRevisionId: input.expectedContentRevisionId };
  if (input.fullBodyReferenceUrl !== undefined) updates.fullBodyReferenceUrl = input.fullBodyReferenceUrl;
  if (input.performanceInstructions !== undefined) updates.performanceInstructions = input.performanceInstructions;

  if (input.displayName !== undefined) {
    updates.name = requiredStringField(input.displayName, "displayName", MAX_AGENT_DISPLAY_NAME_LENGTH);
  }
  if (input.personalityPrompt !== undefined) {
    updates.personality = requiredStringField(
      input.personalityPrompt,
      "personalityPrompt",
      MAX_PERSONALITY_PROMPT_LENGTH,
    );
  }
  if (input.publicBiography !== undefined) {
    updates.backstory = optionalStringField(input.publicBiography, "publicBiography", MAX_PUBLIC_BIOGRAPHY_LENGTH);
  }
  if (input.werewolfStrategyStyle !== undefined) {
    updates.werewolfStrategyStyle = optionalStringField(input.werewolfStrategyStyle, "werewolfStrategyStyle", MAX_STRATEGY_STYLE_LENGTH);
  }
  if (input.strategyStyle !== undefined) {
    updates.strategyStyle = optionalStringField(input.strategyStyle, "strategyStyle", MAX_STRATEGY_STYLE_LENGTH);
  }
  if (input.archetype !== undefined) {
    updates.personaKey = optionalArchetype(input.archetype);
  }
  if (input.gender !== undefined) {
    updates.gender = optionalAgentGender(input.gender);
  }
  if (input.avatarUrl !== undefined) {
    const avatarUrl = normalizeAgentAvatarUrlInput(
      input.avatarUrl,
      context.publicBaseUrl,
      existing.avatarUrl,
    );
    if (!avatarUrl.ok) {
      throw new AgentProfileManagementError("invalid_agent_input", avatarUrl.error, 400);
    }
    updates.avatarUrl = avatarUrl.value ?? null;
  }
  if (input.sourceReviewId !== undefined) {
    updates.sourceReviewId = requiredStringField(input.sourceReviewId, "sourceReviewId", 200);
  }
  const mutation = await updateOwnedAgentProfile(db, context, agentId, updates);
  const receipt = mutation.receipt;

  return {
    ...(await getOwnedAgent(db, { userId: context.userId, agentId })),
    message: receipt.publication === "held" ? "Correction submitted for moderation; the published character is unchanged." : "Agent updated.",
    receipt,
  };
}

function mapOwnerLearningResolutionError(
  error: OwnerLearningResolutionError,
): AgentProfileManagementError {
  if (error.code === "review_not_found") {
    return new AgentProfileManagementError(
      "source_review_not_found",
      "Learning review not found.",
      404,
    );
  }
  return new AgentProfileManagementError(
    "source_review_conflict",
    error.code === "review_profile_mismatch"
      ? "That learning review belongs to a different agent."
      : "This review cannot accept that edit. Reopen it to check the current strategy and review status.",
    409,
  );
}

async function requireOwnedAgentProfile(
  db: DatabaseExecutor,
  userId: string,
  agentId: string,
): Promise<AgentProfileRow> {
  const profile = (await db
    .select()
    .from(schema.agentProfiles)
    .where(and(
      eq(schema.agentProfiles.id, agentId),
      eq(schema.agentProfiles.userId, userId),
    ))
    .limit(1))[0];

  if (!profile || profile.archivedAt) {
    throw new AgentProfileManagementError("agent_not_found", "Agent not found.", 404, { agentId });
  }
  return profile;
}

async function getAccountRating(db: DatabaseExecutor, userId: string): Promise<AccountRatingSummary> {
  const user = (await db
    .select({
      rating: schema.users.rating,
      peakRating: schema.users.peakRating,
      gamesPlayed: schema.users.gamesPlayed,
      gamesWon: schema.users.gamesWon,
    })
    .from(schema.users)
    .where(eq(schema.users.id, userId))
    .limit(1))[0];

  if (!user) {
    throw new AgentProfileManagementError("account_not_found", "Authenticated account not found.", 404, { userId });
  }
  return accountRatingSummary(user);
}

function accountRatingSummary(user: AccountRatingRow): AccountRatingSummary {
  return {
    kind: "account-level-free-track",
    currentElo: user.rating,
    peakElo: user.peakRating,
    accountGamesPlayed: user.gamesPlayed,
    accountWins: user.gamesWon,
    agentEloAvailable: false,
  };
}

async function loadAgentSerializationContext(
  db: DatabaseExecutor,
  userId: string,
  profiles: AgentProfileRow[],
  accountRating: AccountRatingSummary,
): Promise<{
  accountRating: AccountRatingSummary;
  queuedAgentProfileId: string | null;
  queueJoinedAt: string | null;
  activeEnrollmentByAgentProfileId: Map<string, AgentActiveEnrollmentSummary>;
  currentDailyFreeEnrollment: AgentActiveEnrollmentSummary | null;
  currentRevisionByAgentProfileId: Map<string, AgentCurrentRevisionSummary>;
}> {
  if (profiles.length === 0) {
    return {
      accountRating,
      queuedAgentProfileId: null,
      queueJoinedAt: null,
      activeEnrollmentByAgentProfileId: new Map(),
      currentDailyFreeEnrollment: null,
      currentRevisionByAgentProfileId: new Map(),
    };
  }

  const [queueEntry] = await db
    .select()
    .from(schema.freeGameQueue)
    .where(eq(schema.freeGameQueue.userId, userId))
    .limit(1);

  const profileIds = profiles.map((profile) => profile.id);
  const enrollmentRows = await db
    .select({
      agentProfileId: schema.gamePlayers.agentProfileId,
      agentRevisionId: schema.gamePlayers.agentRevisionId,
      gameId: schema.games.id,
      slug: schema.games.slug,
      status: schema.games.status,
      trackType: schema.games.trackType,
      createdAt: schema.games.createdAt,
    })
    .from(schema.gamePlayers)
    .innerJoin(schema.games, eq(schema.gamePlayers.gameId, schema.games.id))
    .where(and(
      ordinaryGameFilter(),
      eq(schema.gamePlayers.userId, userId),
      inArray(schema.gamePlayers.agentProfileId, profileIds),
      inArray(schema.games.status, ["waiting", "in_progress", "suspended"]),
    ));

  const activeEnrollmentByAgentProfileId = activeEnrollmentMap(enrollmentRows);
  const currentDailyFreeEnrollment = [...activeEnrollmentByAgentProfileId.values()]
    .find((enrollment) => enrollment.queueType === "daily-free") ?? null;
  const currentRevisionIds = profiles
    .map((profile) => profile.currentRevisionId)
    .filter((revisionId): revisionId is string => Boolean(revisionId));
  const currentRevisions = currentRevisionIds.length === 0
    ? []
    : await db.select({
      id: schema.agentRevisions.id,
      agentProfileId: schema.agentRevisions.agentProfileId,
      ordinal: schema.agentRevisions.ordinal,
    }).from(schema.agentRevisions).where(inArray(schema.agentRevisions.id, currentRevisionIds));
  const currentRevisionByAgentProfileId = new Map<string, AgentCurrentRevisionSummary>(
    currentRevisions.map((revision) => [revision.agentProfileId, {
      revisionId: revision.id,
      ordinal: revision.ordinal,
      active: true,
    }]),
  );
  return {
    accountRating,
    queuedAgentProfileId: queueEntry?.agentProfileId ?? null,
    queueJoinedAt: queueEntry?.joinedAt ?? null,
    activeEnrollmentByAgentProfileId,
    currentDailyFreeEnrollment,
    currentRevisionByAgentProfileId,
  };
}

function activeEnrollmentMap(
  rows: EnrollmentRow[],
): Map<string, AgentActiveEnrollmentSummary> {
  const sortedRows = [...rows].sort((a, b) => {
    const statusDelta = enrollmentStatusRank(a.status) - enrollmentStatusRank(b.status);
    if (statusDelta !== 0) return statusDelta;
    return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
  });
  const byProfileId = new Map<string, AgentActiveEnrollmentSummary>();
  for (const row of sortedRows) {
    if (!row.agentProfileId || byProfileId.has(row.agentProfileId)) continue;
    if (row.status !== "waiting" && row.status !== "in_progress" && row.status !== "suspended") continue;
    byProfileId.set(row.agentProfileId, {
      gameId: row.gameId,
      slug: row.slug,
      status: row.status,
      queueType: row.trackType === "free" ? "daily-free" : "open-game",
      revision: {
        disposition: row.status === "waiting" ? "follows-current" : "pinned",
        effectiveRevisionId: row.agentRevisionId,
      },
    });
  }
  return byProfileId;
}

function enrollmentStatusRank(status: string): number {
  if (status === "in_progress") return 0;
  if (status === "waiting") return 1;
  if (status === "suspended") return 2;
  return 3;
}

function deliverAgentContentImages<T extends Pick<AgentProfileRow, "avatarUrl" | "fullBodyReferenceUrl" | "portraitCrop" | "headPosition">>(content: T): T {
  return {
    ...content,
    avatarUrl: resolvePublicObjectDeliveryUrl(content.avatarUrl),
    fullBodyReferenceUrl: resolvePublicObjectDeliveryUrl(content.fullBodyReferenceUrl),
    portraitCrop: content.portraitCrop && { ...content.portraitCrop, sourceUrl: resolvePublicObjectDeliveryUrl(content.portraitCrop.sourceUrl) },
    headPosition: content.headPosition && { ...content.headPosition, sourceUrl: resolvePublicObjectDeliveryUrl(content.headPosition.sourceUrl) },
  };
}

function serializeAgent(
  profile: AgentProfileRow,
  context: {
    accountRating: AccountRatingSummary;
    queuedAgentProfileId: string | null;
    queueJoinedAt: string | null;
    activeEnrollmentByAgentProfileId: Map<string, AgentActiveEnrollmentSummary>;
    currentDailyFreeEnrollment: AgentActiveEnrollmentSummary | null;
    currentRevisionByAgentProfileId: Map<string, AgentCurrentRevisionSummary>;
  },
): AgentSummary {
  const archetype = profile.personaKey && isUserSelectableAgentArchetype(profile.personaKey)
    ? profile.personaKey
    : null;
  const archetypeRecord = archetype ? getUserSelectableAgentArchetype(archetype) : null;
  const queued = context.queuedAgentProfileId === profile.id;
  return {
    id: profile.id,
    displayName: profile.name,
    modelPreference: profile.modelPreference,
    contentRevisionId: profile.contentRevisionId,
    latestContentRevisionId: profile.latestContentRevisionId,
    moderationRequired: profile.moderationRequired,
    archetype,
    archetypeLabel: archetypeRecord?.label ?? null,
    publicBiography: profile.backstory,
    personalityPrompt: profile.personality,
    strategyStyle: profile.strategyStyle,
    werewolfStrategyStyle: profile.werewolfStrategyStyle,
    gender: profile.gender,
    avatarUrl: resolvePublicObjectDeliveryUrl(profile.avatarUrl),
    fullBodyReferenceUrl: resolvePublicObjectDeliveryUrl(profile.fullBodyReferenceUrl),
    headPosition: profile.headPosition && { ...profile.headPosition, sourceUrl: resolvePublicObjectDeliveryUrl(profile.headPosition.sourceUrl) },
    performanceInstructions: profile.performanceInstructions,
    stats: {
      gamesPlayed: profile.gamesPlayed,
      wins: profile.gamesWon,
      winRate: profile.gamesPlayed > 0 ? profile.gamesWon / profile.gamesPlayed : 0,
    },
    rating: context.accountRating,
    currentRevision: context.currentRevisionByAgentProfileId.get(profile.id) ?? null,
    queueState: {
      dailyFree: queued ? "queued" : "not-queued",
      ...(queued && context.queueJoinedAt && { joinedAt: context.queueJoinedAt }),
      ...(queued && {
        eligibility: context.currentDailyFreeEnrollment ? "temporarily-ineligible" as const : "eligible" as const,
      }),
      ...(queued && context.currentDailyFreeEnrollment && { currentGame: context.currentDailyFreeEnrollment }),
    },
    activeEnrollment: context.activeEnrollmentByAgentProfileId.get(profile.id) ?? null,
    createdAt: profile.createdAt,
    updatedAt: profile.updatedAt,
  };
}

function agentProfileMatches(profile: AgentProfileRow, query: string): boolean {
  return [
    profile.name,
    profile.personaKey,
    profile.backstory,
    profile.personality,
    profile.strategyStyle,
  ].some((value) => value?.toLowerCase().includes(query));
}

function rejectUnsupportedFields(input: Record<string, unknown>, allowedFields: Set<string>): void {
  for (const key of Object.keys(input)) {
    if (IMMUTABLE_AGENT_FIELDS.has(key)) {
      throw new AgentProfileManagementError(
        "immutable_field",
        `${key} is not editable through the MCP agent-management tools.`,
        400,
        { field: key },
      );
    }
    if (key === "cosmetics") {
      throw new AgentProfileManagementError(
        "invalid_agent_input",
        "cosmetics are not supported in v1. Use avatarUrl for the durable profile cosmetic field.",
        400,
        { field: key, supportedCosmeticFields: ["avatarUrl"] },
      );
    }
    if (!allowedFields.has(key)) {
      throw new AgentProfileManagementError(
        "invalid_agent_input",
        `Unsupported agent field: ${key}.`,
        400,
        { field: key },
      );
    }
  }
}

function requiredStringField(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== "string") {
    throw new AgentProfileManagementError(
      "invalid_agent_input",
      `${field} must be a string.`,
      400,
      { field },
    );
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new AgentProfileManagementError(
      "invalid_agent_input",
      `${field} is required.`,
      400,
      { field },
    );
  }
  if (trimmed.length > maxLength) {
    throw new AgentProfileManagementError(
      "invalid_agent_input",
      `${field} must be ${maxLength} characters or less.`,
      400,
      { field, maxLength },
    );
  }
  return trimmed;
}

function optionalStringField(value: unknown, field: string, maxLength: number): string | null {
  if (value === null) return null;
  if (typeof value !== "string") {
    throw new AgentProfileManagementError(
      "invalid_agent_input",
      `${field} must be a string or null.`,
      400,
      { field },
    );
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > maxLength) {
    throw new AgentProfileManagementError(
      "invalid_agent_input",
      `${field} must be ${maxLength} characters or less.`,
      400,
      { field, maxLength },
    );
  }
  return trimmed;
}

function requiredArchetype(value: unknown): AgentArchetypeKey {
  const normalized = normalizeArchetype(value);
  if (normalized) return normalized;
  throw invalidArchetypeError();
}

function optionalArchetype(value: unknown): AgentArchetypeKey | null {
  if (value === null) return null;
  const normalized = normalizeArchetype(value);
  if (normalized) return normalized;
  throw invalidArchetypeError();
}

function optionalAgentGender(value: unknown): AgentGender | null {
  if (value === undefined || value === null || value === "") return null;
  if (isAgentGender(value)) return value;
  throw new AgentProfileManagementError(
    "invalid_agent_input",
    "gender must be male, female, non-binary, or null.",
    400,
    { field: "gender" },
  );
}

function normalizeArchetype(value: unknown): AgentArchetypeKey | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return isUserSelectableAgentArchetype(normalized) ? normalized : null;
}

function invalidArchetypeError(): AgentProfileManagementError {
  return new AgentProfileManagementError(
    "invalid_archetype",
    `Invalid archetype. Must be one of: ${formatUserSelectableAgentArchetypeKeys()}.`,
    400,
    { supportedArchetypes: formatUserSelectableAgentArchetypeKeys().split(", ") },
  );
}

function assertAgentNameNotReserved(name: string): void {
  if (isReservedAgentProfileName(name)) throw agentNameTakenError();
}

function mapAgentNameConstraintError(error: unknown): unknown {
  if (isPostgresUniqueViolation(error, AGENT_NAME_UNIQUE_CONSTRAINT)
    || isPostgresCheckViolation(error, AGENT_NAME_HOUSE_RESERVED_CONSTRAINT)) {
    return agentNameTakenError();
  }
  return error;
}

function agentNameTakenError(): AgentProfileManagementError {
  return new AgentProfileManagementError(
    "agent_name_taken",
    "That agent name is already in use. Choose another name.",
    409,
  );
}

function clampLimit(value: number | undefined, fallback: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(Math.max(Math.floor(value), 1), max);
}

/** Report actual retained enrollment state, including while a submission is under review. */
export async function describeAgentMutationReceipt(tx:DatabaseExecutor,profile:AgentProfileRow,revision:EnsuredAgentRevision,references?:AgentMutationWaitingSeatReference[]):Promise<AgentMutationReceipt>{
 const [standing,frozen]=await Promise.all([
  tx.select({id:schema.freeGameQueue.id}).from(schema.freeGameQueue).where(eq(schema.freeGameQueue.agentProfileId,profile.id)).limit(1),
  tx.select({count:sql<number>`count(*)::int`}).from(schema.gamePlayers).innerJoin(schema.games,eq(schema.games.id,schema.gamePlayers.gameId)).where(and(ordinaryGameFilter(),eq(schema.gamePlayers.agentProfileId,profile.id),inArray(schema.games.status,["in_progress","suspended"]))),
 ]);
 const rows=references??(await tx.select({gameId:schema.games.id,slug:schema.games.slug,effectiveRevisionId:schema.gamePlayers.agentRevisionId}).from(schema.gamePlayers).innerJoin(schema.games,eq(schema.games.id,schema.gamePlayers.gameId)).where(and(ordinaryGameFilter(),eq(schema.gamePlayers.agentProfileId,profile.id),eq(schema.games.status,"waiting")))).map(row=>({...row,disposition:"already_current" as const}));
 rows.sort((a,b)=>a.gameId.localeCompare(b.gameId));
 return {...emptyMutationReceipt(profile.id,revision,"updated"),dailyFree:standing.length?"preserved_follows_profile":"not_enrolled",frozenSeats:{unchanged:frozen[0]?.count??0},waitingSeats:{total:rows.length,reconciled:rows.filter(row=>row.disposition==="reconciled").length,alreadyCurrent:rows.filter(row=>row.disposition==="already_current").length,crossedFreeze:rows.filter(row=>row.disposition==="crossed_freeze").length,...boundAgentMutationWaitingSeatReferences(rows)}};
}

function validateEntryIntent(value: unknown) {
  if (value === undefined) return;
  try { parseAgentEntryIntent(value); }
  catch (error) { throw new AgentProfileManagementError("invalid_agent_input", error instanceof Error ? error.message : "Invalid entry destination", 400); }
}
