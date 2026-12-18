/**
 * One-shot operator / ECS Fargate backfill for legacy studio-background agent PFPs.
 *
 * For every eligible agent profile with an opaque `avatar_url`:
 *   1. Captures a baseline content revision (`captureExistingAgentBaseline`) if the
 *      legacy profile has never had one, without triggering moderation.
 *   2. Fast zero-AI path: if the agent already has a transparent full-body cutout
 *      and a valid `portraitCrop` or `headPosition`, crops a 512x512 RGBA PNG
 *      headshot via `sharp`, uploads it to `characters/<sha256>.png`, and records
 *      `agent_content_assets.transparent_url` for the avatar's source hash.
 *   3. Fallback path: for remaining opaque agents (no body cutout yet, or a
 *      standalone opaque headshot with no matching full body), enqueues their
 *      source into the existing `character_cutouts` pipeline when cutouts are
 *      enabled (`CHARACTER_CUTOUT_MODE=aws-batch|local`). Once a body cutout
 *      completes, `saveReadyCharacterArt` automatically derives the portrait too.
 *   4. Refreshes S3 public projections for updated agents, owners, and waiting lobbies.
 *
 * Usage:
 *   bun packages/api/src/scripts/backfill-transparent-avatars.ts --dry-run
 *   bun packages/api/src/scripts/backfill-transparent-avatars.ts
 *   bun packages/api/src/scripts/backfill-transparent-avatars.ts --agent=<id>
 *   bun packages/api/src/scripts/backfill-transparent-avatars.ts --limit=25
 *   bun packages/api/src/scripts/backfill-transparent-avatars.ts --no-enqueue-cutouts
 *   bun dist/backfill-transparent-avatars.js
 */
import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import sharp from "sharp";
import { closeDB, createDB, schema, waitForDatabaseReady, type DrizzleDB } from "../db/index.js";
import { loadSsmEnvironmentIfConfigured } from "../lib/ssm-env-bootstrap.js";
import { readJson, readPayload } from "../services/payload-storage.js";
import { hasCharacterTransparency } from "../services/character-transparency.js";
import { captureExistingAgentBaseline } from "../services/agent-content-submissions.js";
import { draftImageHash } from "../services/agent-draft-images.js";
import { isSavedCharacterArt, savedCharacterArtHash } from "../services/character-art-save.js";
import { CUTOUT_RECIPE, cutoutMode, prepareCutoutDemands } from "../services/character-cutouts.js";
import { readVisualProfileImage } from "../services/visual-game-assets.js";
import {
  publishTransparentAvatarDerivative,
  resolvePortraitCropForBody,
} from "../services/transparent-avatar-derivation.js";
import { refreshPublicProjectionsBestEffort } from "../services/public-read-projections.js";
import { flushPendingCloudDispatches } from "../services/cloud-job-dispatcher.js";

export interface BackfillTransparentAvatarsOptions {
  dryRun?: boolean;
  limit?: number;
  agentId?: string;
  includeArchived?: boolean;
  enqueueCutouts?: boolean;
  refreshProjections?: boolean;
}

export interface BackfillTransparentAvatarsSummary {
  dryRun: boolean;
  cutoutMode: "disabled" | "local" | "aws-batch";
  scanned: number;
  baselinesCaptured: number;
  alreadyHasTransparentUrl: number;
  alreadyTransparent: number;
  croppedFromBody: number;
  wouldCropFromBody: number;
  enqueuedBodyCutouts: number;
  enqueuedAvatarCutouts: number;
  needsBodyCutout: number;
  needsAvatarCutout: number;
  skipped: number;
  projectionsRefreshed: number;
  waitingGamesRefreshed: number;
  errors: Array<{ agentId: string; name: string; error: string }>;
}

