import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, or, sql } from "drizzle-orm";
import OpenAI from "openai";
import {
  AGENT_MEMORY_COMPACTION_JSON_SCHEMA,
  AGENT_MEMORY_MAX_NOTE_CHARS,
  AGENT_MEMORY_MAX_PLAYBOOK_NOTES,
  decodeAgentMemoryCompactionOutput,
  emptyAgentMemoryNotebook,
  formatCrossGameMemoryPrompt,
  mergeAgentMemoryCompaction,
  type AgentMemoryGameKind,
  type AgentMemoryNotebookDocument,
} from "@influence/engine/agent-memory-contract";
import type { WerewolfEvent, WerewolfPlayer } from "@influence/engine/werewolf/types";
import type { DrizzleDB } from "../db/index.js";
import { schema } from "../db/index.js";
import { userHasAnyRole } from "../db/rbac.js";
import type { AgentMemoryCompactionJobStatus } from "../db/agent-memory-schema.js";
import { fireAndForgetAsyncJob } from "./cloud-job-dispatcher.js";
import { loadPayloads, storeFields } from "./payload-storage.js";
import { hasActiveGameMasterSubscription } from "./stripe-billing.js";

const AGENT_MEMORY_COMPACTION_MODEL = "gpt-6-luna";
const AGENT_MEMORY_MAX_ATTEMPTS = 3;
const AGENT_MEMORY_LEASE_MS = 120_000;
const MAX_EVIDENCE_TRANSCRIPT_CHARS = 7_500;

type SelectDb = Pick<DrizzleDB, "select">;
type WriteTx = Pick<DrizzleDB, "select" | "insert" | "update" | "execute">;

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
      memoryEnabled: schema.agentProfiles.memoryEnabled,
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

