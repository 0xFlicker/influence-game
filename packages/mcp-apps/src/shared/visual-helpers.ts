import { asArray, asRecord, asString, resolveSafeImageUrl } from "./data-helpers.js";

export interface HouseVisualPlayer {
  id?: string;
  name: string;
  personaKey?: string;
  avatarUrl?: string;
  fullBodyUrl?: string;
  status?: "alive" | "eliminated" | "winner" | "finalist" | "jury";
}

export interface HouseVisualGameCard {
  gameId: string;
  slug: string;
  gameKind: "influence" | "werewolf";
  backdropUrl?: string;
  cast: HouseVisualPlayer[];
}

export interface HouseVisualMomentMeta {
  chapterLabel?: string;
  roundLabel?: string;
  phase?: string;
  roomName?: string;
  subtypeLabel?: string;
  summary?: string;
}

export interface HouseVisualsMeta {
  schemaVersion: 1;
  gameKind?: "influence" | "werewolf";
  phase?: string;
  backdropUrl?: string;
  players?: Record<string, HouseVisualPlayer>;
  games?: Record<string, HouseVisualGameCard>;
  sceneImages?: Record<string, string>;
  sceneImageVersions?: Record<string, number>;
  candidateImages?: Record<string, string>;
  versionImages?: Record<string, string>;
  moments?: Record<string, HouseVisualMomentMeta>;
}

const HOUSE_AGENT_ACCENTS = [
  "45 212 191",   // finn teal
  "96 165 250",   // atlas sky
  "251 113 133",  // vera rose
  "251 191 36",   // lyra gold
  "192 132 252",  // mira violet
  "248 113 113",  // rex crimson
  "217 119 6",    // kael amber
  "148 163 184",  // echo slate
  "74 222 128",   // sage emerald
  "244 114 182",  // jace pink
] as const;

export const HOUSE_STATIC_ASSETS = {
  influenceBackdrop: "/house-highlights/generated/alliance-formation.jpg",
  werewolfBackdrop: "/visual/werewolf/lantern-village.webp",
  soloStudioBackdrop: "/visual/solo-studio-backdrop.webp",
  agentHallBackdrop: "/agent-creation-hall.webp",
  houseHallBackdrop: "/home/influence-home-background.png",
  juryBackdrop: "/house-highlights/generated/jury-judgment.jpg",
  winnerBackdrop: "/house-highlights/generated/winner-reveal.png",
  councilBackdrop: "/house-highlights/generated/council-slate.jpg",
} as const;

export function resolveHouseAssetUrl(pathOrUrl: string | undefined, webOrigin: string): string | undefined {
  return resolveSafeImageUrl(pathOrUrl, webOrigin);
}

export function deterministicAgentRgb(name: string): string {
  let hash = 0;
  for (let i = 0; i < name.length; i += 1) {
    hash = ((hash << 5) - hash + name.charCodeAt(i)) | 0;
  }
  return HOUSE_AGENT_ACCENTS[Math.abs(hash) % HOUSE_AGENT_ACCENTS.length]!;
}

