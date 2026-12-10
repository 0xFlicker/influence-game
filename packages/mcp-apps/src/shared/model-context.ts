import { asArray, asNumber, asRecord, asString, formatGameKind } from "./data-helpers.js";

export interface BuiltModelContext {
  label: string;
  text: string;
  structuredContent: Record<string, unknown>;
}

export interface ContextPlayerRef {
  name: string;
  id?: string;
}

export interface ContextEventRef {
  sequence: number;
  eventType?: string;
  round?: number;
  players: ContextPlayerRef[];
}

function parsePlayerRef(value: unknown): ContextPlayerRef | null {
  if (typeof value === "string" && value.trim()) {
    return { name: value.trim() };
  }
  const rec = asRecord(value);
  if (!rec) return null;
  const id = asString(rec.id) ?? asString(rec.playerId);
  const name =
    asString(rec.name)
    ?? asString(rec.displayName)
    ?? asString(rec.playerName)
    ?? asString(asRecord(rec.player)?.name)
    ?? id;
  if (!name) return null;
  return id && id !== name ? { name, id } : { name };
}

function formatPlayerRef(player: ContextPlayerRef): string {
  return player.id ? `${player.name} (${player.id})` : player.name;
}

function formatGameLine(params: {
  title?: string;
  slug: string;
  gameId?: string;
}): string {
  const parts: string[] = [];
  if (params.title && params.title !== params.slug) {
    parts.push(params.title);
    if (params.slug) parts.push(`slug: ${params.slug}`);
  } else if (params.slug) {
    parts.push(params.slug);
  }
  if (params.gameId && params.gameId !== params.slug) {
    parts.push(`id: ${params.gameId}`);
  }
  if (parts.length === 0) return "House Match";
  if (parts.length === 1) return parts[0]!;
  return `${parts[0]} (${parts.slice(1).join(", ")})`;
}

function formatToolHint(tool: string, args: Record<string, unknown>): string {
  return `- ${tool}(${JSON.stringify(args)})`;
}

function parseEventRefs(pt: Record<string, unknown>): ContextEventRef[] {
  const evidence = asRecord(pt.evidence);
  const rawRefs = asArray(evidence?.eventRefs);
  const refs: ContextEventRef[] = [];
  for (const raw of rawRefs) {
    const rec = asRecord(raw);
    const sequence = asNumber(rec?.sequence);
    if (sequence === undefined) continue;
    const eventType = asString(rec?.eventType) ?? asString(rec?.type);
    const round = asNumber(rec?.round);
    const players = asArray(rec?.players)
      .map(parsePlayerRef)
      .filter((p): p is ContextPlayerRef => p !== null);
    refs.push({
      sequence,
      ...(eventType ? { eventType } : {}),
      ...(round !== undefined ? { round } : {}),
      players,
    });
  }
  return refs;
}

export function resolveTurningPointSequence(pt: Record<string, unknown>): number | undefined {
  const direct = asNumber(pt.sequence) ?? asNumber(pt.eventSequence);
  if (direct !== undefined) return direct;
  const refs = parseEventRefs(pt);
  return refs[0]?.sequence;
}

