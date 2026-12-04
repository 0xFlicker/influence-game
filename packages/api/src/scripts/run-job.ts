/**
 * Standalone ECS Fargate background job entrypoint (`dist/run-job.js`) for
 * long-running jobs such as `owner_learning_review` (OpenAI Flex processing)
 * that can exceed AWS Lambda's 15-minute execution ceiling.
 */
import { closeDB, createDB, resolveDatabaseUrl, waitForDatabaseReady } from "../db/index.js";
import { loadSsmEnvironmentIfConfigured } from "../lib/ssm-env-bootstrap.js";
import { executeAsyncJob, parseAsyncJobEnvelope } from "../services/async-job-runner.js";
import type { AsyncJobKind } from "../services/cloud-job-dispatcher.js";

await loadSsmEnvironmentIfConfigured();

const jobKind = (process.env.JOB_KIND ?? process.argv[2] ?? "").trim() as AsyncJobKind;
const targetId = (process.env.JOB_TARGET_ID ?? process.argv[3] ?? "").trim();

const envelope = parseAsyncJobEnvelope(
  JSON.stringify({
    schema: "house.async-job.v1",
    kind: jobKind,
    targetId,
  }),
);

if (!envelope) {
  console.error("[run-job] Missing or invalid JOB_KIND / JOB_TARGET_ID", { jobKind, targetId });
  process.exit(2);
}

process.env.DB_POOL_MAX ??= "4";
process.env.DB_IDLE_TIMEOUT_SECONDS ??= "20";

const databaseUrl = resolveDatabaseUrl();
const db = createDB(databaseUrl);
const abortController = new AbortController();

const handleSignal = (signal: string) => {
  console.info(`[run-job] Received ${signal}; aborting ${envelope.kind}:${envelope.targetId}`);
  abortController.abort(new Error(`Terminated by ${signal}`));
};
process.once("SIGTERM", () => handleSignal("SIGTERM"));
process.once("SIGINT", () => handleSignal("SIGINT"));

try {
  await waitForDatabaseReady(db);
  const outcome = await executeAsyncJob(db, envelope, {
    signal: abortController.signal,
    runtime: "fargate",
  });
  console.info(JSON.stringify({ ok: true, component: "fargate-job-worker", ...outcome }));
  await closeDB(databaseUrl);
  process.exit(0);
} catch (error) {
  console.error(
    JSON.stringify({
      ok: false,
      component: "fargate-job-worker",
      kind: envelope.kind,
      targetId: envelope.targetId,
      error: error instanceof Error ? error.message : String(error),
    }),
  );
  await closeDB(databaseUrl).catch(() => {});
  process.exit(1);
}
