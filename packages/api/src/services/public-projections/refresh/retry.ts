import type { DrizzleDB } from "../../../db/index.js";
import { fireAndForgetAsyncJob } from "../../cloud-job-dispatcher.js";
import { activePublicProjectionStore } from "../store/active.js";
import type { PublicProjectionStore } from "../store/contract.js";
import type { PublicProjectionTransition } from "./context.js";
import { refreshPublicProjectionsForTransition } from "./dispatch.js";
import { invalidateStalePublicProjectionsAfterFailure } from "./invalidate.js";

const inFlightRefreshes = new Set<Promise<void>>();

export async function flushPendingPublicProjectionRefreshes(): Promise<void> {
  while (inFlightRefreshes.size > 0) {
    await Promise.allSettled([...inFlightRefreshes]);
  }
}

function trackRefresh(promise: Promise<void>): Promise<void> {
  const tracked = promise.finally(() => {
    inFlightRefreshes.delete(tracked);
  });
  inFlightRefreshes.add(tracked);
  return tracked;
}

function transitionRetryTargetId(transition: PublicProjectionTransition): string {
  switch (transition.kind) {
    case "game_live_summary_changed":
    case "game_changed":
    case "game_completed":
    case "game_hidden":
    case "game_card_portraits_warm":
      return transition.gameId ?? transition.gameSlug ?? transition.kind;
    case "season_changed":
      return transition.seasonId ?? transition.seasonSlug ?? transition.kind;
    case "championship_changed":
      return transition.eventId ?? transition.seasonId ?? transition.kind;
    case "agent_profile_updated":
    case "agent_visibility_changed":
      return transition.agentId;
    case "player_profile_updated":
    case "player_visibility_changed":
      return transition.userPublicId ?? transition.userId ?? transition.kind;
    case "billing_catalog_changed":
      return transition.stripeMode ?? transition.kind;
    default:
      return transition.kind;
  }
}

function serializeTransitionPayload(
  transition: PublicProjectionTransition,
): Record<string, unknown> {
  return {
    transitionKind: transition.kind,
    ...("gameId" in transition && transition.gameId ? { gameId: transition.gameId } : {}),
    ...("gameSlug" in transition && transition.gameSlug ? { gameSlug: transition.gameSlug } : {}),
    ...("seasonId" in transition && transition.seasonId ? { seasonId: transition.seasonId } : {}),
    ...("seasonSlug" in transition && transition.seasonSlug ? { seasonSlug: transition.seasonSlug } : {}),
    ...("eventId" in transition && transition.eventId ? { eventId: transition.eventId } : {}),
    ...("agentId" in transition && transition.agentId ? { agentId: transition.agentId } : {}),
    ...("ownerUserId" in transition && transition.ownerUserId ? { ownerUserId: transition.ownerUserId } : {}),
    ...("ownerPublicId" in transition && transition.ownerPublicId ? { ownerPublicId: transition.ownerPublicId } : {}),
    ...("userId" in transition && transition.userId ? { userId: transition.userId } : {}),
    ...("userPublicId" in transition && transition.userPublicId ? { userPublicId: transition.userPublicId } : {}),
    ...("previousHandle" in transition && transition.previousHandle ? { previousHandle: transition.previousHandle } : {}),
    ...("agentIds" in transition && Array.isArray(transition.agentIds) && transition.agentIds.length > 0
      ? { agentIds: transition.agentIds }
      : {}),
    ...("views" in transition && Array.isArray(transition.views) && transition.views.length > 0
      ? { views: [...transition.views] }
      : {}),
    ...("rewarmCompleted" in transition && transition.rewarmCompleted === true
      ? { rewarmCompleted: true }
      : {}),
    ...("stripeMode" in transition && transition.stripeMode
      ? { stripeMode: transition.stripeMode }
      : {}),
  };
}

/**
 * Post-commit best-effort projection refresh. Never throws into user-facing
 * mutations; tracks in-flight work so Lambda handlers flush before freezing.
 * On failure, durably enqueues a `public_projection_refresh` retry via SQS
 * (with S3 wakeup-outbox fallback) and invalidates affected hide snapshots so
 * stale hidden records are never served indefinitely.
 */
export function refreshPublicProjectionsBestEffort(
  db: DrizzleDB,
  transition: PublicProjectionTransition,
  options: { store?: PublicProjectionStore } = {},
): Promise<void> {
  const store = options.store ?? activePublicProjectionStore();
  if (store.backend === "disabled") {
    return Promise.resolve();
  }
  return trackRefresh(
    refreshPublicProjectionsForTransition(db, transition, { store })
      .then(() => undefined)
      .catch(async (error) => {
        console.warn("[public-projections] Post-commit projection refresh failed; scheduling durable retry", {
          transition,
          error: error instanceof Error ? error.message : String(error),
        });
        await invalidateStalePublicProjectionsAfterFailure(db, transition, { store });
        fireAndForgetAsyncJob("public_projection_refresh", transitionRetryTargetId(transition), {
          delaySeconds: 5,
          payload: serializeTransitionPayload(transition),
        });
      }),
  );
}