export function buildTurningPointContext(input: {
  webOrigin: string;
  gameId?: string;
  slug: string;
  gameTitle?: string;
  point: Record<string, unknown>;
}): BuiltModelContext {
  const { webOrigin, gameId, slug, gameTitle, point } = input;
  const type = asString(point.type) ?? "moment";
  const round = asNumber(point.round);
  const confidence = asString(point.confidence);
  const derivationMethod = asString(point.derivationMethod);
  const summary = asString(point.description) ?? asString(point.summary) ?? "";
  const players = asArray(point.players ?? point.playersInvolved)
    .map(parsePlayerRef)
    .filter((p): p is ContextPlayerRef => p !== null);
  const evidence = asRecord(point.evidence);
  const factRefs = asArray(evidence?.factRefs).filter(
    (ref): ref is string => typeof ref === "string" && ref.length > 0,
  );
  const eventRefs = parseEventRefs(point);
  const directSequence = asNumber(point.sequence) ?? asNumber(point.eventSequence);
  const sequences = [
    ...(directSequence !== undefined ? [directSequence] : []),
    ...eventRefs.map(ref => ref.sequence),
  ];
  const uniqueSequences = [...new Set(sequences)].sort((a, b) => a - b);
  const sequence = directSequence ?? eventRefs[0]?.sequence;
  const minSequence = uniqueSequences[0];
  const maxSequence = uniqueSequences[uniqueSequences.length - 1];
  const criteria = asRecord(point.criteria);
  const hasCriteria = criteria !== null && Object.keys(criteria).length > 0;
  const gameRef = slug || gameId || "";
  const replayUrl = slug
    ? `${webOrigin}/games/${encodeURIComponent(slug)}/replay${sequence !== undefined ? `/${sequence}` : ""}`
    : undefined;

  const suggestedTools: Array<{ tool: string; arguments: Record<string, unknown> }> = [];
  if (gameRef) {
    if (type === "close_final_vote") {
      suggestedTools.push({
        tool: "read_jury_breakdown",
        arguments: { gameIdOrSlug: gameRef, includeEvidence: true },
      });
    }
    if (round !== undefined) {
      suggestedTools.push({
        tool: "read_round_facts",
        arguments: { gameIdOrSlug: gameRef, round },
      });
    }
    if (minSequence !== undefined) {
      suggestedTools.push({
        tool: "filter_events",
        arguments: {
          gameIdOrSlug: gameRef,
          fromSequence: Math.max(1, minSequence - 10),
          toSequence: (maxSequence ?? minSequence) + 5,
        },
      });
    } else {
      suggestedTools.push({
        tool: "read_game_turning_points",
        arguments: { gameIdOrSlug: gameRef, includeEvidence: true },
      });
    }
    if (sequence !== undefined) {
      suggestedTools.push({
        tool: "watch_game_replay",
        arguments: { gameIdOrSlug: gameRef, sequence },
      });
    }
    if (players.length > 0) {
      suggestedTools.push({
        tool: "player_timeline",
        arguments: { gameIdOrSlug: gameRef, player: players[0]!.name },
      });
    }
  }

  const label = [
    `Turning point${round !== undefined ? ` R${round}` : ""}`,
    sequence !== undefined ? `seq ${sequence}` : null,
    type.replace(/_/g, " "),
  ].filter(Boolean).join(" · ");

  const lines: string[] = [
    "Selected Surface: House Explorer — Turning Point",
    `Game: ${formatGameLine({ title: gameTitle, slug, gameId })}`,
    [
      round !== undefined ? `Round: ${round}` : null,
      `Type: ${type}`,
      confidence ? `Confidence: ${confidence}` : null,
      derivationMethod ? `Method: ${derivationMethod}` : null,
    ].filter(Boolean).join(" | "),
  ];

  if (sequence !== undefined) {
    const rangeNote =
      minSequence !== undefined && maxSequence !== undefined && maxSequence !== minSequence
        ? ` (evidence span: sequences ${minSequence}–${maxSequence})`
        : "";
    lines.push(`Replay Position: event sequence ${sequence}${rangeNote}`);
  }
  if (eventRefs.length > 0) {
    const formattedRefs = eventRefs.map(ref => {
      const typeLabel = ref.eventType ?? "event";
      const roundLabel = ref.round !== undefined ? ` R${ref.round}` : "";
      return `#${ref.sequence} ${typeLabel}${roundLabel}`;
    });
    lines.push(`Canonical Events: ${formattedRefs.join(", ")}`);
  }
  if (players.length > 0) {
    lines.push(`Players: ${players.map(formatPlayerRef).join(", ")}`);
  }
  if (summary) {
    lines.push(`Summary: ${summary}`);
  }
  if (factRefs.length > 0) {
    lines.push(`Fact Refs: ${factRefs.join(", ")}`);
  }
  if (hasCriteria) {
    lines.push(`Criteria: ${JSON.stringify(criteria)}`);
  }
  if (replayUrl) {
    lines.push(`Replay URL: ${replayUrl}`);
  }
  if (suggestedTools.length > 0) {
    lines.push("Suggested MCP Follow-up Tools:");
    for (const entry of suggestedTools) {
      lines.push(formatToolHint(entry.tool, entry.arguments));
    }
  }

  return {
    label,
    text: lines.join("\n"),
    structuredContent: {
      kind: "turning_point",
      game: {
        ...(gameId ? { id: gameId } : {}),
        slug,
        ...(gameTitle ? { title: gameTitle } : {}),
        gameKind: "influence",
      },
      ...(round !== undefined ? { round } : {}),
      type,
      ...(confidence ? { confidence } : {}),
      ...(derivationMethod ? { derivationMethod } : {}),
      ...(summary ? { summary } : {}),
      players,
      ...(sequence !== undefined ? { sequence } : {}),
      ...(minSequence !== undefined
        ? { sequenceRange: { from: minSequence, to: maxSequence ?? minSequence } }
        : {}),
      eventRefs,
      factRefs,
      ...(hasCriteria ? { criteria } : {}),
      ...(replayUrl ? { replayUrl } : {}),
      suggestedTools,
    },
  };
}

