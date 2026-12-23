import { sql } from "drizzle-orm";
import type { DrizzleDB } from "../db/index.js";
import { userHasRole } from "../db/rbac.js";
import {
  isCloudRateLimitsActive,
  readCloudAnonymousUsageSummary,
} from "../lib/aws-dynamodb-rate-limits.js";
import {
  ANONYMOUS_ALLOWANCE_WINDOW_DAYS,
  ANONYMOUS_ALLOWANCE_WINDOW_MS,
  ANONYMOUS_CAMPAIGN_PREVIEW_LIMIT,
  ANONYMOUS_FREE_TURN_LIMIT,
  ANONYMOUS_GLOBAL_PREVIEW_LIMIT,
} from "./anonymous-text-usage.js";
import { GenerationAdmissionError } from "./generation-admission-error.js";

export async function requireAccountAdmin(db: Pick<DrizzleDB, "select">, userId: string) {
  const sysop = await userHasRole(db, userId, "sysop");
  if (!sysop && !await userHasRole(db, userId, "admin")) {
    throw new GenerationAdmissionError("admin_required", "Admin access is required.", 403);
  }
  return { sysop };
}

/** Source identities are disjoint; game spend is deliberately absent. No raw prompts or responses. */
const sources = sql`WITH usage AS (
 SELECT 'text:' || id AS id, 'text:' || id AS operation_id, user_id, kind, model, state,
 created_at, estimated_cost_microusd AS estimated, NULL::bigint AS actual,
 prompt_tokens, completion_tokens, pricing_source,
 CASE WHEN state = 'reserved' OR failed_before_dispatch THEN 0 ELSE 1 END AS attempts
 FROM account_text_operations
 UNION ALL
 SELECT 'avatar:' || id, 'avatar:' || id, user_id, 'portrait', model, status, created_at::timestamptz,
 CASE WHEN status IN ('queued','skipped') OR failure_code LIKE 'generation_%' THEN NULL ELSE estimated_cost_microusd END, NULL::bigint, NULL::integer, NULL::integer, 'legacy_avatar_estimate',
 CASE WHEN status IN ('queued','skipped') OR failure_code LIKE 'generation_%' THEN 0 ELSE 1 END
 FROM avatar_generation_requests
 UNION ALL
 SELECT 'visual:' || a.id, 'visual:' || o.id, o.user_id,
 CASE WHEN o.operation_key LIKE 'full-body:%' THEN 'full_body' ELSE 'image_localization' END,
 a.model, CASE WHEN a.finished_at IS NULL OR coalesce((a.receipt->>'chargeUncertain')::boolean,false) THEN 'uncertain'
 WHEN a.image_object IS NOT NULL OR a.localization IS NOT NULL THEN 'succeeded' ELSE 'failed' END,
 a.created_at::timestamptz, a.cost_microusd, NULL::bigint, NULL::integer, NULL::integer, 'visual_pricing:2026-09-21', 1
 FROM visual_render_attempts a JOIN visual_render_operations o ON o.id = a.operation_id WHERE o.user_id IS NOT NULL
 UNION ALL
 SELECT 'learning:' || c.id, 'learning:' || c.review_id || ':' || c.ordinal, r.owner_user_id, 'learning', r.selected_model,
 c.state, c.reserved_at::timestamptz, c.estimated_cost_microusd, c.actual_cost_microusd, NULL::integer, NULL::integer,
 c.pricing_source_id, CASE WHEN c.dispatched_at IS NULL THEN 0 ELSE greatest(1,jsonb_array_length(c.transport_receipts)) END
 FROM agent_learning_review_calls c JOIN agent_learning_reviews r ON r.id = c.review_id
)`;

