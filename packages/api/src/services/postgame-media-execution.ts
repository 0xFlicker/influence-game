import { renderExecutionConfig } from "@influence/engine/render-execution-config";
import { and, count, eq, gt, inArray } from "drizzle-orm";
import { createHmac } from "node:crypto";
import { schema, type DrizzleDB } from "../db/index.js";
import { claimPostgameMedia } from "./postgame-media-worker.js";
import { dispatchRenderJobs } from "./render-job-dispatch.js";

type Transaction = Parameters<Parameters<DrizzleDB["transaction"]>[0]>[0];

export function remoteRenderingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return renderExecutionConfig(env).mode === "remote";
}

async function lockRelease(tx: Transaction) {
  await tx.insert(schema.postgameMediaRenderRelease).values({ id: 1 }).onConflictDoNothing();
  return (await tx.select().from(schema.postgameMediaRenderRelease).where(eq(schema.postgameMediaRenderRelease.id, 1)).for("update"))[0]!;
}

/** Local development worker claim seam; remote production/staging rendering uses AWS Batch exclusively. */
export async function claimLocalPostgameMedia(db: DrizzleDB, workerToken: string) {
  const execution = renderExecutionConfig();
  if (execution.mode !== "local" || execution.targets?.trailer === "aws-batch") {
    return { admitted: false as const, claim: null };
  }
  return db.transaction(async (tx) => {
    const row = await lockRelease(tx);
    if (row.mode !== "local" || row.draining) return { admitted: false as const, claim: null };
    return { admitted: true as const, claim: await claimPostgameMedia(tx, workerToken) };
  });
}

/** Read-only inspection of historical release receipts and active local leases. */
export async function getRenderRelease(db: DrizzleDB) {
  const [row] = await db.select().from(schema.postgameMediaRenderRelease).where(eq(schema.postgameMediaRenderRelease.id, 1));
  const [active] = await db.select({ value: count() }).from(schema.gamePostgameMedia).where(and(
    inArray(schema.gamePostgameMedia.status, ["claimed", "rendering", "composing", "uploading"]),
    gt(schema.gamePostgameMedia.leaseExpiresAt, new Date().toISOString()),
  ));
  return {
    generation: row?.generation ?? null,
    workerDigest: row?.workerDigest ?? null,
    mode: row?.mode ?? "local",
    draining: row?.draining ?? false,
    activeLeases: active?.value ?? 0,
  };
}

/** Shared HMAC-SHA256 request signing used by the AWS Batch render submission adapter. */
export function signedRenderWake(body: string, secret: string, timestamp = Math.floor(Date.now() / 1000).toString()) {
  return {
    "X-Render-Timestamp": timestamp,
    "X-Render-Signature": createHmac("sha256", secret).update(`${timestamp}\n${body}`).digest("hex"),
  };
}

export function startRenderWakeDispatcher(db: DrizzleDB, canDispatch: () => boolean) {
  let stopped = false;
  let running: Promise<unknown> | null = null;
  const sweep = () => {
    if (stopped || running || !canDispatch()) return;
    running = dispatchRenderJobs(db).catch(() => {
      console.warn("[postgame-media] Render dispatch deferred");
    }).finally(() => {
      running = null;
    });
  };
  const timer = setInterval(sweep, 30_000);
  timer.unref();
  sweep();
  return { async stop() { stopped = true; clearInterval(timer); await running; } };
}
