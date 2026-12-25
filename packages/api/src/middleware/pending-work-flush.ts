import type { MiddlewareHandler } from "hono";
import { flushPendingCloudDispatches } from "../services/cloud-job-dispatcher.js";
import { flushPendingCardPortraitWarms } from "../services/game-card-portraits.js";
import { flushPendingPublicProjectionRefreshes } from "../services/public-read-projections.js";
import { flushPendingCloudWsPushes } from "../services/ws-manager.js";

/**
 * Drains in-flight cloud dispatches, WebSocket pushes, projection refreshes,
 * and (on AWS Lambda when SQS is unconfigured) in-process card-portrait warms
 * before the HTTP request finishes and Lambda freezes.
 */
export function createPendingWorkFlushMiddleware(options: {
  isLambdaPlatform: boolean;
}): MiddlewareHandler {
  return async (_c, next) => {
    try {
      await next();
    } finally {
      await Promise.all([
        flushPendingCloudDispatches(),
        flushPendingCloudWsPushes(),
        flushPendingPublicProjectionRefreshes(),
        ...(options.isLambdaPlatform ? [flushPendingCardPortraitWarms()] : []),
      ]);
      // Projection refresh failures enqueue durable SQS retries from their catch
      // handler; drain any newly registered cloud dispatches before Lambda freezes.
      await flushPendingCloudDispatches();
    }
  };
}