const totals = sql`count(DISTINCT operation_id) FILTER (WHERE kind IN ('creation_assistant','profile_creation','profile_refinement'))::int AS text_requests,
 count(DISTINCT operation_id) FILTER (WHERE kind IN ('portrait','full_body'))::int AS images,
 coalesce(sum(attempts),0)::int AS attempts, count(*) FILTER (WHERE state = 'failed')::int AS failures,
 count(actual)::int AS actual_cost_records, coalesce(sum(actual),0)::float8 AS actual_microusd, coalesce(sum(estimated),0)::float8 AS estimated_microusd,
 count(*) FILTER (WHERE attempts > 0 AND actual IS NULL AND estimated IS NULL)::int AS unpriced,
 max(created_at) AS last_activity`;

const WINDOWS: Record<string, number | null> = { "24h": 1, "7d": 7, "30d": 30, all: null };

export type AnonymousUsageRow = {
  text_requests: number;
  visitors: number;
  failures: number;
  pending: number;
  unpriced: number;
  estimated_microusd: number;
  last_activity: string | null;
};

export interface AnonymousOperationItem {
  id: string;
  visitor_prefix: string;
  model: string | null;
  state: string;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  estimated_cost_microusd: number | null;
  created_at: string;
  source: "postgres" | "cloud_dynamodb";
}