export interface LiveEmbedState {
  audience?: string;
  sequence?: number;
  cursor?: number;
  round?: number;
  day?: number;
  phase?: string;
  activeCutId?: string;
  cutsCount?: number;
  cutsOpen?: boolean;
  canonicalUrl?: string;
}

export function parseLiveEmbedStateMessage(data: unknown): LiveEmbedState | null {
  const rec = asRecord(data);
  if (!rec || rec.type !== "thehouse:embed:state") return null;
  const audience = asString(rec.audience);
  const sequence = asNumber(rec.sequence);
  const cursor = asNumber(rec.cursor);
  const round = asNumber(rec.round);
  const day = asNumber(rec.day);
  const phase = asString(rec.phase);
  const activeCutId = asString(rec.activeCutId);
  const cutsCount = asNumber(rec.cutsCount);
  const cutsOpen = typeof rec.cutsOpen === "boolean" ? rec.cutsOpen : undefined;
  const canonicalUrl = asString(rec.canonicalUrl);
  return {
    ...(audience ? { audience } : {}),
    ...(sequence !== undefined ? { sequence } : {}),
    ...(cursor !== undefined ? { cursor } : {}),
    ...(round !== undefined ? { round } : {}),
    ...(day !== undefined ? { day } : {}),
    ...(phase ? { phase } : {}),
    ...(activeCutId ? { activeCutId } : {}),
    ...(cutsCount !== undefined ? { cutsCount } : {}),
    ...(cutsOpen !== undefined ? { cutsOpen } : {}),
    ...(canonicalUrl ? { canonicalUrl } : {}),
  };
}