export function parseBackfillTransparentAvatarsArgs(
  argv: readonly string[],
): BackfillTransparentAvatarsOptions {
  const options: BackfillTransparentAvatarsOptions = {
    dryRun: false,
    includeArchived: false,
    enqueueCutouts: true,
    refreshProjections: true,
  };
  for (const arg of argv) {
    if (arg === "--dry-run") {
      options.dryRun = true;
    } else if (arg === "--include-archived") {
      options.includeArchived = true;
    } else if (arg === "--no-enqueue-cutouts") {
      options.enqueueCutouts = false;
    } else if (arg === "--enqueue-cutouts") {
      options.enqueueCutouts = true;
    } else if (arg === "--skip-projections") {
      options.refreshProjections = false;
    } else if (arg.startsWith("--limit=")) {
      const parsed = Number.parseInt(arg.slice("--limit=".length), 10);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error(`Invalid --limit value: ${arg}`);
      }
      options.limit = parsed;
    } else if (arg.startsWith("--agent=")) {
      const agentId = arg.slice("--agent=".length).trim();
      if (!agentId) throw new Error("Invalid --agent value");
      options.agentId = agentId;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

async function resolveTransparentBodyBytes(
  db: DrizzleDB,
  bodyUrl: string,
  bodyHash: string | null,
): Promise<Buffer | null> {
  if (bodyHash) {
    const [asset] = await db
      .select({
        transparentUrl: schema.agentContentAssets.transparentUrl,
        bytes: schema.agentContentAssets.bytes,
      })
      .from(schema.agentContentAssets)
      .where(eq(schema.agentContentAssets.hash, bodyHash));

    if (asset?.transparentUrl) {
      const bytes = await readVisualProfileImage(asset.transparentUrl, { name: "", personaKey: "" }, { db });
      if (await hasCharacterTransparency(bytes)) return bytes;
    }

    const [readyCutout] = await db
      .select({ image: schema.characterCutouts.image })
      .from(schema.characterCutouts)
      .where(
        and(
          eq(schema.characterCutouts.sourceHash, bodyHash),
          eq(schema.characterCutouts.privateSource, false),
          eq(schema.characterCutouts.status, "ready"),
        ),
      )
      .orderBy(desc(schema.characterCutouts.createdAt))
      .limit(1);
    if (readyCutout?.image) {
      const bytes = await readPayload(readyCutout.image);
      if (await hasCharacterTransparency(bytes)) return bytes;
    }

    if (asset?.bytes) {
      const bytes = await readPayload(asset.bytes);
      if (await hasCharacterTransparency(bytes)) return bytes;
    }
  }

  if (isSavedCharacterArt(bodyUrl)) {
    const bytes = await readVisualProfileImage(bodyUrl, { name: "", personaKey: "" }, { db });
    if (await hasCharacterTransparency(bytes)) return bytes;
  }

  return null;
}

async function enqueueAgentCutoutDemand(
  db: DrizzleDB,
  agentProfileId: string,
  sourceHash: string,
): Promise<boolean> {
  const sourceKey = `sha256:${sourceHash}`;
  await db
    .insert(schema.characterCutoutDemands)
    .values({
      id: randomUUID(),
      gameId: null,
      agentProfileId,
      playerId: agentProfileId,
      sourceKey,
      recipe: CUTOUT_RECIPE,
    })
    .onConflictDoNothing();

  const [demand] = await db
    .select({ id: schema.characterCutoutDemands.id, cutoutId: schema.characterCutoutDemands.cutoutId })
    .from(schema.characterCutoutDemands)
    .where(
      and(
        isNull(schema.characterCutoutDemands.gameId),
        eq(schema.characterCutoutDemands.agentProfileId, agentProfileId),
        eq(schema.characterCutoutDemands.playerId, agentProfileId),
        eq(schema.characterCutoutDemands.sourceKey, sourceKey),
        eq(schema.characterCutoutDemands.recipe, CUTOUT_RECIPE),
      ),
    );
  if (!demand) return false;
  if (!demand.cutoutId) {
    await prepareCutoutDemands(db, [demand.id]);
    return true;
  }
  return false;
}

export async function runBackfillTransparentAvatars(
  db: DrizzleDB,
  options: BackfillTransparentAvatarsOptions = {},
): Promise<BackfillTransparentAvatarsSummary> {
  const dryRun = options.dryRun ?? false;
  const includeArchived = options.includeArchived ?? false;
  const refreshProjections = options.refreshProjections ?? true;
  const mode = cutoutMode();
  const canEnqueue = !dryRun && (options.enqueueCutouts ?? true) && mode !== "disabled";

  const summary: BackfillTransparentAvatarsSummary = {
    dryRun,
    cutoutMode: mode,
    scanned: 0,
    baselinesCaptured: 0,
    alreadyHasTransparentUrl: 0,
    alreadyTransparent: 0,
    croppedFromBody: 0,
    wouldCropFromBody: 0,
    enqueuedBodyCutouts: 0,
    enqueuedAvatarCutouts: 0,
    needsBodyCutout: 0,
    needsAvatarCutout: 0,
    skipped: 0,
    projectionsRefreshed: 0,
    waitingGamesRefreshed: 0,
    errors: [],
  };

  const conditions = [isNotNull(schema.agentProfiles.avatarUrl)];
  if (!includeArchived) conditions.push(isNull(schema.agentProfiles.archivedAt));
  if (options.agentId) conditions.push(eq(schema.agentProfiles.id, options.agentId));

  const query = db
    .select()
    .from(schema.agentProfiles)
    .where(and(...conditions))
    .orderBy(asc(schema.agentProfiles.createdAt), asc(schema.agentProfiles.id));

  const profiles = options.limit ? await query.limit(options.limit) : await query;
  const updatedAgentIds: string[] = [];
  const handledAvatarHashes = new Set<string>();

  for (const initialProfile of profiles) {
    summary.scanned += 1;
    let profile = initialProfile;
    try {
      if (!profile.avatarUrl) {
        summary.skipped += 1;
        continue;
      }

      if (!profile.contentRevisionId && !profile.latestContentRevisionId && !profile.moderationRequired) {
        if (!dryRun) {
          profile = await db.transaction(async (tx) => {
            const [locked] = await tx
              .select()
              .from(schema.agentProfiles)
              .where(eq(schema.agentProfiles.id, profile.id))
              .for("update");
            if (!locked) return profile;
            return captureExistingAgentBaseline(tx, locked);
          });
          if (profile.contentRevisionId) summary.baselinesCaptured += 1;
        }
      }

      let snapshot: Record<string, unknown> | undefined;
      if (profile.contentRevisionId) {
        const [revision] = await db
          .select({ snapshot: schema.agentContentRevisions.snapshot })
          .from(schema.agentContentRevisions)
          .where(eq(schema.agentContentRevisions.id, profile.contentRevisionId));
        if (revision) snapshot = await readJson(revision.snapshot);
      }

      const assets = snapshot?.assets as Record<string, string> | undefined;
      const avatarUrl = profile.avatarUrl;
      if (!avatarUrl) {
        summary.skipped += 1;
        continue;
      }
      const avatarHash =
        assets?.[avatarUrl]
        ?? draftImageHash(avatarUrl)
        ?? savedCharacterArtHash(avatarUrl);

      let avatarBytes: Buffer | null = null;
      let avatarAsset:
        | {
            hash: string;
            isPublic: boolean;
            transparentUrl: string | null;
            bytes: typeof schema.agentContentAssets.$inferSelect["bytes"];
          }
        | undefined;

      if (avatarHash) {
        [avatarAsset] = await db
          .select({
            hash: schema.agentContentAssets.hash,
            isPublic: schema.agentContentAssets.isPublic,
            transparentUrl: schema.agentContentAssets.transparentUrl,
            bytes: schema.agentContentAssets.bytes,
          })
          .from(schema.agentContentAssets)
          .where(eq(schema.agentContentAssets.hash, avatarHash));
      }

      if (avatarHash && handledAvatarHashes.has(avatarHash)) {
        updatedAgentIds.push(profile.id);
        summary.croppedFromBody += 1;
        continue;
      }

      if (avatarAsset?.transparentUrl) {
        summary.alreadyHasTransparentUrl += 1;
        continue;
      }

      if (avatarAsset && !avatarAsset.isPublic) {
        summary.skipped += 1;
        continue;
      }

      if (avatarAsset) {
        avatarBytes = await readPayload(avatarAsset.bytes);
      } else if (dryRun) {
        avatarBytes = await readVisualProfileImage(avatarUrl, { name: profile.name, personaKey: profile.personaKey ?? "" }, { db });
      } else {
        summary.skipped += 1;
        continue;
      }

      if (await hasCharacterTransparency(avatarBytes)) {
        summary.alreadyTransparent += 1;
        continue;
      }

      // Fast path: derive transparent headshot from an already-transparent full body.
      const bodyUrl = profile.fullBodyReferenceUrl;
      const bodyHash = bodyUrl
        ? (
            assets?.[bodyUrl]
            ?? (profile.headPosition?.sourceUrl === bodyUrl ? profile.headPosition.sourceHash : null)
            ?? draftImageHash(bodyUrl)
            ?? savedCharacterArtHash(bodyUrl)
          )
        : null;

      let bodyAlreadyTransparent = false;
      if (bodyUrl) {
        const transparentBodyBytes = await resolveTransparentBodyBytes(db, bodyUrl, bodyHash);
        if (transparentBodyBytes) {
          bodyAlreadyTransparent = true;
          const normalizedBody = await sharp(transparentBodyBytes, { limitInputPixels: 40_000_000 })
            .rotate()
            .png()
            .toBuffer();
          const meta = await sharp(normalizedBody).metadata();
          const crop =
            meta.width && meta.height
              ? resolvePortraitCropForBody({
                  bodyUrl,
                  bodyHash,
                  width: meta.width,
                  height: meta.height,
                  portraitCrop: profile.portraitCrop,
                  headPosition: profile.headPosition,
                })
              : null;

          if (crop) {
            if (dryRun) {
              summary.wouldCropFromBody += 1;
              continue;
            }
            if (!avatarHash) {
              summary.skipped += 1;
              continue;
            }
            const published = await publishTransparentAvatarDerivative(db, {
              avatarHash,
              transparentBodyBytes: normalizedBody,
              crop,
            });
            if (published) {
              handledAvatarHashes.add(avatarHash);
              updatedAgentIds.push(profile.id);
              summary.croppedFromBody += 1;
              continue;
            }
          }
        }
      }

      // Fallback path: queue cutout for the opaque full body (preferred when crop/head
      // references that body) or directly for the standalone opaque avatar.
      const hasBodyCropHint = Boolean(
        !bodyAlreadyTransparent
        && bodyUrl
        && bodyHash
        && (
          (profile.portraitCrop && profile.portraitCrop.sourceUrl === bodyUrl)
          || (profile.headPosition && (profile.headPosition.sourceUrl === bodyUrl || profile.headPosition.sourceHash === bodyHash))
        ),
      );
      if (hasBodyCropHint && bodyHash) {
        if (canEnqueue) {
          await enqueueAgentCutoutDemand(db, profile.id, bodyHash);
          summary.enqueuedBodyCutouts += 1;
        } else {
          summary.needsBodyCutout += 1;
        }
      } else if (avatarHash) {
        if (canEnqueue) {
          await enqueueAgentCutoutDemand(db, profile.id, avatarHash);
          summary.enqueuedAvatarCutouts += 1;
        } else {
          summary.needsAvatarCutout += 1;
        }
      } else {
        summary.skipped += 1;
      }
    } catch (error) {
      summary.errors.push({
        agentId: profile.id,
        name: profile.name,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (!dryRun && refreshProjections && updatedAgentIds.length > 0) {
    const uniqueUpdated = [...new Set(updatedAgentIds)];
    for (const agentId of uniqueUpdated) {
      await refreshPublicProjectionsBestEffort(db, {
        kind: "agent_profile_updated",
        agentId,
      });
      summary.projectionsRefreshed += 1;
    }

    const [waitingInfluence, waitingWerewolf] = await Promise.all([
      db
        .selectDistinct({ gameId: schema.gamePlayers.gameId })
        .from(schema.gamePlayers)
        .innerJoin(schema.games, eq(schema.games.id, schema.gamePlayers.gameId))
        .where(
          and(
            eq(schema.games.status, "waiting"),
            inArray(schema.gamePlayers.agentProfileId, uniqueUpdated),
          ),
        ),
      db
        .selectDistinct({ gameId: schema.werewolfLobbySeats.gameId })
        .from(schema.werewolfLobbySeats)
        .innerJoin(schema.games, eq(schema.games.id, schema.werewolfLobbySeats.gameId))
        .where(
          and(
            eq(schema.games.status, "waiting"),
            inArray(schema.werewolfLobbySeats.agentProfileId, uniqueUpdated),
          ),
        ),
    ]);

    const waitingGameIds = [
      ...new Set([
        ...waitingInfluence.map((r) => r.gameId),
        ...waitingWerewolf.map((r) => r.gameId),
      ]),
    ];
    for (const gameId of waitingGameIds) {
      await refreshPublicProjectionsBestEffort(db, {
        kind: "game_changed",
        gameId,
      });
      summary.waitingGamesRefreshed += 1;
    }
  }

  return summary;
}

async function main() {
  const options = parseBackfillTransparentAvatarsArgs(process.argv.slice(2));
  await loadSsmEnvironmentIfConfigured();
  const db = createDB();
  try {
    await waitForDatabaseReady(db);
    const summary = await runBackfillTransparentAvatars(db, options);
    await flushPendingCloudDispatches();
    console.log(JSON.stringify(summary, null, 2));
    if (summary.errors.length > 0) {
      process.exitCode = 1;
    }
  } finally {
    await closeDB();
  }
}

if (import.meta.main) {
  main().catch((error) => {
    console.error("[backfill-transparent-avatars] Failed", error);
    process.exit(1);
  });
}