function maxIso(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

export async function readAnonymousUsageForWindow(
  db: DrizzleDB,
  windowKey: keyof typeof WINDOWS,
  nowMs = Date.now(),
) {
  const days = WINDOWS[windowKey] ?? null;
  const sinceMs = days === null ? null : nowMs - days * 86_400_000;
  const sinceIso = sinceMs === null ? null : new Date(sinceMs).toISOString();
  const filter = sql`(${sinceIso}::timestamptz IS NULL OR created_at >= ${sinceIso}::timestamptz)`;

  const [pgSummaryRows, pgOperationsRows, cloudSummary] = await Promise.all([
    db.execute<AnonymousUsageRow>(sql`
      SELECT count(*)::int AS text_requests, count(DISTINCT visitor_hash)::int AS visitors,
        count(*) FILTER (WHERE state = 'failed')::int AS failures,
        count(*) FILTER (WHERE state IN ('dispatched','uncertain'))::int AS pending,
        count(*) FILTER (WHERE estimated_cost_microusd IS NULL)::int AS unpriced,
        coalesce(sum(estimated_cost_microusd),0)::float8 AS estimated_microusd,
        max(created_at) AS last_activity
      FROM anonymous_text_operations WHERE ${filter}`),
    db.execute<{
      id: string;
      visitor_prefix: string;
      model: string;
      state: string;
      prompt_tokens: number | null;
      completion_tokens: number | null;
      estimated_cost_microusd: number | null;
      created_at: string;
    }>(sql`
      SELECT id, left(visitor_hash, 8) AS visitor_prefix, model, state,
        prompt_tokens, completion_tokens, estimated_cost_microusd, created_at
      FROM anonymous_text_operations WHERE ${filter} ORDER BY created_at DESC, id LIMIT 25`),
    isCloudRateLimitsActive()
      ? readCloudAnonymousUsageSummary({
          nowMs,
          sinceMs,
          allowanceWindowMs: ANONYMOUS_ALLOWANCE_WINDOW_MS,
        }).catch(() => null)
      : Promise.resolve(null),
  ]);

  const pgSummary: AnonymousUsageRow = pgSummaryRows[0] ?? {
    text_requests: 0,
    visitors: 0,
    failures: 0,
    pending: 0,
    unpriced: 0,
    estimated_microusd: 0,
    last_activity: null,
  };
  const pgOps: AnonymousOperationItem[] = pgOperationsRows.map((row) => ({
    ...row,
    source: "postgres",
  }));

  if (!cloudSummary) {
    return {
      anonymous: pgSummary,
      anonymousOperations: pgOps,
      anonymousSource: "postgres" as const,
      anonymousTruncated: false,
    };
  }

  const cloudOps: AnonymousOperationItem[] = cloudSummary.operations.map((op) => ({
    id: op.id,
    visitor_prefix: op.visitorHashPrefix,
    model: op.model,
    state: op.state,
    prompt_tokens: op.promptTokens,
    completion_tokens: op.completionTokens,
    estimated_cost_microusd: op.estimatedCostMicrousd,
    created_at: op.createdAt,
    source: "cloud_dynamodb",
  }));

  const hasPg = pgSummary.text_requests > 0 || pgOps.length > 0;
  const mergedSummary: AnonymousUsageRow = {
    text_requests: pgSummary.text_requests + cloudSummary.textRequests,
    visitors: pgSummary.visitors + cloudSummary.visitors,
    failures: pgSummary.failures + cloudSummary.failures,
    pending: pgSummary.pending + cloudSummary.pending,
    unpriced: pgSummary.unpriced + cloudSummary.unpriced,
    estimated_microusd: pgSummary.estimated_microusd + cloudSummary.estimatedMicrousd,
    last_activity: maxIso(pgSummary.last_activity, cloudSummary.lastActivity),
  };
  const mergedOps = [...cloudOps, ...pgOps]
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
    .slice(0, 25);

  return {
    anonymous: mergedSummary,
    anonymousOperations: mergedOps,
    anonymousSource: hasPg ? ("merged" as const) : ("cloud_dynamodb" as const),
    anonymousTruncated: cloudSummary.truncated,
  };
}

export async function readAnonymousUsageOverview(db: DrizzleDB) {
  const nowMs = Date.now();
  const [day, week, month] = await Promise.all([
    readAnonymousUsageForWindow(db, "24h", nowMs),
    readAnonymousUsageForWindow(db, "7d", nowMs),
    readAnonymousUsageForWindow(db, "30d", nowMs),
  ]);
  return {
    last24h: day.anonymous,
    last7d: week.anonymous,
    last30d: month.anonymous,
    source: month.anonymousSource,
    truncated: month.anonymousTruncated,
    asOf: new Date(nowMs).toISOString(),
  };
}

export async function readAccountSpending(db: DrizzleDB, actor: string, query: Record<string, string>) {
  await requireAccountAdmin(db, actor);
  const sorts: Record<string, ReturnType<typeof sql>> = {
    spend: sql`(coalesce(t.actual_microusd,0) + coalesce(t.estimated_microusd,0))`,
    text: sql`coalesce(t.text_requests,0)`,
    images: sql`coalesce(t.images,0)`,
    attempts: sql`coalesce(t.attempts,0)`,
    failures: sql`coalesce(t.failures,0)`,
    activity: sql`t.last_activity`,
    pending: sql`coalesce(r.pending_generations,0)`,
    agents: sql`coalesce(ag.agent_count,0)`,
  };
  const window = query.window ?? "30d";
  const sort = query.sort ?? "spend";
  const dir = query.dir ?? "desc";
  const offset = Number(query.offset ?? 0);
  const status = query.status ?? "all";
  const activity = query.activity ?? "all";
  const plan = (query.plan ?? "").trim();
  const search = query.search ?? "";

  if (!["all", "paused", "pending"].includes(status)) {
    throw new GenerationAdmissionError("invalid_query", "Invalid account status filter.", 400);
  }
  if (!["all", "active"].includes(activity)) {
    throw new GenerationAdmissionError("invalid_query", "Invalid activity filter.", 400);
  }
  if (dir !== "asc" && dir !== "desc") {
    throw new GenerationAdmissionError("invalid_query", "Invalid sort direction.", 400);
  }
  if (!(window in WINDOWS) || !(sort in sorts) || !Number.isSafeInteger(offset) || offset < 0 || search.length > 200 || plan.length > 100) {
    throw new GenerationAdmissionError("invalid_query", "Invalid usage filters.", 400);
  }

  const nowMs = Date.now();
  const since = WINDOWS[window] === null ? null : new Date(nowMs - WINDOWS[window]! * 86_400_000).toISOString();
  const filter = sql`(${since}::timestamptz IS NULL OR created_at >= ${since}::timestamptz)`;
  const coverage = "Character text collection starts with this release. Earlier text usage is unavailable; image and learning coverage depends on retained journals. Game spend is separate.";
  const anonymousPolicy = {
    freeTurnsPerVisitor: ANONYMOUS_FREE_TURN_LIMIT,
    windowDays: ANONYMOUS_ALLOWANCE_WINDOW_DAYS,
    globalPerMinute: ANONYMOUS_GLOBAL_PREVIEW_LIMIT,
    campaignPerMinute: ANONYMOUS_CAMPAIGN_PREVIEW_LIMIT,
  };

  if (query.userId) {
    const [accountRow] = await db.execute<{ id: string; public_id: string; handle: string | null; label: string }>(sql`
      SELECT id, public_id, handle, coalesce(display_name, handle, wallet_address, id) AS label
      FROM users WHERE id = ${query.userId} OR public_id::text = ${query.userId} LIMIT 1`);
    const resolvedUserId = accountRow?.id ?? query.userId;
    const summary = await db.execute(sql`${sources} SELECT ${totals} FROM usage WHERE user_id = ${resolvedUserId} AND ${filter}`);
    const operations = await db.execute(sql`${sources} SELECT operation_id, kind, model, ${totals} FROM usage WHERE user_id = ${resolvedUserId} AND ${filter} GROUP BY operation_id, kind, model ORDER BY max(created_at) DESC, operation_id LIMIT 26 OFFSET ${offset}`);
    const attempts = query.operationId
      ? await db.execute(sql`${sources} SELECT id, operation_id, kind, model, state, created_at, estimated, actual, prompt_tokens, completion_tokens, pricing_source FROM usage WHERE user_id = ${resolvedUserId} AND operation_id = ${query.operationId} ORDER BY created_at, id LIMIT 100`)
      : [];
    return {
      accountMeta: accountRow ?? null,
      summary: summary[0],
      operations: operations.slice(0, 25),
      nextOffset: operations.length > 25 ? offset + 25 : null,
      attempts,
      coverage,
      asOf: new Date(nowMs).toISOString(),
    };
  }

  const orderExpr = dir === "asc"
    ? sql`${sorts[sort]} ASC NULLS LAST, u.id ASC`
    : sql`${sorts[sort]} DESC NULLS LAST, u.id ASC`;

  const whereClause = sql`
    (${search} = '' OR concat_ws(' ', u.id, u.public_id::text, u.display_name, u.handle, u.wallet_address) ILIKE ${"%" + search + "%"})
    AND (${status} = 'all' OR (${status} = 'paused' AND coalesce(a.paused, false)) OR (${status} = 'pending' AND coalesce(r.pending_generations, 0) > 0))
    AND (${activity} = 'all' OR coalesce(t.attempts, 0) > 0 OR t.last_activity IS NOT NULL)
    AND (${plan} = '' OR lower(coalesce(p.name, 'Free')) = lower(${plan}) OR lower(coalesce(a.plan_id, 'free')) = lower(${plan}))
  `;

  const [rows, windowTotalsRows, anonymousData] = await Promise.all([
    db.execute(sql`${sources}, totals AS (SELECT user_id, ${totals} FROM usage WHERE ${filter} GROUP BY user_id)
      SELECT u.id, u.public_id, u.handle,
        coalesce(p.name,'Free') AS plan_name, coalesce(a.paused,false) AS generation_paused,
        coalesce(r.pending_generations,0) AS pending_generations, coalesce(r.uncertain_generations,0) AS uncertain_generations,
        coalesce(ag.agent_count, 0)::int AS agent_count,
        coalesce(u.display_name,u.handle,u.wallet_address,u.id) AS label,
        coalesce(t.text_requests,0) AS text_requests, coalesce(t.images,0) AS images, coalesce(t.attempts,0) AS attempts,
        coalesce(t.actual_cost_records,0) AS actual_cost_records, coalesce(t.failures,0) AS failures,
        coalesce(t.actual_microusd,0) AS actual_microusd, coalesce(t.estimated_microusd,0) AS estimated_microusd,
        coalesce(t.unpriced,0) AS unpriced, t.last_activity
      FROM users u
      LEFT JOIN totals t ON t.user_id = u.id
      LEFT JOIN inference_accounts a ON a.user_id = u.id
      LEFT JOIN inference_plans p ON p.id = a.plan_id
      LEFT JOIN (
        SELECT user_id, count(*)::int AS pending_generations,
          count(*) FILTER (WHERE state = 'uncertain')::int AS uncertain_generations
        FROM inference_reservations WHERE state IN ('reserved','dispatched','uncertain') GROUP BY user_id
      ) r ON r.user_id = u.id
      LEFT JOIN (
        SELECT user_id, count(*)::int AS agent_count FROM agent_profiles WHERE archived_at IS NULL GROUP BY user_id
      ) ag ON ag.user_id = u.id
      WHERE ${whereClause}
      ORDER BY ${orderExpr} LIMIT 26 OFFSET ${offset}`),
    db.execute(sql`${sources}, totals AS (SELECT user_id, ${totals} FROM usage WHERE ${filter} GROUP BY user_id)
      SELECT
        count(*)::int AS total_accounts,
        count(*) FILTER (WHERE coalesce(t.attempts, 0) > 0 OR t.last_activity IS NOT NULL)::int AS active_accounts,
        count(*) FILTER (WHERE coalesce(a.paused, false))::int AS paused_accounts,
        count(*) FILTER (WHERE coalesce(r.pending_generations, 0) > 0)::int AS pending_accounts,
        coalesce(sum(r.pending_generations), 0)::int AS pending_generations,
        coalesce(sum(r.uncertain_generations), 0)::int AS uncertain_generations,
        coalesce(sum(t.text_requests), 0)::int AS text_requests,
        coalesce(sum(t.images), 0)::int AS images,
        coalesce(sum(t.attempts), 0)::int AS attempts,
        coalesce(sum(t.failures), 0)::int AS failures,
        coalesce(sum(t.actual_cost_records), 0)::int AS actual_cost_records,
        coalesce(sum(t.actual_microusd), 0)::float8 AS actual_microusd,
        coalesce(sum(t.estimated_microusd), 0)::float8 AS estimated_microusd,
        coalesce(sum(t.unpriced), 0)::int AS unpriced,
        max(t.last_activity) AS last_activity
      FROM users u
      LEFT JOIN totals t ON t.user_id = u.id
      LEFT JOIN inference_accounts a ON a.user_id = u.id
      LEFT JOIN inference_plans p ON p.id = a.plan_id
      LEFT JOIN (
        SELECT user_id, count(*)::int AS pending_generations,
          count(*) FILTER (WHERE state = 'uncertain')::int AS uncertain_generations
        FROM inference_reservations WHERE state IN ('reserved','dispatched','uncertain') GROUP BY user_id
      ) r ON r.user_id = u.id
      WHERE ${whereClause}`),
    readAnonymousUsageForWindow(db, window, nowMs),
  ]);

  return {
    accounts: rows.slice(0, 25),
    windowTotals: windowTotalsRows[0] ?? null,
    anonymous: anonymousData.anonymous,
    anonymousOperations: anonymousData.anonymousOperations,
    anonymousSource: anonymousData.anonymousSource,
    anonymousTruncated: anonymousData.anonymousTruncated,
    anonymousPolicy,
    nextOffset: rows.length > 25 ? offset + 25 : null,
    coverage,
    asOf: new Date(nowMs).toISOString(),
  };
}
