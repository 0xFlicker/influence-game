import { and, asc, desc, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import sharp from "sharp";
import { gameHref, gameReplayHref, gameReplaySequenceHref, gameResultsHref, parseReplayCursor } from "@influence/engine/game-links";
import { parseHouseShareTarget, SHARE_CODE_PATTERN } from "@influence/engine/house-share-target";
import { replayWerewolf } from "@influence/engine/werewolf";
import { getPermissionsForUser } from "../db/rbac.js";
import { schema, type DrizzleDB } from "../db/index.js";
import { HouseInspectionError, houseGameIdentity } from "../services/house-game-access.js";
import { readHouseGame } from "../services/house-game-inspection.js";
import {
  hasHouseGameResults,
  readHouseGameResultsRound,
  readHouseGameResultsSummary,
} from "../services/house-game-results.js";
import { fitHousePage } from "../services/house-read-cursor.js";
import { isViewerGame, storedGameVisibility } from "../services/game-visibility.js";
import { resolveMatchAccessContext } from "../services/match-access-context.js";
import { loadPayloads } from "../services/payload-storage.js";
import { getPublicPlayerProfile, PUBLIC_PLAYER_NOT_FOUND } from "../services/public-player-profile.js";
import { findPublicPlayersByDisplayName, resolvePublicPlayer, type PublicPlayerIdentityRef } from "../services/public-player-identity.js";
import { resolveShareLink } from "../services/house-share-links.js";
import {
  getPublicSeasonIdentity, listPublicSeasons, PUBLIC_SEASON_GAME_PAGE_SIZE, readSeasonEnrollment,
  readSeasonGamePage, type SeasonGamePosition,
} from "../services/season-read-model.js";
import { getPublicAgentProfile, readPublicAgentIdentity } from "../services/public-agent-profile.js";
import { readWerewolfEvents } from "../services/werewolf-games.js";
import { readWerewolfThinking } from "../services/werewolf-thinking.js";
import { PrivateTraceReadModel } from "../services/private-trace-read-model.js";
import { PRIVATE_TRACE_EVIDENCE_TYPE, PROVIDER_ATTEMPT_EVIDENCE_TYPE } from "../services/private-trace-writer.js";
import { imageHash, S3GameAssetStorage } from "../services/game-asset-storage.js";
import { readViewerMedia } from "../services/visual-media-viewer.js";
import { readWerewolfCharacter, readWerewolfPresentation } from "../services/werewolf-presentation.js";
import { readVisualProfileImage } from "../services/visual-game-assets.js";
import { getGameMcpRules } from "./rules.js";
import { discordUnavailable, referencePattern, signDiscordRef, verifyDiscordRef, type DiscordGrant } from "./discord-turn.js";

const string = { type: "string", minLength: 1, maxLength: 128 };
const game = { game: string };
const page = { cursor: { type: "string", maxLength: 2048 } };
const discordGameKinds = ["influence", "werewolf"] as const;
const gameKind = { type: "string", enum: discordGameKinds };
const mysteryView = { audience: { type: "string", enum: ["mystery"] } };
const range = { after: { type: "integer", minimum: 0, maximum: 2147483647 } };
const evidence = { evidence: { type: "string", enum: ["decision", "provider"] } };
function tool(name: string, description: string, properties: object = {}, required: string[] = []) {
  return { name, description, inputSchema: { type: "object", properties, required, additionalProperties: false }, annotations: { readOnlyHint: true } };
}

export const discordReadTools = [
  tool("list_seasons", "Discover House seasons and their lifecycle status. Use the returned slug with read_season for queue and entry status."),
  tool("read_season", "Read a season's entry status, public queue count, next scheduled draw, and up to 24 public games in this conversation's scope. Pass an exact season slug or ID from list_seasons. To read more games, pass the returned nextCursor as cursor with the same season.", { season: string, cursor: { ...page.cursor, minLength: 1 } }, ["season"]),
  tool("get_rules", "Read House rules for Influence or Werewolf.", { gameKind }, ["gameKind"]),
  tool("list_games", "List games available in this conversation, most recent first. Use nextAfter to continue.", { gameKind, ...range }),
  tool("read_game", "Read canonical board and replay. Use the game ID for follow-ups. For a Mystery Werewolf view, pass audience mystery and keep it on continuation calls; otherwise the House assigns the authorized audience.", { ...game, ...page, ...mysteryView }, ["game"]),
  tool("read_results", "Read a compact official outcome, standings and round outline for a settled game. For full details of one Influence round or Werewolf day, pass round; for Werewolf continue with nextAfter as after. Results reveal the ending.", { ...game, round: { type: "integer", minimum: 0, maximum: 2147483647 }, ...range }, ["game"]),
  tool("read_speech", "Read accepted Influence dialogue, in pages. Werewolf speech is in read_game.", { ...game, ...range }, ["game"]),
  tool("read_thinking", "Read authorized saved gameplay thinking. Use nextAfter as after to continue. Werewolf thinking uses Omniscient replay positions.", { ...game, ...range }, ["game"]),
  tool("resolve_house_link", "Resolve a complete first-party House link, including a short or timestamped replay link, to an authorized player, agent, game or replay. Use the returned reference with the specialized readers and use the returned URL in replies. A replay position is navigation context, never permission for a spoiler or an opaque read_game continuation.", { url: { ...string, maxLength: 2048 } }, ["url"]),
  tool("read_player", "Look up a public House profile by display name, handle, public ID, or first-party profile or share link. Pass the complete link if given. Returns the canonical profile link, record, and roster with public agent IDs.", {
    player: { ...string, maxLength: 2048 },
  }, ["player"]),
  tool("list_agents", "List private agents in an owner or staff DM. Staff can specify a House public user ID.", { player: string }),
  tool("read_agent", "Read a public agent by ID; includes private fields only where authorized in DMs.", { agent: string, revision: string }, ["agent"]),
  tool("read_frozen_roster", "Read frozen public character identity and art for a game.", game, ["game"]),
  tool("read_account", "Read a House account record by handle or public ID in a staff DM.", { player: string }, ["player"]),
  tool("list_scene_images", "Find published replay images at the authorized audience. Pass audience mystery for a Mystery Werewolf view. For Werewolf, after is the optional replay cursor in the selected audience.", { ...game, ...range, ...mysteryView }, ["game"]),
  tool("list_game_images", "Find existing editorial images for a game. Pass audience mystery for a Mystery Werewolf view, which excludes editorial images.", { ...game, ...mysteryView }, ["game"]),
  tool("inspect_image", "View an authorized image using an imageRef from another House tool. Return that exact imageRef in the reply to attach it.", { imageRef: { type: "string", maxLength: 2048 } }, ["imageRef"]),
  tool("list_game_reasoning", "List stored private reasoning receipts for one game in an authorized staff DM.", { ...game, ...page, ...evidence }, ["game"]),
  tool("read_game_reasoning", "Read stored private reasoning for an exact receipt in an authorized staff DM.", { ...game, manifest: { ...string, maxLength: 160 }, ...range, ...evidence }, ["game", "manifest"]),
];

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}
function text(value: unknown, max = 3200) {
  return typeof value === "string" ? value.slice(0, max) : null;
}
function ref(value: unknown) {
  if (typeof value !== "string" || !referencePattern.test(value)) return discordUnavailable();
  return value;
}

