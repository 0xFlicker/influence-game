import { eq } from "drizzle-orm";
import { schema, type DrizzleDB } from "../../../db";
import type { CompetitionBuildWorkspaceStatus } from "../../../db/puzzler-schema";
import { readJson, storeJson, type StoredPayload } from "../../payload-storage";
import type { SourceDraft } from "./author-contract";
import type { BuildReasoningEffort } from "./build-provider";

export const buildRuntimeTable = schema.competitionBuildRuntime;
export type BuildRuntimeRow = typeof buildRuntimeTable.$inferSelect;

export type BuildActivityKind =
  | "stage"
  | "command"
  | "reasoning"
  | "message"
  | "tool"
  | "snapshot"
  | "control"
  | "diagnostic";

export type BuildActivityStatus = "in_progress" | "completed" | "failed" | "incomplete" | "info";

export interface BuildActivityImage {
  id: string;
  label: string;
  caption?: string;
  viewport?: "desktop" | "portrait";
  width?: number;
  height?: number;
  mimeType?: string;
  ref: StoredPayload;
}

export interface BuildActivityEntry {
  id: string;
  at: string;
  stage: string;
  phase?: string;
  turnId?: string;
  kind: BuildActivityKind;
  status: BuildActivityStatus;
  title: string;
  command?: string;
  cwd?: string;
  exitCode?: number | null;
  durationMs?: number | null;
  output?: string;
  text?: string;
  images?: BuildActivityImage[];
}

export interface BuildActivityDocument {
  version: 1;
  updatedAt: string;
  lastCodexItemId?: string;
  entries: BuildActivityEntry[];
}

export interface BuildTraceDocument {
  version: 1;
  updatedAt: string;
  sessionId?: string;
  traces: Array<{
    id: string;
    capturedAt: string;
    payload: unknown;
  }>;
  receipts: Array<{
    turnId?: string;
    phase: string;
    capturedAt: string;
    model?: string;
    status?: string;
    spendConsumedCents?: number | null;
    usage?: unknown;
  }>;
}

export interface BuildPendingControls {
  steeringNote?: string;
  priorDiagnostic?: string;
  nextModel?: string;
  nextReasoning?: BuildReasoningEffort;
  autoContinue?: boolean;
  requestedAt?: string;
}

export interface BuildLiveSummary {
  sessionTitle?: string;
  workspaceId?: string;
  workspaceStatus?: CompetitionBuildWorkspaceStatus;
  workspaceDeadlineAt?: string;
  workspaceExpiresAt?: string;
  maxBuildCostUsdOverride?: number | null;
  pauseRequested?: boolean;
  activeModel?: string;
  activeReasoning?: BuildReasoningEffort;
  liveStep?: string;
  liveLastCommand?: string;
  liveItemCount: number;
  liveSpendUsd: number;
  liveTokens: {
    prompt: number;
    cached: number;
    completion: number;
    reasoning: number;
  };
  lastActivityAt?: string;
  hasActivityLog: boolean;
  hasTrace: boolean;
  hasWipSnapshot: boolean;
  wipSnapshotAt?: string;
  updatedAt: string;
}

const MAX_ACTIVITY_ENTRIES = 400;
const MAX_ENTRY_OUTPUT_CHARS = 8000;
const MAX_ENTRY_TEXT_CHARS = 4000;

export function truncateActivityText(value: string | null | undefined, max = MAX_ENTRY_OUTPUT_CHARS): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= max) return trimmed;
  return trimmed.slice(0, max) + `\n… [truncated ${trimmed.length - max} chars]`;
}

export function sanitizeActivityEntry(entry: BuildActivityEntry): BuildActivityEntry {
  return {
    ...entry,
    title: entry.title.slice(0, 240),
    ...(entry.command !== undefined ? { command: entry.command.slice(0, 600) } : {}),
    ...(entry.cwd !== undefined ? { cwd: entry.cwd.slice(0, 240) } : {}),
    ...(entry.output !== undefined ? { output: truncateActivityText(entry.output, MAX_ENTRY_OUTPUT_CHARS) } : {}),
    ...(entry.text !== undefined ? { text: truncateActivityText(entry.text, MAX_ENTRY_TEXT_CHARS) } : {}),
    ...(entry.images && entry.images.length > 0 ? { images: entry.images.slice(0, 12) } : {}),
  };
}

export function mergeActivityEntries(
  existing: readonly BuildActivityEntry[],
  incoming: readonly BuildActivityEntry[],
): BuildActivityEntry[] {
  const map = new Map<string, BuildActivityEntry>();
  const order: string[] = [];
  for (const item of existing) {
    if (!map.has(item.id)) order.push(item.id);
    map.set(item.id, item);
  }
  for (const raw of incoming) {
    const item = sanitizeActivityEntry(raw);
    if (!map.has(item.id)) order.push(item.id);
    map.set(item.id, item);
  }
  const merged = order.map(id => map.get(id)!);
  if (merged.length <= MAX_ACTIVITY_ENTRIES) return merged;
  return merged.slice(merged.length - MAX_ACTIVITY_ENTRIES);
}

