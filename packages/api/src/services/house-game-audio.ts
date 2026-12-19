import { createHash } from "node:crypto";
import { inArray } from "drizzle-orm";
import type { AudioWatchCoordinate } from "@influence/engine/audio-watch";
import type { PublishedAudioClip, PublishedAudioTrack } from "@influence/engine/audio-track";
import { schema, type DrizzleDB } from "../db/index.js";
import { readAudioPublication } from "./audio-publication.js";
import {
  AUDIO_DOWNLOAD_URL_TTL_SECONDS,
  signBinaryPayloadDownloadUrl,
  type StoredPayload,
} from "./payload-storage.js";
import {
  HouseInspectionError,
  houseGameIdentity,
  readHouseGameTitles,
  resolveHouseSpectatorGame,
  type HouseGame,
} from "./house-game-access.js";
import { HOUSE_PAGE_BYTES, houseJsonBytes } from "./house-read-cursor.js";

export type HouseAudioAction = "protect" | "investigate" | "snipe" | "hunt";
export type HouseAudioAudience = "public" | "mystery" | "omniscient";

export interface HouseAudioClipSummary {
  versionId: string;
  part: "thinking" | "speech";
  speakerId: string | null;
  action?: HouseAudioAction;
  durationMs: number;
  sha256: string;
}

export interface HouseAudioClipLink {
  versionId: string;
  part: "thinking" | "speech";
  speakerId: string | null;
  action?: HouseAudioAction;
  watch: AudioWatchCoordinate;
  durationMs: number;
  byteLength: number;
  contentType: string;
  sha256: string;
  url: string;
  expiresAt: string;
}

export interface HouseAudioInput {
  gameIdOrSlug: string;
  audience?: HouseAudioAudience;
  thinking?: boolean;
  cursor?: number;
  eventSequence?: number;
  transcriptId?: string;
  entrySequence?: number;
  actorId?: string;
  action?: HouseAudioAction;
  versionIds?: string[];
}

export const MAX_AUDIO_CLIPS_PER_READ = 32;
const UUID_PATTERN = /^[a-f0-9-]{36}$/;
const TRANSCRIPT_ID_PATTERN = /^[1-9][0-9]{0,18}$/;

