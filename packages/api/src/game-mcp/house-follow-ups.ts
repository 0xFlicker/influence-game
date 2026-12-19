import type {
  HouseInspectionInput,
  HouseThinkingInput,
} from "../services/house-game-inspection.js";
import type { HouseAudioInput } from "../services/house-game-audio.js";
import type {
  HouseGameRead,
  HouseRetrospectiveRead,
  HouseCatalogRead,
  HouseResultsRead,
  HouseThinkingRead,
} from "./house-contract-types.js";

export type HouseFollowUp =
  | { tool: "read_game_retrospective"; arguments: { gameIdOrSlug: string; gameKind?: "influence" | "werewolf"; cursor?: string; limit?: number } }
  | { tool: "read_game"; arguments: HouseInspectionInput }
  | { tool: "read_game_thinking"; arguments: HouseThinkingInput }
  | { tool: "read_game_audio"; arguments: HouseAudioInput }
  | { tool: "read_game_cuts"; arguments: { gameIdOrSlug: string; audience?: "public" | "mystery" | "omniscient" } }
  | { tool: "read_game_results"; arguments: { gameIdOrSlug: string } }
  | { tool: "get_rules"; arguments: { gameKind: "influence" | "werewolf" } };

/** Invoked only after the corresponding closed output schema has validated the value. */
export function houseFollowUps(name: string, value: unknown): HouseFollowUp[] {
  if (name === "list_games") {
    const result = value as HouseCatalogRead;
    // Producer inventory can contain Hidden games; it is not a spectator grant.
    return "games" in result && result.collection !== "producer"
      ? result.games.map((game) => ({
          tool: "read_game",
          arguments: { gameIdOrSlug: game.id, view: "replay" },
        }))
      : [];
  }
  if (name === "read_game") {
    const page = value as HouseGameRead;
    if (!("game" in page)) return [];
    const gameIdOrSlug = page.game.id;
    const followUps: HouseFollowUp[] = [
      { tool: "get_rules", arguments: { gameKind: page.gameKind } },
      {
        tool: "read_game",
        arguments: { gameIdOrSlug, audience: page.audience, view: "replay" },
      },
    ];
    const cursor = page.nextCursor ?? page.pollCursor;
    if (cursor)
      followUps.push({
        tool: "read_game",
        arguments: { gameIdOrSlug, audience: page.audience, cursor },
      });
    if (page.capabilities.manualReread)
      followUps.push({
        tool: "read_game",
        arguments: { gameIdOrSlug, audience: page.audience, view: "current" },
      });
    if (page.capabilities.results)
      followUps.push({ tool: "read_game_retrospective", arguments: { gameIdOrSlug } }, { tool: "read_game_cuts", arguments: { gameIdOrSlug, audience: page.audience } }, {
        tool: "read_game_results",
        arguments: { gameIdOrSlug },
      });
    if (page.gameKind === "werewolf" && page.audience === "omniscient") {
      followUps.push({
        tool: "read_game_thinking",
        arguments: {
          gameIdOrSlug,
          audience: "omniscient",
          position: [page.position.cursor],
        },
      });
    } else if (page.gameKind === "influence") {
      for (const player of page.snapshot?.players ?? [])
        followUps.push({
          tool: "read_game_thinking",
          arguments: {
            gameIdOrSlug,
            audience: "public",
            actorId: player.id,
            position: [
              page.position.eventSequence,
              page.position.transcriptSequence ?? 0,
            ],
          },
        });
    }
    if (page.capabilities.audio) {
      if (page.gameKind === "werewolf") {
        const audioEntry = [...page.entries]
          .reverse()
          .find((entry) => entry.audio && entry.audio.length > 0);
        if (audioEntry) {
          followUps.push({
            tool: "read_game_audio",
            arguments: {
              gameIdOrSlug,
              audience: page.audience,
              cursor: audioEntry.cursor,
            },
          });
        }
      } else {
        const audioDialogue = [...page.dialogue]
          .reverse()
          .find((entry) => entry.audio && entry.audio.length > 0);
        if (audioDialogue) {
          followUps.push({
            tool: "read_game_audio",
            arguments: {
              gameIdOrSlug,
              audience: "public",
              transcriptId: String(audioDialogue.rowId),
            },
          });
        } else {
          const audioFact = [...page.facts]
            .reverse()
            .find((fact) => fact.audio && fact.audio.length > 0);
          if (audioFact) {
            followUps.push({
              tool: "read_game_audio",
              arguments: {
                gameIdOrSlug,
                audience: "public",
                eventSequence: audioFact.sequence,
              },
            });
          }
        }
      }
    }
    return followUps;
  }
  if (name === "read_game_results") {
    const result = value as HouseResultsRead;
    return "result" in result
      ? [
          { tool: "read_game_retrospective", arguments: { gameIdOrSlug: result.result.game.id } },
          {
            tool: "read_game",
            arguments: { gameIdOrSlug: result.result.game.id, view: "replay" },
          },
        ]
      : [];
  }
  if (name === "read_game_retrospective") {
    const page = value as HouseRetrospectiveRead;
    if (!("game" in page)) return [];
    const cursor = page.nextCursor ?? page.pollCursor;
    return cursor ? [{ tool: "read_game_retrospective", arguments: { gameIdOrSlug: page.game.id, gameKind: page.gameKind, cursor } }] : [];
  }
  // Thinking continuation also needs the caller's actor filter, so the server
  // supplies its validated input rather than reconstructing it from the prose.
  return [];
}
export function thinkingFollowUp(
  value: HouseThinkingRead,
  input: HouseThinkingInput,
): HouseFollowUp[] {
  const followUps: HouseFollowUp[] = [];
  if ("nextCursor" in value && value.nextCursor) {
    followUps.push({
      tool: "read_game_thinking",
      arguments: { ...input, cursor: value.nextCursor },
    });
  }
  if ("game" in value) {
    if (value.gameKind === "werewolf") {
      const audioEntry = [...value.entries]
        .reverse()
        .find((entry) => entry.audio && entry.audio.length > 0);
      if (audioEntry) {
        followUps.push({
          tool: "read_game_audio",
          arguments: {
            gameIdOrSlug: value.game.id,
            audience: "omniscient",
            cursor: audioEntry.cursor,
            actorId: audioEntry.actorId,
          },
        });
      }
    } else if (value.gameKind === "influence") {
      const audioCard = [...value.entries]
        .reverse()
        .find((card) => card.audio && card.audio.length > 0);
      if (audioCard) {
        if (
          audioCard.source === "transcript" &&
          /^transcript:[1-9][0-9]{0,18}$/.test(audioCard.id)
        ) {
          followUps.push({
            tool: "read_game_audio",
            arguments: {
              gameIdOrSlug: value.game.id,
              audience: "public",
              transcriptId: audioCard.id.slice("transcript:".length),
            },
          });
        } else if (
          typeof audioCard.eventSequence === "number" &&
          Number.isSafeInteger(audioCard.eventSequence) &&
          audioCard.eventSequence >= 1
        ) {
          followUps.push({
            tool: "read_game_audio",
            arguments: {
              gameIdOrSlug: value.game.id,
              audience: "public",
              eventSequence: audioCard.eventSequence,
              actorId: audioCard.actorPlayerId,
            },
          });
        } else if (audioCard.audio && audioCard.audio.length > 0) {
          followUps.push({
            tool: "read_game_audio",
            arguments: {
              gameIdOrSlug: value.game.id,
              audience: "public",
              versionIds: audioCard.audio.map((clip) => clip.versionId),
            },
          });
        }
      }
    }
  }
  return followUps;
}