function discordViewerGameFilter(publicOnly: boolean) {
  const config = sql`(CASE WHEN ${schema.games.config} IS JSON OBJECT THEN ${schema.games.config}::jsonb END)`;
  const visibility = publicOnly
    ? sql`(NOT (${config} ? 'visibility') OR ${config}->'visibility' = '"public"'::jsonb)`
    : sql`(NOT (${config} ? 'visibility') OR ${config}->'visibility' IN ('"public"'::jsonb, '"unlisted"'::jsonb))`;
  return and(isNull(schema.games.hiddenAt), visibility);
}

async function discordOwnedGameIds(db: DrizzleDB, userId: string): Promise<Set<string>> {
  const [playerRows, profileRows] = await Promise.all([
    db.selectDistinct({ gameId: schema.gamePlayers.gameId })
      .from(schema.gamePlayers)
      .leftJoin(schema.agentProfiles, eq(schema.gamePlayers.agentProfileId, schema.agentProfiles.id))
      .where(or(eq(schema.gamePlayers.userId, userId), eq(schema.agentProfiles.userId, userId))),
    db.select({ id: schema.agentProfiles.id })
      .from(schema.agentProfiles)
      .where(eq(schema.agentProfiles.userId, userId)),
  ]);
  const gameIds = new Set(playerRows.map(row => row.gameId));
  const profileIds = profileRows.map(row => row.id);
  if (profileIds.length === 0) return gameIds;

  const [seatRows, startedRows] = await Promise.all([
    db.selectDistinct({ gameId: schema.werewolfLobbySeats.gameId })
      .from(schema.werewolfLobbySeats)
      .where(inArray(schema.werewolfLobbySeats.agentProfileId, profileIds)),
    db.execute<{ gameId: string }>(sql`
      SELECT DISTINCT ${schema.werewolfEvents.gameId} AS "gameId"
      FROM ${schema.werewolfEvents}
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(${schema.werewolfEvents.event}->'payload'->'players') = 'array'
          THEN ${schema.werewolfEvents.event}->'payload'->'players' ELSE '[]'::jsonb END
      ) seat(player)
      WHERE ${schema.werewolfEvents.sequence} = 1
        AND ${schema.werewolfEvents.event}->>'type' = 'werewolf.started'
        AND jsonb_typeof(seat.player->'agentProfileId') = 'string'
        AND ${inArray(sql<string>`seat.player->>'agentProfileId'`, profileIds)}
    `),
  ]);
  for (const row of seatRows) gameIds.add(row.gameId);
  for (const row of startedRows) gameIds.add(row.gameId);
  return gameIds;
}

async function discordUserOwnsGame(
  db: DrizzleDB,
  userId: string,
  game: { id: string; gameKind: string },
): Promise<boolean> {
  if (game.gameKind === "influence") {
    const [seat] = await db.select({ id: schema.gamePlayers.id })
      .from(schema.gamePlayers)
      .leftJoin(schema.agentProfiles, eq(schema.gamePlayers.agentProfileId, schema.agentProfiles.id))
      .where(and(
        eq(schema.gamePlayers.gameId, game.id),
        or(eq(schema.gamePlayers.userId, userId), eq(schema.agentProfiles.userId, userId)),
      ))
      .limit(1);
    return Boolean(seat);
  }
  const [owned] = await db.execute<{ owned: boolean }>(sql`
    SELECT (
      EXISTS (
        SELECT 1 FROM ${schema.gamePlayers} gp
        LEFT JOIN ${schema.agentProfiles} ap ON ap.id = gp.agent_profile_id
        WHERE gp.game_id = ${game.id} AND (gp.user_id = ${userId} OR ap.user_id = ${userId})
      )
      OR EXISTS (
        SELECT 1 FROM ${schema.werewolfLobbySeats} s
        INNER JOIN ${schema.agentProfiles} ap ON ap.id = s.agent_profile_id
        WHERE s.game_id = ${game.id} AND ap.user_id = ${userId}
      )
      OR EXISTS (
        SELECT 1 FROM ${schema.werewolfEvents} e
        CROSS JOIN LATERAL jsonb_array_elements(
          CASE WHEN jsonb_typeof(e.event->'payload'->'players') = 'array'
            THEN e.event->'payload'->'players' ELSE '[]'::jsonb END
        ) seat(player)
        INNER JOIN ${schema.agentProfiles} ap ON ap.id = seat.player->>'agentProfileId'
        WHERE e.game_id = ${game.id} AND e.sequence = 1
          AND e.event->>'type' = 'werewolf.started'
          AND jsonb_typeof(seat.player->'agentProfileId') = 'string'
          AND ap.user_id = ${userId}
      )
    ) AS owned
  `);
  return Boolean(owned?.owned);
}

