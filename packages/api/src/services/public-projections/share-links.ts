import { SHARE_CODE_PATTERN, parseHouseShareTarget } from "@influence/engine/house-share-target";
import { eq, or } from "drizzle-orm";
import { type DrizzleDB, schema } from "../../db/index.js";
import { isUuidShapedPublicIdentity } from "../../lib/public-player-identity.js";
import { isViewerGame, storedGameVisibility } from "../game-visibility.js";
import { createOpenTicket, readSignupCampaignSharePath, validateShareTarget } from "../house-share-links.js";
import type { ProjectionStoreReadOptions } from "./contracts.js";
import { readCompletedGameEntryMetadataFromStore } from "./games/completed.js";
import { PROFILE_PROJECTION_KEYS, GAME_PROJECTION_KEYS } from "./keys.js";
import { normalizePublicPlayerUuid, normalizePublicPlayerHandleKey } from "./profiles/identity.js";
import { type PublicProjectionStore, isValidProjectionSlug } from "./store/contract.js";
import { tryStoreGetJson, tryStorePutJson } from "./store/json.js";

// ---------------------------------------------------------------------------
// Public Share Link Resolution Projection (`share-links/by-code/<code>.json`)
// ---------------------------------------------------------------------------

interface StoredShareLinkProjection {
  schemaVersion: 1;
  generatedAt: string;
  code: string;
  path: string;
  hasOwner: boolean;
  signupCampaign?: true;
  targetKind: "static" | "signup_campaign" | "game" | "agent" | "profile";
  targetIdentifier?: string;
}

function isStoredShareLinkProjection(value: unknown): value is StoredShareLinkProjection {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    r.schemaVersion === 1
    && typeof r.code === "string"
    && SHARE_CODE_PATTERN.test(r.code)
    && typeof r.path === "string"
    && typeof r.hasOwner === "boolean"
    && (
      r.targetKind === "static"
      || r.targetKind === "signup_campaign"
      || r.targetKind === "game"
      || r.targetKind === "agent"
      || r.targetKind === "profile"
    )
  );
}

async function isShareTargetStillCachedInStore(
  store: PublicProjectionStore,
  cached: StoredShareLinkProjection,
): Promise<boolean> {
  if (cached.targetKind === "static" || cached.targetKind === "signup_campaign") {
    return true;
  }
  const id = cached.targetIdentifier?.trim();
  if (!id) return false;
  if (cached.targetKind === "game") {
    return Boolean(await readCompletedGameEntryMetadataFromStore(store, id));
  }
  if (cached.targetKind === "agent") {
    if (!isUuidShapedPublicIdentity(id)) return false;
    return Boolean(await store.get(PROFILE_PROJECTION_KEYS.agentProfileById(id)));
  }
  if (cached.targetKind === "profile") {
    const uuidId = normalizePublicPlayerUuid(id);
    if (uuidId) {
      return Boolean(await store.get(PROFILE_PROJECTION_KEYS.playerProfileByPublicId(uuidId)));
    }
    const handleKey = normalizePublicPlayerHandleKey(id);
    if (handleKey) {
      const pointer = await store.get(PROFILE_PROJECTION_KEYS.playerHandlePointer(handleKey));
      if (!pointer) return false;
      try {
        const parsed = JSON.parse(pointer.body) as { publicId?: string };
        const targetPublicId = normalizePublicPlayerUuid(parsed?.publicId);
        return Boolean(
          targetPublicId
          && await store.get(PROFILE_PROJECTION_KEYS.playerProfileByPublicId(targetPublicId)),
        );
      } catch {
        return false;
      }
    }
  }
  return false;
}