export function buildPlaybackMatchContext(input: {
  game: {
    id: string;
    slug: string;
    title: string;
    gameKind: "influence" | "werewolf";
    status: string;
    visibility: string;
  };
  audience?: string;
  embedUrl: string;
  canonicalUrl: string;
  activeCut?: { id: string; title: string; angle?: string };
  cuts: Array<{ id: string; title: string; angle?: string }>;
  liveState?: LiveEmbedState | null;
}): BuiltModelContext {
  const { game, embedUrl, liveState } = input;
  const audience = liveState?.audience ?? input.audience;
  const canonicalUrl = liveState?.canonicalUrl ?? input.canonicalUrl;
  const audienceChanged =
    Boolean(liveState?.audience && input.audience && liveState.audience !== input.audience);
  const cuts = audienceChanged ? [] : input.cuts;
  const activeCut = liveState
    ? (liveState.activeCutId ? cuts.find(c => c.id === liveState.activeCutId) : undefined)
    : input.activeCut;
  const coordinates: Record<string, string | number | boolean> = {};
  if (liveState) {
    if (liveState.sequence !== undefined) coordinates.sequence = liveState.sequence;
    if (liveState.cursor !== undefined) coordinates.cursor = liveState.cursor;
    if (liveState.round !== undefined) coordinates.round = liveState.round;
    if (liveState.day !== undefined) coordinates.day = liveState.day;
    if (liveState.phase) coordinates.phase = liveState.phase;
    if (liveState.activeCutId) coordinates.cutId = liveState.activeCutId;
    if (liveState.canonicalUrl) {
      try {
        const cue = new URL(liveState.canonicalUrl).searchParams.get("cue");
        if (cue) coordinates.cue = cue;
      } catch {
        // Ignore malformed canonicalUrl.
      }
    }
  } else {
    try {
      const parsed = new URL(embedUrl);
      for (const key of ["sequence", "cursor", "step"] as const) {
        const raw = parsed.searchParams.get(key);
        if (raw !== null && /^\d+$/.test(raw)) {
          coordinates[key] = Number(raw);
        }
      }
      const cue = parsed.searchParams.get("cue");
      if (cue) coordinates.cue = cue;
      const cutParam = parsed.searchParams.get("cut");
      if (cutParam) coordinates.cutId = cutParam;
    } catch {
      // Ignore malformed embedUrl.
    }
  }

  const positionParts = [
    coordinates.round !== undefined ? `Round ${coordinates.round}` : null,
    coordinates.day !== undefined ? `Day ${coordinates.day}` : null,
    typeof coordinates.phase === "string" ? coordinates.phase : null,
    coordinates.sequence !== undefined ? `event sequence ${coordinates.sequence}` : null,
    coordinates.cursor !== undefined ? `cursor ${coordinates.cursor}` : null,
    coordinates.step !== undefined ? `step ${coordinates.step}` : null,
    coordinates.cue !== undefined ? `cue ${coordinates.cue}` : null,
  ].filter(Boolean);

  const label = activeCut
    ? `${game.title} — ${activeCut.title}`
    : positionParts.length > 0
      ? `${game.title} (${positionParts.slice(0, 2).join(" · ")})`
      : `${game.title} (${formatGameKind(game.gameKind)})`;

  const suggestedTools: Array<{ tool: string; arguments: Record<string, unknown> }> = [];
  if (game.gameKind === "influence") {
    if (typeof coordinates.round === "number") {
      suggestedTools.push({
        tool: "read_round_facts",
        arguments: { gameIdOrSlug: game.slug, round: coordinates.round },
      });
    }
    if (typeof coordinates.sequence === "number") {
      suggestedTools.push({
        tool: "filter_events",
        arguments: {
          gameIdOrSlug: game.slug,
          fromSequence: Math.max(1, coordinates.sequence - 10),
          toSequence: coordinates.sequence + 10,
        },
      });
    }
    if (game.status === "completed") {
      suggestedTools.push({
        tool: "read_game_brief",
        arguments: { gameIdOrSlug: game.slug, detailLevel: "standard" },
      });
      suggestedTools.push({
        tool: "read_game_turning_points",
        arguments: { gameIdOrSlug: game.slug, includeEvidence: true },
      });
    } else {
      suggestedTools.push({
        tool: "read_game",
        arguments: { gameIdOrSlug: game.slug, view: "current" },
      });
    }
  } else {
    suggestedTools.push({
      tool: "read_game",
      arguments: {
        gameIdOrSlug: game.slug,
        audience: audience === "omniscient" ? "omniscient" : "mystery",
        view: "replay",
      },
    });
    if (game.status === "completed") {
      suggestedTools.push({
        tool: "read_game_results",
        arguments: { gameIdOrSlug: game.slug },
      });
    }
  }
  if (cuts.length > 0) {
    suggestedTools.push({
      tool: "read_game_cuts",
      arguments: {
        gameIdOrSlug: game.slug,
        ...(audience ? { audience } : {}),
      },
    });
  }

  const lines: string[] = [
    "Selected Surface: House Replay Viewer",
    `Game: ${formatGameLine({ title: game.title, slug: game.slug, gameId: game.id })}`,
    `Game Kind: ${game.gameKind} | Status: ${game.status} | Visibility: ${game.visibility}`,
    ...(audience ? [`Audience: ${audience}`] : []),
    ...(positionParts.length > 0 ? [`Replay Position: ${positionParts.join(", ")}`] : []),
    ...(activeCut
      ? [`Selected House Cut: ${activeCut.title} (id: ${activeCut.id}${activeCut.angle ? `, angle: ${activeCut.angle}` : ""})`]
      : []),
    ...(cuts.length > 0
      ? [`Available House Cuts (${cuts.length}): ${cuts.slice(0, 6).map(c => `${c.title} (${c.id})`).join("; ")}`]
      : []),
    `Replay URL: ${canonicalUrl}`,
    "Suggested MCP Follow-up Tools:",
    ...suggestedTools.map(entry => formatToolHint(entry.tool, entry.arguments)),
  ];

  return {
    label,
    text: lines.join("\n"),
    structuredContent: {
      kind: "playback_match",
      game,
      ...(audience ? { audience } : {}),
      ...(Object.keys(coordinates).length > 0 ? { replayPosition: coordinates } : {}),
      ...(activeCut ? { activeCut } : {}),
      cuts: cuts.slice(0, 6),
      canonicalUrl,
      suggestedTools,
    },
  };
}