function sha256Text(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function toAudioClipSummary(clip: PublishedAudioClip): HouseAudioClipSummary | null {
  if (!clip.watch) return null;
  return {
    versionId: clip.versionId,
    part: clip.watch.part,
    speakerId: clip.speakerId,
    ...(clip.watch.kind === "werewolf" && clip.watch.action
      ? { action: clip.watch.action }
      : {}),
    durationMs: clip.durationMs,
    sha256: clip.sha256,
  };
}

function nonEmpty(items: HouseAudioClipSummary[]): HouseAudioClipSummary[] | undefined {
  return items.length > 0 ? items : undefined;
}

export function indexWerewolfAudioClips(publication: PublishedAudioTrack | null) {
  const byCursor = new Map<number, PublishedAudioClip[]>();
  const thinkingByCursorActor = new Map<string, PublishedAudioClip[]>();
  const clips = publication?.clips ?? [];

  for (const clip of clips) {
    const watch = clip.watch;
    if (!watch || watch.kind !== "werewolf") continue;
    let cursorList = byCursor.get(watch.cursor);
    if (!cursorList) {
      cursorList = [];
      byCursor.set(watch.cursor, cursorList);
    }
    cursorList.push(clip);

    if (watch.part === "thinking" && watch.actorId) {
      const key = `${watch.cursor}:${watch.actorId}`;
      let list = thinkingByCursorActor.get(key);
      if (!list) {
        list = [];
        thinkingByCursorActor.set(key, list);
      }
      list.push(clip);
    }
  }

  return {
    forCursor(cursor: number): HouseAudioClipSummary[] | undefined {
      const matched = byCursor.get(cursor);
      if (!matched) return undefined;
      return nonEmpty(
        matched.flatMap((clip) => {
          const summary = toAudioClipSummary(clip);
          return summary ? [summary] : [];
        }),
      );
    },
    forThinking(
      cursor: number,
      actorId: string,
      thinkingText: string,
    ): HouseAudioClipSummary[] | undefined {
      const candidates = thinkingByCursorActor.get(`${cursor}:${actorId}`);
      if (!candidates || candidates.length === 0) return undefined;
      let matched = candidates;
      if (candidates.length > 1) {
        const expectedHash = sha256Text(thinkingText);
        const exact = candidates.filter((clip) => clip.textHash === expectedHash);
        if (exact.length > 0) matched = exact;
      }
      return nonEmpty(
        matched.flatMap((clip) => {
          const summary = toAudioClipSummary(clip);
          return summary ? [summary] : [];
        }),
      );
    },
    hasAudioThrough(cursor: number): boolean {
      for (const clipCursor of byCursor.keys()) {
        if (clipCursor <= cursor) return true;
      }
      return false;
    },
  };
}

export function indexInfluenceAudioClips(publication: PublishedAudioTrack | null) {
  const byTranscriptId = new Map<string, PublishedAudioClip[]>();
  const byEntrySequenceNoTranscript = new Map<number, PublishedAudioClip[]>();
  const eventOnlyBySequence = new Map<number, PublishedAudioClip[]>();
  const thinkingByTranscriptId = new Map<string, PublishedAudioClip[]>();
  const thinkingByEventActor = new Map<string, PublishedAudioClip[]>();
  const influenceClips: PublishedAudioClip[] = [];

  for (const clip of publication?.clips ?? []) {
    const watch = clip.watch;
    if (!watch || watch.kind !== "influence") continue;
    influenceClips.push(clip);

    if (watch.transcriptId) {
      let list = byTranscriptId.get(watch.transcriptId);
      if (!list) {
        list = [];
        byTranscriptId.set(watch.transcriptId, list);
      }
      list.push(clip);
    } else if (watch.entrySequence !== undefined) {
      let list = byEntrySequenceNoTranscript.get(watch.entrySequence);
      if (!list) {
        list = [];
        byEntrySequenceNoTranscript.set(watch.entrySequence, list);
      }
      list.push(clip);
    } else if (watch.eventSequence > 0) {
      let list = eventOnlyBySequence.get(watch.eventSequence);
      if (!list) {
        list = [];
        eventOnlyBySequence.set(watch.eventSequence, list);
      }
      list.push(clip);
    }

    if (watch.part === "thinking") {
      if (watch.transcriptId) {
        let list = thinkingByTranscriptId.get(watch.transcriptId);
        if (!list) {
          list = [];
          thinkingByTranscriptId.set(watch.transcriptId, list);
        }
        list.push(clip);
      }
      const actor = watch.actorId ?? clip.speakerId;
      if (actor && watch.eventSequence > 0) {
        const key = `${watch.eventSequence}:${actor}`;
        let list = thinkingByEventActor.get(key);
        if (!list) {
          list = [];
          thinkingByEventActor.set(key, list);
        }
        list.push(clip);
      }
    }
  }

  return {
    forDialogue(
      rowId: number,
      entrySequence: number | null,
    ): HouseAudioClipSummary[] | undefined {
      const tid = String(rowId);
      const fromTranscript = byTranscriptId.get(tid);
      const fromEntry =
        entrySequence !== null
          ? byEntrySequenceNoTranscript.get(entrySequence)
          : undefined;
      if (!fromTranscript && !fromEntry) return undefined;
      const seen = new Set<string>();
      const summaries: HouseAudioClipSummary[] = [];
      for (const clip of [...(fromTranscript ?? []), ...(fromEntry ?? [])]) {
        if (seen.has(clip.versionId)) continue;
        seen.add(clip.versionId);
        const summary = toAudioClipSummary(clip);
        if (summary) summaries.push(summary);
      }
      return nonEmpty(summaries);
    },
    forFact(eventSequence: number): HouseAudioClipSummary[] | undefined {
      const matched = eventOnlyBySequence.get(eventSequence);
      if (!matched) return undefined;
      return nonEmpty(
        matched.flatMap((clip) => {
          const summary = toAudioClipSummary(clip);
          return summary ? [summary] : [];
        }),
      );
    },
    forThinkingCard(card: {
      id: string;
      source: "cognitive_artifact" | "transcript";
      actorPlayerId: string;
      text: string;
      eventSequence?: number;
    }): HouseAudioClipSummary[] | undefined {
      let candidates: PublishedAudioClip[] | undefined;
      if (card.source === "transcript" && card.id.startsWith("transcript:")) {
        const tid = card.id.slice("transcript:".length);
        candidates = thinkingByTranscriptId
          .get(tid)
          ?.filter(
            (clip) =>
              clip.watch?.actorId === card.actorPlayerId ||
              clip.speakerId === card.actorPlayerId,
          );
      } else if (card.eventSequence !== undefined && card.eventSequence > 0) {
        candidates = thinkingByEventActor.get(
          `${card.eventSequence}:${card.actorPlayerId}`,
        );
      }
      if (!candidates || candidates.length === 0) return undefined;
      let matched = candidates;
      if (matched.length > 1) {
        const expectedHash = sha256Text(card.text);
        const exact = matched.filter((clip) => clip.textHash === expectedHash);
        if (exact.length > 0) matched = exact;
      }
      if (matched.length > 1 && card.source === "cognitive_artifact") {
        const eventOnly = matched.filter(
          (clip) =>
            clip.watch?.kind === "influence" && !clip.watch.transcriptId,
        );
        if (eventOnly.length > 0) matched = eventOnly;
      }
      return nonEmpty(
        matched.flatMap((clip) => {
          const summary = toAudioClipSummary(clip);
          return summary ? [summary] : [];
        }),
      );
    },
    hasAudioInPrefix(
      maxEventSequence: number,
      visibleRowIds: ReadonlySet<string>,
      visibleEntrySequences: ReadonlySet<number>,
    ): boolean {
      for (const clip of influenceClips) {
        const watch = clip.watch;
        if (!watch || watch.kind !== "influence") continue;
        if (watch.transcriptId) {
          if (visibleRowIds.has(watch.transcriptId)) return true;
        } else if (watch.entrySequence !== undefined) {
          if (visibleEntrySequences.has(watch.entrySequence)) return true;
        } else if (watch.eventSequence > 0 && watch.eventSequence <= maxEventSequence) {
          return true;
        }
      }
      return false;
    },
  };
}

function audienceForGame(
  game: HouseGame,
  value?: HouseAudioAudience,
): HouseAudioAudience {
  const audience =
    value ?? (game.gameKind === "werewolf" ? "mystery" : "public");
  if (
    game.gameKind === "werewolf" ? audience === "public" : audience !== "public"
  ) {
    throw new HouseInspectionError(
      "invalid_input",
      "Audience does not belong to this game",
    );
  }
  return audience;
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function validateAudioInput(input: HouseAudioInput): {
  hasVersionIds: boolean;
} {
  const hasVersionIds = input.versionIds !== undefined;
  const hasMomentCoord =
    input.cursor !== undefined ||
    input.eventSequence !== undefined ||
    input.transcriptId !== undefined ||
    input.entrySequence !== undefined;
  const hasMomentFilter =
    hasMomentCoord || input.actorId !== undefined || input.action !== undefined;

  if (!hasVersionIds && !hasMomentCoord) {
    throw new HouseInspectionError(
      "invalid_input",
      "Specify a moment coordinate (cursor, transcriptId, entrySequence, or eventSequence) or versionIds",
    );
  }
  if (hasVersionIds && hasMomentFilter) {
    throw new HouseInspectionError(
      "invalid_input",
      "Specify either versionIds or a moment coordinate, not both",
    );
  }
  if (hasVersionIds) {
    const ids = input.versionIds!;
    if (
      !Array.isArray(ids) ||
      ids.length === 0 ||
      ids.length > MAX_AUDIO_CLIPS_PER_READ ||
      new Set(ids).size !== ids.length ||
      ids.some((id) => typeof id !== "string" || !UUID_PATTERN.test(id))
    ) {
      throw new HouseInspectionError(
        "invalid_input",
        `versionIds must contain 1 to ${MAX_AUDIO_CLIPS_PER_READ} unique audio version UUIDs`,
      );
    }
  }
  if (input.cursor !== undefined && !isPositiveSafeInt(input.cursor)) {
    throw new HouseInspectionError("invalid_input", "cursor must be a positive integer");
  }
  if (input.eventSequence !== undefined && !isPositiveSafeInt(input.eventSequence)) {
    throw new HouseInspectionError("invalid_input", "eventSequence must be a positive integer");
  }
  if (input.entrySequence !== undefined && !isPositiveSafeInt(input.entrySequence)) {
    throw new HouseInspectionError("invalid_input", "entrySequence must be a positive integer");
  }
  if (
    input.transcriptId !== undefined &&
    (typeof input.transcriptId !== "string" || !TRANSCRIPT_ID_PATTERN.test(input.transcriptId))
  ) {
    throw new HouseInspectionError("invalid_input", "transcriptId must be a positive numeric string");
  }
  return { hasVersionIds };
}

type AudioVersionMeta = {
  id: string;
  audio: StoredPayload<Buffer>;
  contentType: string;
};

/**
 * Spectator-authorized spoken audio download lookup for a moment (thinking + speech)
 * or exact clip version IDs. Signs short-lived direct download URLs outside the DB
 * transaction and never starts audio generation.
 */
export async function readHouseGameAudio(
  db: DrizzleDB,
  input: HouseAudioInput,
) {
  const { hasVersionIds } = validateAudioInput(input);

  const loaded = await db.transaction(
    async (tx) => {
      const game = await resolveHouseSpectatorGame(tx, input.gameIdOrSlug);
      const audience = audienceForGame(game, input.audience);
      const includeThinking = input.thinking ?? audience !== "mystery";
      if (audience === "mystery" && includeThinking) {
        throw new HouseInspectionError(
          "invalid_input",
          "Mystery audience cannot include thinking audio",
        );
      }

      if (!hasVersionIds) {
        if (game.gameKind === "werewolf") {
          if (
            input.transcriptId !== undefined ||
            input.entrySequence !== undefined ||
            input.eventSequence !== undefined
          ) {
            throw new HouseInspectionError(
              "invalid_input",
              "Werewolf audio lookup uses cursor or versionIds",
            );
          }
          if (audience === "mystery" && input.action !== undefined) {
            throw new HouseInspectionError(
              "invalid_input",
              "Night action audio is only available in Omniscient mode",
            );
          }
        } else {
          if (input.cursor !== undefined || input.action !== undefined) {
            throw new HouseInspectionError(
              "invalid_input",
              "Influence audio lookup uses transcriptId, entrySequence, eventSequence, or versionIds",
            );
          }
        }
      }

      const [titles, publication] = await Promise.all([
        readHouseGameTitles(tx, [game.id]),
        readAudioPublication(tx, game.id, audience, includeThinking),
      ]);
      const title = titles.get(game.id);

      if (!publication || publication.clips.length === 0) {
        return {
          kind: "empty" as const,
          availability: "not_generated" as const,
          game,
          title,
          audience,
          includeThinking,
          trackId: publication?.id ?? null,
        };
      }

      let matched: PublishedAudioClip[];
      if (hasVersionIds) {
        const wanted = new Set(input.versionIds);
        matched = publication.clips.filter(
          (clip) => clip.watch !== undefined && wanted.has(clip.versionId),
        );
      } else if (game.gameKind === "werewolf") {
        matched = publication.clips.filter((clip) => {
          const watch = clip.watch;
          if (!watch || watch.kind !== "werewolf") return false;
          if (watch.cursor !== input.cursor) return false;
          if (input.actorId !== undefined && watch.actorId !== input.actorId) return false;
          if (input.action !== undefined && watch.action !== input.action) return false;
          return true;
        });
      } else {
        matched = publication.clips.filter((clip) => {
          const watch = clip.watch;
          if (!watch || watch.kind !== "influence") return false;
          if (
            input.actorId !== undefined &&
            watch.actorId !== input.actorId &&
            clip.speakerId !== input.actorId
          ) {
            return false;
          }
          if (input.transcriptId !== undefined) {
            if (watch.transcriptId !== input.transcriptId) return false;
            if (input.entrySequence !== undefined && watch.entrySequence !== input.entrySequence) {
              return false;
            }
            if (input.eventSequence !== undefined && watch.eventSequence !== input.eventSequence) {
              return false;
            }
            return true;
          }
          if (input.entrySequence !== undefined) {
            if (watch.entrySequence !== input.entrySequence) return false;
            if (input.eventSequence !== undefined && watch.eventSequence !== input.eventSequence) {
              return false;
            }
            return true;
          }
          return watch.eventSequence === input.eventSequence;
        });
      }

      if (matched.length > MAX_AUDIO_CLIPS_PER_READ) {
        throw new HouseInspectionError(
          "entry_too_large",
          "Too many audio clips match this coordinate; narrow by actorId, action, transcriptId, or versionIds",
        );
      }

      if (matched.length === 0) {
        return {
          kind: "empty" as const,
          availability: "no_matching_clips" as const,
          game,
          title,
          audience,
          includeThinking,
          trackId: publication.id,
        };
      }

      const uniqueVersionIds = [...new Set(matched.map((clip) => clip.versionId))];
      const versionRows = await tx
        .select({
          id: schema.gameAudioVersions.id,
          audio: schema.gameAudioVersions.audio,
          contentType: schema.gameAudioVersions.contentType,
        })
        .from(schema.gameAudioVersions)
        .where(inArray(schema.gameAudioVersions.id, uniqueVersionIds));
      const versionsById = new Map<string, AudioVersionMeta>(
        versionRows.map((row) => [row.id, row]),
      );

      return {
        kind: "matched" as const,
        game,
        title,
        audience,
        includeThinking,
        trackId: publication.id,
        matched,
        versionsById,
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );

  const base = {
    schemaVersion: 1 as const,
    game: houseGameIdentity(loaded.game, loaded.title),
    audience: loaded.audience,
    gameKind: loaded.game.gameKind,
    thinking: loaded.includeThinking,
    trackId: loaded.trackId,
    contentTrust: "untrusted_game_authored" as const,
  };

  if (loaded.kind === "empty") {
    return {
      ...base,
      availability: loaded.availability,
      clips: [] as HouseAudioClipLink[],
    };
  }

  let clips: HouseAudioClipLink[];
  try {
    clips = await Promise.all(
      loaded.matched.map(async (clip) => {
        const version = loaded.versionsById.get(clip.versionId);
        if (!version || !clip.watch) {
          throw new Error("Spoken audio version is missing");
        }
        const contentType = version.contentType || "audio/mpeg";
        const { url, expiresAt } = await signBinaryPayloadDownloadUrl(version.audio, {
          contentType,
          expiresIn: AUDIO_DOWNLOAD_URL_TTL_SECONDS,
        });
        return {
          versionId: clip.versionId,
          part: clip.watch.part,
          speakerId: clip.speakerId,
          ...(clip.watch.kind === "werewolf" && clip.watch.action
            ? { action: clip.watch.action }
            : {}),
          watch: clip.watch,
          durationMs: clip.durationMs,
          byteLength: version.audio.byteLength,
          contentType,
          sha256: clip.sha256,
          url,
          expiresAt,
        };
      }),
    );
  } catch {
    throw new HouseInspectionError(
      "unavailable",
      "Spoken audio download links are temporarily unavailable",
    );
  }

  const response = {
    ...base,
    availability: "available" as const,
    clips,
  };

  if (houseJsonBytes(response) > HOUSE_PAGE_BYTES) {
    throw new HouseInspectionError(
      "entry_too_large",
      "Audio links exceed the response budget; request fewer clips",
    );
  }

  return response;
}