export async function readPublicShareLinkSnapshot(
  db: DrizzleDB,
  code: string,
  options: ProjectionStoreReadOptions & { issueOpenTicket?: boolean },
): Promise<{
  link: { code: string; path: string; signupCampaign?: true; openTicket?: string } | null;
  source: "hit" | "miss";
  dbState: "bypassed" | "warm" | "woken";
}> {
  const { store, issueOpenTicket = true } = options;
  if (!SHARE_CODE_PATTERN.test(code)) {
    return { link: null, source: "miss", dbState: "bypassed" };
  }

  const cached = await tryStoreGetJson(
    store,
    GAME_PROJECTION_KEYS.shareLinkByCode(code),
    isStoredShareLinkProjection,
  );
  if (cached && await isShareTargetStillCachedInStore(store, cached)) {
    if (cached.signupCampaign) {
      return {
        link: { code: cached.code, path: cached.path, signupCampaign: true as const },
        source: "hit",
        dbState: "bypassed",
      };
    }
    return {
      link: {
        code: cached.code,
        path: cached.path,
        ...(issueOpenTicket && cached.hasOwner ? { openTicket: createOpenTicket(cached.code) } : {}),
      },
      source: "hit",
      dbState: "bypassed",
    };
  }

  const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
  const [row] = await db
    .select()
    .from(schema.houseShareLinks)
    .where(eq(schema.houseShareLinks.code, code))
    .limit(1);
  if (!row) {
    if (cached) await store.delete(GAME_PROJECTION_KEYS.shareLinkByCode(code));
    return { link: null, source: "miss", dbState };
  }

  const campaign = readSignupCampaignSharePath(row.path);
  if (campaign) {
    const doc: StoredShareLinkProjection = {
      schemaVersion: 1,
      generatedAt: (options.now?.() ?? new Date()).toISOString(),
      code: row.code,
      path: campaign.landing,
      hasOwner: false,
      signupCampaign: true,
      targetKind: "signup_campaign",
    };
    await tryStorePutJson(store, GAME_PROJECTION_KEYS.shareLinkByCode(code), doc);
    return {
      link: { code: row.code, path: campaign.landing, signupCampaign: true as const },
      source: "miss",
      dbState,
    };
  }

  const target = parseHouseShareTarget(row.path);
  if (!await validateShareTarget(db, target)) {
    if (cached) await store.delete(GAME_PROJECTION_KEYS.shareLinkByCode(code));
    return { link: null, source: "miss", dbState };
  }

  // Persist share link projection only when its target is safely public and
  // either static, completed-public game, public agent, or public profile.
  let canCache = target.kind !== "game";
  let targetIdentifier = target.identifier;
  if (target.kind === "game" && target.identifier) {
    const [game] = await db
      .select({
        id: schema.games.id,
        slug: schema.games.slug,
        gameKind: schema.games.gameKind,
        status: schema.games.status,
        hiddenAt: schema.games.hiddenAt,
        config: schema.games.config,
      })
      .from(schema.games)
      .where(or(eq(schema.games.id, target.identifier), eq(schema.games.slug, target.identifier)))
      .limit(1);
    if (
      game
      && isViewerGame(game)
      && game.status === "completed"
      && !game.hiddenAt
      && storedGameVisibility(game.config) === "public"
      && isValidProjectionSlug(game.slug)
    ) {
      canCache = true;
      targetIdentifier = game.slug;
    }
  }

  if (canCache) {
    const doc: StoredShareLinkProjection = {
      schemaVersion: 1,
      generatedAt: (options.now?.() ?? new Date()).toISOString(),
      code: row.code,
      path: row.path,
      hasOwner: Boolean(row.ownerId),
      targetKind:
        target.kind === "game" || target.kind === "agent" || target.kind === "profile"
          ? target.kind
          : "static",
      ...(targetIdentifier ? { targetIdentifier } : {}),
    };
    await tryStorePutJson(store, GAME_PROJECTION_KEYS.shareLinkByCode(code), doc);
  }

  return {
    link: {
      code: row.code,
      path: row.path,
      ...(issueOpenTicket && row.ownerId ? { openTicket: createOpenTicket(row.code) } : {}),
    },
    source: "miss",
    dbState,
  };
}
