import { Hono } from "hono";
import type { DrizzleDB } from "../db/index.js";
import { executeAsyncJob, parseAsyncJobEnvelope } from "../services/async-job-runner.js";
import {
  drainCloudWakeupOutbox,
  flushPendingCloudDispatches,
} from "../services/cloud-job-dispatcher.js";

interface SqsEventRecord {
  messageId?: string;
  body?: string;
}

interface SqsOrScheduleEventPayload {
  source?: string;
  Records?: SqsEventRecord[];
}

export function isLocalLambdaRuntimeEventRequest(headers: Headers, clientAddress?: string): boolean {
  if (headers.get("x-amz-cf-id") || headers.get("x-forwarded-for")) {
    return false;
  }
  if (!clientAddress) {
    return process.env.HOUSE_RUNTIME_PLATFORM === "aws-lambda";
  }
  return (
    clientAddress === "127.0.0.1"
    || clientAddress === "::1"
    || clientAddress === "::ffff:127.0.0.1"
  );
}

/**
 * AWS Lambda Web Adapter event pass-through endpoint (`AWS_LWA_PASS_THROUGH_PATH=/api/internal/lambda-sqs-events`).
 * Processes SQS batches from `house-async-jobs` inside `HouseJobWorker` Lambda
 * and returns partial `{ batchItemFailures }` so poison messages route cleanly to DLQ.
 */
export function createLambdaSqsEventRoutes(db: DrizzleDB) {
  const app = new Hono<{ Bindings: { clientAddress?: string } }>();

  app.post("/api/internal/lambda-sqs-events", async (c) => {
    if (!isLocalLambdaRuntimeEventRequest(c.req.raw.headers, c.env?.clientAddress)) {
      return c.json({ error: "Direct external access is forbidden" }, 403);
    }

    let payload: SqsOrScheduleEventPayload;
    try {
      payload = (await c.req.json()) as SqsOrScheduleEventPayload;
    } catch {
      return c.json({ error: "Invalid SQS event JSON" }, 400);
    }

    if (payload.source === "house.wakeup-recovery") {
      await flushPendingCloudDispatches();
      const outbox = await drainCloudWakeupOutbox();
      if (outbox.remaining > 0) {
        return c.json(
          { error: `Cloud wakeup outbox has ${outbox.remaining} undelivered item(s)`, ...outbox },
          500,
        );
      }
      return c.json({ ok: true, ...outbox });
    }

    const records = Array.isArray(payload.Records) ? payload.Records : [];
    const batchItemFailures: Array<{ itemIdentifier: string }> = [];

    for (const record of records) {
      const messageId = typeof record.messageId === "string" ? record.messageId : "";
      const body = typeof record.body === "string" ? record.body : "";
      const envelope = parseAsyncJobEnvelope(body);
      if (!envelope) {
        console.warn("[lambda-sqs-events] Dropping malformed SQS async job payload", { messageId });
        continue;
      }
      try {
        await executeAsyncJob(db, envelope, { runtime: "lambda" });
      } catch (error) {
        console.error("[lambda-sqs-events] Async job failed; returning item for SQS retry", {
          messageId,
          kind: envelope.kind,
          targetId: envelope.targetId,
          error: error instanceof Error ? error.message : String(error),
        });
        if (messageId) {
          batchItemFailures.push({ itemIdentifier: messageId });
        } else {
          throw error;
        }
      }
    }

    return c.json({ batchItemFailures });
  });

  return app;
}
