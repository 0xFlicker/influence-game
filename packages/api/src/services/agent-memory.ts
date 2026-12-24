import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, or, sql } from "drizzle-orm";
import OpenAI from "openai";
import {
  AGENT_MEMORY_MAX_NOTE_CHARS,
  AGENT_MEMORY_MAX_PLAYBOOK_NOTES,
  AGENT_MEMORY_PASS1_JSON_SCHEMA,
  AGENT_MEMORY_PASS2_QUOTE_JSON_SCHEMA,
  AGENT_MEMORY_PUBLIC_IMPACT_JSON_SCHEMA,
  decodeAgentMemoryPass1Output,
  decodeAgentMemoryPass2QuotesOutput,
  decodeAgentMemoryPublicImpactOutput,
  emptyAgentMemoryNotebook,
  formatCrossGameMemoryPrompt,
  mergeAgentMemoryPass1,
  mergeAgentMemoryPublicQuotes,
  normalizeAgentMemoryNotebook,
  selectStandoutOpponentsForQuotes,
  type AgentMemoryGameKind,
  type AgentMemoryNotebookDocument,
  type AgentMemoryPlaybookNote,
  type AgentMemoryPublicQuote,
} from "@influence/engine/agent-memory-contract";
import {
  AwsOidcAuthError,
  DEFAULT_OPENAI_API_BASE_URL,
  OPENAI_WIF_SENTINEL_API_KEY,
  createOpenAIOidcFetch,
  resolveOpenAIOidcConfig,
  withPreDispatchAuthTracking,
  type AwsOidcAuthRuntimeOptions,
} from "@influence/engine/aws-oidc-auth";
import { housePortraitUrl } from "@influence/engine/house-character-art";
import { operationalError } from "@influence/engine/operational-errors";
import type { WerewolfEvent, WerewolfPlayer } from "@influence/engine/werewolf/types";
import type { DrizzleDB } from "../db/index.js";
import { schema } from "../db/index.js";
import { userHasAnyRole } from "../db/rbac.js";
import type { AgentMemoryCompactionJobStatus } from "../db/agent-memory-schema.js";
import { SCREENING_MODERATION_MODEL } from "./agent-screening-policy.js";
import { fireAndForgetAsyncJob } from "./cloud-job-dispatcher.js";
import { isViewerGame, storedGameVisibility } from "./game-visibility.js";
import { loadPayloads, storeFields } from "./payload-storage.js";
import { refreshPublicProjectionsBestEffort } from "./public-read-projections.js";
import { hasActiveGameMasterSubscription } from "./stripe-billing.js";
import { isAuthorizedSystemTranscriptRow } from "./transcript-visibility-policy.js";

export const AGENT_MEMORY_COMPACTION_MODEL = "gpt-6.1-terra";
const AGENT_MEMORY_MAX_ATTEMPTS = 3;
const AGENT_MEMORY_LEASE_MS = 120_000;
const MAX_EVIDENCE_TRANSCRIPT_CHARS = 7_500;

type SelectDb = Pick<DrizzleDB, "select">;
type WriteTx = Pick<DrizzleDB, "select" | "insert" | "update" | "delete" | "execute">;

export class AgentMemoryError extends Error {
  constructor(
    readonly code:
      | "not_found"
      | "forbidden"
      | "game_master_required"
      | "memory_disabled"
      | "invalid_input"
      | "game_not_eligible",
    message: string,
    readonly status: 400 | 403 | 404 | 409 = 400,
  ) {
    super(message);
    this.name = "AgentMemoryError";
  }
}

export interface AgentMemoryEntitlement {
  entitled: boolean;
  hasGameMasterPass: boolean;
  privileged: boolean;
}

export async function resolveAgentMemoryEntitlement(
  db: SelectDb,
  userId: string,
): Promise<AgentMemoryEntitlement> {
  const [privileged, hasGameMasterPass] = await Promise.all([
    userHasAnyRole(db, userId, ["admin", "sysop"]),
    hasActiveGameMasterSubscription(db, userId),
  ]);
  return {
    entitled: privileged || hasGameMasterPass,
    hasGameMasterPass,
    privileged,
  };
}

export function agentMemoryCompactionJobId(
  agentProfileId: string,
  gameId: string,
): string {
  return `mem-compact:${agentProfileId}:${gameId}`;
}

async function assertAgentOwnerOrAdmin(
  db: SelectDb,
  agentProfileId: string,
  actorUserId: string,
) {
  const [profile] = await db
    .select({
      id: schema.agentProfiles.id,
      userId: schema.agentProfiles.userId,
      name: schema.agentProfiles.name,
      memoryAutoApply: schema.agentProfiles.memoryAutoApply,
      publicImpressionsEnabled: schema.agentProfiles.publicImpressionsEnabled,
    })
    .from(schema.agentProfiles)
    .where(eq(schema.agentProfiles.id, agentProfileId))
    .limit(1);
  if (!profile) {
    throw new AgentMemoryError("not_found", "Agent profile not found.", 404);
  }
  if (profile.userId !== actorUserId) {
    const isAdmin = await userHasAnyRole(db, actorUserId, ["admin", "sysop"]);
    if (!isAdmin) {
      throw new AgentMemoryError("forbidden", "You do not own this agent.", 403);
    }
  }
  return profile;
}

export async function loadNotebookDocumentForProfile(
  db: SelectDb,
  agentProfileId: string,
): Promise<{
  row: {
    agentProfileId: string;
    ownerUserId: string;
    version: number;
    compactedGameCount: number;
    pendingInfluenceCount: number;
    pendingWerewolfCount: number;
    lastCompactedGameId: string | null;
    lastCompactedAt: string | null;
    createdAt: string;
    updatedAt: string;
  } | null;
  document: AgentMemoryNotebookDocument;
}> {
  const rows = await loadPayloads(
    db
      .select()
      .from(schema.agentMemoryNotebooks)
      .where(eq(schema.agentMemoryNotebooks.agentProfileId, agentProfileId))
      .limit(1),
  );
  const row = rows[0] ?? null;
  if (!row) {
    return { row: null, document: emptyAgentMemoryNotebook() };
  }
  const normalized = normalizeAgentMemoryNotebook(row.notebook);
  return {
    row: {
      agentProfileId: row.agentProfileId,
      ownerUserId: row.ownerUserId,
      version: row.version,
      compactedGameCount: row.compactedGameCount,
      pendingInfluenceCount: row.pendingInfluenceCount,
      pendingWerewolfCount: row.pendingWerewolfCount,
      lastCompactedGameId: row.lastCompactedGameId,
      lastCompactedAt: row.lastCompactedAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    },
    document: normalized,
  };
}

/**
 * Returns agent profile IDs whose persisted public cast notes reference any of
 * the given opponent profile IDs, so opponent visibility/moderation/artwork
 * changes can invalidate those quoting agents' cached public snapshots.
 */
export async function listQuotingAgentIdsForOpponents(
  db: SelectDb,
  opponentProfileIds: readonly string[],
): Promise<string[]> {
  const uniqueOpponents = [...new Set(opponentProfileIds.filter(Boolean))];
  if (uniqueOpponents.length === 0) return [];
  const rows = await db
    .select({ agentProfileId: schema.agentMemoryPublicQuoteOpponents.agentProfileId })
    .from(schema.agentMemoryPublicQuoteOpponents)
    .where(inArray(schema.agentMemoryPublicQuoteOpponents.opponentProfileId, uniqueOpponents));
  return [...new Set(rows.map((r) => r.agentProfileId))];
}

/**
 * Canonical lock order for all agent-memory transactions (F-015, F-021):
 * 1. Lock `agent_profiles(id)` FOR KEY SHARE so every notebook/quote-index FK check
 *    orders cleanly behind callers holding `FOR UPDATE` on `agent_profiles`
 *    (coaching apply, profile edit, screening publication, settings update).
 * 2. Acquire `pg_advisory_xact_lock('agent-memory', agentProfileId)`.
 */
