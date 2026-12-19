import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, asc, eq, isNull, lte, or, sql } from "drizzle-orm";
import type { DrizzleDB } from "../db/index.js";
import { schema } from "../db/index.js";
import type { AuthenticatedAccount } from "./account-authentication.js";
import {
  getCloudAuthStateTransport,
  type CloudTokenFamilyState,
  type CloudAuthStateTransport,
  type CloudWebRefreshToken,
} from "../lib/aws-dynamodb-auth-state.js";
import {
  isSnapshotActiveHuman,
  isTokenIssuedAfterUserRevocation,
  resolveUserAuthSnapshot,
} from "./auth-state-sync.js";
import {
  issueInfluenceSession,
  issueInfluenceSessionFromSnapshot,
} from "./session-issuance.js";

export const WEB_SESSION_REFRESH_COOKIE = "house_session_refresh";
/** Sliding refresh token lifetime: 90 days of inactivity before sign-in is required again. */
export const WEB_SESSION_REFRESH_TTL_SECONDS = 90 * 24 * 60 * 60;
/**
 * Grace window for benign concurrent multi-tab rotation: if two tabs send the
 * same just-rotated refresh cookie within 30 seconds on an active family, allow
 * the trailing tab to obtain a fresh access JWT without revoking the session
 * family or clobbering the newer rotated cookie.
 */
export const WEB_SESSION_REFRESH_CONCURRENCY_GRACE_MS = 30_000;
const WEB_SESSION_REFRESH_PRUNE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const ZERO_WALLET_ADDRESS = "0x0000000000000000000000000000000000000000";

function hashWebRefreshToken(rawToken: string): string {
  return `sha256:${createHash("sha256").update(rawToken).digest("hex")}`;
}

function generateWebRefreshToken(): string {
  return randomBytes(32).toString("base64url");
}

function isPlausibleWebRefreshToken(value: unknown): value is string {
  return typeof value === "string"
    && value.length >= 20
    && value.length <= 256
    && /^[A-Za-z0-9_-]+$/.test(value);
}

export interface IssuedWebRefreshToken {
  refreshToken: string;
  maxAge: number;
  tokenFamilyId: string;
}

const CLOUD_WEB_REFRESH_TTL_GRACE_SECONDS = 7 * 24 * 60 * 60;

export async function issueCloudWebSessionRefreshToken(
  userId: string,
  options?: { authenticatedAt?: Date; now?: Date },
): Promise<IssuedWebRefreshToken> {
  const transport = getCloudAuthStateTransport();
  if (!transport) {
    throw new Error("Cloud auth state transport is not configured");
  }
  const now = options?.now ?? new Date();
  const authenticatedAt = options?.authenticatedAt ?? now;
  const refreshToken = generateWebRefreshToken();
  const tokenFamilyId = randomUUID();
  const expiresAtMs = now.getTime() + WEB_SESSION_REFRESH_TTL_SECONDS * 1000;
  const ttlEpochSeconds = Math.ceil(expiresAtMs / 1000) + CLOUD_WEB_REFRESH_TTL_GRACE_SECONDS;

  const doc: CloudWebRefreshToken = {
    id: randomUUID(),
    tokenHash: hashWebRefreshToken(refreshToken),
    tokenFamilyId,
    userId,
    authenticatedAtMs: authenticatedAt.getTime(),
    expiresAtMs,
    replacedAtMs: null,
    revokedAtMs: null,
    reusedAtMs: null,
    createdAtMs: now.getTime(),
  };
  const family: CloudTokenFamilyState = {
    familyId: tokenFamilyId,
    userId,
    revokedAt: null,
    createdAtMs: now.getTime(),
  };
  await transport.putWebRefreshToken(doc, ttlEpochSeconds, {
    state: family,
    ttlEpochSeconds,
  });

  return {
    refreshToken,
    maxAge: WEB_SESSION_REFRESH_TTL_SECONDS,
    tokenFamilyId,
  };
}