export function buildRoundFactsContext(input: {
  webOrigin: string;
  gameId?: string;
  slug: string;
  gameTitle?: string;
  round: number;
  gameKernel: string;
  formatName?: string;
  phase?: string;
  empowered?: string;
  eliminated?: string;
}): BuiltModelContext {
  const {
    webOrigin,
    gameId,
    slug,
    gameTitle,
    round,
    gameKernel,
    formatName,
    phase,
    empowered,
    eliminated,
  } = input;
  const gameRef = slug || gameId || "";
  const replayUrl = slug
    ? `${webOrigin}/games/${encodeURIComponent(slug)}/replay`
    : undefined;
  const suggestedTools: Array<{ tool: string; arguments: Record<string, unknown> }> = gameRef
    ? [
        { tool: "read_round_facts", arguments: { gameIdOrSlug: gameRef, round } },
        { tool: "read_game_turning_points", arguments: { gameIdOrSlug: gameRef, includeEvidence: true } },
        { tool: "watch_game_replay", arguments: { gameIdOrSlug: gameRef } },
      ]
    : [];

  const label = `${gameTitle ?? (slug || "Match")} · Round ${round}${formatName ? ` (${formatName})` : ""}`;
  const lines: string[] = [
    "Selected Surface: House Explorer — Round Stat Sheet",
    `Game: ${formatGameLine({ title: gameTitle, slug, gameId })}`,
    [
      `Round: ${round}`,
      `Kernel: ${gameKernel}`,
      formatName ? `Format: ${formatName}` : null,
      phase ? `Phase: ${phase}` : null,
    ].filter(Boolean).join(" | "),
    ...(empowered ? [`Empowered: ${empowered}`] : []),
    ...(eliminated ? [`Eliminated: ${eliminated}`] : []),
    ...(replayUrl ? [`Replay URL: ${replayUrl}`] : []),
    ...(suggestedTools.length > 0
      ? ["Suggested MCP Follow-up Tools:", ...suggestedTools.map(entry => formatToolHint(entry.tool, entry.arguments))]
      : []),
  ];

  return {
    label,
    text: lines.join("\n"),
    structuredContent: {
      kind: "round_facts",
      game: {
        ...(gameId ? { id: gameId } : {}),
        slug,
        ...(gameTitle ? { title: gameTitle } : {}),
        gameKind: "influence",
        gameKernel,
      },
      round,
      ...(formatName ? { formatName } : {}),
      ...(phase ? { phase } : {}),
      ...(empowered ? { empowered } : {}),
      ...(eliminated ? { eliminated } : {}),
      ...(replayUrl ? { replayUrl } : {}),
      suggestedTools,
    },
  };
}

export function buildJuryBreakdownContext(input: {
  webOrigin: string;
  gameId?: string;
  slug: string;
  gameTitle?: string;
  winnerName?: string;
  finalists: Array<{ name: string; votes: number; winner: boolean }>;
  jurorVotes: Array<{ juror: string; votedFor: string }>;
}): BuiltModelContext {
  const { webOrigin, gameId, slug, gameTitle, winnerName, finalists, jurorVotes } = input;
  const gameRef = slug || gameId || "";
  const replayUrl = slug
    ? `${webOrigin}/games/${encodeURIComponent(slug)}/replay`
    : undefined;
  const suggestedTools: Array<{ tool: string; arguments: Record<string, unknown> }> = gameRef
    ? [
        { tool: "read_jury_breakdown", arguments: { gameIdOrSlug: gameRef, includeEvidence: true } },
        { tool: "read_game_brief", arguments: { gameIdOrSlug: gameRef, detailLevel: "standard" } },
        { tool: "watch_game_replay", arguments: { gameIdOrSlug: gameRef } },
      ]
    : [];

  const tallyLine = finalists.map(f => `${f.name}: ${f.votes}${f.winner ? " (Winner)" : ""}`).join(" – ");
  const resolvedWinner = winnerName ?? finalists.find(f => f.winner)?.name;
  const label = `${gameTitle ?? (slug || "Match")} · Jury Vote`;
  const lines: string[] = [
    "Selected Surface: House Explorer — Jury Vote Breakdown",
    `Game: ${formatGameLine({ title: gameTitle, slug, gameId })}`,
    ...(resolvedWinner ? [`Winner: ${resolvedWinner}`] : []),
    ...(tallyLine ? [`Final Tally: ${tallyLine}`] : []),
    ...(jurorVotes.length > 0
      ? [`Juror Votes: ${jurorVotes.map(v => `${v.juror} -> ${v.votedFor}`).join(", ")}`]
      : []),
    ...(replayUrl ? [`Replay URL: ${replayUrl}`] : []),
    ...(suggestedTools.length > 0
      ? ["Suggested MCP Follow-up Tools:", ...suggestedTools.map(entry => formatToolHint(entry.tool, entry.arguments))]
      : []),
  ];

  return {
    label,
    text: lines.join("\n"),
    structuredContent: {
      kind: "jury_breakdown",
      game: {
        ...(gameId ? { id: gameId } : {}),
        slug,
        ...(gameTitle ? { title: gameTitle } : {}),
        gameKind: "influence",
      },
      ...(resolvedWinner ? { winner: resolvedWinner } : {}),
      finalists,
      jurorVotes,
      ...(replayUrl ? { replayUrl } : {}),
      suggestedTools,
    },
  };
}

