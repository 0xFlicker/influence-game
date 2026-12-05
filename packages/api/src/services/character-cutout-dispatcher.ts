import { randomUUID } from "node:crypto";
import { operationalError } from "@influence/engine/operational-errors";
import { BatchClient, SubmitJobCommand } from "@aws-sdk/client-batch";
import { and, asc, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import { schema, type DrizzleDB } from "../db/index.js";
import { createCharacterCutoutRoutes } from "../routes/character-cutouts.js";
import { CUTOUT_RECIPE, cutoutMode, expireCutoutLeases, prepareCutoutDemands, reserveCutout } from "./character-cutouts.js";

export interface LocalCutoutRunner {
  run(job: { jobId: string; token: string; apiUrl: string; image: string; containerName: string }): Promise<number>;
  stop?(containerName: string): Promise<void>;
}

const defaultLocalRunner: LocalCutoutRunner = {
  async run({ jobId, token, apiUrl, image, containerName }) {
    const child = Bun.spawn([
      "docker", "run", "--rm", "--name", containerName,
      "--cpus=2", "--memory=16g", "--memory-swap=16g",
      "-e", "CUTOUT_API_URL", "-e", "CUTOUT_JOB_ID", "-e", "CUTOUT_JOB_TOKEN",
      image,
    ], {
      env: { ...process.env, CUTOUT_API_URL: apiUrl, CUTOUT_JOB_ID: jobId, CUTOUT_JOB_TOKEN: token },
      stdout: "inherit",
      stderr: "inherit",
    });
    return child.exited;
  },
  async stop(containerName) {
    await Bun.spawn(["docker", "stop", "--time", "2", containerName], { stdout: "ignore", stderr: "ignore" }).exited;
  },
};

/** One bounded, best-effort loop; database reservations fence multiple API instances. */
export function startCharacterCutoutDispatcher(
  db: DrizzleDB,
  canClaimWork: () => boolean,
  options: { pollMs?: number; localRunner?: LocalCutoutRunner } = {},
) {
  const mode = cutoutMode();
  const client = mode === "aws-batch" ? new BatchClient({ region: process.env.AWS_REGION }) : null;
  const localRunner = mode === "local" ? (options.localRunner ?? defaultLocalRunner) : null;
  let localServer: ReturnType<typeof Bun.serve> | null = null;
  const activeContainers = new Set<string>();
  const localTasks = new Set<Promise<void>>();
  let stopped = false;
  let running: Promise<void> | null = null;

  function ensureLocalCallbackServer(apiUrl: string) {
    if (localServer || options.localRunner) return;
    const url = new URL(apiUrl);
    const port = Number(url.port || 80);
    if (!Number.isInteger(port) || port <= 0) return;
    try {
      localServer = Bun.serve({ hostname: "0.0.0.0", port, fetch: createCharacterCutoutRoutes(db).fetch });
    } catch (error) {
      // If another process (or the API server itself) already listens on this port, reuse it.
      if ((error as { code?: string })?.code !== "EADDRINUSE") throw error;
    }
  }

  async function tick() {
    if (stopped || !canClaimWork()) return;
    if (mode !== "disabled") await expireCutoutLeases(db);
    await prepareCutoutDemands(db);
    if ((!client && !localRunner) || !canClaimWork()) return;
    const maxConcurrent = mode === "local" ? 1 : 2;
    if (mode === "local" && localTasks.size >= maxConcurrent) return;
    // Capacity is also bounded by the Batch compute environment (or local host RAM).
    // This limit avoids submitting a large backlog whose capabilities would expire in the queue.
    const active = await db.select({ id: schema.characterCutouts.id }).from(schema.characterCutouts)
      .where(inArray(schema.characterCutouts.status, ["submitted", "running"]));
    const pending = await db.select({ id: schema.characterCutouts.id }).from(schema.characterCutouts)
      .where(eq(schema.characterCutouts.status, "pending")).orderBy(asc(schema.characterCutouts.createdAt)).limit(Math.max(0, maxConcurrent - active.length));
    for (const row of pending) {
      if (stopped || !canClaimWork()) return;
      if (mode === "local" && localTasks.size >= maxConcurrent) return;
      const reservation = await reserveCutout(db, row.id);
      if (!reservation) continue;
      if (client) {
        try {
          const result = await client.send(new SubmitJobCommand({
            jobName: `cutout-${row.id}-${reservation.job.attempts}`, jobQueue: process.env.CUTOUT_BATCH_QUEUE!,
            jobDefinition: process.env.CUTOUT_BATCH_JOB_DEFINITION!,
            containerOverrides: { environment: [
              { name: "CUTOUT_API_URL", value: process.env.CUTOUT_API_URL! },
              { name: "CUTOUT_JOB_ID", value: row.id }, { name: "CUTOUT_JOB_TOKEN", value: reservation.token },
            ] },
          }), { abortSignal: AbortSignal.timeout(30_000) });
          await db.update(schema.characterCutouts).set({ batchJobId: result.jobId ?? null })
            .where(and(eq(schema.characterCutouts.id, row.id), eq(schema.characterCutouts.tokenHash, reservation.job.tokenHash!)));
        } catch (error) {
          // Submission may have succeeded. Keep its fence until lease expiry instead
          // of immediately issuing another paid job with a second valid capability.
          console.error("[worker-error]", operationalError("cutout-dispatcher", "batch_submission_unconfirmed",
            "Batch submission is unconfirmed. The job will wait for claim or expiry.", error, { job_id: row.id }));
          await db.update(schema.characterCutouts).set({ error: "Batch submission unconfirmed; waiting for claim or expiry" })
            .where(and(eq(schema.characterCutouts.id, row.id), eq(schema.characterCutouts.tokenHash, reservation.job.tokenHash!)));
        }
      } else if (localRunner) {
        const apiUrl = process.env.CUTOUT_API_URL!;
        const image = process.env.CUTOUT_DOCKER_IMAGE ?? "house-character-cutouts:local";
        const containerName = `house-cutout-${randomUUID()}`;
        try {
          ensureLocalCallbackServer(apiUrl);
        } catch (error) {
          console.error("[worker-error]", operationalError("cutout-dispatcher", "local_callback_server_failed",
            "Local cutout callback server failed to bind.", error, { job_id: row.id }));
          await db.update(schema.characterCutouts).set({ error: "Local cutout callback server failed to bind; waiting for lease expiry" })
            .where(and(eq(schema.characterCutouts.id, row.id), eq(schema.characterCutouts.tokenHash, reservation.job.tokenHash!)));
          continue;
        }
        activeContainers.add(containerName);
        const task = (async () => {
          try {
            const code = await localRunner.run({ jobId: row.id, token: reservation.token, apiUrl, image, containerName });
            if (code !== 0) {
              const error = `Local cutout container exited ${code}; lease retained until expiry`;
              await db.update(schema.characterCutouts).set({ error })
                .where(and(eq(schema.characterCutouts.id, row.id), eq(schema.characterCutouts.tokenHash, reservation.job.tokenHash!)));
            }
          } catch (error) {
            console.error("[worker-error]", operationalError("cutout-dispatcher", "local_cutout_failed",
              "Local cutout runner failed.", error, { job_id: row.id }));
            await db.update(schema.characterCutouts).set({ error: error instanceof Error ? error.message.slice(0, 500) : "Local cutout runner failed" })
              .where(and(eq(schema.characterCutouts.id, row.id), eq(schema.characterCutouts.tokenHash, reservation.job.tokenHash!)));
          } finally {
            activeContainers.delete(containerName);
          }
        })();
        localTasks.add(task);
        void task.finally(() => { localTasks.delete(task); });
      }
    }
  }
  const launch = () => {
    if (!running) running = tick().catch(error => console.error("[worker-error]", operationalError("cutout-dispatcher", "dispatch_iteration_failed", "The cutout dispatcher iteration failed.", error))).finally(() => { running = null; });
  };
  const pollMs = options.pollMs ?? (mode === "local" ? 2_000 : 15_000);
  const timer = setInterval(launch, pollMs);
  launch();
  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      await running;
      if (localRunner?.stop) {
        await Promise.all([...activeContainers].map((name) => localRunner.stop!(name).catch(() => {})));
      }
      await Promise.allSettled([...localTasks]);
      localServer?.stop(true);
      localServer = null;
      client?.destroy();
    },
  };
}