export async function mirrorIssuedWebRefreshTokenToCloud(
  issued: IssuedWebRefreshToken,
  userId: string,
  options?: { authenticatedAt?: Date; now?: Date },
): Promise<void> {
  const transport = getCloudAuthStateTransport();
  if (!transport) return;
  const now = options?.now ?? new Date();
  const authenticatedAt = options?.authenticatedAt ?? now;
  const expiresAtMs = now.getTime() + issued.maxAge * 1000;
  const ttlEpochSeconds = Math.ceil(expiresAtMs / 1000) + CLOUD_WEB_REFRESH_TTL_GRACE_SECONDS;
  const doc: CloudWebRefreshToken = {
    id: randomUUID(),
    tokenHash: hashWebRefreshToken(issued.refreshToken),
    tokenFamilyId: issued.tokenFamilyId,
    userId,
    authenticatedAtMs: authenticatedAt.getTime(),
    expiresAtMs,
    replacedAtMs: null,
    revokedAtMs: null,
    reusedAtMs: null,
    createdAtMs: now.getTime(),
  };
  const family: CloudTokenFamilyState = {
    familyId: issued.tokenFamilyId,
    userId,
    revokedAt: null,
    createdAtMs: now.getTime(),
  };
  await transport.putWebRefreshToken(doc, ttlEpochSeconds, {
    state: family,
    ttlEpochSeconds,
  });
}

export async function issueWebSessionRefreshToken(
  db: Pick<DrizzleDB, "insert">,
  userId: string,
  options?: { authenticatedAt?: Date; now?: Date },
): Promise<IssuedWebRefreshToken> {
  const now = options?.now ?? new Date();
  const authenticatedAt = options?.authenticatedAt ?? now;
  const refreshToken = generateWebRefreshToken();
  const tokenFamilyId = randomUUID();
  const expiresAt = new Date(now.getTime() + WEB_SESSION_REFRESH_TTL_SECONDS * 1000);

  await db.insert(schema.userSessionRefreshTokens).values({
    id: randomUUID(),
    tokenHash: hashWebRefreshToken(refreshToken),
    tokenFamilyId,
    userId,
    authenticatedAt,
    expiresAt,
    createdAt: now,
  });

  return {
    refreshToken,
    maxAge: WEB_SESSION_REFRESH_TTL_SECONDS,
    tokenFamilyId,
  };
}

export type RotateWebSessionResult =
  | {
    status: "ok";
    session: Awaited<ReturnType<typeof issueInfluenceSession>>;
    /** Present on normal rotation; null when served inside the multi-tab concurrency grace window. */
    refreshToken: string | null;
    maxAge: number;
  }
  | {
    status: "invalid" | "expired" | "revoked" | "reused" | "account_mismatch";
    clearCookie: true;
  };

type RefreshTransaction = Parameters<Parameters<DrizzleDB["transaction"]>[0]>[0];