async function findDiscordGame(
  db: DrizzleDB,
  grant: DiscordGrant,
  selector: string,
  options: { needAudience?: boolean } = {},
) {
  const [row] = await db.select().from(schema.games)
    .where(and(inArray(schema.games.gameKind, discordGameKinds), or(eq(schema.games.id, selector), eq(schema.games.slug, selector)))).limit(1);
  if (!row || !isViewerGame(row)) return null;
  if (grant.lane === "room" && storedGameVisibility(row.config) !== "public") return null;
  if (grant.lane === "owner" && !(await discordUserOwnsGame(db, grant.userId, row))) return null;
  if (row.gameKind === "influence") return { row, audience: "public" as const, events: [] };
  const granted = grant.spoilerGame === row.id || grant.spoilerGame === row.slug;
  const needAudience = options.needAudience ?? true;
  if (!needAudience) return { row, audience: "mystery" as const, events: [], granted };
  if (granted && grant.lane !== "owner") return { row, audience: "omniscient" as const, events: [], granted };
  const events = await readWerewolfEvents(db, row.id);
  const completed = events.length > 0 && Boolean(replayWerewolf(events).outcome);
  const audience = completed ? "omniscient" as const : "mystery" as const;
  return { row, audience, events, granted };
}

export async function discordGame(db: DrizzleDB, grant: DiscordGrant, selector: string) {
  return await findDiscordGame(db, grant, selector) ?? discordUnavailable();
}

function discordWatchAudience(grant: DiscordGrant, match: Awaited<ReturnType<typeof discordGame>>, requested?: unknown) {
  const audience = grant.lane === "owner" && match.row.gameKind === "werewolf" ? "mystery" : match.audience;
  if (requested === undefined) return audience;
  if (requested !== "mystery" || audience === "public") return discordUnavailable();
  return requested;
}

type Art =
  | { kind: "portrait"; agent: string; private: boolean }
  | { kind: "scene"; game: string; asset: string; audience: ReturnType<typeof discordWatchAudience>; cursor?: number }
  | { kind: "frozen"; game: string; actor: string }
  | { kind: "game"; game: string; asset: string; revision: number };
function imageRef(art: Art, grant: DiscordGrant, secret: string) {
  return signDiscordRef({ art, message: grant.messageId, connection: grant.connectionId, channel: grant.channelId }, secret, "art");
}

async function frozenRoster(db: DrizzleDB, match: Awaited<ReturnType<typeof discordGame>>) {
  if (!match.row.startedAt) return [];
  if (match.row.gameKind === "werewolf") {
    let start = match.events[0];
    if (!start) {
      const [row] = await db.select({ event: schema.werewolfEvents.event })
        .from(schema.werewolfEvents)
        .where(and(eq(schema.werewolfEvents.gameId, match.row.id), eq(schema.werewolfEvents.sequence, 1)))
        .limit(1);
      start = row?.event;
    }
    if (start?.type !== "werewolf.started") return [];
    return start.payload.players.map(p => ({
      id: p.id, name: p.name, agentId: p.agentProfileId, revisionId: p.contentRevisionId,
      personaKey: p.personaKey ?? "", image: p.avatarUrl,
    }));
  }
  const rows = await db.select({ id: schema.gamePlayers.id, agentId: schema.gamePlayers.agentProfileId,
    revisionId: schema.gamePlayers.agentRevisionId, persona: schema.gamePlayers.persona }).from(schema.gamePlayers)
    .where(eq(schema.gamePlayers.gameId, match.row.id));
  return rows.map(p => {
    const persona = record(JSON.parse(p.persona));
    return { id: p.id, name: text(persona.name, 128) ?? p.id, agentId: p.agentId, revisionId: p.revisionId,
      personaKey: text(persona.personaKey, 128) ?? "", image: text(persona.avatarUrl, 2048) };
  });
}