/**
 * Stateless one-shot cutout dispatcher for AWS Lambda (`HouseJobWorker`).
 * Prepares cutout demands, expires stale leases, and submits up to 2 pending
 * jobs to AWS Batch without starting an open-ended timer.
 */
export async function dispatchPendingCharacterCutoutsOnce(
  db: DrizzleDB,
  options: { batchClient?: BatchClient } = {},
): Promise<{ submitted: number }> {
  const mode = cutoutMode();
  if (mode !== "disabled") await expireCutoutLeases(db);
  await prepareCutoutDemands(db);
  if (mode !== "aws-batch") return { submitted: 0 };

  const ownedClient = options.batchClient ? null : new BatchClient({ region: process.env.AWS_REGION });
  const client = options.batchClient ?? ownedClient!;
  let submitted = 0;
  try {
    const maxConcurrent = 2;
    const active = await db
      .select({ id: schema.characterCutouts.id })
      .from(schema.characterCutouts)
      .where(inArray(schema.characterCutouts.status, ["submitted", "running"]));
    const pending = await db
      .select({ id: schema.characterCutouts.id })
      .from(schema.characterCutouts)
      .where(eq(schema.characterCutouts.status, "pending"))
      .orderBy(asc(schema.characterCutouts.createdAt))
      .limit(Math.max(0, maxConcurrent - active.length));
    for (const row of pending) {
      const reservation = await reserveCutout(db, row.id);
      if (!reservation) continue;
      try {
        const result = await client.send(
          new SubmitJobCommand({
            jobName: `cutout-${row.id}-${reservation.job.attempts}`,
            jobQueue: process.env.CUTOUT_BATCH_QUEUE!,
            jobDefinition: process.env.CUTOUT_BATCH_JOB_DEFINITION!,
            containerOverrides: {
              environment: [
                { name: "CUTOUT_API_URL", value: process.env.CUTOUT_API_URL! },
                { name: "CUTOUT_JOB_ID", value: row.id },
                { name: "CUTOUT_JOB_TOKEN", value: reservation.token },
              ],
            },
          }),
          { abortSignal: AbortSignal.timeout(30_000) },
        );
        await db
          .update(schema.characterCutouts)
          .set({ batchJobId: result.jobId ?? null })
          .where(and(eq(schema.characterCutouts.id, row.id), eq(schema.characterCutouts.tokenHash, reservation.job.tokenHash!)));
        submitted += 1;
      } catch (error) {
        console.error(
          "[worker-error]",
          operationalError("cutout-dispatcher", "batch_submission_unconfirmed", "Batch submission is unconfirmed. The job will wait for claim or expiry.", error, { job_id: row.id }),
        );
        await db
          .update(schema.characterCutouts)
          .set({ error: "Batch submission unconfirmed; waiting for claim or expiry" })
          .where(and(eq(schema.characterCutouts.id, row.id), eq(schema.characterCutouts.tokenHash, reservation.job.tokenHash!)));
      }
    }
    return { submitted };
  } finally {
    ownedClient?.destroy();
  }
}