async function lockWebRefreshTokenFamily(
  tx: Pick<DrizzleDB, "execute">,
  tokenFamilyId: string,
): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`influence:web-session-refresh:${tokenFamilyId}`}, 0))`,
  );
}

async function rotateCloudWebSessionRefreshToken(
  db: DrizzleDB,
  transport: CloudAuthStateTransport,
  tokenHash: string,
  readNowMs: () => number,
  options?: {
    expectedUserId?: string;
    ensureDatabaseReady?: () => Promise<unknown>;
  },
): Promise<RotateWebSessionResult | null> {
  const nowMs = readNowMs();
  const nowIso = new Date(nowMs).toISOString();
  const expectedUserId = options?.expectedUserId;
  const bundle = await transport.getWebRefreshTokenBundle(tokenHash);
  if (!bundle.token) return null;

  const current = bundle.token;
  if (expectedUserId && current.userId !== expectedUserId) {
    return { status: "account_mismatch", clearCookie: true };
  }
  if (current.revokedAtMs !== null || !bundle.family || bundle.family.revokedAt !== null) {
    return { status: "revoked", clearCookie: true };
  }
  if (current.expiresAtMs <= nowMs) {
    return { status: "expired", clearCookie: true };
  }

  const snapshot = bundle.user ?? await resolveUserAuthSnapshot(db, current.userId, {
    ensureDatabaseReady: options?.ensureDatabaseReady,
    nowMs,
  });
  if (!isSnapshotActiveHuman(snapshot) || !isTokenIssuedAfterUserRevocation(snapshot, current.createdAtMs)) {
    await transport.revokeWebFamily(
      current.tokenFamilyId,
      current.userId,
      nowIso,
      Math.ceil(current.expiresAtMs / 1000) + CLOUD_WEB_REFRESH_TTL_GRACE_SECONDS,
    );
    return { status: "invalid", clearCookie: true };
  }

  const authenticatedAtSeconds = Math.floor(current.authenticatedAtMs / 1000);
  if (current.replacedAtMs !== null) {
    const checkNowMs = readNowMs();
    const elapsedMs = checkNowMs - current.replacedAtMs;
    if (elapsedMs >= -5_000 && elapsedMs <= WEB_SESSION_REFRESH_CONCURRENCY_GRACE_MS) {
      const session = await issueInfluenceSessionFromSnapshot(snapshot, {
        authenticatedAt: authenticatedAtSeconds,
      });
      return {
        status: "ok",
        session,
        refreshToken: null,
        maxAge: WEB_SESSION_REFRESH_TTL_SECONDS,
      };
    }
    await transport.revokeWebFamily(
      current.tokenFamilyId,
      current.userId,
      new Date(checkNowMs).toISOString(),
      Math.ceil(current.expiresAtMs / 1000) + CLOUD_WEB_REFRESH_TTL_GRACE_SECONDS,
      tokenHash,
    );
    return { status: "reused", clearCookie: true };
  }

  const session = await issueInfluenceSessionFromSnapshot(snapshot, {
    authenticatedAt: authenticatedAtSeconds,
  });
  const nextRefreshToken = generateWebRefreshToken();
  const nextExpiresAtMs = nowMs + WEB_SESSION_REFRESH_TTL_SECONDS * 1000;
  const nextTtl = Math.ceil(nextExpiresAtMs / 1000) + CLOUD_WEB_REFRESH_TTL_GRACE_SECONDS;
  const newTokenDoc: CloudWebRefreshToken = {
    id: randomUUID(),
    tokenHash: hashWebRefreshToken(nextRefreshToken),
    tokenFamilyId: current.tokenFamilyId,
    userId: current.userId,
    authenticatedAtMs: current.authenticatedAtMs,
    expiresAtMs: nextExpiresAtMs,
    replacedAtMs: null,
    revokedAtMs: null,
    reusedAtMs: null,
    createdAtMs: nowMs,
  };
  const rotated = await transport.rotateWebRefreshToken({
    oldTokenHash: tokenHash,
    tokenFamilyId: current.tokenFamilyId,
    replacedAtMs: nowMs,
    newToken: newTokenDoc,
    newTtlEpochSeconds: nextTtl,
    familyTtlEpochSeconds: nextTtl,
  });
  if (rotated.ok) {
    return {
      status: "ok",
      session,
      refreshToken: nextRefreshToken,
      maxAge: WEB_SESSION_REFRESH_TTL_SECONDS,
    };
  }
  if (rotated.reason === "family_revoked") {
    return { status: "revoked", clearCookie: true };
  }
  // Concurrent rotation or logout raced with us — re-read once with a fresh
  // clock reading so an earlier-started request that finishes after a newer
  // winner never computes a negative elapsedMs and misclassifies grace as reuse.
  const reread = await transport.getWebRefreshTokenBundle(tokenHash);
  if (!reread.family || reread.family.revokedAt !== null || reread.token?.revokedAtMs !== null) {
    return { status: "revoked", clearCookie: true };
  }
  if (reread.token?.replacedAtMs !== null && reread.token?.replacedAtMs !== undefined) {
    const rereadNowMs = readNowMs();
    const elapsedMs = rereadNowMs - reread.token.replacedAtMs;
    // Allow small cross-instance clock skew (up to 5s) when another instance won the race.
    if (elapsedMs >= -5_000 && elapsedMs <= WEB_SESSION_REFRESH_CONCURRENCY_GRACE_MS) {
      return {
        status: "ok",
        session,
        refreshToken: null,
        maxAge: WEB_SESSION_REFRESH_TTL_SECONDS,
      };
    }
  }
  await transport.revokeWebFamily(
    current.tokenFamilyId,
    current.userId,
    new Date(readNowMs()).toISOString(),
    nextTtl,
    tokenHash,
  );
  return { status: "reused", clearCookie: true };
}

export async function rotateWebSessionRefreshToken(
  db: DrizzleDB,
  rawRefreshToken: unknown,
  options?: {
    now?: Date;
    nowFn?: () => number;
    /** When provided, refuse to refresh if the cookie belongs to a different account. */
    expectedUserId?: string;
    /** Overridable for testing transactional rollback on projection failure. */
    issueSession?: typeof issueInfluenceSession;
    ensureDatabaseReady?: () => Promise<unknown>;
  },
): Promise<RotateWebSessionResult> {
  if (!isPlausibleWebRefreshToken(rawRefreshToken)) {
    return { status: "invalid", clearCookie: true };
  }

  const readNowMs = () =>
    options?.nowFn
      ? options.nowFn()
      : options?.now
        ? options.now.getTime()
        : Date.now();
  const expectedUserId = options?.expectedUserId;
  const projectSession = options?.issueSession ?? issueInfluenceSession;
  const tokenHash = hashWebRefreshToken(rawRefreshToken);

  const transport = getCloudAuthStateTransport();
  if (transport && !options?.issueSession) {
    const cloudResult = await rotateCloudWebSessionRefreshToken(
      db,
      transport,
      tokenHash,
      readNowMs,
      {
        expectedUserId,
        ensureDatabaseReady: options?.ensureDatabaseReady,
      },
    );
    if (cloudResult) return cloudResult;

    // Token not found in DynamoDB: once seeded, fail closed with 0 Aurora wakes.
    if (await transport.isSeeded()) {
      return { status: "invalid", clearCookie: true };
    }
    await options?.ensureDatabaseReady?.();
  }

  type RotationTxOutcome =
    | {
      status: "ok";
      session: Awaited<ReturnType<typeof issueInfluenceSession>>;
      nextRefreshToken: string | null;
      insertedDoc?: CloudWebRefreshToken;
    }
    | { status: "delegate_cloud" }
    | {
      status: "invalid" | "expired" | "revoked" | "reused" | "account_mismatch";
      revokeFamilyInCloud?: {
        familyId: string;
        userId: string;
        revokedAtIso: string;
        expiresAtMs: number;
        reusedTokenHash?: string;
      };
    };

  const outcome = await db.transaction<RotationTxOutcome>(async (tx) => {
    const [matched] = await tx
      .select()
      .from(schema.userSessionRefreshTokens)
      .where(eq(schema.userSessionRefreshTokens.tokenHash, tokenHash));

    if (!matched) {
      return { status: "invalid" };
    }

    // Serialize all rotations and revocations on this token family before
    // taking the family snapshot so concurrent logout cannot miss a newly
    // inserted replacement token under READ COMMITTED MVCC.
    await lockWebRefreshTokenFamily(tx, matched.tokenFamilyId);

    const familyRows = await tx
      .select()
      .from(schema.userSessionRefreshTokens)
      .where(eq(schema.userSessionRefreshTokens.tokenFamilyId, matched.tokenFamilyId))
      .orderBy(
        asc(schema.userSessionRefreshTokens.createdAt),
        asc(schema.userSessionRefreshTokens.id),
      )
      .for("update");

    const current = familyRows.find((row) => row.id === matched.id);
    if (!current) {
      return { status: "invalid" };
    }

    // Read a fresh clock AFTER acquiring the family lock so an earlier-started
    // tab that awaited the lock behind a later-started winner computes elapsed
    // time against the current clock rather than a stale pre-lock timestamp (SEC-7).
    const lockNowMs = readNowMs();
    const lockNow = new Date(lockNowMs);

    if (expectedUserId && current.userId !== expectedUserId) {
      return { status: "account_mismatch" };
    }

    if (familyRows.some((row) => row.revokedAt !== null)) {
      return {
        status: "revoked",
        revokeFamilyInCloud: {
          familyId: current.tokenFamilyId,
          userId: current.userId,
          revokedAtIso: lockNow.toISOString(),
          expiresAtMs: Math.max(current.expiresAt.getTime(), lockNowMs),
        },
      };
    }

    if (current.expiresAt.getTime() <= lockNowMs) {
      return { status: "expired" };
    }

    const [user] = await tx
      .select({
        id: schema.users.id,
        walletAddress: schema.users.walletAddress,
        displayName: schema.users.displayName,
        publicId: schema.users.publicId,
        handle: schema.users.handle,
        createdAt: schema.users.createdAt,
        deletedAt: schema.users.deletedAt,
        bannedAt: schema.users.bannedAt,
      })
      .from(schema.users)
      .where(eq(schema.users.id, current.userId));

    const [service] = user
      ? await tx
        .select({ userId: schema.servicePrincipals.userId })
        .from(schema.servicePrincipals)
        .where(eq(schema.servicePrincipals.userId, user.id))
      : [];

    if (
      !user
      || user.deletedAt
      || user.bannedAt
      || service
      || user.walletAddress?.toLowerCase() === ZERO_WALLET_ADDRESS
    ) {
      await tx
        .update(schema.userSessionRefreshTokens)
        .set({ revokedAt: lockNow })
        .where(and(
          eq(schema.userSessionRefreshTokens.tokenFamilyId, current.tokenFamilyId),
          isNull(schema.userSessionRefreshTokens.revokedAt),
        ));
      return {
        status: "invalid",
        revokeFamilyInCloud: {
          familyId: current.tokenFamilyId,
          userId: current.userId,
          revokedAtIso: lockNow.toISOString(),
          expiresAtMs: Math.max(current.expiresAt.getTime(), lockNowMs),
        },
      };
    }

    const authenticatedAccount: AuthenticatedAccount = {
      id: user.id,
      walletAddress: user.walletAddress,
      displayName: user.displayName,
      publicId: user.publicId,
      handle: user.handle,
      createdAt: user.createdAt,
    };
    const authenticatedAtSeconds = Math.floor(current.authenticatedAt.getTime() / 1000);

    if (current.replacedAt !== null) {
      const elapsedSinceReplacementMs = lockNowMs - current.replacedAt.getTime();
      if (
        elapsedSinceReplacementMs >= -5_000
        && elapsedSinceReplacementMs <= WEB_SESSION_REFRESH_CONCURRENCY_GRACE_MS
      ) {
        const session = await projectSession(tx, authenticatedAccount, {
          authenticatedAt: authenticatedAtSeconds,
        });
        return {
          status: "ok",
          session,
          nextRefreshToken: null,
        };
      }

      // Replay of a rotated token outside the concurrency grace window: revoke
      // the entire session family so a stolen token cannot persist.
      await tx
        .update(schema.userSessionRefreshTokens)
        .set({ reusedAt: lockNow, revokedAt: lockNow })
        .where(eq(schema.userSessionRefreshTokens.id, current.id));
      await tx
        .update(schema.userSessionRefreshTokens)
        .set({ revokedAt: lockNow })
        .where(and(
          eq(schema.userSessionRefreshTokens.tokenFamilyId, current.tokenFamilyId),
          isNull(schema.userSessionRefreshTokens.revokedAt),
        ));
      return {
        status: "reused",
        revokeFamilyInCloud: {
          familyId: current.tokenFamilyId,
          userId: current.userId,
          revokedAtIso: lockNow.toISOString(),
          expiresAtMs: Math.max(current.expiresAt.getTime(), lockNowMs),
          reusedTokenHash: tokenHash,
        },
      };
    }

    // Pre-seed coordinated cutover barrier (RUN-13): claim the old token in DynamoDB
    // before mutating PostgreSQL. If backfill already imported it, delegate cleanly to
    // DynamoDB's atomic rotation without modifying PostgreSQL.
    if (transport && !options?.issueSession) {
      const oldTtl = Math.ceil(Math.max(current.expiresAt.getTime(), lockNowMs) / 1000)
        + CLOUD_WEB_REFRESH_TTL_GRACE_SECONDS;
      const claimedInCloud = await transport.putWebRefreshTokenIfAbsent(
        {
          id: current.id,
          tokenHash,
          tokenFamilyId: current.tokenFamilyId,
          userId: current.userId,
          authenticatedAtMs: current.authenticatedAt.getTime(),
          expiresAtMs: current.expiresAt.getTime(),
          replacedAtMs: lockNowMs,
          revokedAtMs: null,
          reusedAtMs: null,
          createdAtMs: current.createdAt.getTime(),
        },
        oldTtl,
      );
      if (!claimedInCloud) {
        return { status: "delegate_cloud" };
      }
      const nextFamTtl = Math.ceil((lockNowMs + WEB_SESSION_REFRESH_TTL_SECONDS * 1000) / 1000)
        + CLOUD_WEB_REFRESH_TTL_GRACE_SECONDS;
      const effectiveFamily = await transport.putFamilyMonotonic(
        "web",
        {
          familyId: current.tokenFamilyId,
          userId: current.userId,
          revokedAt: null,
          createdAtMs: current.createdAt.getTime(),
        },
        nextFamTtl,
      );
      if (effectiveFamily.revokedAt) {
        return { status: "revoked" };
      }
    }

    // Complete session projection inside the transaction before committing
    // rotation so a transient projection error rolls back and leaves the
    // presented refresh token usable.
    const session = await projectSession(tx, authenticatedAccount, {
      authenticatedAt: authenticatedAtSeconds,
    });

    const nextRefreshToken = generateWebRefreshToken();
    const nextExpiresAtMs = lockNowMs + WEB_SESSION_REFRESH_TTL_SECONDS * 1000;
    const nextExpiresAt = new Date(nextExpiresAtMs);
    const nextTokenId = randomUUID();
    const nextTokenHash = hashWebRefreshToken(nextRefreshToken);

    await tx
      .update(schema.userSessionRefreshTokens)
      .set({ replacedAt: lockNow, lastUsedAt: lockNow })
      .where(eq(schema.userSessionRefreshTokens.id, current.id));

    await tx.insert(schema.userSessionRefreshTokens).values({
      id: nextTokenId,
      tokenHash: nextTokenHash,
      tokenFamilyId: current.tokenFamilyId,
      userId: current.userId,
      authenticatedAt: current.authenticatedAt,
      expiresAt: nextExpiresAt,
      createdAt: lockNow,
    });

    return {
      status: "ok",
      session,
      nextRefreshToken,
      insertedDoc: {
        id: nextTokenId,
        tokenHash: nextTokenHash,
        tokenFamilyId: current.tokenFamilyId,
        userId: current.userId,
        authenticatedAtMs: current.authenticatedAt.getTime(),
        expiresAtMs: nextExpiresAtMs,
        replacedAtMs: null,
        revokedAtMs: null,
        reusedAtMs: null,
        createdAtMs: lockNowMs,
      },
    };
  });

  if (outcome.status === "delegate_cloud" && transport) {
    const delegated = await rotateCloudWebSessionRefreshToken(
      db,
      transport,
      tokenHash,
      readNowMs,
      {
        expectedUserId,
        ensureDatabaseReady: options?.ensureDatabaseReady,
      },
    );
    return delegated ?? { status: "invalid", clearCookie: true };
  }

  if (outcome.status !== "ok") {
    if (transport && !options?.issueSession && outcome.status !== "delegate_cloud" && outcome.revokeFamilyInCloud) {
      const r = outcome.revokeFamilyInCloud;
      await transport.revokeWebFamily(
        r.familyId,
        r.userId,
        r.revokedAtIso,
        Math.ceil(r.expiresAtMs / 1000) + CLOUD_WEB_REFRESH_TTL_GRACE_SECONDS,
        r.reusedTokenHash,
      );
    }
    return { status: outcome.status === "delegate_cloud" ? "invalid" : outcome.status, clearCookie: true };
  }

  if (transport && !options?.issueSession && outcome.nextRefreshToken && outcome.insertedDoc) {
    // Pre-seed migration: strictly mirror rotated Postgres refresh token to DynamoDB.
    const ttl = Math.ceil(outcome.insertedDoc.expiresAtMs / 1000) + CLOUD_WEB_REFRESH_TTL_GRACE_SECONDS;
    await transport.putWebRefreshTokenIfAbsent(outcome.insertedDoc, ttl);
  }

  return {
    status: "ok",
    session: outcome.session,
    refreshToken: outcome.nextRefreshToken,
    maxAge: WEB_SESSION_REFRESH_TTL_SECONDS,
  };
}

export async function loadActiveHumanAccount(
  db: DrizzleDB,
  userId: string,
): Promise<AuthenticatedAccount | null> {
  const [user] = await db
    .select({
      id: schema.users.id,
      walletAddress: schema.users.walletAddress,
      displayName: schema.users.displayName,
      publicId: schema.users.publicId,
      handle: schema.users.handle,
      createdAt: schema.users.createdAt,
      deletedAt: schema.users.deletedAt,
      bannedAt: schema.users.bannedAt,
    })
    .from(schema.users)
    .where(eq(schema.users.id, userId));

  if (!user || user.deletedAt || user.bannedAt) return null;
  if (user.walletAddress?.toLowerCase() === ZERO_WALLET_ADDRESS) return null;

  const [service] = await db
    .select({ userId: schema.servicePrincipals.userId })
    .from(schema.servicePrincipals)
    .where(eq(schema.servicePrincipals.userId, user.id));
  if (service) return null;

  return {
    id: user.id,
    walletAddress: user.walletAddress,
    displayName: user.displayName,
    publicId: user.publicId,
    handle: user.handle,
    createdAt: user.createdAt,
  };
}

export async function revokeWebSessionRefreshTokenInTx(
  tx: RefreshTransaction,
  rawRefreshToken: unknown,
  options?: { now?: Date },
): Promise<boolean> {
  if (!isPlausibleWebRefreshToken(rawRefreshToken)) {
    return false;
  }

  const now = options?.now ?? new Date();
  const tokenHash = hashWebRefreshToken(rawRefreshToken);

  const [matched] = await tx
    .select({ tokenFamilyId: schema.userSessionRefreshTokens.tokenFamilyId })
    .from(schema.userSessionRefreshTokens)
    .where(eq(schema.userSessionRefreshTokens.tokenHash, tokenHash));

  if (!matched) return false;

  // Acquire the exact same family advisory lock as rotation BEFORE the UPDATE
  // statement takes its READ COMMITTED snapshot so an in-flight rotation's
  // replacement row is guaranteed to be visible and revoked too.
  await lockWebRefreshTokenFamily(tx, matched.tokenFamilyId);

  await tx
    .update(schema.userSessionRefreshTokens)
    .set({ revokedAt: now })
    .where(and(
      eq(schema.userSessionRefreshTokens.tokenFamilyId, matched.tokenFamilyId),
      isNull(schema.userSessionRefreshTokens.revokedAt),
    ));

  return true;
}

export async function revokeWebSessionRefreshToken(
  db: Pick<DrizzleDB, "transaction">,
  rawRefreshToken: unknown,
  options?: { now?: Date; ensureDatabaseReady?: () => Promise<unknown> },
): Promise<boolean> {
  if (!isPlausibleWebRefreshToken(rawRefreshToken)) {
    return false;
  }
  const transport = getCloudAuthStateTransport();
  if (transport) {
    const now = options?.now ?? new Date();
    const tokenHash = hashWebRefreshToken(rawRefreshToken);
    const bundle = await transport.getWebRefreshTokenBundle(tokenHash);
    if (bundle.token) {
      await transport.revokeWebFamily(
        bundle.token.tokenFamilyId,
        bundle.token.userId,
        now.toISOString(),
        Math.ceil(Math.max(bundle.token.expiresAtMs, now.getTime()) / 1000) + CLOUD_WEB_REFRESH_TTL_GRACE_SECONDS,
      );
      return true;
    }
    if (await transport.isSeeded()) {
      return false;
    }
    await options?.ensureDatabaseReady?.();
  }
  const now = options?.now ?? new Date();
  const revokedMeta = await db.transaction(async (tx) => {
    const tokenHash = hashWebRefreshToken(rawRefreshToken);
    const [matched] = await tx
      .select({
        tokenFamilyId: schema.userSessionRefreshTokens.tokenFamilyId,
        userId: schema.userSessionRefreshTokens.userId,
        expiresAt: schema.userSessionRefreshTokens.expiresAt,
      })
      .from(schema.userSessionRefreshTokens)
      .where(eq(schema.userSessionRefreshTokens.tokenHash, tokenHash));
    const revoked = await revokeWebSessionRefreshTokenInTx(tx, rawRefreshToken, options);
    return revoked && matched ? matched : null;
  });
  if (!revokedMeta) return false;
  if (transport) {
    await transport.revokeWebFamily(
      revokedMeta.tokenFamilyId,
      revokedMeta.userId,
      now.toISOString(),
      Math.ceil(Math.max(revokedMeta.expiresAt.getTime(), now.getTime()) / 1000)
        + CLOUD_WEB_REFRESH_TTL_GRACE_SECONDS,
    );
  }
  return true;
}

export async function pruneExpiredWebRefreshTokens(
  db: DrizzleDB,
  options?: { now?: Date },
): Promise<void> {
  const now = options?.now ?? new Date();
  const cutoff = new Date(now.getTime() - WEB_SESSION_REFRESH_PRUNE_RETENTION_MS);
  await db
    .delete(schema.userSessionRefreshTokens)
    .where(and(
      or(
        lte(schema.userSessionRefreshTokens.expiresAt, cutoff),
        lte(schema.userSessionRefreshTokens.revokedAt, cutoff),
      ),
      sql`NOT EXISTS (
        SELECT 1 FROM user_session_refresh_tokens sibling
        WHERE sibling.token_family_id = ${schema.userSessionRefreshTokens.tokenFamilyId}
          AND sibling.revoked_at IS NULL
          AND sibling.expires_at > ${now.toISOString()}::timestamptz
      )`,
    ));
}