export async function discordImage(db: DrizzleDB, grant: DiscordGrant, secret: string, token: string) {
  const value = verifyDiscordRef(token, secret, "art") as { art: Art; message: string; connection: string; channel: string };
  if (value.message !== grant.messageId || value.connection !== grant.connectionId || value.channel !== grant.channelId) return discordUnavailable();
  const art = value.art;
  let bytes: Uint8Array;
  if (art.kind === "portrait") {
    const profile = await portrait(db, grant, art.agent, art.private);
    if (!profile?.avatarUrl) return discordUnavailable();
    bytes = await readVisualProfileImage(profile.avatarUrl, { name: profile.name, personaKey: "" }, { db, userId: profile.ownerId });
    const latest = await portrait(db, grant, art.agent, art.private);
    if (latest?.avatarUrl !== profile.avatarUrl || latest.ownerId !== profile.ownerId) return discordUnavailable();
  } else {
    const needAudience = art.kind !== "frozen" && grant.lane !== "owner";
    const match = await findDiscordGame(db, grant, art.game, { needAudience }) ?? discordUnavailable();
    if (art.kind === "frozen") {
      const actor = (await frozenRoster(db, match)).find(p => p.id === art.actor);
      if (!actor) return discordUnavailable();
      if (match.row.gameKind === "werewolf") {
        const image = await readWerewolfCharacter(db, art.game, art.actor);
        if (!image) return discordUnavailable();
        bytes = image;
      } else {
        if (!actor.image) return discordUnavailable();
        bytes = await readVisualProfileImage(actor.image, actor, { db });
      }
    } else if (art.kind === "scene") {
      const audience = discordWatchAudience(grant, match, art.audience === "mystery" ? "mystery" : undefined);
      if (art.audience !== audience) return discordUnavailable();
      if (!(await scenes(db, grant, match, audience, art.cursor)).some(scene => scene.asset === art.asset)) return discordUnavailable();
      const [image] = await loadPayloads(db.select({ bytes: schema.visualArtifacts.image }).from(schema.visualArtifacts)
        .where(and(eq(schema.visualArtifacts.gameId, art.game), eq(schema.visualArtifacts.id, art.asset))));
      if (!image || !(await scenes(db, grant, match, audience, art.cursor)).some(scene => scene.asset === art.asset)) return discordUnavailable();
      bytes = image.bytes;
    } else {
      if (match.audience === "mystery" || (match.row.gameKind === "werewolf" && grant.lane === "owner")) return discordUnavailable();
      const [asset] = await db.select().from(schema.gameAssets).where(and(eq(schema.gameAssets.id, art.asset),
        eq(schema.gameAssets.gameId, match.row.id), eq(schema.gameAssets.revision, art.revision), isNull(schema.gameAssets.deletedAt)));
      if (!asset) return discordUnavailable();
      bytes = await new S3GameAssetStorage().get(asset.objectKey);
      if (bytes.byteLength !== asset.byteLength || imageHash(bytes) !== asset.sha256) return discordUnavailable();
      const [current] = await db.select({ revision: schema.gameAssets.revision }).from(schema.gameAssets)
        .where(and(eq(schema.gameAssets.id, art.asset), isNull(schema.gameAssets.deletedAt)));
      if (current?.revision !== art.revision) return discordUnavailable();
    }
    if (!(await findDiscordGame(db, grant, art.game, { needAudience: false }))) return discordUnavailable();
  }
  const png = await sharp(bytes, { limitInputPixels: 32_000_000 }).resize(768, 768, { fit: "inside", withoutEnlargement: true }).png().toBuffer();
  return { mimeType: "image/png", data: png.toString("base64") };
}

async function portrait(db: DrizzleDB, grant: DiscordGrant, id: string, privateArt: boolean) {
  if (!privateArt) return readPublicAgentIdentity(db, id);
  if (grant.lane === "room") return discordUnavailable();
  const a = schema.agentProfiles;
  const [profile] = await db.select({ avatarUrl: a.avatarUrl, name: a.name, ownerId: a.userId })
    .from(a).innerJoin(schema.users, eq(schema.users.id, a.userId))
    .where(and(eq(a.id, id), isNull(schema.users.deletedAt), isNull(schema.users.bannedAt), grant.lane === "owner" ? eq(a.userId, grant.userId) : undefined));
  return profile;
}

async function scenes(db: DrizzleDB, grant: DiscordGrant, match: Awaited<ReturnType<typeof discordGame>>, audience: ReturnType<typeof discordWatchAudience>, cursor?: number) {
  if (!match.row.startedAt) return [];
  if (audience !== "public") {
    const { permitted } = await readWerewolfPresentation(db, match.row.id, audience, cursor);
    return [...permitted].map(asset => ({ asset, label: "Werewolf replay scene" }));
  }
  if (grant.lane === "owner") return [];
  const media = await readViewerMedia(db, match.row.id, undefined, { artifactUrl: id => id });
  return media.scenes.flatMap(scene => [{ label: scene.roomId, asset: scene.imageUrl },
    ...(scene.shots?.groups ?? []).map(shot => ({ label: scene.roomId, asset: shot.imageUrl }))]).reverse();
}

async function discordAgent(db: DrizzleDB, grant: DiscordGrant, secret: string, agentId: string, revisionId?: string) {
  const p = schema.agentProfiles;
  const [publicProfile, publicArt, profileRows] = await Promise.all([
    getPublicAgentProfile(db, agentId),
    readPublicAgentIdentity(db, agentId),
    grant.lane === "room"
      ? Promise.resolve([])
      : db.select({
          id: p.id, name: p.name, backstory: p.backstory, personality: p.personality, strategyStyle: p.strategyStyle,
          werewolfStrategyStyle: p.werewolfStrategyStyle, visualDesign: p.visualDesign, gender: p.gender,
          performanceInstructions: p.performanceInstructions, modelPreference: p.modelPreference, avatarUrl: p.avatarUrl,
          revisionId: p.currentRevisionId, contentRevisionId: p.contentRevisionId,
        }).from(p).innerJoin(schema.users, eq(schema.users.id, p.userId))
        .where(and(eq(p.id, agentId), isNull(schema.users.deletedAt), isNull(schema.users.bannedAt), grant.lane === "owner" ? eq(p.userId, grant.userId) : undefined)),
  ]);
  const [profile] = profileRows;
  if (revisionId !== undefined && !profile) return discordUnavailable();
  const r = schema.agentRevisions;
  const [revision] = profile ? await loadPayloads(db.select({
    id: r.id, ordinal: r.ordinal, behavior: r.behaviorSnapshot, runtime: r.effectiveRuntimeSnapshot,
  }).from(r).where(and(eq(r.agentProfileId, agentId), eq(r.id, revisionId ?? profile.revisionId ?? "")))) : [];
  const c = schema.agentContentRevisions;
  const [historical] = profile && revisionId && !revision ? await loadPayloads(db.select({ id: c.id, snapshot: c.snapshot })
    .from(c).where(and(eq(c.id, revisionId), eq(c.agentProfileId, agentId)))) : [];
  if (revisionId && !revision && !historical) return discordUnavailable();
  if (!profile && publicProfile.status !== "found") return discordUnavailable();
  const { avatarUrl, contentRevisionId, ...safeProfile } = profile ?? {};
  const art = avatarUrl || publicArt?.avatarUrl ? imageRef({ kind: "portrait", agent: agentId, private: Boolean(avatarUrl) }, grant, secret) : null;
  const accepted = !publicArt
    ? undefined
    : profile
      ? { id: contentRevisionId ?? null, name: profile.name }
      : (await db.select({ id: p.contentRevisionId, name: p.name }).from(p).where(eq(p.id, agentId)).limit(1))[0];
  return {
    publicProfile: withoutArt(publicProfile),
    accepted,
    ...(art && { imageRef: art }),
    ...(profile && { profile: safeProfile, revision: withoutArt(revision ?? historical) }),
  };
}