export function buildGameOverviewContext(input: {
  webOrigin: string;
  gameId?: string;
  slug: string;
  gameTitle?: string;
  gameKind: string;
  status: string;
  kernel?: string;
  winnerName?: string;
  scoreLine?: string;
  playerCount?: number;
  roundCount?: number;
  executiveBullets?: string[];
}): BuiltModelContext {
  const {
    webOrigin,
    gameId,
    slug,
    gameTitle,
    gameKind,
    status,
    kernel,
    winnerName,
    scoreLine,
    playerCount,
    roundCount,
    executiveBullets = [],
  } = input;
  const gameRef = slug || gameId || "";
  const canonicalUrl = slug
    ? status === "waiting"
      ? `${webOrigin}/games/${encodeURIComponent(slug)}`
      : gameKind === "werewolf"
        ? `${webOrigin}/games/${encodeURIComponent(slug)}/replay?audience=mystery`
        : `${webOrigin}/games/${encodeURIComponent(slug)}/replay`
    : undefined;
  const suggestedTools: Array<{ tool: string; arguments: Record<string, unknown> }> = [];
  if (gameRef) {
    if (gameKind === "influence") {
      if (status === "completed") {
        suggestedTools.push({ tool: "read_game_brief", arguments: { gameIdOrSlug: gameRef, detailLevel: "standard" } });
        suggestedTools.push({ tool: "read_game_turning_points", arguments: { gameIdOrSlug: gameRef, includeEvidence: true } });
        suggestedTools.push({ tool: "read_jury_breakdown", arguments: { gameIdOrSlug: gameRef, includeEvidence: true } });
      } else {
        suggestedTools.push({ tool: "read_game", arguments: { gameIdOrSlug: gameRef, view: "current" } });
      }
    } else {
      suggestedTools.push({ tool: "read_game", arguments: { gameIdOrSlug: gameRef, audience: "mystery", view: "replay" } });
      if (status === "completed") {
        suggestedTools.push({ tool: "read_game_results", arguments: { gameIdOrSlug: gameRef } });
      }
    }
    if (status !== "waiting") {
      suggestedTools.push({ tool: "watch_game_replay", arguments: { gameIdOrSlug: gameRef } });
    }
  }

  const label = `${gameTitle ?? (slug || "House Match")} (${formatGameKind(gameKind)})`;
  const lines: string[] = [
    "Selected Surface: House Explorer — Match Overview",
    `Game: ${formatGameLine({ title: gameTitle, slug, gameId })}`,
    [
      `Game Kind: ${gameKind}`,
      `Status: ${status}`,
      kernel ? `Kernel: ${kernel}` : null,
      playerCount ? `Cast: ${playerCount}` : null,
      roundCount ? `${gameKind === "werewolf" ? "Days" : "Rounds"}: ${roundCount}` : null,
    ].filter(Boolean).join(" | "),
    ...(winnerName ? [`Winner: ${winnerName}`] : []),
    ...(scoreLine ? [`Final Vote: ${scoreLine}`] : []),
    ...executiveBullets.slice(0, 4).map(bullet => `Summary: ${bullet}`),
    ...(canonicalUrl ? [`URL: ${canonicalUrl}`] : []),
    ...(suggestedTools.length > 0
      ? ["Suggested MCP Follow-up Tools:", ...suggestedTools.map(entry => formatToolHint(entry.tool, entry.arguments))]
      : []),
  ];

  return {
    label,
    text: lines.join("\n"),
    structuredContent: {
      kind: "game_overview",
      game: {
        ...(gameId ? { id: gameId } : {}),
        slug,
        ...(gameTitle ? { title: gameTitle } : {}),
        gameKind,
        status,
        ...(kernel ? { gameKernel: kernel } : {}),
      },
      ...(winnerName ? { winner: winnerName } : {}),
      ...(scoreLine ? { finalVote: scoreLine } : {}),
      ...(playerCount ? { playerCount } : {}),
      ...(roundCount ? { roundCount } : {}),
      ...(canonicalUrl ? { canonicalUrl } : {}),
      suggestedTools,
    },
  };
}