/**
 * Computes the next bounded SQS delay (in seconds) required to keep cutout work
 * progressing on scale-to-zero runtimes:
 * - Unprepared demands or pending cutouts with open concurrency slots -> 2s (or bounded backoff if stalled)
 * - Ready cutouts awaiting public/private character art save -> 15..300s bounded backoff, stopping once exhausted
 * - Submitted/running cutouts -> bounded hop up to earliest `leaseUntil` (capped at 900s)
 *   so unconfirmed Batch submissions or crashed workers always reach `expireCutoutLeases()`.
 */
export async function nextCharacterCutoutDispatchDelaySeconds(
  db: DrizzleDB,
  options: { retryAttempt?: number } = {},
): Promise<number | null> {
  const mode = cutoutMode();
  if (mode === "disabled") return null;

  const retryAttempt = Math.max(0, Math.floor(options.retryAttempt ?? 0));

  const [unpreparedDemand] = await db
    .select({ id: schema.characterCutoutDemands.id })
    .from(schema.characterCutoutDemands)
    .where(
      and(
        eq(schema.characterCutoutDemands.recipe, CUTOUT_RECIPE),
        isNull(schema.characterCutoutDemands.cutoutId),
        isNull(schema.characterCutoutDemands.error),
      ),
    )
    .limit(1);
  if (unpreparedDemand) {
    if (retryAttempt === 0) return 2;
    if (retryAttempt < 6) return Math.min(300, 15 * 2 ** (retryAttempt - 1));
  }

  const activeRows = await db
    .select({
      id: schema.characterCutouts.id,
      delaySeconds: sql<number>`GREATEST(
        15,
        LEAST(
          900,
          CEIL(EXTRACT(EPOCH FROM (COALESCE(${schema.characterCutouts.leaseUntil}, now()) - now()))) + 2
        )
      )::int`,
    })
    .from(schema.characterCutouts)
    .where(inArray(schema.characterCutouts.status, ["submitted", "running"]));

  if (mode === "aws-batch" && activeRows.length < 2) {
    const [pendingRow] = await db
      .select({ id: schema.characterCutouts.id })
      .from(schema.characterCutouts)
      .where(
        and(
          eq(schema.characterCutouts.status, "pending"),
          lt(schema.characterCutouts.attempts, 3),
        ),
      )
      .limit(1);
    if (pendingRow) {
      if (retryAttempt === 0) return 2;
      if (retryAttempt < 6) return Math.min(300, 15 * 2 ** (retryAttempt - 1));
    }
  }

  const [unsavedReady] = await db
    .select({
      id: schema.characterCutouts.id,
      saveError: schema.characterCutouts.saveError,
      readyAt: schema.characterCutouts.readyAt,
      createdAt: schema.characterCutouts.createdAt,
      artSaveAttemptedAt: schema.characterCutouts.artSaveAttemptedAt,
    })
    .from(schema.characterCutouts)
    .where(
      and(
        eq(schema.characterCutouts.status, "ready"),
        isNull(schema.characterCutouts.artSavedAt),
      ),
    )
    .orderBy(
      sql`coalesce(${schema.characterCutouts.artSaveAttemptedAt}, ${schema.characterCutouts.readyAt}, ${schema.characterCutouts.createdAt}) ASC`,
      asc(schema.characterCutouts.id),
    )
    .limit(1);
  if (unsavedReady) {
    const baseMs = (unsavedReady.readyAt ?? unsavedReady.createdAt).getTime();
    const attemptedMs = unsavedReady.artSaveAttemptedAt?.getTime() ?? baseMs;
    const elapsedSec = Math.max(0, (attemptedMs - baseMs) / 1000);
    const exhaustedByAttempts = retryAttempt >= 6;
    const exhaustedByAge = Boolean(unsavedReady.saveError) && elapsedSec >= 1800;
    if (!exhaustedByAttempts && !exhaustedByAge) {
      if (!unsavedReady.saveError && retryAttempt === 0) {
        return 15;
      }
      const attemptBackoff = Math.min(300, 15 * 2 ** Math.min(retryAttempt, 5));
      const ageBackoff =
        unsavedReady.saveError && elapsedSec >= 10
          ? Math.min(300, Math.max(30, Math.ceil(elapsedSec * 2)))
          : 15;
      return Math.max(attemptBackoff, ageBackoff);
    }
  }

  if (activeRows.length > 0) {
    return Math.min(...activeRows.map((row) => row.delaySeconds));
  }

  return null;
}