const publicOrigin = "https://thehouse.game";
function profileUrl(identity: PublicPlayerIdentityRef) {
  return publicOrigin + "/profile/" + encodeURIComponent(identity.handle ?? identity.publicId);
}

function parseDirectHouseLinkTarget(value: string) {
  const path = value.startsWith("/") ? value : value.startsWith(publicOrigin + "/") ? value.slice(publicOrigin.length) : null;
  if (!path || path.startsWith("/s/")) return undefined;
  try { return parseHouseShareTarget(path); }
  catch { return null; }
}

async function readHouseLinkTarget(db: DrizzleDB, value: string) {
  const direct = parseDirectHouseLinkTarget(value);
  if (direct !== undefined) return direct;
  let path = value.startsWith("/") ? value : value.startsWith(publicOrigin + "/") ? value.slice(publicOrigin.length) : null;
  if (!path) return null;
  if (path.startsWith("/s/")) {
    const miniAppSuffix = "?app=mini";
    const code = path.endsWith(miniAppSuffix) ? path.slice(3, -miniAppSuffix.length) : path.slice(3);
    if (!SHARE_CODE_PATTERN.test(code)) return null;
    const resolved = await resolveShareLink(db, code);
    if (!resolved) return null;
    path = resolved.path;
  }
  try { return parseHouseShareTarget(path); }
  catch { return null; }
}

const linkNotFound = { status: "not_found" } as const;

export async function resolveDiscordHouseLink(db: DrizzleDB, grant: DiscordGrant, value: string) {
  const target = await readHouseLinkTarget(db, value.trim());
  if (!target?.identifier) return linkNotFound;
  const { identifier, mode } = target;
  const found = "found" as const;
  if (target.kind === "profile") {
    const player = await resolvePublicPlayer(db, identifier);
    return player ? { status: found, kind: "player" as const, reference: player.identity.publicId, url: profileUrl(player.identity) }
      : linkNotFound;
  }
  if (target.kind === "agent") {
    return await readPublicAgentIdentity(db, identifier)
      ? { status: found, kind: "agent" as const, reference: identifier, url: publicOrigin + "/agents/" + encodeURIComponent(identifier) }
      : linkNotFound;
  }
  if (target.kind !== "game" || mode === "highlights" || !referencePattern.test(identifier)) return linkNotFound;
  const match = await findDiscordGame(db, grant, identifier, { needAudience: grant.lane !== "owner" });
  if (!match) return linkNotFound;
  const { id: reference, slug, gameKind, status } = match.row;
  const audience = discordWatchAudience(grant, match);
  const game = { status: found, kind: "game" as const, reference, gameKind, audience };
  if (mode === undefined) return { ...game, url: publicOrigin + gameHref(slug) };
  if (mode === "results") {
    return (await hasHouseGameResults(db, reference))
      ? { ...game, url: publicOrigin + gameResultsHref(slug) }
      : linkNotFound;
  }

  if (!match.row.startedAt && status !== "completed") return linkNotFound;
  const source = new URL(target.path, publicOrigin);
  const replay = { ...game, kind: "replay" as const };
  if (audience === "public") {
    if (source.searchParams.has("audience") || source.searchParams.has("cursor")) return linkNotFound;
    const sequence = target.sequence === undefined ? undefined : Number(target.sequence);
    const path = sequence === undefined ? gameReplayHref(slug) : gameReplaySequenceHref(slug, sequence);
    return { ...replay, url: publicOrigin + path + source.search + source.hash, ...(sequence !== undefined && { position: { sequence } }) };
  }

  if (target.sequence !== undefined) return linkNotFound;
  const requested = source.searchParams.get("audience");
  const selected = requested === "mystery" ? "mystery" : audience;
  const resolved = new URL(gameReplayHref(slug), publicOrigin);
  if (requested === selected) {
    resolved.search = source.search;
    resolved.hash = source.hash;
  }
  resolved.searchParams.set("audience", selected);
  resolved.searchParams.sort();
  const cursor = parseReplayCursor(resolved.searchParams.get("cursor") ?? undefined);
  return { ...replay, url: resolved.href, audience: selected, ...(typeof cursor === "number" && { position: { cursor } }) };
}

async function readDiscordPlayer(db: DrizzleDB, grant: DiscordGrant, reference: string) {
  const value = reference.trim();
  const isLink = value.startsWith("/") || URL.canParse(value);
  let identifier = value.startsWith("@") ? value.slice(1) : value;
  if (isLink) {
    const target = await readHouseLinkTarget(db, value);
    if (target?.kind !== "profile" || !target.identifier) return PUBLIC_PLAYER_NOT_FOUND;
    identifier = target.identifier;
  }

  let result = await getPublicPlayerProfile(db, identifier);
  if (!isLink && result.status === "not_found" && value.length <= 128) {
    const matches = await findPublicPlayersByDisplayName(db, value);
    if (matches.length > 1) {
      return { status: "ambiguous", candidates: matches.slice(0, 5).map(identity => ({ ...identity, profileUrl: profileUrl(identity) })) };
    }
    if (matches[0]) result = await getPublicPlayerProfile(db, matches[0].publicId);
  }
  if (result.status !== "found") return result;
  const { recentResults: _recent, ...profile } = result.profile;
  const agents = await Promise.all(profile.agents.map(async agent => {
    if (!agent.profileHref) return agent;
    const direct = parseDirectHouseLinkTarget(agent.profileHref);
    const target = direct !== undefined ? direct : await readHouseLinkTarget(db, agent.profileHref);
    return target?.kind === "agent" ? { ...agent, agentId: target.identifier } : agent;
  }));
  return {
    ...result,
    profile: withoutArt({ ...(grant.lane === "owner" ? profile : result.profile), agents }),
    profileUrl: profileUrl(result.profile.identity),
  };
}

