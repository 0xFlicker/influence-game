import type { ParticipationFilter } from "@influence/engine/house-participation";
import type { DrizzleDB } from "../../../db/index.js";
import type { ReadProjectionOptions } from "../contracts.js";
import { activePublicProjectionStore } from "../store/active.js";
import {
  readPublicAgentProfileSnapshot as readAgentProfileFromStore,
  readPublicAgentCardSnapshot as readAgentCardFromStore,
} from "./agents.js";
import {
  readPublicPlayerHistoryPageSnapshot as readPlayerHistoryPageFromStore,
  readPublicPlayerHistoryFirstPageSnapshot as readPlayerHistoryFirstPageFromStore,
} from "./history.js";
import {
  readPublicPlayerProfileSnapshot as readPlayerProfileFromStore,
  tryReadPublicPlayerProfileFromStore,
} from "./players.js";

export async function readPublicAgentProfileSnapshot(
  db: DrizzleDB,
  agentId: string,
  gameKind: ParticipationFilter = "all",
  options: ReadProjectionOptions = {},
) {
  const store = options.store ?? activePublicProjectionStore();
  return readAgentProfileFromStore(db, agentId, gameKind, {
    ...options,
    store,
  });
}

export async function readPublicAgentCardSnapshot(
  db: DrizzleDB,
  agentId: string,
  options: ReadProjectionOptions = {},
) {
  const store = options.store ?? activePublicProjectionStore();
  return readAgentCardFromStore(db, agentId, {
    ...options,
    store,
  });
}

export async function readPublicPlayerProfileSnapshot(
  db: DrizzleDB,
  identifier: string,
  gameKind: ParticipationFilter = "all",
  options: ReadProjectionOptions = {},
) {
  const store = options.store ?? activePublicProjectionStore();
  return readPlayerProfileFromStore(db, identifier, gameKind, {
    ...options,
    store,
  });
}

export async function tryReadPublicPlayerProfileProjectionZeroDb(
  identifier: string,
  gameKind: ParticipationFilter = "all",
  options: Pick<ReadProjectionOptions, "store"> = {},
) {
  const store = options.store ?? activePublicProjectionStore();
  return tryReadPublicPlayerProfileFromStore(store, identifier, gameKind);
}

export async function readPublicPlayerHistoryPageSnapshot(
  db: DrizzleDB,
  identifier: string,
  gameKind: ParticipationFilter = "all",
  cursor: import("../../house-participation.js").HistoryCursor | null = null,
  options: ReadProjectionOptions = {},
) {
  const store = options.store ?? activePublicProjectionStore();
  return readPlayerHistoryPageFromStore(db, identifier, gameKind, cursor, {
    ...options,
    store,
  });
}

export async function readPublicPlayerHistoryFirstPageSnapshot(
  db: DrizzleDB,
  identifier: string,
  gameKind: ParticipationFilter = "all",
  options: ReadProjectionOptions = {},
) {
  const store = options.store ?? activePublicProjectionStore();
  return readPlayerHistoryFirstPageFromStore(db, identifier, gameKind, {
    ...options,
    store,
  });
}
