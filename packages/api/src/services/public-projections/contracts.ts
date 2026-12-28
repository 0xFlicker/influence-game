import { computeProjectionEtag, type PublicProjectionStore } from "./store/contract.js";

export interface ProjectionReadResult<T> {
  data: T;
  body: string;
  etag: string;
  source: "hit" | "miss";
  dbState: "bypassed" | "warm" | "woken";
  cacheablePublic: boolean;
}

/** Hash exactly what the route serves. A stored document may include extra internal fields. */
export function jsonProjection<T>(
  data: T,
  metadata: Pick<ProjectionReadResult<T>, "source" | "dbState" | "cacheablePublic">,
): ProjectionReadResult<T> {
  const body = JSON.stringify(data);
  return { data, body, etag: computeProjectionEtag(body), ...metadata };
}

export interface ReadProjectionOptions {
  ensureDatabaseReady?: () => Promise<"warm" | "woken">;
  now?: () => Date;
  store?: PublicProjectionStore;
}

/** Readers below the route boundary always receive the resolved store. */
export interface ProjectionStoreReadOptions extends ReadProjectionOptions {
  store: PublicProjectionStore;
}