interface SeasonPageCursor {
  seasonId: string;
  lane: DiscordGrant["lane"];
  channelId: string;
  connectionId: string;
  userId: string;
  after: SeasonGamePosition;
}

export async function discordRead(db: DrizzleDB, grant: DiscordGrant, secret: string, name: string, input: Record<string, unknown>) {
  const after = typeof input.after === "number" ? input.after : 0;
  const cursor = typeof input.cursor === "string" ? input.cursor : undefined;
  const kind = input.gameKind === "werewolf" ? "werewolf" as const : "influence" as const;
  if (name === "get_rules") return getGameMcpRules(kind);
  if (name === "list_seasons") return { seasons: (await listPublicSeasons(db)).slice(0, 24) };
  if (name === "read_season") {
    const season = await getPublicSeasonIdentity(db, String(input.season));
    if (!season) return { status: "not_found" };
    const binding = {
      seasonId: season.id, lane: grant.lane, channelId: grant.channelId,
      connectionId: grant.connectionId, userId: grant.userId,
    };
    const continuation = cursor === undefined ? undefined : verifyDiscordRef(cursor, secret, "season-page") as SeasonPageCursor;
    if (continuation && (continuation.seasonId !== binding.seasonId || continuation.lane !== binding.lane
      || continuation.channelId !== binding.channelId || continuation.connectionId !== binding.connectionId
      || continuation.userId !== binding.userId)) return discordUnavailable();
    const [enrollment, feed] = await Promise.all([
      readSeasonEnrollment(db, season, false),
      grant.lane === "owner"
        ? discordOwnedGameIds(db, grant.userId).then(ids => readSeasonGamePage(db, season.id, continuation?.after, [...ids], discordGameKinds))
        : readSeasonGamePage(db, season.id, continuation?.after, undefined, discordGameKinds),
    ]);
    const nextDrawAt = enrollment && (!season.admissionClosesAt
      || Date.parse(enrollment.nextDrawAt) < Date.parse(season.admissionClosesAt))
      ? enrollment.nextDrawAt : null;
    return {
      season,
      seasonUrl: publicOrigin + "/seasons?season=" + encodeURIComponent(season.slug),
      entriesOpen: enrollment !== null,
      agentsEntered: enrollment?.agentsEntered ?? null,
      seatsPerDraw: enrollment?.seatsPerDraw ?? null,
      nextDrawAt,
      drawTimeZone: "America/Denver",
      gameScope: grant.lane === "owner" ? "public_games_your_agents_played" : "public",
      publicGames: feed.games.map(game => ({ ...game, gameUrl: publicOrigin + gameHref(game.slug) })),
      publicGameLimit: PUBLIC_SEASON_GAME_PAGE_SIZE,
      nextCursor: feed.nextPosition ? signDiscordRef({ ...binding, after: feed.nextPosition }, secret, "season-page") : null,
    };
  }
  if (name === "resolve_house_link") return resolveDiscordHouseLink(db, grant, String(input.url));
  if (name === "read_player") return readDiscordPlayer(db, grant, String(input.player));
  if (name === "read_account") {
    if (grant.lane !== "staff") return discordUnavailable();
    const u = schema.users, identifier = String(input.player);
    const [found] = await db.select({ id: u.id, publicId: u.publicId, name: u.displayName, handle: u.handle, joinedAt: u.createdAt })
      .from(u).where(and(isNull(u.deletedAt), isNull(u.bannedAt), or(sql`${u.publicId}::text = ${identifier}`, eq(u.handle, identifier)))).limit(1);
    if (!found) return discordUnavailable();
    const { id, ...account } = found;
    return { ...account, roles: (await getPermissionsForUser(db, id)).roles };
  }
  if (name === "list_games") {
    const allowed = grant.lane === "owner" ? await discordOwnedGameIds(db, grant.userId) : undefined;
    if (allowed?.size === 0) return { games: [], nextAfter: null };
    const g = schema.games;
    const page = await db.select({
      id: g.id,
      slug: g.slug,
      title: schema.gameEpisodePresentations.title,
      gameKind: g.gameKind,
      status: g.status,
      createdAt: g.createdAt,
    })
      .from(g)
      .leftJoin(schema.gameEpisodePresentations, eq(schema.gameEpisodePresentations.gameId, g.id))
      .where(and(
        input.gameKind ? eq(g.gameKind, kind) : inArray(g.gameKind, discordGameKinds),
        discordViewerGameFilter(grant.lane === "room"),
        allowed ? inArray(g.id, [...allowed]) : undefined,
      ))
      .orderBy(desc(g.createdAt), desc(g.id))
      .limit(21)
      .offset(after);
    return { games: page.slice(0, 20).map((row) => houseGameIdentity(row, row.title)), nextAfter: page.length > 20 ? after + 20 : null };
  }
  if (name === "list_agents") {
    if (grant.lane === "room" || (input.player !== undefined && grant.lane !== "staff")) return discordUnavailable();
    const p = schema.agentProfiles;
    return db.select({ id: p.id, name: p.name, revisionId: p.currentRevisionId })
      .from(p).innerJoin(schema.users, eq(schema.users.id, p.userId))
      .where(and(isNull(schema.users.deletedAt), isNull(schema.users.bannedAt), input.player ? sql`${schema.users.publicId}::text = ${ref(input.player)}`
        : grant.lane === "owner" ? eq(p.userId, grant.userId) : undefined)).orderBy(desc(p.updatedAt)).limit(20);
  }
  if (name === "read_agent") return discordAgent(db, grant, secret, ref(input.agent), input.revision === undefined ? undefined : ref(input.revision));

  if ((name === "list_game_reasoning" || name === "read_game_reasoning") && grant.lane !== "staff") {
    return discordUnavailable();
  }
  const needAudience = name === "read_thinking"
    || name === "list_game_reasoning"
    || name === "read_game_reasoning"
    || (grant.lane !== "owner" && (name === "read_game" || name === "list_scene_images" || name === "list_game_images"));
  const match = await findDiscordGame(db, grant, ref(input.game), { needAudience }) ?? discordUnavailable();
  const id = match.row.id;
  if (name === "read_results") {
    if (input.after !== undefined && input.round === undefined) throw new HouseInspectionError("invalid_input", "A round is required for continuation");
    if (input.round !== undefined) {
      const read = await readHouseGameResultsRound(db, id, Number(input.round));
      if (!read.ok) throw new HouseInspectionError(read.status === "not_found" ? "not_accessible" : read.status, read.error);
      const result = { game: read.game, gameKind: read.gameKind };
      if (read.gameKind === "influence") {
        if (input.after !== undefined) throw new HouseInspectionError("invalid_input", "Influence round details do not have a continuation");
        if (!read.round) throw new HouseInspectionError("invalid_input", "Round not found");
        return withoutArt({ schemaVersion: 1, result, round: read.round });
      }
      const entries = read.entries;
      if (!entries.length || after >= entries.length) throw new HouseInspectionError("invalid_input", "Day or continuation not found");
      return fitHousePage(count => withoutArt({ schemaVersion: 1, result, day: input.round,
        entries: entries.slice(after, after + count), nextAfter: after + count < entries.length ? after + count : null }),
      Math.min(5, entries.length - after));
    }
    const read = await readHouseGameResultsSummary(db, id);
    if (!read.ok) throw new HouseInspectionError(read.status === "not_found" ? "not_accessible" : read.status, read.error);
    const result = { game: read.game, gameKind: read.gameKind };
    if (read.gameKind === "influence") {
      const { summary, players, eliminationOrder, jury, availability, source, rounds } = read.results;
      return withoutArt({ schemaVersion: 1, result, source, availability, summary, players, eliminationOrder, jury, rounds });
    }
    const { results } = read;
    return withoutArt({ schemaVersion: 1, result, availability: { status: "available" }, outcome: results.outcome, rulesVersion: results.rulesVersion,
      day: results.day, maxDays: results.maxDays, source: results.source, players: results.players, rounds: results.rounds });
  }
  if (name === "read_game") {
    const read = await readHouseGame(db, { gameIdOrSlug: id, audience: discordWatchAudience(grant, match, input.audience), cursor, view: "replay", limit: 8 });
    const { trailer: _trailer, links: _links, ...safe } = read;
    if (safe.gameKind === "werewolf") {
      // Frames can contain frozen artwork URLs. Deliver all art through checked references.
      return { ...record(withoutArt(safe)), gameHref: '/games/' + match.row.slug };
    }
    // The spectator dialogue lane includes Mingle and whisper rows. Owner DMs
    // receive only the public dialogue supplied by read_speech.
    if (grant.lane === "owner") return { game: safe.game, gameKind: safe.gameKind, position: safe.position,
      nextCursor: safe.nextCursor, pollCursor: safe.pollCursor, snapshot: safe.snapshot };
    return safe;
  }
  if (name === "read_frozen_roster") return (await frozenRoster(db, match)).map(({ image, personaKey: _personaKey, ...p }) => ({
    ...p, ...((image || match.row.gameKind === "werewolf") && { imageRef: imageRef({ kind: "frozen", game: id, actor: p.id }, grant, secret) }),
  }));
  if (name === "list_scene_images") {
    const cursor = after || undefined;
    const audience = discordWatchAudience(grant, match, input.audience);
    return (await scenes(db, grant, match, audience, cursor)).slice(0, 10).map(({ asset, label }) => ({
      label, imageRef: imageRef({ kind: "scene", game: id, asset, audience, cursor }, grant, secret),
    }));
  }
  if (name === "list_game_images") {
    if (discordWatchAudience(grant, match, input.audience) === "mystery") return [];
    const a = schema.gameAssets;
    const assets = await db.select({ id: a.id, revision: a.revision, label: a.label, altText: a.altText })
      .from(a).where(and(eq(a.gameId, id), isNull(a.deletedAt))).orderBy(desc(a.updatedAt)).limit(10);
    return assets.map(({ id: asset, revision, label, altText }) => ({
      label, altText, imageRef: imageRef({ kind: "game", game: id, asset, revision }, grant, secret),
    }));
  }
  if (name === "list_game_reasoning" || name === "read_game_reasoning") {
    if (grant.lane !== "staff" || match.audience === "mystery") return discordUnavailable();
    const traces = new PrivateTraceReadModel(db);
    const provider = input.evidence === "provider" || (input.evidence === undefined && match.row.gameKind === "werewolf");
    const evidenceType = provider ? PROVIDER_ATTEMPT_EVIDENCE_TYPE : PRIVATE_TRACE_EVIDENCE_TYPE;
    if (name === "list_game_reasoning") {
      const listed = await traces.listManifests(id, { limit: 10, cursor, cursorBinding: grant.userId, evidenceType });
      if (!listed.ok) return discordUnavailable();
      return { evidence: provider ? "provider" : "decision",
        manifests: listed.manifests.map(m => ({ id: m.id, action: m.action, actor: m.actor })), nextCursor: listed.nextCursor };
    }
    const manifestId = String(input.manifest);
    const options = { gameId: id, accessor: { roles: ["producer"], userId: grant.userId },
      purpose: "discord_staff_game_reasoning", maxBytes: 8 * 1024 * 1024 };
    const read = provider ? await traces.readProviderAttemptContent(manifestId, options) : await traces.readContent(manifestId, options);
    if (!read.ok || read.response.truncated || read.response.manifest.evidenceType !== evidenceType) return discordUnavailable();
    const object = record(JSON.parse(read.response.content));
    const reasoning = provider ? providerReasoning(record(record(object.attempt).rawResponse).body)
      : [text(object.reasoningContext, 100_000), text(object.providerReasoningSummary, 100_000)].filter(Boolean).join("\n");
    return { content: reasoning.slice(after, after + 8000), nextAfter: reasoning.length > after + 8000 ? after + 8000 : null };

  }
  if (name === "read_speech" && match.audience === "public") {
    const t = schema.transcripts;
    const scopes: Array<typeof t.scope._.data> = grant.lane === "owner" ? ["public"] : ["public", "mingle", "huddle", "whisper"];
    const rows = await db.select({ id: t.id, scope: t.scope, round: t.round, phase: t.phase, actor: t.fromPlayerId, speech: t.text })
      .from(t).where(and(eq(t.gameId, id), inArray(t.scope, scopes)))
      .orderBy(sql`${t.entrySequence} ASC NULLS FIRST`, asc(t.timestamp), asc(t.id)).limit(11).offset(after);
    return { entries: rows.slice(0, 10).map(r => ({ ...r, speech: text(r.speech) })), nextAfter: rows.length > 10 ? after + 10 : null };
  }
  if (name !== "read_thinking") return discordUnavailable();
  if (match.row.gameKind === "werewolf") {
    if (match.audience === "mystery" && !(grant.lane === "owner" && match.granted)) return discordUnavailable();
    const roster = grant.lane === "owner" ? await frozenRoster(db, match) : null;
    const rosterProfileIds = roster ? [...new Set(roster.flatMap(p => p.agentId ? [p.agentId] : []))] : [];
    const [profiles, all] = await Promise.all([
      rosterProfileIds.length > 0
        ? db.select({ id: schema.agentProfiles.id }).from(schema.agentProfiles)
            .where(and(eq(schema.agentProfiles.userId, grant.userId), inArray(schema.agentProfiles.id, rosterProfileIds)))
        : Promise.resolve([]),
      readWerewolfThinking(db, id, "omniscient"),
    ]);
    const ownedProfiles = new Set(profiles.map(p => p.id));
    const ownedActors = roster
      ? new Set(roster.filter(p => p.agentId && ownedProfiles.has(p.agentId)).map(p => p.id))
      : null;
    const entries = all.entries.filter(entry => entry.cursor > after && (!ownedActors || ownedActors.has(entry.actorId)));
    // Keep thoughts released at the same audience-local cursor on one page.
    let page = entries.slice(0, 8);
    const overflow = entries[page.length]?.cursor;
    if (overflow !== undefined && page.at(-1)?.cursor === overflow) {
      const complete = page.filter(entry => entry.cursor < overflow);
      page = complete.length ? complete : entries.filter(entry => entry.cursor === overflow);
    }
    return { entries: page.map(r => ({ ...r, thinking: text(r.thinking) })), nextAfter: entries.length > page.length ? page.at(-1)?.cursor : null };
  }

  const access = grant.lane === "owner" ? await resolveMatchAccessContext(db, { subjectUserId: grant.userId, gameIdOrSlug: id }) : null;
  const owned = access?.status === "resolved" ? [...access.context.ownedPlayerIds] : [];
  if (grant.lane === "owner" && !owned.length) return discordUnavailable();
  const t = schema.transcripts;
  const a = schema.gameCognitiveArtifacts;
  const [rows, legacy] = await Promise.all([
    loadPayloads(db.select({ id: a.id, actor: a.actorPlayerId, action: a.action, round: a.round, value: a.payload })
      .from(a).where(and(eq(a.gameId, id), eq(a.artifactType, "thinking"), eq(a.redactionStatus, "active"), eq(a.visibilityStatus, "active"),
        or(isNull(a.expiresAt), gt(a.expiresAt, new Date().toISOString())), inArray(a.actorRole, ["player", "juror"]),
        grant.lane === "owner" ? inArray(a.actorPlayerId, owned) : undefined)).orderBy(desc(a.createdAt), desc(a.id)).limit(8).offset(after)),
    match.row.cognitiveArtifactCaptureVersion === 0
      ? db.select({ id: t.id, actor: t.fromPlayerId, round: t.round, thinking: t.thinking }).from(t)
        .where(and(eq(t.gameId, id), inArray(t.scope, ["public", "mingle", "huddle", "whisper"]),
          sql`${t.thinking} is not null`, grant.lane === "owner" ? inArray(t.fromPlayerId, owned) : undefined))
        .orderBy(desc(t.id)).limit(8).offset(after)
      : Promise.resolve([]),
  ]);
  return { entries: [...rows.map(({ value, ...r }) => ({ ...r, thinking: text(value.thinking) })), ...legacy.map(r => ({ ...r, thinking: text(r.thinking) }))],
    nextAfter: rows.length === 8 || legacy.length === 8 ? after + 8 : null };
}

function withoutArt(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutArt);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !/(url|href|media|artwork)/i.test(key))
    .map(([key, item]) => [key, withoutArt(item)]));
}

function providerReasoning(body: unknown) {
  const response = record(body);
  const selected: string[] = [];
  const add = (value: unknown) => { if (typeof value === "string" && value.trim()) selected.push(value); };
  if (Array.isArray(response.output)) {
    for (const item of response.output) if (item?.type === "reasoning") {
      for (const field of [item.summary, item.content]) if (Array.isArray(field)) {
        for (const part of field) if (part?.type === "summary_text" || part?.type === "reasoning_text") add(part.text);
      }
    }
  }
  if (Array.isArray(response.content)) {
    for (const item of response.content) if (item?.type === "thinking") add(item.thinking);
  }
  if (Array.isArray(response.choices)) {
    for (const choice of response.choices) {
      const message = record(record(choice).message);
      add(message.reasoning_content);
      add(message.reasoning);
    }
  }
  return selected.join("\n");
}