async function acquireAgentMemoryLocks(
  tx: WriteTx,
  agentProfileId: string,
): Promise<void> {
  await tx.execute(
    sql`SELECT id FROM agent_profiles WHERE id = ${agentProfileId} FOR KEY SHARE`,
  );
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext('agent-memory'), hashtext(${agentProfileId}))`,
  );
}

async function lockAndSaveNotebookDocument(
  tx: WriteTx,
  input: {
    agentProfileId: string;
    ownerUserId: string;
    document: AgentMemoryNotebookDocument;
    compactedGameId?: string | null;
    incrementCompactedCount?: boolean;
    nowIso: string;
  },
): Promise<{ version: number; compactedGameCount: number }> {
  await acquireAgentMemoryLocks(tx, input.agentProfileId);

  const [existing] = await tx
    .select({
      version: schema.agentMemoryNotebooks.version,
      v2WriteSeq: schema.agentMemoryNotebooks.v2WriteSeq,
      compactedGameCount: schema.agentMemoryNotebooks.compactedGameCount,
    })
    .from(schema.agentMemoryNotebooks)
    .where(eq(schema.agentMemoryNotebooks.agentProfileId, input.agentProfileId))
    .limit(1);

  const normalized = normalizeAgentMemoryNotebook(input.document);
  const pendingInfluenceCount = normalized.pendingInfluencePlaybook?.length ?? 0;
  const pendingWerewolfCount = normalized.pendingWerewolfPlaybook?.length ?? 0;

  const stored = await storeFields(
    { notebook: normalized },
    { notebook: "json-gzip" },
  );

  const nextVersion = (existing?.version ?? 0) + 1;
  // Monotonic v2 writer sequence enforced by DB trigger 0224 so legacy v1 workers
  // cannot overwrite v2 notebooks during rolling deployments (F-014).
  const nextV2WriteSeq = (existing?.v2WriteSeq ?? 0) + 1;
  const nextCompactedCount =
    (existing?.compactedGameCount ?? 0) + (input.incrementCompactedCount ? 1 : 0);

  if (!existing) {
    await tx.insert(schema.agentMemoryNotebooks).values({
      agentProfileId: input.agentProfileId,
      ownerUserId: input.ownerUserId,
      version: nextVersion,
      v2WriteSeq: nextV2WriteSeq,
      compactedGameCount: nextCompactedCount,
      pendingInfluenceCount,
      pendingWerewolfCount,
      lastCompactedGameId: input.compactedGameId ?? null,
      lastCompactedAt: input.compactedGameId ? input.nowIso : null,
      notebook: stored.notebook,
      createdAt: input.nowIso,
      updatedAt: input.nowIso,
    });
  } else {
    await tx
      .update(schema.agentMemoryNotebooks)
      .set({
        version: nextVersion,
        v2WriteSeq: nextV2WriteSeq,
        compactedGameCount: nextCompactedCount,
        pendingInfluenceCount,
        pendingWerewolfCount,
        ...(input.compactedGameId !== undefined
          ? {
              lastCompactedGameId: input.compactedGameId,
              lastCompactedAt: input.compactedGameId ? input.nowIso : null,
            }
          : {}),
        notebook: stored.notebook,
        updatedAt: input.nowIso,
      })
      .where(eq(schema.agentMemoryNotebooks.agentProfileId, input.agentProfileId));
  }

  // Keep relational opponent reference index synchronized via minimal diff so
  // note-only mutations never churn unchanged quote-opponent rows or FK locks (F-002, F-021).
  const existingOpponentRows = await tx
    .select({ opponentProfileId: schema.agentMemoryPublicQuoteOpponents.opponentProfileId })
    .from(schema.agentMemoryPublicQuoteOpponents)
    .where(eq(schema.agentMemoryPublicQuoteOpponents.agentProfileId, input.agentProfileId));
  const existingOpponentSet = new Set(existingOpponentRows.map((r) => r.opponentProfileId));
  const desiredOpponentSet = new Set(
    (normalized.publicQuotes ?? [])
      .map((q) => q.opponentProfileId)
      .filter((id): id is string => Boolean(id) && id !== input.agentProfileId),
  );
  const removedOpponents = [...existingOpponentSet].filter((id) => !desiredOpponentSet.has(id));
  const addedOpponents = [...desiredOpponentSet].filter((id) => !existingOpponentSet.has(id));

  if (removedOpponents.length > 0) {
    await tx
      .delete(schema.agentMemoryPublicQuoteOpponents)
      .where(
        and(
          eq(schema.agentMemoryPublicQuoteOpponents.agentProfileId, input.agentProfileId),
          inArray(schema.agentMemoryPublicQuoteOpponents.opponentProfileId, removedOpponents),
        ),
      );
  }
  if (addedOpponents.length > 0) {
    const existingProfiles = await tx
      .select({ id: schema.agentProfiles.id })
      .from(schema.agentProfiles)
      .where(inArray(schema.agentProfiles.id, addedOpponents));
    const validAddedOpponents = existingProfiles.map((p) => p.id);
    if (validAddedOpponents.length > 0) {
      await tx
        .insert(schema.agentMemoryPublicQuoteOpponents)
        .values(
          validAddedOpponents.map((opponentProfileId) => ({
            agentProfileId: input.agentProfileId,
            opponentProfileId,
          })),
        )
        .onConflictDoNothing();
    }
  }

  return { version: nextVersion, compactedGameCount: nextCompactedCount };
}

export interface AgentMemoryNotebookView {
  agentProfileId: string;
  agentName: string;
  memoryAutoApply: boolean;
  publicImpressionsEnabled: boolean;
  entitled: boolean;
  hasGameMasterPass: boolean;
  privileged: boolean;
  paused: boolean;
  version: number;
  compactedGameCount: number;
  pendingInfluenceCount: number;
  pendingWerewolfCount: number;
  lastCompactedGameId: string | null;
  lastCompactedAt: string | null;
  notebook: AgentMemoryNotebookDocument;
  recentJobs: Array<{
    id: string;
    gameId: string;
    gameSlug: string | null;
    gameKind: AgentMemoryGameKind;
    status: AgentMemoryCompactionJobStatus;
    attempt: number;
    errorCode: string | null;
    createdAt: string;
    completedAt: string | null;
  }>;
}

export interface AgentMemoryPendingBadge {
  totalPending: number;
  influencePending: number;
  werewolfPending: number;
}

export async function listOwnerPendingMemoryBadges(
  db: SelectDb,
  ownerUserId: string,
): Promise<Record<string, AgentMemoryPendingBadge>> {
  const entitlement = await resolveAgentMemoryEntitlement(db, ownerUserId);
  if (!entitlement.entitled) return {};

  const rows = await db
    .select({
      agentProfileId: schema.agentMemoryNotebooks.agentProfileId,
      pendingInfluenceCount: schema.agentMemoryNotebooks.pendingInfluenceCount,
      pendingWerewolfCount: schema.agentMemoryNotebooks.pendingWerewolfCount,
    })
    .from(schema.agentMemoryNotebooks)
    .where(eq(schema.agentMemoryNotebooks.ownerUserId, ownerUserId));

  const out: Record<string, AgentMemoryPendingBadge> = {};
  for (const row of rows) {
    const totalPending = row.pendingInfluenceCount + row.pendingWerewolfCount;
    if (totalPending > 0) {
      out[row.agentProfileId] = {
        totalPending,
        influencePending: row.pendingInfluenceCount,
        werewolfPending: row.pendingWerewolfCount,
      };
    }
  }
  return out;
}

export async function readAgentMemoryNotebook(
  db: DrizzleDB,
  input: { agentProfileId: string; viewerUserId: string },
): Promise<AgentMemoryNotebookView> {
  const profile = await assertAgentOwnerOrAdmin(
    db,
    input.agentProfileId,
    input.viewerUserId,
  );
  const [entitlement, loaded, jobs] = await Promise.all([
    resolveAgentMemoryEntitlement(db, profile.userId),
    loadNotebookDocumentForProfile(db, profile.id),
    db
      .select({
        id: schema.agentMemoryCompactionJobs.id,
        gameId: schema.agentMemoryCompactionJobs.gameId,
        gameSlug: schema.games.slug,
        gameKind: schema.agentMemoryCompactionJobs.gameKind,
        status: schema.agentMemoryCompactionJobs.status,
        attempt: schema.agentMemoryCompactionJobs.attempt,
        errorCode: schema.agentMemoryCompactionJobs.errorCode,
        createdAt: schema.agentMemoryCompactionJobs.createdAt,
        completedAt: schema.agentMemoryCompactionJobs.completedAt,
      })
      .from(schema.agentMemoryCompactionJobs)
      .leftJoin(
        schema.games,
        eq(schema.games.id, schema.agentMemoryCompactionJobs.gameId),
      )
      .where(eq(schema.agentMemoryCompactionJobs.agentProfileId, profile.id))
      .orderBy(desc(schema.agentMemoryCompactionJobs.createdAt))
      .limit(10),
  ]);

  const pendingInfluenceCount = loaded.document.pendingInfluencePlaybook?.length ?? 0;
  const pendingWerewolfCount = loaded.document.pendingWerewolfPlaybook?.length ?? 0;
  const hasSavedData =
    loaded.document.influencePlaybook.length > 0
    || loaded.document.werewolfPlaybook.length > 0
    || pendingInfluenceCount > 0
    || pendingWerewolfCount > 0
    || (loaded.document.publicQuotes?.length ?? 0) > 0;

  return {
    agentProfileId: profile.id,
    agentName: profile.name,
    memoryAutoApply: profile.memoryAutoApply,
    publicImpressionsEnabled: profile.publicImpressionsEnabled,
    entitled: entitlement.entitled,
    hasGameMasterPass: entitlement.hasGameMasterPass,
    privileged: entitlement.privileged,
    paused: hasSavedData && !entitlement.entitled,
    version: loaded.row?.version ?? 0,
    compactedGameCount: loaded.row?.compactedGameCount ?? 0,
    pendingInfluenceCount,
    pendingWerewolfCount,
    lastCompactedGameId: loaded.row?.lastCompactedGameId ?? null,
    lastCompactedAt: loaded.row?.lastCompactedAt ?? null,
    notebook: loaded.document,
    recentJobs: jobs,
  };
}

export async function updateAgentMemorySettings(
  db: DrizzleDB,
  input: {
    agentProfileId: string;
    actorUserId: string;
    memoryAutoApply?: boolean;
    publicImpressionsEnabled?: boolean;
  },
): Promise<{
  memoryAutoApply: boolean;
  publicImpressionsEnabled: boolean;
  entitled: boolean;
}> {
  const profile = await assertAgentOwnerOrAdmin(
    db,
    input.agentProfileId,
    input.actorUserId,
  );
  const entitlement = await resolveAgentMemoryEntitlement(db, profile.userId);

  if (input.memoryAutoApply !== undefined && !entitlement.entitled) {
    throw new AgentMemoryError(
      "game_master_required",
      "Cross-Game Agent Memory requires an active Game Master Pass.",
      403,
    );
  }
  if (input.publicImpressionsEnabled === true && !entitlement.entitled) {
    throw new AgentMemoryError(
      "game_master_required",
      "Public Profile Impressions require an active Game Master Pass.",
      403,
    );
  }

  const turningOffPublicImpressions = input.publicImpressionsEnabled === false;
  const disablingAutoApply = input.memoryAutoApply === false;
  const nowIso = new Date().toISOString();

  // Canonical lock order (F-015): ALWAYS lock `agent_profiles` row BEFORE acquiring
  // `pg_advisory_xact_lock('agent-memory', profile.id)` so settings updates cannot
  // deadlock with coaching review application or screening publication.
  // Updating only explicitly supplied columns serializes concurrent partial PATCHes
  // on the row lock without overwriting unrelated preferences (F-003).
  const committed = await db.transaction(async (tx) => {
    const patch: {
      updatedAt: string;
      memoryAutoApply?: boolean;
      memoryEnabled?: boolean;
      publicImpressionsEnabled?: boolean;
    } = { updatedAt: nowIso };
    if (input.memoryAutoApply !== undefined) {
      patch.memoryAutoApply = input.memoryAutoApply;
      // Fence in-flight legacy v1 compactors (which gate on memoryEnabled) when an owner
      // disables auto-apply during a mixed-version rollout (F-020).
      if (disablingAutoApply) {
        patch.memoryEnabled = false;
      }
    }
    if (input.publicImpressionsEnabled !== undefined) {
      patch.publicImpressionsEnabled = input.publicImpressionsEnabled;
    }

    const [updatedRow] = await tx
      .update(schema.agentProfiles)
      .set(patch)
      .where(eq(schema.agentProfiles.id, profile.id))
      .returning({
        memoryAutoApply: schema.agentProfiles.memoryAutoApply,
        publicImpressionsEnabled: schema.agentProfiles.publicImpressionsEnabled,
      });

    if (turningOffPublicImpressions || disablingAutoApply) {
      await acquireAgentMemoryLocks(tx, profile.id);
      const { row, document } = await loadNotebookDocumentForProfile(tx, profile.id);
      const shouldWipeQuotes = turningOffPublicImpressions && Boolean(row) && (document.publicQuotes?.length ?? 0) > 0;
      // Atomically materialize/advance the notebook's version and v2_write_seq when disabling
      // auto-apply so any in-flight legacy v1 compactor fails both revision check and trigger 0224 (F-020).
      if (shouldWipeQuotes || disablingAutoApply) {
        await lockAndSaveNotebookDocument(tx, {
          agentProfileId: profile.id,
          ownerUserId: profile.userId,
          document: shouldWipeQuotes
            ? { ...document, publicQuotes: [] }
            : document,
          nowIso,
        });
      }
    }

    return updatedRow ?? {
      memoryAutoApply: profile.memoryAutoApply,
      publicImpressionsEnabled: profile.publicImpressionsEnabled,
    };
  });

  if (input.publicImpressionsEnabled !== undefined) {
    await refreshPublicProjectionsBestEffort(db, {
      kind: "agent_profile_updated",
      agentId: profile.id,
      ownerUserId: profile.userId,
    });
  }

  return {
    memoryAutoApply: committed.memoryAutoApply,
    publicImpressionsEnabled: committed.publicImpressionsEnabled,
    entitled: entitlement.entitled,
  };
}

export async function decideAgentMemoryNote(
  db: DrizzleDB,
  input: {
    agentProfileId: string;
    actorUserId: string;
    gameKind: AgentMemoryGameKind;
    noteId: string;
    decision: "approve" | "dismiss";
  },
): Promise<AgentMemoryNotebookView> {
  const profile = await assertAgentOwnerOrAdmin(
    db,
    input.agentProfileId,
    input.actorUserId,
  );
  if (input.decision === "approve") {
    const entitlement = await resolveAgentMemoryEntitlement(db, profile.userId);
    if (!entitlement.entitled) {
      throw new AgentMemoryError(
        "game_master_required",
        "Approving strategy memory notes requires an active Game Master Pass.",
        403,
      );
    }
  }

  const nowIso = new Date().toISOString();

  await db.transaction(async (tx) => {
    await acquireAgentMemoryLocks(tx, profile.id);
    const { document } = await loadNotebookDocumentForProfile(tx, profile.id);
    const approvedList = input.gameKind === "werewolf"
      ? document.werewolfPlaybook
      : document.influencePlaybook;
    const pendingList = input.gameKind === "werewolf"
      ? (document.pendingWerewolfPlaybook ?? [])
      : (document.pendingInfluencePlaybook ?? []);

    const inPending = pendingList.find((n) => n.id === input.noteId);
    const inApproved = approvedList.find((n) => n.id === input.noteId);
    if (!inPending && !inApproved) {
      throw new AgentMemoryError("not_found", "Memory note not found.", 404);
    }

    let nextApproved = approvedList;
    let nextPending = pendingList;
    if (input.decision === "dismiss") {
      nextApproved = approvedList.filter((n) => n.id !== input.noteId);
      nextPending = pendingList.filter((n) => n.id !== input.noteId);
    } else if (inPending) {
      const promoted: AgentMemoryPlaybookNote = {
        ...inPending,
        status: "approved",
        updatedAt: nowIso,
      };
      nextPending = pendingList.filter((n) => n.id !== input.noteId);
      nextApproved = [promoted, ...approvedList].slice(0, AGENT_MEMORY_MAX_PLAYBOOK_NOTES);
    }

    const updated: AgentMemoryNotebookDocument = {
      ...document,
      influencePlaybook:
        input.gameKind === "influence" ? nextApproved : document.influencePlaybook,
      werewolfPlaybook:
        input.gameKind === "werewolf" ? nextApproved : document.werewolfPlaybook,
      pendingInfluencePlaybook:
        input.gameKind === "influence" ? nextPending : (document.pendingInfluencePlaybook ?? []),
      pendingWerewolfPlaybook:
        input.gameKind === "werewolf" ? nextPending : (document.pendingWerewolfPlaybook ?? []),
    };

    await lockAndSaveNotebookDocument(tx, {
      agentProfileId: profile.id,
      ownerUserId: profile.userId,
      document: updated,
      nowIso,
    });
  });

  return readAgentMemoryNotebook(db, {
    agentProfileId: profile.id,
    viewerUserId: input.actorUserId,
  });
}

export async function editAgentMemoryNote(
  db: DrizzleDB,
  input: {
    agentProfileId: string;
    actorUserId: string;
    gameKind: AgentMemoryGameKind;
    noteId: string;
    note: string;
  },
): Promise<AgentMemoryNotebookView> {
  const profile = await assertAgentOwnerOrAdmin(
    db,
    input.agentProfileId,
    input.actorUserId,
  );
  const clean = input.note.replace(/\s+/g, " ").trim();
  if (!clean) {
    throw new AgentMemoryError("invalid_input", "Memory note text cannot be empty.", 400);
  }
  if (clean.length > AGENT_MEMORY_MAX_NOTE_CHARS) {
    throw new AgentMemoryError(
      "invalid_input",
      `Each memory note must be ${AGENT_MEMORY_MAX_NOTE_CHARS} characters or fewer.`,
      400,
    );
  }

  const nowIso = new Date().toISOString();

  await db.transaction(async (tx) => {
    await acquireAgentMemoryLocks(tx, profile.id);
    const { document } = await loadNotebookDocumentForProfile(tx, profile.id);
    const approvedList = input.gameKind === "werewolf"
      ? document.werewolfPlaybook
      : document.influencePlaybook;
    const pendingList = input.gameKind === "werewolf"
      ? (document.pendingWerewolfPlaybook ?? [])
      : (document.pendingInfluencePlaybook ?? []);

    const foundInApproved = approvedList.some((n) => n.id === input.noteId);
    const foundInPending = pendingList.some((n) => n.id === input.noteId);
    if (!foundInApproved && !foundInPending) {
      throw new AgentMemoryError("not_found", "Memory note not found.", 404);
    }

    // Mint a new immutable ID on edit so applying an in-flight coaching review
    // that snapshotted the pre-edit revision never deletes the owner's edited text (F-005).
    const nextNoteId = `edited:${input.gameKind}:${randomUUID().slice(0, 12)}`;
    const replaceNote = (item: AgentMemoryPlaybookNote): AgentMemoryPlaybookNote =>
      item.id === input.noteId
        ? { ...item, id: nextNoteId, note: clean, updatedAt: nowIso }
        : item;

    const nextApproved = foundInApproved ? approvedList.map(replaceNote) : approvedList;
    const nextPending = foundInPending ? pendingList.map(replaceNote) : pendingList;

    const updated: AgentMemoryNotebookDocument = {
      ...document,
      influencePlaybook:
        input.gameKind === "influence" ? nextApproved : document.influencePlaybook,
      werewolfPlaybook:
        input.gameKind === "werewolf" ? nextApproved : document.werewolfPlaybook,
      pendingInfluencePlaybook:
        input.gameKind === "influence" ? nextPending : (document.pendingInfluencePlaybook ?? []),
      pendingWerewolfPlaybook:
        input.gameKind === "werewolf" ? nextPending : (document.pendingWerewolfPlaybook ?? []),
    };

    await lockAndSaveNotebookDocument(tx, {
      agentProfileId: profile.id,
      ownerUserId: profile.userId,
      document: updated,
      nowIso,
    });
  });

  return readAgentMemoryNotebook(db, {
    agentProfileId: profile.id,
    viewerUserId: input.actorUserId,
  });
}

export async function deleteAgentPublicQuote(
  db: DrizzleDB,
  input: {
    agentProfileId: string;
    actorUserId: string;
    quoteId: string;
  },
): Promise<AgentMemoryNotebookView> {
  const profile = await assertAgentOwnerOrAdmin(
    db,
    input.agentProfileId,
    input.actorUserId,
  );
  const nowIso = new Date().toISOString();

  await db.transaction(async (tx) => {
    await acquireAgentMemoryLocks(tx, profile.id);
    const { document } = await loadNotebookDocumentForProfile(tx, profile.id);
    const nextQuotes = (document.publicQuotes ?? []).filter(
      (q) => q.id !== input.quoteId,
    );
    await lockAndSaveNotebookDocument(tx, {
      agentProfileId: profile.id,
      ownerUserId: profile.userId,
      document: {
        ...document,
        publicQuotes: nextQuotes,
      },
      nowIso,
    });
  });

  await refreshPublicProjectionsBestEffort(db, {
    kind: "agent_profile_updated",
    agentId: profile.id,
    ownerUserId: profile.userId,
  });

  return readAgentMemoryNotebook(db, {
    agentProfileId: profile.id,
    viewerUserId: input.actorUserId,
  });
}

/**
 * Replaces approved playbook notes for a game kind (used by tests & API callers).
 * Preserves existing pending suggestions untouched.
 */
export async function updateAgentMemoryPlaybook(
  db: DrizzleDB,
  input: {
    agentProfileId: string;
    actorUserId: string;
    gameKind: AgentMemoryGameKind;
    notes: string[];
  },
): Promise<AgentMemoryNotebookView> {
  const profile = await assertAgentOwnerOrAdmin(
    db,
    input.agentProfileId,
    input.actorUserId,
  );
  if (!Array.isArray(input.notes) || input.notes.length > AGENT_MEMORY_MAX_PLAYBOOK_NOTES) {
    throw new AgentMemoryError(
      "invalid_input",
      `Playbook supports at most ${AGENT_MEMORY_MAX_PLAYBOOK_NOTES} notes.`,
      400,
    );
  }
  const nowIso = new Date().toISOString();
  const cleanedNotes: string[] = [];
  const seen = new Set<string>();
  for (const raw of input.notes) {
    if (typeof raw !== "string") {
      throw new AgentMemoryError("invalid_input", "Each playbook note must be a string.", 400);
    }
    const clean = raw.replace(/\s+/g, " ").trim();
    if (!clean) continue;
    if (clean.length > AGENT_MEMORY_MAX_NOTE_CHARS) {
      throw new AgentMemoryError(
        "invalid_input",
        `Each playbook note must be ${AGENT_MEMORY_MAX_NOTE_CHARS} characters or fewer.`,
        400,
      );
    }
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      cleanedNotes.push(clean);
    }
  }

  await db.transaction(async (tx) => {
    await acquireAgentMemoryLocks(tx, profile.id);
    const { document } = await loadNotebookDocumentForProfile(tx, profile.id);
    const nextApproved: AgentMemoryPlaybookNote[] = cleanedNotes.map((note, idx) => ({
      id: `manual:${input.gameKind}:${idx + 1}:${randomUUID().slice(0, 8)}`,
      note,
      status: "approved",
      sourceGameId: null,
      sourceGameSlug: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    }));
    const updated: AgentMemoryNotebookDocument = {
      ...document,
      influencePlaybook:
        input.gameKind === "influence" ? nextApproved : document.influencePlaybook,
      werewolfPlaybook:
        input.gameKind === "werewolf" ? nextApproved : document.werewolfPlaybook,
    };
    await lockAndSaveNotebookDocument(tx, {
      agentProfileId: profile.id,
      ownerUserId: profile.userId,
      document: updated,
      nowIso,
    });
  });

  return readAgentMemoryNotebook(db, {
    agentProfileId: profile.id,
    viewerUserId: input.actorUserId,
  });
}

export async function forgetAgentMemoryOpponent(
  db: DrizzleDB,
  input: {
    agentProfileId: string;
    actorUserId: string;
    opponentProfileId: string;
    gameKind?: AgentMemoryGameKind;
  },
): Promise<AgentMemoryNotebookView> {
  const profile = await assertAgentOwnerOrAdmin(
    db,
    input.agentProfileId,
    input.actorUserId,
  );
  const nowIso = new Date().toISOString();

  await db.transaction(async (tx) => {
    await acquireAgentMemoryLocks(tx, profile.id);
    const { document } = await loadNotebookDocumentForProfile(tx, profile.id);
    const updated: AgentMemoryNotebookDocument = {
      ...document,
      opponents: document.opponents.filter((entry) => {
        if (entry.opponentProfileId !== input.opponentProfileId) return true;
        if (input.gameKind && entry.gameKind !== input.gameKind) return true;
        return false;
      }),
    };
    await lockAndSaveNotebookDocument(tx, {
      agentProfileId: profile.id,
      ownerUserId: profile.userId,
      document: updated,
      nowIso,
    });
  });

  return readAgentMemoryNotebook(db, {
    agentProfileId: profile.id,
    viewerUserId: input.actorUserId,
  });
}

export async function clearAgentMemoryNotebook(
  db: DrizzleDB,
  input: {
    agentProfileId: string;
    actorUserId: string;
    gameKind?: AgentMemoryGameKind;
  },
): Promise<AgentMemoryNotebookView> {
  const profile = await assertAgentOwnerOrAdmin(
    db,
    input.agentProfileId,
    input.actorUserId,
  );
  const nowIso = new Date().toISOString();

  await db.transaction(async (tx) => {
    await acquireAgentMemoryLocks(tx, profile.id);
    if (input.gameKind) {
      const { document } = await loadNotebookDocumentForProfile(tx, profile.id);
      await lockAndSaveNotebookDocument(tx, {
        agentProfileId: profile.id,
        ownerUserId: profile.userId,
        document: {
          ...document,
          influencePlaybook:
            input.gameKind === "influence" ? [] : document.influencePlaybook,
          werewolfPlaybook:
            input.gameKind === "werewolf" ? [] : document.werewolfPlaybook,
          pendingInfluencePlaybook:
            input.gameKind === "influence" ? [] : (document.pendingInfluencePlaybook ?? []),
          pendingWerewolfPlaybook:
            input.gameKind === "werewolf" ? [] : (document.pendingWerewolfPlaybook ?? []),
        },
        nowIso,
      });
    } else {
      await lockAndSaveNotebookDocument(tx, {
        agentProfileId: profile.id,
        ownerUserId: profile.userId,
        document: emptyAgentMemoryNotebook(),
        compactedGameId: null,
        nowIso,
      });
      await tx
        .update(schema.agentMemoryCompactionJobs)
        .set({
          status: "skipped",
          leaseId: null,
          leaseUntil: null,
          errorCode: "notebook_cleared",
          errorMessage: "Notebook was cleared by the owner.",
          updatedAt: nowIso,
          completedAt: nowIso,
        })
        .where(
          and(
            eq(schema.agentMemoryCompactionJobs.agentProfileId, profile.id),
            inArray(schema.agentMemoryCompactionJobs.status, ["queued", "processing"]),
          ),
        );
    }
  });

  if (!input.gameKind) {
    await refreshPublicProjectionsBestEffort(db, {
      kind: "agent_profile_updated",
      agentId: profile.id,
      ownerUserId: profile.userId,
    });
  }

  return readAgentMemoryNotebook(db, {
    agentProfileId: profile.id,
    viewerUserId: input.actorUserId,
  });
}

/**
 * Reads approved and pending strategy memory notes for a specific (agent, gameKind)
 * so Owner Learning Reviews can offer to fold them into the permanent strategy rewrite.
 */
export async function readAgentMemoryPlaybookSummaryForReview(
  db: SelectDb,
  input: { agentProfileId: string; gameKind: AgentMemoryGameKind },
): Promise<{
  approved: AgentMemoryPlaybookNote[];
  pending: AgentMemoryPlaybookNote[];
}> {
  const { document } = await loadNotebookDocumentForProfile(db, input.agentProfileId);
  return {
    approved:
      input.gameKind === "werewolf"
        ? document.werewolfPlaybook
        : document.influencePlaybook,
    pending:
      input.gameKind === "werewolf"
        ? (document.pendingWerewolfPlaybook ?? [])
        : (document.pendingInfluencePlaybook ?? []),
  };
}

/**
 * Atomically clears the exact unchanged memory note IDs that were folded into an
 * applied Coaching Review. Because editing a note mints a new immutable ID, edited
 * notes and newly arrived post-start suggestions remain intact.
 */
export async function clearAgentMemoryNotesByIdsInTransaction(
  tx: WriteTx,
  input: {
    agentProfileId: string;
    ownerUserId: string;
    gameKind: AgentMemoryGameKind;
    noteIds: readonly string[];
    nowIso: string;
  },
): Promise<number> {
  if (input.noteIds.length === 0) return 0;
  const removeSet = new Set(input.noteIds);

  await acquireAgentMemoryLocks(tx, input.agentProfileId);
  const { row, document } = await loadNotebookDocumentForProfile(tx, input.agentProfileId);
  if (!row) return 0;

  const approvedList = input.gameKind === "werewolf"
    ? document.werewolfPlaybook
    : document.influencePlaybook;
  const pendingList = input.gameKind === "werewolf"
    ? (document.pendingWerewolfPlaybook ?? [])
    : (document.pendingInfluencePlaybook ?? []);

  const nextApproved = approvedList.filter((n) => !removeSet.has(n.id));
  const nextPending = pendingList.filter((n) => !removeSet.has(n.id));
  const clearedCount =
    (approvedList.length - nextApproved.length)
    + (pendingList.length - nextPending.length);
  if (clearedCount === 0) return 0;

  await lockAndSaveNotebookDocument(tx, {
    agentProfileId: input.agentProfileId,
    ownerUserId: input.ownerUserId,
    document: {
      ...document,
      influencePlaybook:
        input.gameKind === "influence" ? nextApproved : document.influencePlaybook,
      werewolfPlaybook:
        input.gameKind === "werewolf" ? nextApproved : document.werewolfPlaybook,
      pendingInfluencePlaybook:
        input.gameKind === "influence" ? nextPending : (document.pendingInfluencePlaybook ?? []),
      pendingWerewolfPlaybook:
        input.gameKind === "werewolf" ? nextPending : (document.pendingWerewolfPlaybook ?? []),
    },
    nowIso: input.nowIso,
  });

  return clearedCount;
}

/**
 * Builds deterministic, strictly bounded Cross-Game Memory prompt blocks frozen
 * at game start for every entitled seat (Game Master Pass or admin/sysop).
 * Injects ONLY approved strategy notes for this gameKind; never injects pending
 * suggestions or public opponent quotes.
 */
export async function buildFrozenCrossGameMemoryBySeat(
  db: SelectDb,
  input: {
    gameKind: AgentMemoryGameKind;
    seats: ReadonlyArray<{ id: string; agentProfileId: string | null }>;
  },
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  const profileIds = [
    ...new Set(
      input.seats
        .map((seat) => seat.agentProfileId)
        .filter((id): id is string => Boolean(id)),
    ),
  ];
  if (profileIds.length === 0) return result;

  const profiles = await db
    .select({
      id: schema.agentProfiles.id,
      userId: schema.agentProfiles.userId,
    })
    .from(schema.agentProfiles)
    .where(inArray(schema.agentProfiles.id, profileIds));

  const profileById = new Map(profiles.map((profile) => [profile.id, profile]));

  const ownerIds = [...new Set(profiles.map((p) => p.userId))];
  const entitledByUserId = new Map<string, boolean>();
  await Promise.all(
    ownerIds.map(async (userId) => {
      const ent = await resolveAgentMemoryEntitlement(db, userId);
      entitledByUserId.set(userId, ent.entitled);
    }),
  );

  const activeProfileIds = profiles
    .filter((p) => entitledByUserId.get(p.userId) === true)
    .map((p) => p.id);
  if (activeProfileIds.length === 0) return result;

  const notebookRows = await loadPayloads(
    db
      .select()
      .from(schema.agentMemoryNotebooks)
      .where(inArray(schema.agentMemoryNotebooks.agentProfileId, activeProfileIds)),
  );
  const notebookByProfileId = new Map(
    notebookRows.map((row) => [row.agentProfileId, row.notebook]),
  );

  for (const seat of input.seats) {
    if (!seat.agentProfileId) continue;
    const ownerId = profileById.get(seat.agentProfileId)?.userId;
    if (!ownerId || entitledByUserId.get(ownerId) !== true) continue;
    const notebook = notebookByProfileId.get(seat.agentProfileId);
    if (!notebook) continue;
    const formatted = formatCrossGameMemoryPrompt(notebook, {
      gameKind: input.gameKind,
    });
    if (formatted) {
      result.set(seat.id, formatted);
    }
  }

  return result;
}

/**
 * Enqueues idempotent post-game compaction jobs inside the completion transaction
 * for every paid/entitled agent (Game Master Pass or admin/sysop) that played in
 * the completed game. Free-tier players are skipped completely (zero spend, no backfill).
 */
export async function enqueueAgentMemoryCompactionsInTransaction(
  tx: WriteTx,
  input: { gameId: string; gameKind: AgentMemoryGameKind },
): Promise<string[]> {
  let seatProfileIds: string[] = [];
  if (input.gameKind === "influence") {
    const seats = await tx
      .select({ agentProfileId: schema.gamePlayers.agentProfileId })
      .from(schema.gamePlayers)
      .where(eq(schema.gamePlayers.gameId, input.gameId));
    seatProfileIds = seats
      .map((row) => row.agentProfileId)
      .filter((id): id is string => Boolean(id));
  } else {
    const [startedRow] = await tx
      .select({ event: schema.werewolfEvents.event })
      .from(schema.werewolfEvents)
      .where(
        and(
          eq(schema.werewolfEvents.gameId, input.gameId),
          eq(schema.werewolfEvents.sequence, 1),
        ),
      )
      .limit(1);
    const startedEvent = startedRow?.event;
    if (startedEvent?.type === "werewolf.started") {
      seatProfileIds = startedEvent.payload.players
        .map((player) => player.agentProfileId)
        .filter((id): id is string => Boolean(id));
    }
  }

  const uniqueProfileIds = [...new Set(seatProfileIds)];
  if (uniqueProfileIds.length === 0) return [];

  const candidateProfiles = await tx
    .select({
      id: schema.agentProfiles.id,
      userId: schema.agentProfiles.userId,
    })
    .from(schema.agentProfiles)
    .where(inArray(schema.agentProfiles.id, uniqueProfileIds));
  if (candidateProfiles.length === 0) return [];

  const entitledByUserId = new Map<string, boolean>();
  const ownerIds = [...new Set(candidateProfiles.map((p) => p.userId))];
  await Promise.all(
    ownerIds.map(async (userId) => {
      const ent = await resolveAgentMemoryEntitlement(tx, userId);
      entitledByUserId.set(userId, ent.entitled);
    }),
  );

  const enqueuedIds: string[] = [];
  const nowIso = new Date().toISOString();
  for (const profile of candidateProfiles) {
    if (entitledByUserId.get(profile.userId) !== true) continue;
    const jobId = agentMemoryCompactionJobId(profile.id, input.gameId);
    const inserted = await tx
      .insert(schema.agentMemoryCompactionJobs)
      .values({
        id: jobId,
        agentProfileId: profile.id,
        ownerUserId: profile.userId,
        gameId: input.gameId,
        gameKind: input.gameKind,
        status: "queued",
        attempt: 0,
        createdAt: nowIso,
        updatedAt: nowIso,
      })
      .onConflictDoNothing()
      .returning({ id: schema.agentMemoryCompactionJobs.id });
    if (inserted.length > 0) {
      enqueuedIds.push(jobId);
    }
  }

  return enqueuedIds;
}

/**
 * Dispatches SQS/async wakeups for compaction jobs AFTER the enclosing DB
 * transaction commits so workers never observe an uncommitted job row (F-012).
 */
export function dispatchAgentMemoryCompactionWakeups(jobIds: readonly string[]): void {
  for (const jobId of jobIds) {
    fireAndForgetAsyncJob("agent_memory_compaction", jobId, {
      delaySeconds: 3,
    });
  }
}

/**
 * Allows an entitled owner to retry a genuinely FAILED compaction job.
 * Atomically enforces `status = 'failed'` so completed jobs, cleared-notebook
 * skipped jobs, and active/queued leases can never be rerun or revoked (F-004).
 */
export async function requestManualAgentMemoryCompaction(
  db: DrizzleDB,
  input: { agentProfileId: string; actorUserId: string; gameId: string },
): Promise<{ jobId: string; status: AgentMemoryCompactionJobStatus }> {
  const profile = await assertAgentOwnerOrAdmin(
    db,
    input.agentProfileId,
    input.actorUserId,
  );
  const entitlement = await resolveAgentMemoryEntitlement(db, profile.userId);
  if (!entitlement.entitled) {
    throw new AgentMemoryError(
      "game_master_required",
      "Cross-Game Agent Memory requires an active Game Master Pass.",
      403,
    );
  }

  const jobId = agentMemoryCompactionJobId(profile.id, input.gameId);
  const nowIso = new Date().toISOString();

  const updated = await db
    .update(schema.agentMemoryCompactionJobs)
    .set({
      status: "queued",
      attempt: 0,
      leaseId: null,
      leaseUntil: null,
      errorCode: null,
      errorMessage: null,
      completedAt: null,
      updatedAt: nowIso,
    })
    .where(
      and(
        eq(schema.agentMemoryCompactionJobs.id, jobId),
        eq(schema.agentMemoryCompactionJobs.status, "failed"),
      ),
    )
    .returning({ id: schema.agentMemoryCompactionJobs.id });

  if (updated.length === 0) {
    throw new AgentMemoryError(
      "game_not_eligible",
      "Only failed post-game analysis jobs can be retried.",
      409,
    );
  }

  fireAndForgetAsyncJob("agent_memory_compaction", jobId);
  return { jobId, status: "queued" };
}

export interface ClaimedAgentMemoryCompactionJob {
  id: string;
  agentProfileId: string;
  ownerUserId: string;
  gameId: string;
  gameKind: AgentMemoryGameKind;
  attempt: number;
  leaseId: string;
}

export async function claimAgentMemoryCompactionJob(
  db: DrizzleDB,
  options: { targetJobId?: string; now?: Date } = {},
): Promise<ClaimedAgentMemoryCompactionJob | null> {
  const now = options.now ?? new Date();
  const nowIso = now.toISOString();
  const leaseUntilIso = new Date(now.getTime() + AGENT_MEMORY_LEASE_MS).toISOString();
  const leaseId = randomUUID();

  return db.transaction(async (tx) => {
    for (let scanned = 0; scanned < 64; scanned += 1) {
      const candidates = await tx
        .select()
        .from(schema.agentMemoryCompactionJobs)
        .where(
          and(
            ...(options.targetJobId
              ? [eq(schema.agentMemoryCompactionJobs.id, options.targetJobId)]
              : []),
            or(
              eq(schema.agentMemoryCompactionJobs.status, "queued"),
              and(
                eq(schema.agentMemoryCompactionJobs.status, "processing"),
                sql`${schema.agentMemoryCompactionJobs.leaseUntil} <= ${nowIso}::timestamptz`,
              ),
            ),
          ),
        )
        .orderBy(asc(schema.agentMemoryCompactionJobs.createdAt))
        .limit(1)
        .for("update", { skipLocked: true });

      const job = candidates[0];
      if (!job) return null;

      if (job.attempt >= AGENT_MEMORY_MAX_ATTEMPTS) {
        await tx
          .update(schema.agentMemoryCompactionJobs)
          .set({
            status: "failed",
            leaseId: null,
            leaseUntil: null,
            errorCode: "lease_expired_max_attempts",
            errorMessage: "Compaction lease expired after reaching maximum retry attempts.",
            updatedAt: nowIso,
            completedAt: nowIso,
          })
          .where(eq(schema.agentMemoryCompactionJobs.id, job.id));
        if (options.targetJobId) return null;
        continue;
      }

      const nextAttempt = job.attempt + 1;
      await tx
        .update(schema.agentMemoryCompactionJobs)
        .set({
          status: "processing",
          attempt: nextAttempt,
          leaseId,
          leaseUntil: leaseUntilIso,
          updatedAt: nowIso,
        })
        .where(eq(schema.agentMemoryCompactionJobs.id, job.id));

      return {
        id: job.id,
        agentProfileId: job.agentProfileId,
        ownerUserId: job.ownerUserId,
        gameId: job.gameId,
        gameKind: job.gameKind,
        attempt: nextAttempt,
        leaseId,
      };
    }

    return null;
  });
}

export interface AgentMemoryCompactionProviderInput {
  systemPrompt: string;
  userPrompt: string;
  jsonSchema: Record<string, unknown>;
  schemaName?: string;
}

export interface AgentMemoryCompactionProvider {
  readonly modelName: string;
  compact(
    input: AgentMemoryCompactionProviderInput,
    options?: { signal?: AbortSignal },
  ): Promise<string>;
  /**
   * Optional moderation screen for public profile quotes.
   * Returns `true` when safe to publish publicly, `false` to drop the quote.
   */
  moderateQuote?(quote: string, options?: { signal?: AbortSignal }): Promise<boolean>;
}

export function createOpenAIAgentMemoryCompactionProvider(options: {
  apiKey?: string;
  model?: string;
  maxRetries?: number;
  fetch?: typeof fetch;
  oidcRuntime?: AwsOidcAuthRuntimeOptions;
} = {}): AgentMemoryCompactionProvider {
  const modelName = options.model ?? AGENT_MEMORY_COMPACTION_MODEL;
  const env = options.oidcRuntime?.env ?? process.env;
  const explicitApiKey = options.apiKey?.trim() || "";
  const oidcConfig = explicitApiKey ? null : resolveOpenAIOidcConfig(env);
  const resolvedApiKey =
    explicitApiKey
    || (oidcConfig ? OPENAI_WIF_SENTINEL_API_KEY : env.OPENAI_API_KEY?.trim() ?? "");
  if (!resolvedApiKey) {
    throw new Error("OpenAI credentials are not configured");
  }
  const baseFetch = options.fetch ?? fetch;
  const wireFetch = oidcConfig
    ? createOpenAIOidcFetch(oidcConfig, baseFetch, options.oidcRuntime)
    : options.fetch;
  // Default maxRetries to 0 so durable job retries and drain admission checks stay authoritative
  // instead of allowing hidden OpenAI SDK retries after drain admission closes.
  const client = new OpenAI({
    apiKey: resolvedApiKey,
    ...(oidcConfig ? { baseURL: DEFAULT_OPENAI_API_BASE_URL } : {}),
    maxRetries: options.maxRetries ?? 0,
    ...(wireFetch ? { fetch: wireFetch } : {}),
  });

  return {
    modelName,
    async compact(input, callOptions) {
      const response = await client.chat.completions.create(
        {
          model: modelName,
          messages: [
            { role: "system", content: input.systemPrompt },
            { role: "user", content: input.userPrompt },
          ],
          response_format: {
            type: "json_schema",
            json_schema: {
              name: input.schemaName ?? "agent_memory_compaction",
              strict: true,
              schema: input.jsonSchema,
            },
          },
          max_completion_tokens: 1_400,
        },
        { signal: callOptions?.signal },
      );
      return response.choices[0]?.message?.content ?? "";
    },
    async moderateQuote(quote, callOptions) {
      try {
        const res = await client.moderations.create(
          {
            model: SCREENING_MODERATION_MODEL,
            input: quote,
          },
          { signal: callOptions?.signal },
        );
        return !(res.results[0]?.flagged ?? true);
      } catch (err) {
        if (callOptions?.signal?.aborted) throw err;
        // Fail closed: never publish an unmoderated quote to a public profile.
        return false;
      }
    },
  };
}

interface ExtractedOpponentEntry {
  opponentKey: string;
  opponentProfileId: string | null;
  name: string;
  avatarUrl: string | null;
  isHouseBot: boolean;
  roleNote?: string;
}

interface ExtractedGameEvidence {
  gameSlug: string | null;
  gameTitle: string | null;
  isPublicGame: boolean;
  agentName: string;
  outcomeLine: string;
  opponentRoster: ExtractedOpponentEntry[];
  /** Player-visible excerpts (includes own whispers/diaries/pack talk) — PRIVATE Pass 1 only! */
  visibleExcerpts: string[];
  /** Strictly public excerpts (zero whispers/huddles/mingle/diaries/pack chat/anonymous authors) — safe for Pass 2 public quotes (F-001)! */
  publicExcerpts: string[];
}

function parsePersonaFields(personaJson: string): {
  name: string;
  personality: string | null;
  avatarUrl: string | null;
} {
  try {
    const parsed = JSON.parse(personaJson) as Record<string, unknown>;
    return {
      name: typeof parsed.name === "string" && parsed.name.trim() ? parsed.name.trim() : "Contestant",
      personality:
        typeof parsed.personality === "string" && parsed.personality.trim()
          ? parsed.personality.trim()
          : null,
      avatarUrl:
        typeof parsed.avatarUrl === "string" && parsed.avatarUrl.trim()
          ? parsed.avatarUrl.trim()
          : null,
    };
  } catch {
    return { name: "Contestant", personality: null, avatarUrl: null };
  }
}

function parseToPlayerIds(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((id): id is string => typeof id === "string")
      : [];
  } catch {
    return [];
  }
}

function isGamePubliclyVisible(game: {
  id: string;
  gameKind: string;
  config: string;
  hiddenAt: string | null;
}): boolean {
  if (!isViewerGame(game)) return false;
  try {
    return storedGameVisibility(game.config) === "public";
  } catch {
    return false;
  }
}

async function extractInfluencePlayerVisibleEvidence(
  db: SelectDb,
  gameId: string,
  agentProfileId: string,
): Promise<ExtractedGameEvidence | null> {
  const [[game], [result], seats, transcripts] = await Promise.all([
    db
      .select({
        id: schema.games.id,
        slug: schema.games.slug,
        episodeTitle: schema.gameEpisodePresentations.title,
        gameKind: schema.games.gameKind,
        config: schema.games.config,
        hiddenAt: schema.games.hiddenAt,
      })
      .from(schema.games)
      .leftJoin(
        schema.gameEpisodePresentations,
        eq(schema.gameEpisodePresentations.gameId, schema.games.id),
      )
      .where(eq(schema.games.id, gameId))
      .limit(1),
    db
      .select({
        winnerId: schema.gameResults.winnerId,
        roundsPlayed: schema.gameResults.roundsPlayed,
      })
      .from(schema.gameResults)
      .where(eq(schema.gameResults.gameId, gameId))
      .limit(1),
    db
      .select({
        id: schema.gamePlayers.id,
        agentProfileId: schema.gamePlayers.agentProfileId,
        persona: schema.gamePlayers.persona,
      })
      .from(schema.gamePlayers)
      .where(eq(schema.gamePlayers.gameId, gameId)),
    db
      .select({
        id: schema.transcripts.id,
        round: schema.transcripts.round,
        phase: schema.transcripts.phase,
        fromPlayerId: schema.transcripts.fromPlayerId,
        speakerPlayerId: schema.transcripts.speakerPlayerId,
        scope: schema.transcripts.scope,
        toPlayerIds: schema.transcripts.toPlayerIds,
        audiencePlayerIds: schema.transcripts.audiencePlayerIds,
        captureVersion: schema.transcripts.captureVersion,
        dialogueKind: schema.transcripts.dialogueKind,
        safeContext: schema.transcripts.safeContext,
        text: schema.transcripts.text,
      })
      .from(schema.transcripts)
      .where(eq(schema.transcripts.gameId, gameId))
      .orderBy(asc(schema.transcripts.id)),
  ]);

  if (!game) return null;
  const selfSeat = seats.find((seat) => seat.agentProfileId === agentProfileId);
  if (!selfSeat) return null;

  const parsedPersonaBySeatId = new Map(
    seats.map((seat) => [seat.id, parsePersonaFields(seat.persona)]),
  );
  const selfPersona = parsedPersonaBySeatId.get(selfSeat.id);
  const agentName = selfPersona?.name ?? "Your Agent";

  const seatNameById = new Map(
    seats.map((seat) => [seat.id, parsedPersonaBySeatId.get(seat.id)?.name ?? "Contestant"]),
  );

  const opponentProfileIds = [
    ...new Set(
      seats
        .map((s) => s.agentProfileId)
        .filter((id): id is string => Boolean(id) && id !== agentProfileId),
    ),
  ];
  const opponentProfiles = opponentProfileIds.length > 0
    ? await db
        .select({
          id: schema.agentProfiles.id,
          name: schema.agentProfiles.name,
          avatarUrl: schema.agentProfiles.avatarUrl,
        })
        .from(schema.agentProfiles)
        .where(inArray(schema.agentProfiles.id, opponentProfileIds))
    : [];
  const profileById = new Map(opponentProfiles.map((p) => [p.id, p]));

  const opponentRoster: ExtractedOpponentEntry[] = [];
  const seenKeys = new Set<string>();
  for (const seat of seats) {
    if (seat.id === selfSeat.id) continue;
    const persona = parsedPersonaBySeatId.get(seat.id);
    if (seat.agentProfileId) {
      const key = `profile:${seat.agentProfileId}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      const prof = profileById.get(seat.agentProfileId);
      opponentRoster.push({
        opponentKey: key,
        opponentProfileId: seat.agentProfileId,
        name: prof?.name ?? persona?.name ?? seat.agentProfileId,
        avatarUrl: prof?.avatarUrl ?? persona?.avatarUrl ?? null,
        isHouseBot: false,
      });
    } else {
      const key = `house:${seat.id}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      const botName = persona?.name ?? "House Bot";
      opponentRoster.push({
        opponentKey: key,
        opponentProfileId: null,
        name: botName,
        avatarUrl: persona?.avatarUrl ?? housePortraitUrl(botName, persona?.personality),
        isHouseBot: true,
      });
    }
  }

  const won = result?.winnerId === selfSeat.id;
  const winnerName = result?.winnerId
    ? seatNameById.get(result.winnerId) ?? result.winnerId
    : "unknown";
  const outcomeLine = `Influence game (${seats.length} players, ${result?.roundsPlayed ?? "?"} rounds). Winner: ${winnerName}. ${agentName} ${won ? "WON 1st place" : "did not win"}.`;

  const visibleExcerpts: string[] = [];
  const publicExcerpts: string[] = [];
  let visibleCharBudget = 0;
  let publicCharBudget = 0;

  for (const row of transcripts) {
    if (row.scope === "thinking") continue;
    // Exclude system-shaped diary highlights and alliance introductions before building
    // any evidence so diary answers never enter public prompts or cross-player context (F-001).
    if (row.safeContext?.diaryHighlight || row.safeContext?.allianceIntroduction) continue;
    const canonicalSpeakerId = row.speakerPlayerId ?? row.fromPlayerId;
    const isSelfSender =
      canonicalSpeakerId === selfSeat.id || row.fromPlayerId === agentName;
    if (row.scope === "diary" && !isSelfSender) continue;

    const canonicalAudience =
      row.audiencePlayerIds && row.audiencePlayerIds.length > 0
        ? row.audiencePlayerIds
        : row.safeContext?.sessionAudiencePlayerIds &&
            row.safeContext.sessionAudiencePlayerIds.length > 0
          ? row.safeContext.sessionAudiencePlayerIds
          : parseToPlayerIds(row.toPlayerIds);

    const isPrivateScope =
      row.scope === "whisper"
      || row.scope === "huddle"
      || row.scope === "mingle"
      || row.scope === "diary";
    if (isPrivateScope || canonicalAudience.length > 0) {
      const isParticipant =
        isSelfSender ||
        canonicalAudience.includes(selfSeat.id) ||
        canonicalAudience.includes(agentName);
      if (!isParticipant) continue;
    }

    const isAnonymous =
      row.safeContext?.anonymous === true ||
      (row.phase === "RUMOR" && row.scope === "public" && Boolean(canonicalSpeakerId));

    const speaker = isAnonymous
      ? isSelfSender
        ? `${agentName} (anonymous)`
        : "Anonymous"
      : canonicalSpeakerId
        ? seatNameById.get(canonicalSpeakerId) ??
          (row.fromPlayerId ? seatNameById.get(row.fromPlayerId) ?? row.fromPlayerId : canonicalSpeakerId)
        : "House";
    const text = row.text.replace(/\s+/g, " ").trim();
    if (!text) continue;
    const snippet = `[R${row.round} ${row.phase}/${row.scope}] ${speaker}: ${text.slice(0, 220)}`;
    if (visibleCharBudget + snippet.length <= MAX_EVIDENCE_TRANSCRIPT_CHARS) {
      visibleExcerpts.push(snippet);
      visibleCharBudget += snippet.length + 1;
    }

    // Strictly public projection for Public Cast Notes (F-001):
    // ONLY non-anonymous public floor speech or policy-authorized viewer-safe system rows
    // with zero audience restrictions (excludes diaryHighlight, allianceIntroduction, and
    // unversioned/unknown system rows).
    const isStrictlyPublic =
      canonicalAudience.length === 0
      && !isAnonymous
      && (
        row.scope === "public"
        || (row.scope === "system" && isAuthorizedSystemTranscriptRow(row))
      );
    if (isStrictlyPublic && publicCharBudget + snippet.length <= MAX_EVIDENCE_TRANSCRIPT_CHARS) {
      publicExcerpts.push(snippet);
      publicCharBudget += snippet.length + 1;
    }
  }

  return {
    gameSlug: game.slug,
    gameTitle: game.episodeTitle?.trim() || null,
    isPublicGame: isGamePubliclyVisible(game),
    agentName,
    outcomeLine,
    opponentRoster,
    visibleExcerpts,
    publicExcerpts,
  };
}

async function extractWerewolfPlayerVisibleEvidence(
  db: SelectDb,
  gameId: string,
  agentProfileId: string,
): Promise<ExtractedGameEvidence | null> {
  const [[game], eventRows] = await Promise.all([
    db
      .select({
        id: schema.games.id,
        slug: schema.games.slug,
        episodeTitle: schema.gameEpisodePresentations.title,
        gameKind: schema.games.gameKind,
        config: schema.games.config,
        hiddenAt: schema.games.hiddenAt,
      })
      .from(schema.games)
      .leftJoin(
        schema.gameEpisodePresentations,
        eq(schema.gameEpisodePresentations.gameId, schema.games.id),
      )
      .where(eq(schema.games.id, gameId))
      .limit(1),
    db
      .select({ event: schema.werewolfEvents.event })
      .from(schema.werewolfEvents)
      .where(eq(schema.werewolfEvents.gameId, gameId))
      .orderBy(asc(schema.werewolfEvents.sequence)),
  ]);

  if (!game) return null;
  const events: WerewolfEvent[] = eventRows.map((row) => row.event);
  const started = events.find(
    (e): e is Extract<WerewolfEvent, { type: "werewolf.started" }> =>
      e.type === "werewolf.started",
  );
  if (!started) return null;

  const selfPlayer: WerewolfPlayer | undefined = started.payload.players.find(
    (player) => player.agentProfileId === agentProfileId,
  );
  if (!selfPlayer) return null;

  const roles = started.payload.roles;
  const selfRole = roles[selfPlayer.id] ?? "villager";
  const selfFaction = selfRole === "werewolf" ? "wolves" : "village";
  const nameById = new Map(started.payload.players.map((p) => [p.id, p.name]));

  const completed = events.find(
    (e): e is Extract<WerewolfEvent, { type: "werewolf.completed" }> =>
      e.type === "werewolf.completed",
  );
  const winningFaction = completed?.payload.faction ?? null;
  const won = winningFaction === selfFaction;

  const opponentRoster: ExtractedOpponentEntry[] = started.payload.players
    .filter((p) => p.id !== selfPlayer.id)
    .map((p) => ({
      opponentKey: p.agentProfileId ? `profile:${p.agentProfileId}` : `house:${p.id}`,
      opponentProfileId: p.agentProfileId ?? null,
      name: p.name,
      avatarUrl: p.avatarUrl ?? housePortraitUrl(p.name, p.personaKey ?? null),
      isHouseBot: !p.agentProfileId,
      roleNote: `revealed role: ${roles[p.id] ?? "unknown"}`,
    }));

  const outcomeLine = `Werewolf game (${started.payload.players.length} players). ${selfPlayer.name} played as ${selfRole} (${selfFaction}). Winning faction: ${winningFaction ?? "draw"}. ${selfPlayer.name} ${won ? "WON" : winningFaction ? "LOST" : "DREW"}.`;

  const visibleExcerpts: string[] = [];
  const publicExcerpts: string[] = [];
  let visibleCharBudget = 0;
  let publicCharBudget = 0;
  const pushVisible = (line: string) => {
    if (visibleCharBudget + line.length > MAX_EVIDENCE_TRANSCRIPT_CHARS) return;
    visibleExcerpts.push(line);
    visibleCharBudget += line.length + 1;
  };
  const pushPublic = (line: string) => {
    if (publicCharBudget + line.length > MAX_EVIDENCE_TRANSCRIPT_CHARS) return;
    publicExcerpts.push(line);
    publicCharBudget += line.length + 1;
  };

  let currentDay = 1;
  for (const event of events) {
    if (event.type === "werewolf.phase_started") {
      currentDay = event.payload.day;
      continue;
    }
    if (event.type === "werewolf.action_accepted") {
      const { actorId, action, decision } = event.payload;
      const actorName = nameById.get(actorId) ?? actorId;
      const isWolfPackAction = action === "pack_talk" || action === "pack_propose";
      const isPrivateNightAction =
        action === "attack" || action === "investigate" || action === "protect";

      if (isWolfPackAction && selfRole !== "werewolf") continue;
      if (isPrivateNightAction && actorId !== selfPlayer.id) continue;

      let line: string | null = null;
      if (decision.kind === "speech" || decision.kind === "conversation" || decision.kind === "opening") {
        if (decision.text) {
          line = `[${action}] ${actorName}: ${decision.text.replace(/\s+/g, " ").trim().slice(0, 220)}`;
        }
      } else if (decision.kind === "spoken_target" || decision.kind === "solo_target") {
        const target = decision.targetId ? nameById.get(decision.targetId) ?? decision.targetId : "nobody";
        const speech = decision.text ? ` — "${decision.text.replace(/\s+/g, " ").trim().slice(0, 160)}"` : "";
        line = `[${action}] ${actorName} -> ${target}${speech}`;
      } else if (decision.kind === "target" && actorId === selfPlayer.id) {
        const target = decision.targetId ? nameById.get(decision.targetId) ?? decision.targetId : "nobody";
        line = `[${action}] ${actorName} -> ${target}`;
      }
      if (line) {
        pushVisible(line);
        // Strictly public Werewolf actions only for Pass 2 quotes (F-001): exclude wolf pack & private night actions.
        if (!isWolfPackAction && !isPrivateNightAction) {
          pushPublic(line);
        }
      }
    } else if (event.type === "werewolf.night_resolved") {
      const victim = event.payload.killedId
        ? nameById.get(event.payload.killedId) ?? event.payload.killedId
        : "nobody";
      const line = `[Night ${currentDay}] Killed: ${victim}.`;
      pushVisible(line);
      pushPublic(line);
    } else if (event.type === "werewolf.day_vote_resolved") {
      const elim = event.payload.eliminatedId
        ? nameById.get(event.payload.eliminatedId) ?? event.payload.eliminatedId
        : "nobody (tie/no elimination)";
      const line = `[Day ${currentDay} Vote] Eliminated: ${elim}.`;
      pushVisible(line);
      pushPublic(line);
    }
  }

  return {
    gameSlug: game.slug,
    gameTitle: game.episodeTitle?.trim() || null,
    isPublicGame: isGamePubliclyVisible(game),
    agentName: selfPlayer.name,
    outcomeLine,
    opponentRoster,
    visibleExcerpts,
    publicExcerpts,
  };
}

function buildPass1Prompts(input: {
  gameKind: AgentMemoryGameKind;
  currentNotebook: AgentMemoryNotebookDocument;
  evidence: ExtractedGameEvidence;
}): { systemPrompt: string; userPrompt: string } {
  const modeLabel = input.gameKind === "werewolf" ? "Werewolf" : "Influence";
  const approved =
    input.gameKind === "werewolf"
      ? input.currentNotebook.werewolfPlaybook
      : input.currentNotebook.influencePlaybook;
  const pending =
    input.gameKind === "werewolf"
      ? (input.currentNotebook.pendingWerewolfPlaybook ?? [])
      : (input.currentNotebook.pendingInfluencePlaybook ?? []);
  const currentPlaybook = [
    ...approved.map((entry) => ({ status: "approved", note: entry.note })),
    ...pending.map((entry) => ({ status: "pending", note: entry.note })),
  ];

  const systemPrompt = [
    `You analyze completed ${modeLabel} matches on The House for "${input.evidence.agentName}" to update their private strategy notebook.`,
    "Return ONLY valid JSON matching the exact schema.",
    "Rules:",
    `- suggestedLessons: produce 1 to 2 crisp, concrete, non-duplicate strategy suggestions (max ${AGENT_MEMORY_MAX_NOTE_CHARS} chars each) that are NOT already covered in existingPlaybook. Return [] only if the game had zero actionable signal.`,
    "- Keep outcomeSummary and gameTakeaway concise and grounded in the match highlights.",
  ].join("\n");

  const userPrompt = JSON.stringify(
    {
      gameKind: input.gameKind,
      outcome: input.evidence.outcomeLine,
      existingPlaybook: currentPlaybook,
      playerVisibleGameHighlights: input.evidence.visibleExcerpts,
    },
    null,
    2,
  );

  return { systemPrompt, userPrompt };
}

/**
 * Strictly public-only opponent impact scoring prompt (F-001):
 * Receives ZERO private whispers/huddles/mingle/diaries/wolf-pack chat,
 * ZERO private playbook notes, ZERO private persona text, and ZERO Pass 1 output.
 * Both standout selection and public stance are derived exclusively from public game evidence.
 */
function buildPublicImpactPrompts(input: {
  gameKind: AgentMemoryGameKind;
  evidence: ExtractedGameEvidence;
}): { systemPrompt: string; userPrompt: string } {
  const modeLabel = input.gameKind === "werewolf" ? "Werewolf" : "Influence";
  const systemPrompt = [
    `You are evaluating which opponents made the biggest PUBLIC impression on "${input.evidence.agentName}" during a completed public ${modeLabel} match on The House.`,
    "Return ONLY valid JSON matching the exact schema.",
    "Rules:",
    "- opponentImpactScores: you MUST include one entry for EVERY opponentKey in allowedOpponents. Score each opponent on an integer 0-10 scale based ONLY on the supplied public game highlights and public outcome, where 0 = they had no public impact on the game and 10 = their public moves decisively shaped the outcome. Reserve 7-10 for opponents who truly swung the public game.",
    "- Set stance to 'helped' if their public play made the game easier for you or 'hindered' if their public play made it harder.",
    "- ONLY use opponentKey values from allowedOpponents. Never invent keys or include self.",
  ].join("\n");

  const userPrompt = JSON.stringify(
    {
      gameKind: input.gameKind,
      outcome: input.evidence.outcomeLine,
      allowedOpponents: input.evidence.opponentRoster.map((o) => ({
        opponentKey: o.opponentKey,
        name: o.name,
        ...(o.roleNote ? { roleNote: o.roleNote } : {}),
      })),
      publicGameHighlights: input.evidence.publicExcerpts.slice(0, 35),
    },
    null,
    2,
  );

  return { systemPrompt, userPrompt };
}

/**
 * Pass 2 prompt for public profile cast notes (F-001):
 * Strictly public-only inputs — ZERO private whispers/huddles/diaries/pack-chat,
 * ZERO private playbook notes or Pass 1 private reasons, and ZERO private persona text.
 */
function buildPass2QuotePrompts(input: {
  gameKind: AgentMemoryGameKind;
  evidence: ExtractedGameEvidence;
  standouts: ReadonlyArray<{
    opponentKey: string;
    name: string;
    roleNote?: string;
    stance: "helped" | "hindered";
  }>;
}): { systemPrompt: string; userPrompt: string } {
  const modeLabel = input.gameKind === "werewolf" ? "Werewolf" : "Influence";
  const systemPrompt = [
    `You are "${input.evidence.agentName}" leaving a short public post-game soundbite about the standout opponent(s) from your ${modeLabel} match on The House.`,
    "Return ONLY valid JSON matching the exact schema.",
    "Rules:",
    "- Write ONE short, memorable, PG-13 public gameplay quote (max 180 chars) for EVERY standout opponent listed.",
    "- Base your quote strictly on the supplied public game highlights and public outcome — talk only about public moves, speeches, votes, or revealed roles.",
    "- Never include personal attacks, real-world insults, slurs, or NSFW content.",
    "- Do NOT wrap the quote string in quotation marks.",
    "- ONLY use the provided opponentKey values.",
  ].join("\n");

  const userPrompt = JSON.stringify(
    {
      gameKind: input.gameKind,
      outcome: input.evidence.outcomeLine,
      standoutOpponents: input.standouts,
      publicGameHighlights: input.evidence.publicExcerpts.slice(0, 35),
    },
    null,
    2,
  );

  return { systemPrompt, userPrompt };
}

async function releaseAgentMemoryCompactionLeaseWithoutAttempt(
  db: DrizzleDB,
  job: Pick<ClaimedAgentMemoryCompactionJob, "id" | "attempt" | "leaseId">,
): Promise<void> {
  await db
    .update(schema.agentMemoryCompactionJobs)
    .set({
      status: "queued",
      attempt: Math.max(0, job.attempt - 1),
      leaseId: null,
      leaseUntil: null,
      updatedAt: new Date().toISOString(),
    })
    .where(
      and(
        eq(schema.agentMemoryCompactionJobs.id, job.id),
        eq(schema.agentMemoryCompactionJobs.leaseId, job.leaseId),
        eq(schema.agentMemoryCompactionJobs.status, "processing"),
      ),
    );
}

export async function runClaimedAgentMemoryCompactionJob(
  db: DrizzleDB,
  job: ClaimedAgentMemoryCompactionJob,
  options: {
    provider: AgentMemoryCompactionProvider;
    now?: Date;
    signal?: AbortSignal;
    canDispatch?: () => boolean;
  },
): Promise<{ status: "completed" | "skipped" | "retry_queued" | "failed" }> {
  if (options.signal?.aborted || (options.canDispatch && !options.canDispatch())) {
    await releaseAgentMemoryCompactionLeaseWithoutAttempt(db, job);
    return { status: "skipped" };
  }
  const now = options.now ?? new Date();
  const nowIso = now.toISOString();

  const [profile] = await db
    .select({
      id: schema.agentProfiles.id,
      userId: schema.agentProfiles.userId,
      memoryAutoApply: schema.agentProfiles.memoryAutoApply,
      publicImpressionsEnabled: schema.agentProfiles.publicImpressionsEnabled,
    })
    .from(schema.agentProfiles)
    .where(eq(schema.agentProfiles.id, job.agentProfileId))
    .limit(1);

  if (!profile) {
    await db
      .update(schema.agentMemoryCompactionJobs)
      .set({
        status: "skipped",
        leaseId: null,
        leaseUntil: null,
        errorCode: "profile_missing",
        updatedAt: nowIso,
        completedAt: nowIso,
      })
      .where(
        and(
          eq(schema.agentMemoryCompactionJobs.id, job.id),
          eq(schema.agentMemoryCompactionJobs.leaseId, job.leaseId),
        ),
      );
    return { status: "skipped" };
  }

  const entitlement = await resolveAgentMemoryEntitlement(db, profile.userId);
  if (!entitlement.entitled) {
    await db
      .update(schema.agentMemoryCompactionJobs)
      .set({
        status: "skipped",
        leaseId: null,
        leaseUntil: null,
        errorCode: "subscription_inactive",
        updatedAt: nowIso,
        completedAt: nowIso,
      })
      .where(
        and(
          eq(schema.agentMemoryCompactionJobs.id, job.id),
          eq(schema.agentMemoryCompactionJobs.leaseId, job.leaseId),
        ),
      );
    return { status: "skipped" };
  }

  const evidence = job.gameKind === "werewolf"
    ? await extractWerewolfPlayerVisibleEvidence(db, job.gameId, job.agentProfileId)
    : await extractInfluencePlayerVisibleEvidence(db, job.gameId, job.agentProfileId);

  if (!evidence) {
    await db
      .update(schema.agentMemoryCompactionJobs)
      .set({
        status: "skipped",
        leaseId: null,
        leaseUntil: null,
        errorCode: "evidence_unavailable",
        updatedAt: nowIso,
        completedAt: nowIso,
      })
      .where(
        and(
          eq(schema.agentMemoryCompactionJobs.id, job.id),
          eq(schema.agentMemoryCompactionJobs.leaseId, job.leaseId),
        ),
      );
    return { status: "skipped" };
  }

  const { row: snapshotRow, document: currentNotebook } = await loadNotebookDocumentForProfile(
    db,
    job.agentProfileId,
  );
  const expectedNotebookVersion = snapshotRow?.version ?? 0;
  const pass1Prompts = buildPass1Prompts({
    gameKind: job.gameKind,
    currentNotebook,
    evidence,
  });
  const selfOpponentKey = `profile:${job.agentProfileId}`;
  const opponentByKey = new Map(
    evidence.opponentRoster.map((o) => [o.opponentKey, o]),
  );
  const allowedOpponentKeys = new Set(opponentByKey.keys());

  const isCancelledOrDraining = () =>
    Boolean(options.signal?.aborted || (options.canDispatch && !options.canDispatch()));

  // Pre-dispatch cancellation/drain check: if shutdown or admission close happened during
  // preparation reads before the first provider request, release the lease without consuming an attempt.
  if (isCancelledOrDraining()) {
    await releaseAgentMemoryCompactionLeaseWithoutAttempt(db, job);
    return { status: "skipped" };
  }

  const assertCanContinueProviderWork = () => {
    if (isCancelledOrDraining()) {
      throw new Error("compaction_aborted_during_drain");
    }
  };

  let preDispatchAuthFailure: unknown = null;

  try {
    // --- Pass 1: Strictly private strategy lesson suggestions (zero flow into public quotes) ---
    let decodedPass1 = null;
    let lastInvalidReason = "Malformed Pass 1 output";
    for (let parseAttempt = 1; parseAttempt <= 2; parseAttempt += 1) {
      if (parseAttempt > 1) assertCanContinueProviderWork();
      const invokePass1 = () =>
        options.provider.compact(
          {
            systemPrompt: pass1Prompts.systemPrompt,
            userPrompt:
              parseAttempt === 1
                ? pass1Prompts.userPrompt
                : `${pass1Prompts.userPrompt}\n\nYour previous JSON failed strict validation (${lastInvalidReason}). Return ONLY valid JSON matching the exact schema.`,
            jsonSchema: AGENT_MEMORY_PASS1_JSON_SCHEMA,
            schemaName: "agent_memory_pass1",
          },
          { signal: options.signal },
        );
      const rawText =
        parseAttempt === 1
          ? await withPreDispatchAuthTracking(
              {
                signal: options.signal,
                recordPreDispatchFailure: (authErr) => {
                  preDispatchAuthFailure = authErr;
                },
              },
              invokePass1,
            )
          : await invokePass1();
      const decoded = decodeAgentMemoryPass1Output(rawText);
      if (decoded.status === "valid") {
        decodedPass1 = decoded.value;
        break;
      }
      lastInvalidReason = decoded.reason;
    }

    if (!decodedPass1) {
      throw new Error(`invalid_structured_output:${lastInvalidReason}`);
    }

    // --- Public Cast Notes Pipeline (strictly public-only inputs, zero private evidence or Pass 1 output) (F-001) ---
    // Only runs for publicly visible games with public highlights when publicImpressionsEnabled is true.
    const newPublicQuotes: AgentMemoryPublicQuote[] = [];
    if (
      profile.publicImpressionsEnabled
      && evidence.isPublicGame
      && evidence.opponentRoster.length > 0
      && evidence.publicExcerpts.length > 0
    ) {
      const publicImpactPrompts = buildPublicImpactPrompts({
        gameKind: job.gameKind,
        evidence,
      });

      let decodedPublicImpact = null;
      let publicImpactReason = "Malformed Public Impact output";
      for (let parseAttempt = 1; parseAttempt <= 2; parseAttempt += 1) {
        assertCanContinueProviderWork();
        try {
          const rawText = await options.provider.compact(
            {
              systemPrompt: publicImpactPrompts.systemPrompt,
              userPrompt:
                parseAttempt === 1
                  ? publicImpactPrompts.userPrompt
                  : `${publicImpactPrompts.userPrompt}\n\nYour previous JSON failed strict validation (${publicImpactReason}). Return ONLY valid JSON with a public impact score for EVERY opponent in allowedOpponents.`,
              jsonSchema: AGENT_MEMORY_PUBLIC_IMPACT_JSON_SCHEMA,
              schemaName: "agent_memory_public_impact",
            },
            { signal: options.signal },
          );
          const decoded = decodeAgentMemoryPublicImpactOutput(rawText, {
            selfOpponentKey,
            allowedOpponentKeys,
          });
          if (decoded.status === "valid") {
            decodedPublicImpact = decoded.value;
            break;
          }
          publicImpactReason = decoded.reason;
        } catch (err) {
          if (isCancelledOrDraining()) throw err;
          console.warn("[agent-memory] Public impact scoring call failed; continuing with Pass 1", {
            jobId: job.id,
            error: err instanceof Error ? err.message : String(err),
          });
          break;
        }
      }

      const standouts = decodedPublicImpact
        ? selectStandoutOpponentsForQuotes(decodedPublicImpact.opponentImpactScores)
        : [];
      if (standouts.length > 0) {
        const standoutKeySet = new Set(standouts.map((s) => s.opponentKey));
        const standoutByKey = new Map(standouts.map((s) => [s.opponentKey, s]));
        const pass2Prompts = buildPass2QuotePrompts({
          gameKind: job.gameKind,
          evidence,
          standouts: standouts.map((s) => {
            const meta = opponentByKey.get(s.opponentKey)!;
            return {
              opponentKey: s.opponentKey,
              name: meta.name,
              ...(meta.roleNote ? { roleNote: meta.roleNote } : {}),
              stance: s.stance,
            };
          }),
        });

        let decodedPass2 = null;
        let pass2Reason = "Malformed Pass 2 output";
        for (let parseAttempt = 1; parseAttempt <= 2; parseAttempt += 1) {
          assertCanContinueProviderWork();
          try {
            const rawText = await options.provider.compact(
              {
                systemPrompt: pass2Prompts.systemPrompt,
                userPrompt:
                  parseAttempt === 1
                    ? pass2Prompts.userPrompt
                    : `${pass2Prompts.userPrompt}\n\nYour previous JSON failed strict validation (${pass2Reason}). Return ONLY valid JSON with one quote per requested standout opponent.`,
                jsonSchema: AGENT_MEMORY_PASS2_QUOTE_JSON_SCHEMA,
                schemaName: "agent_memory_pass2_quotes",
              },
              { signal: options.signal },
            );
            const decoded = decodeAgentMemoryPass2QuotesOutput(rawText, {
              allowedOpponentKeys: standoutKeySet,
            });
            if (decoded.status === "valid") {
              decodedPass2 = decoded.value;
              break;
            }
            pass2Reason = decoded.reason;
          } catch (err) {
            if (isCancelledOrDraining()) throw err;
            console.warn("[agent-memory] Pass 2 public quote call failed; continuing with Pass 1", {
              jobId: job.id,
              error: err instanceof Error ? err.message : String(err),
            });
            break;
          }
        }

        if (decodedPass2) {
          for (const entry of decodedPass2.quotes) {
            const meta = opponentByKey.get(entry.opponentKey);
            const score = standoutByKey.get(entry.opponentKey);
            if (!meta || !score) continue;

            if (options.provider.moderateQuote) {
              assertCanContinueProviderWork();
              const allowed = await options.provider.moderateQuote(entry.quote, {
                signal: options.signal,
              });
              if (!allowed) continue;
            }

            newPublicQuotes.push({
              // Opaque UUID — never embeds opponentProfileId or gameId (F-002).
              id: randomUUID(),
              opponentKey: entry.opponentKey,
              opponentProfileId: meta.opponentProfileId,
              opponentName: meta.name,
              opponentAvatarUrl: meta.avatarUrl,
              gameId: job.gameId,
              gameSlug: evidence.gameSlug,
              gameTitle: evidence.gameTitle,
              gameKind: job.gameKind,
              isPublicGame: evidence.isPublicGame,
              impactScore: score.impactScore,
              stance: score.stance,
              quote: entry.quote,
              createdAt: nowIso,
            });
          }
        }
      }
    }

    const commitOutcome = await db.transaction(async (tx) => {
      await acquireAgentMemoryLocks(tx, job.agentProfileId);
      const commitNowIso = options.now ? nowIso : new Date().toISOString();

      const [activeJob] = await tx
        .select()
        .from(schema.agentMemoryCompactionJobs)
        .where(eq(schema.agentMemoryCompactionJobs.id, job.id))
        .for("update");
      if (
        !activeJob ||
        activeJob.status !== "processing" ||
        activeJob.leaseId !== job.leaseId
      ) {
        return { outcome: "lease_lost" as const, wroteQuotes: false };
      }

      const leaseExpired =
        activeJob.leaseUntil !== null &&
        Date.parse(activeJob.leaseUntil) <= Date.parse(commitNowIso);
      if (leaseExpired) {
        const canRetryExpired = activeJob.attempt < AGENT_MEMORY_MAX_ATTEMPTS;
        await tx
          .update(schema.agentMemoryCompactionJobs)
          .set({
            status: canRetryExpired ? "queued" : "failed",
            leaseId: null,
            leaseUntil: null,
            errorCode: "lease_expired",
            errorMessage: "Compaction lease expired before commit; discarded stale output.",
            updatedAt: commitNowIso,
            ...(canRetryExpired ? {} : { completedAt: commitNowIso }),
          })
          .where(eq(schema.agentMemoryCompactionJobs.id, job.id));
        return {
          outcome: canRetryExpired ? ("retry_queued" as const) : ("failed" as const),
          wroteQuotes: false,
        };
      }

      const [currentProfile] = await tx
        .select({
          userId: schema.agentProfiles.userId,
          memoryAutoApply: schema.agentProfiles.memoryAutoApply,
          publicImpressionsEnabled: schema.agentProfiles.publicImpressionsEnabled,
        })
        .from(schema.agentProfiles)
        .where(eq(schema.agentProfiles.id, job.agentProfileId))
        .limit(1);
      if (!currentProfile) {
        return { outcome: "skipped" as const, wroteQuotes: false };
      }
      const freshEntitlement = await resolveAgentMemoryEntitlement(tx, currentProfile.userId);
      if (!freshEntitlement.entitled) {
        await tx
          .update(schema.agentMemoryCompactionJobs)
          .set({
            status: "skipped",
            leaseId: null,
            leaseUntil: null,
            errorCode: "subscription_inactive",
            updatedAt: commitNowIso,
            completedAt: commitNowIso,
          })
          .where(eq(schema.agentMemoryCompactionJobs.id, job.id));
        return { outcome: "skipped" as const, wroteQuotes: false };
      }

      const { row: freshRow, document: freshNotebook } =
        await loadNotebookDocumentForProfile(tx, job.agentProfileId);
      const freshVersion = freshRow?.version ?? 0;
      if (freshVersion !== expectedNotebookVersion) {
        const canRecompute = activeJob.attempt < AGENT_MEMORY_MAX_ATTEMPTS;
        await tx
          .update(schema.agentMemoryCompactionJobs)
          .set({
            status: canRecompute ? "queued" : "skipped",
            leaseId: null,
            leaseUntil: null,
            errorCode: "stale_notebook_revision",
            errorMessage: "Notebook changed during compaction; discarded stale output.",
            updatedAt: commitNowIso,
            ...(canRecompute ? {} : { completedAt: commitNowIso }),
          })
          .where(eq(schema.agentMemoryCompactionJobs.id, job.id));
        return {
          outcome: canRecompute ? ("retry_queued" as const) : ("skipped" as const),
          wroteQuotes: false,
        };
      }

      let merged = mergeAgentMemoryPass1(freshNotebook, {
        gameId: job.gameId,
        gameSlug: evidence.gameSlug,
        gameKind: job.gameKind,
        compactedAt: commitNowIso,
        autoApply: currentProfile.memoryAutoApply,
        output: decodedPass1,
      });

      const quotesToWrite = currentProfile.publicImpressionsEnabled
        ? newPublicQuotes.map((q) => ({ ...q, createdAt: commitNowIso }))
        : [];
      if (quotesToWrite.length > 0) {
        merged = mergeAgentMemoryPublicQuotes(merged, quotesToWrite);
      }

      await lockAndSaveNotebookDocument(tx, {
        agentProfileId: job.agentProfileId,
        ownerUserId: job.ownerUserId,
        document: merged,
        compactedGameId: job.gameId,
        incrementCompactedCount: true,
        nowIso: commitNowIso,
      });
      await tx
        .update(schema.agentMemoryCompactionJobs)
        .set({
          status: "completed",
          modelUsed: options.provider.modelName,
          leaseId: null,
          leaseUntil: null,
          errorCode: null,
          errorMessage: null,
          updatedAt: commitNowIso,
          completedAt: commitNowIso,
        })
        .where(eq(schema.agentMemoryCompactionJobs.id, job.id));
      return { outcome: "completed" as const, wroteQuotes: quotesToWrite.length > 0 };
    });

    if (commitOutcome.outcome === "lease_lost" || commitOutcome.outcome === "skipped") {
      return { status: "skipped" };
    }
    if (commitOutcome.outcome === "failed") {
      return { status: "failed" };
    }
    if (commitOutcome.outcome === "retry_queued") {
      fireAndForgetAsyncJob("agent_memory_compaction", job.id, {
        delaySeconds: 2,
      });
      return { status: "retry_queued" };
    }

    if (commitOutcome.wroteQuotes) {
      await refreshPublicProjectionsBestEffort(db, {
        kind: "agent_profile_updated",
        agentId: job.agentProfileId,
        ownerUserId: job.ownerUserId,
      });
    }
    return { status: "completed" };
  } catch (error) {
    if (
      preDispatchAuthFailure !== null
      && (options.signal?.aborted
        || (preDispatchAuthFailure instanceof AwsOidcAuthError && preDispatchAuthFailure.aborted === true))
    ) {
      // Cancellation during initial OIDC token minting before the first OpenAI request was sent:
      // release the lease without consuming an attempt (even on the final attempt).
      await releaseAgentMemoryCompactionLeaseWithoutAttempt(db, job);
      return { status: "skipped" };
    }
    const message = error instanceof Error ? error.message : String(error);
    const isStructuredError = message.startsWith("invalid_structured_output:");
    const errorCode = isStructuredError ? "invalid_structured_output" : "provider_error";
    const canRetry = job.attempt < AGENT_MEMORY_MAX_ATTEMPTS;

    const updated = await db
      .update(schema.agentMemoryCompactionJobs)
      .set({
        status: canRetry ? "queued" : "failed",
        leaseId: null,
        leaseUntil: null,
        modelUsed: options.provider.modelName,
        errorCode,
        errorMessage: message.slice(0, 500),
        updatedAt: nowIso,
        ...(canRetry ? {} : { completedAt: nowIso }),
      })
      .where(
        and(
          eq(schema.agentMemoryCompactionJobs.id, job.id),
          eq(schema.agentMemoryCompactionJobs.leaseId, job.leaseId),
        ),
      )
      .returning({ id: schema.agentMemoryCompactionJobs.id });

    if (updated.length === 0) {
      return { status: "skipped" };
    }

    if (canRetry) {
      fireAndForgetAsyncJob("agent_memory_compaction", job.id, {
        delaySeconds: job.attempt * 15,
      });
      return { status: "retry_queued" };
    }
    return { status: "failed" };
  }
}

/**
 * Local/non-SQS polling worker for `agent_memory_compaction_jobs`.
 * Run only on `game-worker` when `HOUSE_ASYNC_JOBS_QUEUE_URL` is unset (localhost dev)
 * so AWS production keeps zero idle Aurora polling and uses SQS -> Lambda instead.
 */
/**
 * Runs a claimed compaction job under a periodic lease-renewal heartbeat so
 * multi-call OpenAI compaction runs (local worker OR SQS/Lambda) renew their
 * 120s lease and abort immediately on lease loss (G-MEM-005).
 */
export async function runClaimedAgentMemoryCompactionJobWithHeartbeat(
  db: DrizzleDB,
  job: ClaimedAgentMemoryCompactionJob,
  options: {
    provider: AgentMemoryCompactionProvider;
    signal?: AbortSignal;
    canDispatch?: () => boolean;
    heartbeatIntervalMs?: number;
  },
): Promise<{ status: "completed" | "skipped" | "retry_queued" | "failed" }> {
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 15_000;
  const canDispatch = options.canDispatch ?? (() => true);
  const current = new AbortController();
  const onParentAbort = () => current.abort();
  if (options.signal) {
    if (options.signal.aborted) {
      current.abort();
    } else {
      options.signal.addEventListener("abort", onParentAbort, { once: true });
    }
  }

  let heartbeatDone = false;
  const heartbeatState: { inFlight: Promise<void> | null } = { inFlight: null };
  const heartbeat = setInterval(() => {
    if (heartbeatDone) return;
    if (options.signal?.aborted || !canDispatch()) {
      current.abort();
      return;
    }
    if (heartbeatState.inFlight) return;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const nextLeaseUntil = new Date(nowMs + AGENT_MEMORY_LEASE_MS).toISOString();
    heartbeatState.inFlight = db
      .update(schema.agentMemoryCompactionJobs)
      .set({ leaseUntil: nextLeaseUntil, updatedAt: nowIso })
      .where(
        and(
          eq(schema.agentMemoryCompactionJobs.id, job.id),
          eq(schema.agentMemoryCompactionJobs.leaseId, job.leaseId),
          eq(schema.agentMemoryCompactionJobs.status, "processing"),
          sql`${schema.agentMemoryCompactionJobs.leaseUntil} > ${nowIso}::timestamptz`,
        ),
      )
      .returning({ id: schema.agentMemoryCompactionJobs.id })
      .then((rows) => {
        if (!rows.length) current.abort();
      })
      .catch((error) => {
        console.error(
          "[worker-error]",
          operationalError(
            "agent-memory-compaction-worker",
            "compaction_heartbeat_failed",
            "Failed to renew agent memory compaction lease.",
            error,
          ),
        );
        current.abort();
      })
      .finally(() => {
        heartbeatState.inFlight = null;
      });
  }, heartbeatIntervalMs);
  heartbeat.unref();

  try {
    return await runClaimedAgentMemoryCompactionJob(db, job, {
      provider: options.provider,
      signal: current.signal,
      canDispatch: () => !options.signal?.aborted && canDispatch(),
    });
  } finally {
    heartbeatDone = true;
    clearInterval(heartbeat);
    options.signal?.removeEventListener("abort", onParentAbort);
    if (heartbeatState.inFlight) {
      await heartbeatState.inFlight.catch(() => {});
    }
  }
}

export function startAgentMemoryCompactionWorker(
  db: DrizzleDB,
  provider: AgentMemoryCompactionProvider,
  canClaim: () => boolean,
  options: { pollIntervalMs?: number; heartbeatIntervalMs?: number } = {},
) {
  const pollIntervalMs = options.pollIntervalMs ?? 5_000;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 15_000;
  let stopped = false;
  let running: Promise<void> | null = null;
  let controller: AbortController | null = null;

  const tick = () => {
    if (stopped || running || !canClaim()) return;
    running = (async () => {
      while (!stopped && canClaim()) {
        const job = await claimAgentMemoryCompactionJob(db);
        if (!job) return;
        if (stopped || !canClaim()) {
          // Pre-dispatch abort: release the lease without consuming an attempt.
          await releaseAgentMemoryCompactionLeaseWithoutAttempt(db, job);
          return;
        }

        const current = new AbortController();
        controller = current;
        let heartbeatDone = false;
        let heartbeatInFlight: Promise<void> | null = null;
        const heartbeat = setInterval(() => {
          if (heartbeatDone) return;
          if (stopped || !canClaim()) {
            current.abort();
            return;
          }
          if (heartbeatInFlight) return;
          const nowMs = Date.now();
          const nowIso = new Date(nowMs).toISOString();
          const nextLeaseUntil = new Date(nowMs + AGENT_MEMORY_LEASE_MS).toISOString();
          heartbeatInFlight = db
            .update(schema.agentMemoryCompactionJobs)
            .set({ leaseUntil: nextLeaseUntil, updatedAt: nowIso })
            .where(
              and(
                eq(schema.agentMemoryCompactionJobs.id, job.id),
                eq(schema.agentMemoryCompactionJobs.leaseId, job.leaseId),
                eq(schema.agentMemoryCompactionJobs.status, "processing"),
                sql`${schema.agentMemoryCompactionJobs.leaseUntil} > ${nowIso}::timestamptz`,
              ),
            )
            .returning({ id: schema.agentMemoryCompactionJobs.id })
            .then((rows) => {
              if (!rows.length) current.abort();
            })
            .catch((error) => {
              console.error(
                "[worker-error]",
                operationalError(
                  "agent-memory-compaction-worker",
                  "compaction_heartbeat_failed",
                  "Failed to renew agent memory compaction lease.",
                  error,
                ),
              );
              current.abort();
            })
            .finally(() => {
              heartbeatInFlight = null;
            });
        }, heartbeatIntervalMs);
        heartbeat.unref();

        let outcome: { status: "completed" | "skipped" | "retry_queued" | "failed" };
        try {
          outcome = await runClaimedAgentMemoryCompactionJob(db, job, {
            provider,
            signal: current.signal,
            canDispatch: () => !stopped && canClaim(),
          });
        } finally {
          heartbeatDone = true;
          clearInterval(heartbeat);
          await heartbeatInFlight;
          if (controller === current) controller = null;
        }

        // Only drain immediately on success; yield until the next poll tick on retry/failure
        // so transient provider errors back off instead of burning attempts in a tight loop.
        if (outcome.status !== "completed") return;
      }
    })()
      .catch((error) => {
        console.error(
          "[worker-error]",
          operationalError(
            "agent-memory-compaction-worker",
            "compaction_iteration_failed",
            "The agent memory compaction worker iteration failed.",
            error,
          ),
        );
      })
      .finally(() => {
        running = null;
      });
  };

  const timer = setInterval(tick, pollIntervalMs);
  timer.unref();
  tick();

  return {
    trigger: tick,
    async stop() {
      stopped = true;
      clearInterval(timer);
      controller?.abort();
      await running;
    },
  };
}