export function playerInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0] ?? ""}${parts[parts.length - 1]![0] ?? ""}`.toUpperCase();
}

export function personaAvatarPath(personaKey: string | undefined): string | undefined {
  if (!personaKey) return undefined;
  const cleaned = personaKey.trim().toLowerCase();
  if (!/^[a-z0-9_-]{1,64}$/.test(cleaned)) return undefined;
  return `/avatars/personas/${cleaned}.png`;
}

function parseVisualPlayer(raw: unknown): HouseVisualPlayer | null {
  const rec = asRecord(raw);
  const name = asString(rec?.name);
  if (!rec || !name) return null;
  const rawStatus = asString(rec.status);
  const status =
    rawStatus === "alive"
    || rawStatus === "eliminated"
    || rawStatus === "winner"
    || rawStatus === "finalist"
    || rawStatus === "jury"
      ? rawStatus
      : undefined;
  return {
    id: asString(rec.id),
    name,
    personaKey: asString(rec.personaKey),
    avatarUrl: asString(rec.avatarUrl),
    fullBodyUrl: asString(rec.fullBodyUrl),
    ...(status ? { status } : {}),
  };
}

export function parseHouseVisualsMeta(meta: unknown): HouseVisualsMeta | undefined {
  const root = asRecord(meta);
  const hv = asRecord(root?.houseVisuals ?? root);
  if (!hv || hv.schemaVersion !== 1) return undefined;

  const playersRec = asRecord(hv.players);
  const players: Record<string, HouseVisualPlayer> = {};
  if (playersRec) {
    for (const [key, val] of Object.entries(playersRec)) {
      const parsed = parseVisualPlayer(val);
      if (parsed) players[key] = parsed;
    }
  }

  const gamesRec = asRecord(hv.games);
  const games: Record<string, HouseVisualGameCard> = {};
  if (gamesRec) {
    for (const [key, val] of Object.entries(gamesRec)) {
      const g = asRecord(val);
      const slug = asString(g?.slug);
      if (!g || !slug) continue;
      games[key] = {
        gameId: asString(g.gameId) ?? "",
        slug,
        gameKind: g.gameKind === "werewolf" ? "werewolf" : "influence",
        backdropUrl: asString(g.backdropUrl),
        cast: asArray(g.cast)
          .map(parseVisualPlayer)
          .filter((p): p is HouseVisualPlayer => p !== null),
      };
    }
  }

  const sceneImagesRec = asRecord(hv.sceneImages);
  const sceneImages: Record<string, string> = {};
  if (sceneImagesRec) {
    for (const [key, val] of Object.entries(sceneImagesRec)) {
      const url = asString(val);
      if (url) sceneImages[key] = url;
    }
  }

  const sceneImageVersionsRec = asRecord(hv.sceneImageVersions);
  const sceneImageVersions: Record<string, number> = {};
  if (sceneImageVersionsRec) {
    for (const [key, val] of Object.entries(sceneImageVersionsRec)) {
      if (typeof val === "number" && Number.isInteger(val) && val >= 0) {
        sceneImageVersions[key] = val;
      }
    }
  }

  const candidateImagesRec = asRecord(hv.candidateImages);
  const candidateImages: Record<string, string> = {};
  if (candidateImagesRec) {
    for (const [key, val] of Object.entries(candidateImagesRec)) {
      const url = asString(val);
      if (url) candidateImages[key] = url;
    }
  }

  const versionImagesRec = asRecord(hv.versionImages);
  const versionImages: Record<string, string> = {};
  if (versionImagesRec) {
    for (const [key, val] of Object.entries(versionImagesRec)) {
      const url = asString(val);
      if (url) versionImages[key] = url;
    }
  }

  const momentsRec = asRecord(hv.moments);
  const moments: Record<string, HouseVisualMomentMeta> = {};
  if (momentsRec) {
    for (const [key, val] of Object.entries(momentsRec)) {
      const m = asRecord(val);
      if (!m) continue;
      const entry: HouseVisualMomentMeta = {
        ...(asString(m.chapterLabel) ? { chapterLabel: asString(m.chapterLabel) } : {}),
        ...(asString(m.roundLabel) ? { roundLabel: asString(m.roundLabel) } : {}),
        ...(asString(m.phase) ? { phase: asString(m.phase) } : {}),
        ...(asString(m.roomName) ? { roomName: asString(m.roomName) } : {}),
        ...(asString(m.subtypeLabel) ? { subtypeLabel: asString(m.subtypeLabel) } : {}),
        ...(asString(m.summary) ? { summary: asString(m.summary) } : {}),
      };
      if (Object.keys(entry).length > 0) moments[key] = entry;
    }
  }

  const rawKind = asString(hv.gameKind);
  const gameKind = rawKind === "werewolf" ? "werewolf" : rawKind === "influence" ? "influence" : undefined;

  return {
    schemaVersion: 1,
    ...(gameKind ? { gameKind } : {}),
    ...(asString(hv.phase) ? { phase: asString(hv.phase) } : {}),
    ...(asString(hv.backdropUrl) ? { backdropUrl: asString(hv.backdropUrl) } : {}),
    ...(Object.keys(players).length > 0 ? { players } : {}),
    ...(Object.keys(games).length > 0 ? { games } : {}),
    ...(Object.keys(sceneImages).length > 0 ? { sceneImages } : {}),
    ...(Object.keys(sceneImageVersions).length > 0 ? { sceneImageVersions } : {}),
    ...(Object.keys(candidateImages).length > 0 ? { candidateImages } : {}),
    ...(Object.keys(versionImages).length > 0 ? { versionImages } : {}),
    ...(Object.keys(moments).length > 0 ? { moments } : {}),
  };
}

export interface ResolvedPlayerVisual {
  name: string;
  avatarUrl?: string;
  fullBodyUrl?: string;
  personaKey?: string;
  accentRgb: string;
}

export function resolvePlayerVisual(
  visuals: HouseVisualsMeta | undefined,
  ref: {
    id?: string;
    name: string;
    avatarUrl?: unknown;
    fullBodyUrl?: unknown;
    personaKey?: unknown;
  },
  webOrigin: string,
): ResolvedPlayerVisual {
  const players = visuals?.players;
  const byId = ref.id && players ? players[ref.id] : undefined;
  const byName = players ? players[ref.name.trim().toLowerCase()] : undefined;
  const match = byId ?? byName;

  const personaKey = asString(ref.personaKey) ?? match?.personaKey;
  const avatarUrl =
    resolveSafeImageUrl(ref.avatarUrl, webOrigin)
    ?? resolveSafeImageUrl(match?.avatarUrl, webOrigin)
    ?? resolveSafeImageUrl(personaAvatarPath(personaKey), webOrigin);
  const fullBodyUrl =
    resolveSafeImageUrl(ref.fullBodyUrl, webOrigin)
    ?? resolveSafeImageUrl(match?.fullBodyUrl, webOrigin);

  return {
    name: ref.name,
    ...(avatarUrl ? { avatarUrl } : {}),
    ...(fullBodyUrl ? { fullBodyUrl } : {}),
    ...(personaKey ? { personaKey } : {}),
    accentRgb: deterministicAgentRgb(ref.name),
  };
}

export function resolveGameCardVisual(
  visuals: HouseVisualsMeta | undefined,
  slugOrId: string,
  gameKind: string,
  webOrigin: string,
): { backdropUrl: string; cast: ResolvedPlayerVisual[] } {
  const card = visuals?.games?.[slugOrId];
  const defaultPath = gameKind === "werewolf"
    ? HOUSE_STATIC_ASSETS.werewolfBackdrop
    : HOUSE_STATIC_ASSETS.influenceBackdrop;
  const backdropUrl =
    resolveSafeImageUrl(card?.backdropUrl, webOrigin)
    ?? resolveSafeImageUrl(defaultPath, webOrigin)
    ?? `${webOrigin}${defaultPath}`;
  const cast = (card?.cast ?? []).map(p =>
    resolvePlayerVisual(visuals, {
      id: p.id,
      name: p.name,
      avatarUrl: p.avatarUrl,
      fullBodyUrl: p.fullBodyUrl,
      personaKey: p.personaKey,
    }, webOrigin),
  );
  return { backdropUrl, cast };
}

export function resolveTurningPointPlateUrl(type: string, webOrigin: string): string {
  const key = type.toLowerCase();
  let path: string = HOUSE_STATIC_ASSETS.councilBackdrop;
  if (key.includes("betray") || key.includes("alliance_member_cut") || key.includes("cut")) {
    path = "/house-highlights/generated/betrayal-vote.jpg";
  } else if (key.includes("rupture") || key.includes("break") || key.includes("fracture")) {
    path = "/house-highlights/generated/alliance-rupture.jpg";
  } else if (key.includes("flip") || key.includes("swing") || key.includes("tie")) {
    path = "/house-highlights/generated/vote-flip.jpg";
  } else if (key.includes("shield") || key.includes("save") || key.includes("override")) {
    path = "/house-highlights/generated/shield-survival.jpg";
  } else if (key.includes("power") || key.includes("streak") || key.includes("empower")) {
    path = "/house-highlights/generated/power-streak.jpg";
  } else if (key.includes("revenge")) {
    path = "/house-highlights/generated/revenge-vote.jpg";
  } else if (key.includes("surviv")) {
    path = "/house-highlights/generated/unlikely-survival.jpg";
  } else if (key.includes("jury") || key.includes("final") || key.includes("winner")) {
    path = "/house-highlights/generated/jury-judgment.jpg";
  } else if (key.includes("endgame") || key.includes("collapse") || key.includes("tribunal")) {
    path = "/house-highlights/generated/endgame-collapse.jpg";
  }
  return resolveSafeImageUrl(path, webOrigin) ?? `${webOrigin}${path}`;
}

export function normalizePhaseAttr(phase: string | undefined): string | undefined {
  if (!phase) return undefined;
  const upper = phase.trim().toUpperCase();
  if (upper.includes("JURY") || upper.includes("JUDGMENT")) return "JURY_VOTE";
  if (upper.includes("COUNCIL") || upper.includes("TRIBUNAL")) return "COUNCIL";
  if (upper.includes("POWER") || upper.includes("EMPOWER")) return "POWER";
  if (upper.includes("VOTE") || upper.includes("BALLOT") || upper.includes("RESOLV")) return "VOTE";
  if (upper.includes("PLEA") || upper.includes("SPEECH")) return "PLEA";
  if (upper.includes("MINGLE") || upper.includes("HUDDLE")) return "MINGLE";
  if (upper.includes("END") || upper.includes("COMPLETE")) return "END";
  return "INTRODUCTION";
}