export function buildTimelineContext(input: {
  webOrigin: string;
  gameId?: string;
  slug: string;
  gameTitle?: string;
  player: string;
  eventCount: number;
  firstSequence?: number;
  lastSequence?: number;
}): BuiltModelContext {
  const { webOrigin, gameId, slug, gameTitle, player, eventCount, firstSequence, lastSequence } = input;
  const gameRef = slug || gameId || "";
  const replayUrl = slug
    ? `${webOrigin}/games/${encodeURIComponent(slug)}/replay${firstSequence !== undefined ? `/${firstSequence}` : ""}`
    : undefined;
  const suggestedTools: Array<{ tool: string; arguments: Record<string, unknown> }> = gameRef
    ? [
        { tool: "player_timeline", arguments: { gameIdOrSlug: gameRef, player, limit: 40 } },
        { tool: "read_player_game_summary", arguments: { gameIdOrSlug: gameRef, player } },
        ...(firstSequence !== undefined
          ? [{
              tool: "filter_events",
              arguments: {
                gameIdOrSlug: gameRef,
                fromSequence: firstSequence,
                toSequence: lastSequence ?? firstSequence + 20,
              },
            }]
          : []),
      ]
    : [];

  const label = `${player} — Timeline (${gameTitle ?? (slug || "Match")})`;
  const lines: string[] = [
    "Selected Surface: House Explorer — Player Event Timeline",
    `Game: ${formatGameLine({ title: gameTitle, slug, gameId })}`,
    `Player: ${player} | Events shown: ${eventCount}`,
    ...(firstSequence !== undefined
      ? [`Sequence Span: ${firstSequence}${lastSequence !== undefined && lastSequence !== firstSequence ? `–${lastSequence}` : ""}`]
      : []),
    ...(replayUrl ? [`Replay URL: ${replayUrl}`] : []),
    ...(suggestedTools.length > 0
      ? ["Suggested MCP Follow-up Tools:", ...suggestedTools.map(entry => formatToolHint(entry.tool, entry.arguments))]
      : []),
  ];

  return {
    label,
    text: lines.join("\n"),
    structuredContent: {
      kind: "player_timeline",
      game: { ...(gameId ? { id: gameId } : {}), slug, ...(gameTitle ? { title: gameTitle } : {}) },
      player,
      eventCount,
      ...(firstSequence !== undefined
        ? { sequenceRange: { from: firstSequence, to: lastSequence ?? firstSequence } }
        : {}),
      ...(replayUrl ? { replayUrl } : {}),
      suggestedTools,
    },
  };
}

export function buildAlliancesContext(input: {
  gameId?: string;
  slug: string;
  gameTitle?: string;
  playerName?: string;
  allianceNames: string[];
  proposalCount: number;
  huddleCount: number;
}): BuiltModelContext {
  const { gameId, slug, gameTitle, playerName, allianceNames, proposalCount, huddleCount } = input;
  const gameRef = slug || gameId || "";
  const suggestedTools: Array<{ tool: string; arguments: Record<string, unknown> }> = gameRef
    ? [
        {
          tool: "read_agent_alliances",
          arguments: { gameIdOrSlug: gameRef, ...(playerName ? { player: playerName } : {}), detailLevel: "full" },
        },
        { tool: "read_game_brief", arguments: { gameIdOrSlug: gameRef, detailLevel: "standard" } },
      ]
    : [];
  const label = `${playerName ? `${playerName} · ` : ""}Alliances (${gameTitle ?? (slug || "Match")})`;
  const lines: string[] = [
    "Selected Surface: House Explorer — Alliances & Huddles",
    `Game: ${formatGameLine({ title: gameTitle, slug, gameId })}`,
    ...(playerName ? [`Player: ${playerName}`] : []),
    `Alliances (${allianceNames.length}): ${allianceNames.length > 0 ? allianceNames.join(", ") : "none"}`,
    `Proposals: ${proposalCount} | Huddles: ${huddleCount}`,
    ...(suggestedTools.length > 0
      ? ["Suggested MCP Follow-up Tools:", ...suggestedTools.map(entry => formatToolHint(entry.tool, entry.arguments))]
      : []),
  ];

  return {
    label,
    text: lines.join("\n"),
    structuredContent: {
      kind: "alliances",
      game: { ...(gameId ? { id: gameId } : {}), slug, ...(gameTitle ? { title: gameTitle } : {}) },
      ...(playerName ? { player: playerName } : {}),
      allianceNames,
      proposalCount,
      huddleCount,
      suggestedTools,
    },
  };
}