async function loadNotebookDocumentForProfile(
  db: SelectDb,
  agentProfileId: string,
): Promise<{
  row: {
    agentProfileId: string;
    ownerUserId: string;
    version: number;
    compactedGameCount: number;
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
  return {
    row: {
      agentProfileId: row.agentProfileId,
      ownerUserId: row.ownerUserId,
      version: row.version,
      compactedGameCount: row.compactedGameCount,
      lastCompactedGameId: row.lastCompactedGameId,
      lastCompactedAt: row.lastCompactedAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    },
    document: row.notebook ?? emptyAgentMemoryNotebook(),
  };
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
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext('agent-memory'), hashtext(${input.agentProfileId}))`,
  );

  const [existing] = await tx
    .select({
      version: schema.agentMemoryNotebooks.version,
      compactedGameCount: schema.agentMemoryNotebooks.compactedGameCount,
      lastCompactedGameId: schema.agentMemoryNotebooks.lastCompactedGameId,
      lastCompactedAt: schema.agentMemoryNotebooks.lastCompactedAt,
    })
    .from(schema.agentMemoryNotebooks)
    .where(eq(schema.agentMemoryNotebooks.agentProfileId, input.agentProfileId))
    .limit(1);

  const stored = await storeFields(
    { notebook: input.document },
    { notebook: "json-gzip" },
  );

  const nextVersion = (existing?.version ?? 0) + 1;
  const nextCompactedCount =
    (existing?.compactedGameCount ?? 0) + (input.incrementCompactedCount ? 1 : 0);

  if (!existing) {
    await tx.insert(schema.agentMemoryNotebooks).values({
      agentProfileId: input.agentProfileId,
      ownerUserId: input.ownerUserId,
      version: nextVersion,
      compactedGameCount: nextCompactedCount,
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
        compactedGameCount: nextCompactedCount,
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

  return { version: nextVersion, compactedGameCount: nextCompactedCount };
}

export interface AgentMemoryNotebookView {
  agentProfileId: string;
  agentName: string;
  memoryEnabled: boolean;
  entitled: boolean;
  hasGameMasterPass: boolean;
  privileged: boolean;
  paused: boolean;
  version: number;
  compactedGameCount: number;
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

  return {
    agentProfileId: profile.id,
    agentName: profile.name,
    memoryEnabled: profile.memoryEnabled,
    entitled: entitlement.entitled,
    hasGameMasterPass: entitlement.hasGameMasterPass,
    privileged: entitlement.privileged,
    paused: profile.memoryEnabled && !entitlement.entitled,
    version: loaded.row?.version ?? 0,
    compactedGameCount: loaded.row?.compactedGameCount ?? 0,
    lastCompactedGameId: loaded.row?.lastCompactedGameId ?? null,
    lastCompactedAt: loaded.row?.lastCompactedAt ?? null,
    notebook: loaded.document,
    recentJobs: jobs,
  };
}

export async function setAgentMemoryEnabled(
  db: DrizzleDB,
  input: {
    agentProfileId: string;
    actorUserId: string;
    memoryEnabled: boolean;
  },
): Promise<{ memoryEnabled: boolean; entitled: boolean }> {
  const profile = await assertAgentOwnerOrAdmin(
    db,
    input.agentProfileId,
    input.actorUserId,
  );
  const entitlement = await resolveAgentMemoryEntitlement(db, profile.userId);
  if (input.memoryEnabled && !entitlement.entitled) {
    throw new AgentMemoryError(
      "game_master_required",
      "Cross-Game Agent Memory requires an active Game Master Pass.",
      403,
    );
  }

  await db
    .update(schema.agentProfiles)
    .set({
      memoryEnabled: input.memoryEnabled,
      updatedAt: new Date().toISOString(),
    })
    .where(eq(schema.agentProfiles.id, profile.id));

  return {
    memoryEnabled: input.memoryEnabled,
    entitled: entitlement.entitled,
  };
}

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
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext('agent-memory'), hashtext(${profile.id}))`,
    );
    const { document } = await loadNotebookDocumentForProfile(tx, profile.id);
    const nextNotes = cleanedNotes.map((note, idx) => ({
      id: `manual:${input.gameKind}:${idx + 1}:${randomUUID().slice(0, 8)}`,
      note,
      sourceGameId: null,
      updatedAt: nowIso,
    }));
    const updated: AgentMemoryNotebookDocument = {
      ...document,
      influencePlaybook:
        input.gameKind === "influence" ? nextNotes : document.influencePlaybook,
      werewolfPlaybook:
        input.gameKind === "werewolf" ? nextNotes : document.werewolfPlaybook,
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
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext('agent-memory'), hashtext(${profile.id}))`,
    );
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
  input: { agentProfileId: string; actorUserId: string },
): Promise<AgentMemoryNotebookView> {
  const profile = await assertAgentOwnerOrAdmin(
    db,
    input.agentProfileId,
    input.actorUserId,
  );
  const nowIso = new Date().toISOString();

  await db.transaction(async (tx) => {
    await lockAndSaveNotebookDocument(tx, {
      agentProfileId: profile.id,
      ownerUserId: profile.userId,
      document: emptyAgentMemoryNotebook(),
      compactedGameId: null,
      nowIso,
    });
    // Cancel any queued or in-flight compaction jobs so stale workers can never
    // resurrect erased memory after an explicit owner clear.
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
  });

  return readAgentMemoryNotebook(db, {
    agentProfileId: profile.id,
    viewerUserId: input.actorUserId,
  });
}

/**
 * Builds deterministic, strictly bounded Cross-Game Memory prompt blocks frozen
 * at game start for every entitled seat with `memoryEnabled = true`.
 * Never leaks opponents not seated at this table and strictly isolates Influence vs. Werewolf.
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
      name: schema.agentProfiles.name,
      memoryEnabled: schema.agentProfiles.memoryEnabled,
    })
    .from(schema.agentProfiles)
    .where(inArray(schema.agentProfiles.id, profileIds));

  const profileById = new Map(profiles.map((profile) => [profile.id, profile]));
  const opponentNameByProfileId = new Map(
    profiles.map((profile) => [profile.id, profile.name]),
  );

  const candidateProfileIds = profiles
    .filter((profile) => profile.memoryEnabled)
    .map((profile) => profile.id);
  if (candidateProfileIds.length === 0) return result;

  // Check entitlements once per distinct owner userId
  const candidateOwnerIds = [
    ...new Set(
      candidateProfileIds
        .map((id) => profileById.get(id)?.userId)
        .filter((id): id is string => Boolean(id)),
    ),
  ];
  const entitledByUserId = new Map<string, boolean>();
  await Promise.all(
    candidateOwnerIds.map(async (userId) => {
      const ent = await resolveAgentMemoryEntitlement(db, userId);
      entitledByUserId.set(userId, ent.entitled);
    }),
  );

  const activeProfileIds = candidateProfileIds.filter((id) => {
    const ownerId = profileById.get(id)?.userId;
    return ownerId ? entitledByUserId.get(ownerId) === true : false;
  });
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
    const notebook = notebookByProfileId.get(seat.agentProfileId);
    if (!notebook) continue;
    const opponentProfileIds = profileIds.filter((id) => id !== seat.agentProfileId);
    const formatted = formatCrossGameMemoryPrompt(notebook, {
      gameKind: input.gameKind,
      opponentProfileIds,
      opponentNameByProfileId,
    });
    if (formatted) {
      result.set(seat.id, formatted);
    }
  }

  return result;
}

/**
 * Enqueues idempotent post-game compaction jobs inside the completion transaction
 * for every `memoryEnabled` entitled agent that participated in the completed game.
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

  const enabledProfiles = await tx
    .select({
      id: schema.agentProfiles.id,
      userId: schema.agentProfiles.userId,
    })
    .from(schema.agentProfiles)
    .where(
      and(
        inArray(schema.agentProfiles.id, uniqueProfileIds),
        eq(schema.agentProfiles.memoryEnabled, true),
      ),
    );
  if (enabledProfiles.length === 0) return [];

  const entitledByUserId = new Map<string, boolean>();
  const ownerIds = [...new Set(enabledProfiles.map((p) => p.userId))];
  await Promise.all(
    ownerIds.map(async (userId) => {
      const ent = await resolveAgentMemoryEntitlement(tx, userId);
      entitledByUserId.set(userId, ent.entitled);
    }),
  );

  const enqueuedIds: string[] = [];
  const nowIso = new Date().toISOString();
  for (const profile of enabledProfiles) {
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
      fireAndForgetAsyncJob("agent_memory_compaction", jobId, {
        delaySeconds: 3,
      });
    }
  }

  return enqueuedIds;
}

/**
 * Allows an entitled owner to manually request/retry memory compaction for a
 * completed game their agent played in.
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
  if (!profile.memoryEnabled) {
    throw new AgentMemoryError(
      "memory_disabled",
      "Enable Cross-Game Memory on this agent before compacting games.",
      409,
    );
  }

  const [game] = await db
    .select({
      id: schema.games.id,
      status: schema.games.status,
      gameKind: schema.games.gameKind,
    })
    .from(schema.games)
    .where(eq(schema.games.id, input.gameId))
    .limit(1);
  if (
    !game
    || game.status !== "completed"
    || (game.gameKind !== "influence" && game.gameKind !== "werewolf")
  ) {
    throw new AgentMemoryError(
      "game_not_eligible",
      "Only completed Influence or Werewolf games can be compacted into memory.",
      409,
    );
  }

  // Verify this agent actually played in the game
  let participated = false;
  if (game.gameKind === "influence") {
    const [seat] = await db
      .select({ id: schema.gamePlayers.id })
      .from(schema.gamePlayers)
      .where(
        and(
          eq(schema.gamePlayers.gameId, game.id),
          eq(schema.gamePlayers.agentProfileId, profile.id),
        ),
      )
      .limit(1);
    participated = Boolean(seat);
  } else {
    const [startedRow] = await db
      .select({ event: schema.werewolfEvents.event })
      .from(schema.werewolfEvents)
      .where(
        and(
          eq(schema.werewolfEvents.gameId, game.id),
          eq(schema.werewolfEvents.sequence, 1),
        ),
      )
      .limit(1);
    if (startedRow?.event.type === "werewolf.started") {
      participated = startedRow.event.payload.players.some(
        (p) => p.agentProfileId === profile.id,
      );
    }
  }
  if (!participated) {
    throw new AgentMemoryError(
      "game_not_eligible",
      "This agent did not participate in that game.",
      409,
    );
  }

  const jobId = agentMemoryCompactionJobId(profile.id, game.id);
  const nowIso = new Date().toISOString();

  const [existing] = await db
    .select()
    .from(schema.agentMemoryCompactionJobs)
    .where(eq(schema.agentMemoryCompactionJobs.id, jobId))
    .limit(1);

  if (existing && (existing.status === "queued" || existing.status === "processing")) {
    fireAndForgetAsyncJob("agent_memory_compaction", jobId);
    return { jobId, status: existing.status };
  }

  if (existing) {
    await db
      .update(schema.agentMemoryCompactionJobs)
      .set({
        status: "queued",
        attempt: 0,
        leaseId: null,
        leaseUntil: null,
        errorCode: null,
        errorMessage: null,
        updatedAt: nowIso,
      })
      .where(eq(schema.agentMemoryCompactionJobs.id, jobId));
  } else {
    await db.insert(schema.agentMemoryCompactionJobs).values({
      id: jobId,
      agentProfileId: profile.id,
      ownerUserId: profile.userId,
      gameId: game.id,
      gameKind: game.gameKind,
      status: "queued",
      attempt: 0,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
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

      // Enforce AGENT_MEMORY_MAX_ATTEMPTS under the claim row lock (F-018):
      // never reclaim and dispatch another paid provider call once attempts are exhausted.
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
}

export interface AgentMemoryCompactionProvider {
  readonly modelName: string;
  compact(
    input: AgentMemoryCompactionProviderInput,
    options?: { signal?: AbortSignal },
  ): Promise<string>;
}

export function createOpenAIAgentMemoryCompactionProvider(options: {
  apiKey: string;
  model?: string;
}): AgentMemoryCompactionProvider {
  const modelName = options.model ?? AGENT_MEMORY_COMPACTION_MODEL;
  const client = new OpenAI({ apiKey: options.apiKey });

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
              name: "agent_memory_compaction",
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
  };
}

interface ExtractedGameEvidence {
  gameSlug: string | null;
  agentName: string;
  outcomeLine: string;
  opponentRoster: Array<{ opponentProfileId: string; name: string; roleNote?: string }>;
  visibleExcerpts: string[];
}

function parsePersonaName(personaJson: string): string {
  try {
    const parsed = JSON.parse(personaJson) as Record<string, unknown>;
    if (typeof parsed.name === "string" && parsed.name.trim()) {
      return parsed.name.trim();
    }
  } catch {
    // Ignore malformed legacy persona JSON.
  }
  return "Contestant";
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

async function extractInfluencePlayerVisibleEvidence(
  db: SelectDb,
  gameId: string,
  agentProfileId: string,
): Promise<ExtractedGameEvidence | null> {
  const [[game], [result], seats, transcripts] = await Promise.all([
    db
      .select({ id: schema.games.id, slug: schema.games.slug })
      .from(schema.games)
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

  const seatNameById = new Map(
    seats.map((seat) => [seat.id, parsePersonaName(seat.persona)]),
  );
  const agentName = seatNameById.get(selfSeat.id) ?? "Your Agent";

  // Load canonical display names for opponent agentProfiles
  const opponentProfileIds = [
    ...new Set(
      seats
        .map((s) => s.agentProfileId)
        .filter((id): id is string => Boolean(id) && id !== agentProfileId),
    ),
  ];
  const opponentProfiles = opponentProfileIds.length > 0
    ? await db
        .select({ id: schema.agentProfiles.id, name: schema.agentProfiles.name })
        .from(schema.agentProfiles)
        .where(inArray(schema.agentProfiles.id, opponentProfileIds))
    : [];
  const profileNameById = new Map(opponentProfiles.map((p) => [p.id, p.name]));

  const opponentRoster = opponentProfileIds.map((id) => {
    const seat = seats.find((s) => s.agentProfileId === id);
    return {
      opponentProfileId: id,
      name: profileNameById.get(id) ?? (seat ? seatNameById.get(seat.id) ?? id : id),
    };
  });

  const won = result?.winnerId === selfSeat.id;
  const winnerName = result?.winnerId
    ? seatNameById.get(result.winnerId) ?? result.winnerId
    : "unknown";
  const outcomeLine = `Influence game (${seats.length} players, ${result?.roundsPlayed ?? "?"} rounds). Winner: ${winnerName}. ${agentName} ${won ? "WON 1st place" : "did not win"}.`;

  // Strictly player-visible dialogue: public/system messages, agent's own speech/diary,
  // or private whispers/huddles/mingle rooms where the agent was a sender or recipient.
  // NEVER include other players' thinking, private rooms this agent wasn't in, or
  // real author identity for anonymous messages (such as RUMOR posts).
  const visibleExcerpts: string[] = [];
  let charBudget = 0;
  for (const row of transcripts) {
    if (row.scope === "thinking") continue;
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
      row.scope === "whisper" || row.scope === "huddle" || row.scope === "mingle";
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
    if (charBudget + snippet.length > MAX_EVIDENCE_TRANSCRIPT_CHARS) {
      break;
    }
    visibleExcerpts.push(snippet);
    charBudget += snippet.length + 1;
  }

  return {
    gameSlug: game.slug,
    agentName,
    outcomeLine,
    opponentRoster,
    visibleExcerpts,
  };
}

async function extractWerewolfPlayerVisibleEvidence(
  db: SelectDb,
  gameId: string,
  agentProfileId: string,
): Promise<ExtractedGameEvidence | null> {
  const [[game], eventRows] = await Promise.all([
    db
      .select({ id: schema.games.id, slug: schema.games.slug })
      .from(schema.games)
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

  // All roles are publicly revealed once a Werewolf game completes.
  const opponentRoster = started.payload.players
    .filter(
      (p): p is WerewolfPlayer & { agentProfileId: string } =>
        Boolean(p.agentProfileId) && p.agentProfileId !== agentProfileId,
    )
    .map((p) => ({
      opponentProfileId: p.agentProfileId,
      name: p.name,
      roleNote: `revealed role: ${roles[p.id] ?? "unknown"}`,
    }));

  const outcomeLine = `Werewolf game (${started.payload.players.length} players). ${selfPlayer.name} played as ${selfRole} (${selfFaction}). Winning faction: ${winningFaction ?? "draw"}. ${selfPlayer.name} ${won ? "WON" : winningFaction ? "LOST" : "DREW"}.`;

  const visibleExcerpts: string[] = [];
  let charBudget = 0;
  const pushLine = (line: string) => {
    if (charBudget + line.length > MAX_EVIDENCE_TRANSCRIPT_CHARS) return;
    visibleExcerpts.push(line);
    charBudget += line.length + 1;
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
      // Never leak enemy wolf-pack chat to non-wolves or solo night private text of other players
      if (
        (action === "pack_talk" || action === "pack_propose")
        && selfRole !== "werewolf"
      ) {
        continue;
      }
      if (
        (action === "attack" || action === "investigate" || action === "protect")
        && actorId !== selfPlayer.id
      ) {
        continue;
      }
      if (decision.kind === "speech" || decision.kind === "conversation" || decision.kind === "opening") {
        if (decision.text) {
          pushLine(`[${action}] ${actorName}: ${decision.text.replace(/\s+/g, " ").trim().slice(0, 220)}`);
        }
      } else if (decision.kind === "spoken_target" || decision.kind === "solo_target") {
        const target = decision.targetId ? nameById.get(decision.targetId) ?? decision.targetId : "nobody";
        const speech = decision.text ? ` — "${decision.text.replace(/\s+/g, " ").trim().slice(0, 160)}"` : "";
        pushLine(`[${action}] ${actorName} -> ${target}${speech}`);
      } else if (decision.kind === "target" && actorId === selfPlayer.id) {
        const target = decision.targetId ? nameById.get(decision.targetId) ?? decision.targetId : "nobody";
        pushLine(`[${action}] ${actorName} -> ${target}`);
      }
    } else if (event.type === "werewolf.night_resolved") {
      const victim = event.payload.killedId
        ? nameById.get(event.payload.killedId) ?? event.payload.killedId
        : "nobody";
      pushLine(`[Night ${currentDay}] Killed: ${victim}.`);
    } else if (event.type === "werewolf.day_vote_resolved") {
      const elim = event.payload.eliminatedId
        ? nameById.get(event.payload.eliminatedId) ?? event.payload.eliminatedId
        : "nobody (tie/no elimination)";
      pushLine(`[Day ${currentDay} Vote] Eliminated: ${elim}.`);
    }
  }

  return {
    gameSlug: game.slug,
    agentName: selfPlayer.name,
    outcomeLine,
    opponentRoster,
    visibleExcerpts,
  };
}

function buildCompactionPrompts(input: {
  gameKind: AgentMemoryGameKind;
  currentNotebook: AgentMemoryNotebookDocument;
  evidence: ExtractedGameEvidence;
}): { systemPrompt: string; userPrompt: string } {
  const modeLabel = input.gameKind === "werewolf" ? "Werewolf" : "Influence";
  const currentPlaybook = (
    input.gameKind === "werewolf"
      ? input.currentNotebook.werewolfPlaybook
      : input.currentNotebook.influencePlaybook
  ).map((entry) => entry.note);

  const allowedIds = new Set(input.evidence.opponentRoster.map((o) => o.opponentProfileId));
  const priorOpponentsInGame = input.currentNotebook.opponents
    .filter((o) => o.gameKind === input.gameKind && allowedIds.has(o.opponentProfileId))
    .map((o) => ({
      opponentProfileId: o.opponentProfileId,
      name: o.opponentName,
      gamesTogether: o.gamesTogether,
      trustStance: o.trustStance,
      impression: o.impression,
    }));

  const systemPrompt = [
    `You compact cross-game memory notebooks for "${input.evidence.agentName}" after completed ${modeLabel} matches on The House.`,
    "Return ONLY valid JSON matching the exact schema.",
    "Rules:",
    `- Keep updatedPlaybook sharp, actionable, and deduplicated (1 to ${AGENT_MEMORY_MAX_PLAYBOOK_NOTES} bullets, max ${AGENT_MEMORY_MAX_NOTE_CHARS} chars each). Merge new lessons with existing playbook bullets rather than repeating similar points.`,
    "- In opponentUpdates, ONLY include opponentProfileIds from the provided allowedOpponents list. Never invent IDs, never include House bots, and omit opponents you had no meaningful read on.",
    "- Keep every impression factual and strategic (playstyle, loyalty, deception tells, alliance reliability).",
  ].join("\n");

  const userPrompt = JSON.stringify(
    {
      gameKind: input.gameKind,
      outcome: input.evidence.outcomeLine,
      existingPlaybook: currentPlaybook,
      allowedOpponents: input.evidence.opponentRoster,
      priorImpressionsOfTableOpponents: priorOpponentsInGame,
      playerVisibleGameHighlights: input.evidence.visibleExcerpts,
    },
    null,
    2,
  );

  return { systemPrompt, userPrompt };
}

export async function runClaimedAgentMemoryCompactionJob(
  db: DrizzleDB,
  job: ClaimedAgentMemoryCompactionJob,
  options: {
    provider: AgentMemoryCompactionProvider;
    now?: Date;
    signal?: AbortSignal;
  },
): Promise<{ status: "completed" | "skipped" | "retry_queued" | "failed" }> {
  const now = options.now ?? new Date();
  const nowIso = now.toISOString();

  const [profile] = await db
    .select({
      id: schema.agentProfiles.id,
      userId: schema.agentProfiles.userId,
      memoryEnabled: schema.agentProfiles.memoryEnabled,
    })
    .from(schema.agentProfiles)
    .where(eq(schema.agentProfiles.id, job.agentProfileId))
    .limit(1);

  if (!profile || !profile.memoryEnabled) {
    await db
      .update(schema.agentMemoryCompactionJobs)
      .set({
        status: "skipped",
        leaseId: null,
        leaseUntil: null,
        errorCode: "memory_disabled",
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
  const prompts = buildCompactionPrompts({
    gameKind: job.gameKind,
    currentNotebook,
    evidence,
  });
  const allowedOpponentProfileIds = new Set(
    evidence.opponentRoster.map((o) => o.opponentProfileId),
  );
  const opponentNamesByProfileId = new Map(
    evidence.opponentRoster.map((o) => [o.opponentProfileId, o.name]),
  );

  try {
    let decodedOutput = null;
    let lastInvalidReason = "Malformed compaction output";
    for (let parseAttempt = 1; parseAttempt <= 2; parseAttempt += 1) {
      const rawText = await options.provider.compact(
        {
          systemPrompt: prompts.systemPrompt,
          userPrompt:
            parseAttempt === 1
              ? prompts.userPrompt
              : `${prompts.userPrompt}\n\nYour previous JSON failed strict validation (${lastInvalidReason}). Return ONLY valid JSON matching the exact schema and opponent allowlist.`,
          jsonSchema: AGENT_MEMORY_COMPACTION_JSON_SCHEMA,
        },
        { signal: options.signal },
      );
      const decoded = decodeAgentMemoryCompactionOutput(rawText, {
        selfProfileId: job.agentProfileId,
        allowedOpponentProfileIds,
      });
      if (decoded.status === "valid") {
        decodedOutput = decoded.value;
        break;
      }
      lastInvalidReason = decoded.reason;
    }

    if (!decodedOutput) {
      throw new Error(`invalid_structured_output:${lastInvalidReason}`);
    }

    const commitOutcome = await db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext('agent-memory'), hashtext(${job.agentProfileId}))`,
      );
      const commitNowIso = options.now ? nowIso : new Date().toISOString();

      // Lock and validate the active job lease BEFORE mutating the notebook so a
      // reclaimed, expired, or cleared worker can never write stale state.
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
        return { outcome: "lease_lost" as const };
      }

      const leaseExpired =
        activeJob.leaseUntil !== null &&
        Date.parse(activeJob.leaseUntil) <= Date.parse(commitNowIso);
      if (leaseExpired) {
        // Same worker still owns the job row, but its 120s lease expired during inference.
        // Never apply stale output; release the lock and schedule a bounded retry (or fail
        // if attempts are exhausted) so the job is never stranded in `processing`.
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
        };
      }

      // Re-verify memory is still enabled for this profile inside the lock.
      const [currentProfile] = await tx
        .select({ memoryEnabled: schema.agentProfiles.memoryEnabled })
        .from(schema.agentProfiles)
        .where(eq(schema.agentProfiles.id, job.agentProfileId))
        .limit(1);
      if (!currentProfile?.memoryEnabled) {
        await tx
          .update(schema.agentMemoryCompactionJobs)
          .set({
            status: "skipped",
            leaseId: null,
            leaseUntil: null,
            errorCode: "memory_disabled",
            updatedAt: commitNowIso,
            completedAt: commitNowIso,
          })
          .where(eq(schema.agentMemoryCompactionJobs.id, job.id));
        return { outcome: "skipped" as const };
      }

      const { row: freshRow, document: freshNotebook } =
        await loadNotebookDocumentForProfile(tx, job.agentProfileId);
      const freshVersion = freshRow?.version ?? 0;
      if (freshVersion !== expectedNotebookVersion) {
        // Owner edited/forgot entries (or another compaction committed) while
        // inference ran. Never overwrite owner changes with stale output.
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
        };
      }

      const merged = mergeAgentMemoryCompaction(freshNotebook, {
        gameId: job.gameId,
        gameSlug: evidence.gameSlug,
        gameKind: job.gameKind,
        compactedAt: commitNowIso,
        opponentNamesByProfileId,
        output: decodedOutput,
      });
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
      return { outcome: "completed" as const };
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
    return { status: "completed" };
  } catch (error) {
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