export function toBuildLiveSummary(row: BuildRuntimeRow | null | undefined): BuildLiveSummary | undefined {
  if (!row) return undefined;
  const maxBuildCostUsdOverride = row.maxBuildCostMicrousd === null
    ? undefined
    : row.maxBuildCostMicrousd < 0
      ? null
      : row.maxBuildCostMicrousd / 1_000_000;
  return {
    ...(row.sessionTitle ? { sessionTitle: row.sessionTitle } : {}),
    ...(row.workspaceId ? { workspaceId: row.workspaceId } : {}),
    ...(row.workspaceStatus ? { workspaceStatus: row.workspaceStatus } : {}),
    ...(row.workspaceDeadlineAt ? { workspaceDeadlineAt: row.workspaceDeadlineAt.toISOString() } : {}),
    ...(row.workspaceExpiresAt ? { workspaceExpiresAt: row.workspaceExpiresAt.toISOString() } : {}),
    ...(maxBuildCostUsdOverride !== undefined ? { maxBuildCostUsdOverride } : {}),
    ...(row.pauseRequestedAt ? { pauseRequested: true } : {}),
    ...(row.activeModel ? { activeModel: row.activeModel } : {}),
    ...(row.activeReasoning ? { activeReasoning: row.activeReasoning as BuildReasoningEffort } : {}),
    ...(row.liveStep ? { liveStep: row.liveStep } : {}),
    ...(row.liveLastCommand ? { liveLastCommand: row.liveLastCommand } : {}),
    liveItemCount: row.liveItemCount,
    liveSpendUsd: row.liveSpendMicrousd / 1_000_000,
    liveTokens: {
      prompt: row.livePromptTokens,
      cached: row.liveCachedTokens,
      completion: row.liveCompletionTokens,
      reasoning: row.liveReasoningTokens,
    },
    ...(row.lastActivityAt ? { lastActivityAt: row.lastActivityAt.toISOString() } : {}),
    hasActivityLog: Boolean(row.activity),
    hasTrace: Boolean(row.trace),
    hasWipSnapshot: Boolean(row.wipSnapshot),
    ...(row.wipSnapshotAt ? { wipSnapshotAt: row.wipSnapshotAt.toISOString() } : {}),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function resolveEffectiveBudgetUsd(
  baseMaxBuildCostUsd: number | undefined,
  runtime: Pick<BuildRuntimeRow, "maxBuildCostMicrousd"> | null | undefined,
): number | undefined {
  if (!runtime || runtime.maxBuildCostMicrousd === null) return baseMaxBuildCostUsd;
  if (runtime.maxBuildCostMicrousd < 0) return undefined;
  return runtime.maxBuildCostMicrousd / 1_000_000;
}

export async function readBuildRuntime(db: Pick<DrizzleDB, "select">, buildId: string): Promise<BuildRuntimeRow | null> {
  const [row] = await db.select().from(buildRuntimeTable).where(eq(buildRuntimeTable.buildId, buildId));
  return row ?? null;
}

export async function upsertBuildRuntime(
  db: Pick<DrizzleDB, "insert">,
  buildId: string,
  patch: Partial<Omit<typeof buildRuntimeTable.$inferInsert, "buildId" | "updatedAt">>,
): Promise<BuildRuntimeRow> {
  const now = new Date();
  const [row] = await db
    .insert(buildRuntimeTable)
    .values({ buildId, ...patch, updatedAt: now })
    .onConflictDoUpdate({
      target: buildRuntimeTable.buildId,
      set: { ...patch, updatedAt: now },
    })
    .returning();
  return row!;
}

export async function readBuildActivityDoc(
  db: Pick<DrizzleDB, "select">,
  buildId: string,
): Promise<BuildActivityDocument> {
  const row = await readBuildRuntime(db, buildId);
  if (!row?.activity) {
    return { version: 1, updatedAt: new Date().toISOString(), entries: [] };
  }
  return await readJson(row.activity as StoredPayload<BuildActivityDocument>);
}

export async function appendBuildActivity(
  db: Pick<DrizzleDB, "select" | "insert">,
  buildId: string,
  incoming: readonly BuildActivityEntry[],
  options?: {
    liveStep?: string;
    liveLastCommand?: string;
    lastCodexItemId?: string;
    activeModel?: string;
    activeReasoning?: BuildReasoningEffort;
    liveSpendMicrousd?: number;
    liveTokens?: { prompt: number; cached: number; completion: number; reasoning: number };
    workspaceId?: string;
    workspaceStatus?: CompetitionBuildWorkspaceStatus;
    workspaceDeadlineAt?: Date;
    workspaceExpiresAt?: Date;
  },
): Promise<{ row: BuildRuntimeRow; doc: BuildActivityDocument }> {
  const existing = await readBuildActivityDoc(db, buildId);
  const entries = mergeActivityEntries(existing.entries, incoming);
  const now = new Date();
  const doc: BuildActivityDocument = {
    version: 1,
    updatedAt: now.toISOString(),
    lastCodexItemId: options?.lastCodexItemId ?? existing.lastCodexItemId,
    entries,
  };
  const stored = await storeJson(doc);
  const lastCmdEntry = [...entries].reverse().find(item => item.kind === "command");
  const patch: Partial<Omit<typeof buildRuntimeTable.$inferInsert, "buildId" | "updatedAt">> = {
    activity: stored,
    liveItemCount: entries.length,
    lastActivityAt: now,
    ...(options?.liveStep !== undefined ? { liveStep: options.liveStep.slice(0, 200) } : {}),
    ...(options?.liveLastCommand !== undefined
      ? { liveLastCommand: options.liveLastCommand.slice(0, 200) }
      : lastCmdEntry?.command
        ? { liveLastCommand: lastCmdEntry.command.slice(0, 200) }
        : {}),
    ...(options?.activeModel !== undefined ? { activeModel: options.activeModel } : {}),
    ...(options?.activeReasoning !== undefined ? { activeReasoning: options.activeReasoning } : {}),
    ...(options?.liveSpendMicrousd !== undefined ? { liveSpendMicrousd: Math.max(0, Math.round(options.liveSpendMicrousd)) } : {}),
    ...(options?.liveTokens
      ? {
          livePromptTokens: Math.max(0, Math.round(options.liveTokens.prompt)),
          liveCachedTokens: Math.max(0, Math.round(options.liveTokens.cached)),
          liveCompletionTokens: Math.max(0, Math.round(options.liveTokens.completion)),
          liveReasoningTokens: Math.max(0, Math.round(options.liveTokens.reasoning)),
        }
      : {}),
    ...(options?.workspaceId !== undefined ? { workspaceId: options.workspaceId } : {}),
    ...(options?.workspaceStatus !== undefined ? { workspaceStatus: options.workspaceStatus } : {}),
    ...(options?.workspaceDeadlineAt !== undefined ? { workspaceDeadlineAt: options.workspaceDeadlineAt } : {}),
    ...(options?.workspaceExpiresAt !== undefined ? { workspaceExpiresAt: options.workspaceExpiresAt } : {}),
  };
  const row = await upsertBuildRuntime(db, buildId, patch);
  return { row, doc };
}

export async function recordBuildTrace(
  db: Pick<DrizzleDB, "select" | "insert">,
  buildId: string,
  update: {
    sessionId?: string;
    traces?: ReadonlyArray<{ id: string; payload: unknown }>;
    receipt?: BuildTraceDocument["receipts"][number];
  },
): Promise<void> {
  const existingRow = await readBuildRuntime(db, buildId);
  const existing: BuildTraceDocument = existingRow?.trace
    ? await readJson(existingRow.trace as StoredPayload<BuildTraceDocument>)
    : { version: 1, updatedAt: new Date().toISOString(), traces: [], receipts: [] };
  const now = new Date().toISOString();
  const traceMap = new Map(existing.traces.map(item => [item.id, item]));
  for (const item of update.traces ?? []) {
    traceMap.set(item.id, { id: item.id, capturedAt: now, payload: item.payload });
  }
  const receipts = update.receipt ? [...existing.receipts, update.receipt].slice(-40) : existing.receipts;
  const doc: BuildTraceDocument = {
    version: 1,
    updatedAt: now,
    sessionId: update.sessionId ?? existing.sessionId,
    traces: Array.from(traceMap.values()).slice(-20),
    receipts,
  };
  const stored = await storeJson(doc);
  await upsertBuildRuntime(db, buildId, { trace: stored });
}

export async function readBuildTraceDoc(
  db: Pick<DrizzleDB, "select">,
  buildId: string,
): Promise<BuildTraceDocument | null> {
  const row = await readBuildRuntime(db, buildId);
  if (!row?.trace) return null;
  return await readJson(row.trace as StoredPayload<BuildTraceDocument>);
}

export async function saveBuildWipSnapshot(
  db: Pick<DrizzleDB, "insert">,
  buildId: string,
  draft: SourceDraft,
): Promise<StoredPayload<SourceDraft>> {
  const stored = await storeJson(draft);
  await upsertBuildRuntime(db, buildId, {
    wipSnapshot: stored,
    wipSnapshotAt: new Date(),
  });
  return stored;
}

export async function readBuildPendingControls(
  db: Pick<DrizzleDB, "select">,
  buildId: string,
): Promise<BuildPendingControls | null> {
  const row = await readBuildRuntime(db, buildId);
  if (!row?.controls) return null;
  return await readJson(row.controls as StoredPayload<BuildPendingControls>);
}

export async function writeBuildPendingControls(
  db: Pick<DrizzleDB, "insert">,
  buildId: string,
  controls: BuildPendingControls | null,
): Promise<BuildRuntimeRow> {
  const stored = controls ? await storeJson(controls) : null;
  return await upsertBuildRuntime(db, buildId, { controls: stored });
}