export function buildPlayerProfileContext(input: {
  webOrigin: string;
  displayName: string;
  handle?: string;
  publicId?: string;
  agentNames: string[];
  matchesCount: number;
  wins?: number;
}): BuiltModelContext {
  const { webOrigin, displayName, handle, publicId, agentNames, matchesCount, wins } = input;
  const identifier = handle ?? publicId;
  const profileUrl = identifier ? `${webOrigin}/profile/${encodeURIComponent(identifier)}` : undefined;
  const suggestedTools: Array<{ tool: string; arguments: Record<string, unknown> }> = identifier
    ? [{ tool: "read_player_profile", arguments: { identifier } }]
    : [];
  const label = `${displayName}${handle ? ` (@${handle})` : ""} — Profile`;
  const lines: string[] = [
    "Selected Surface: House Explorer — Player Profile",
    `Player: ${displayName}${handle ? ` (@${handle})` : ""}${publicId ? ` (id: ${publicId})` : ""}`,
    `Agents (${agentNames.length}): ${agentNames.slice(0, 8).join(", ") || "none"}`,
    `Matches: ${matchesCount}${wins !== undefined ? ` | Wins: ${wins}` : ""}`,
    ...(profileUrl ? [`Profile URL: ${profileUrl}`] : []),
    ...(suggestedTools.length > 0
      ? ["Suggested MCP Follow-up Tools:", ...suggestedTools.map(entry => formatToolHint(entry.tool, entry.arguments))]
      : []),
  ];

  return {
    label,
    text: lines.join("\n"),
    structuredContent: {
      kind: "player_profile",
      displayName,
      ...(handle ? { handle } : {}),
      ...(publicId ? { publicId } : {}),
      agentNames: agentNames.slice(0, 8),
      matchesCount,
      ...(wins !== undefined ? { wins } : {}),
      ...(profileUrl ? { profileUrl } : {}),
      suggestedTools,
    },
  };
}

export function buildLearningReviewContext(input: {
  reviewId?: string;
  agentId?: string;
  status: string;
  stage?: string;
  proposalField?: string;
  recommendationTitles: string[];
  summary?: string;
}): BuiltModelContext {
  const { reviewId, agentId, status, stage, proposalField, recommendationTitles, summary } = input;
  const suggestedTools: Array<{ tool: string; arguments: Record<string, unknown> }> = reviewId
    ? [{ tool: "read_learning_review", arguments: { reviewId } }]
    : [];
  const label = `Learning review${reviewId ? ` (${reviewId.slice(0, 8)})` : ""}${proposalField ? ` · ${proposalField}` : ""}`;
  const lines: string[] = [
    "Selected Surface: House Explorer — Owner Learning Review",
    [
      reviewId ? `Review ID: ${reviewId}` : null,
      agentId ? `Agent ID: ${agentId}` : null,
      `Status: ${status}`,
      stage ? `Stage: ${stage}` : null,
    ].filter(Boolean).join(" | "),
    ...(proposalField ? [`Proposed Field: ${proposalField}`] : []),
    ...(summary ? [`Summary: ${summary}`] : []),
    ...(recommendationTitles.length > 0
      ? [`Recommendations: ${recommendationTitles.slice(0, 6).join("; ")}`]
      : []),
    ...(suggestedTools.length > 0
      ? ["Suggested MCP Follow-up Tools:", ...suggestedTools.map(entry => formatToolHint(entry.tool, entry.arguments))]
      : []),
  ];

  return {
    label,
    text: lines.join("\n"),
    structuredContent: {
      kind: "learning_review",
      ...(reviewId ? { reviewId } : {}),
      ...(agentId ? { agentId } : {}),
      status,
      ...(stage ? { stage } : {}),
      ...(proposalField ? { proposalField } : {}),
      recommendationTitles: recommendationTitles.slice(0, 6),
      suggestedTools,
    },
  };
}
