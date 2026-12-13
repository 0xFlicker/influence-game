import type {
  PhaseKey,
  TranscriptEntry,
  GamePlayer,
  GameDetail,
  GameWatchReplayFrame,
  PublicPostgameMediaResponse,
  ViewerDecisionEvent,
} from "@/lib/api";
import type { LaunchFormatId } from "@influence/engine/format-presentation-metadata";

export type RoomType = "lobby" | "private_rooms" | "tribunal" | "diary" | "endgame";

export interface ReplayScene {
  id: string;
  round: number;
  phase: PhaseKey;
  roomType: RoomType;
  messages: TranscriptEntry[];

}

export interface WhisperRoomStage {
  roomId: number;
  beat?: number;
  localRoomNumber?: number;
  playerIds: string[];
  playerNames: string[];
  messages: TranscriptEntry[];
}

export interface WhisperStageData {
  allocationText: string | null;
  rooms: WhisperRoomStage[];
  commons: GamePlayer[];
  hasRoomMetadata?: boolean;
}

export type GroupedMessage =
  | { kind: "msg"; entry: TranscriptEntry }
  | { kind: "diary_pair"; question: TranscriptEntry; answer: TranscriptEntry | null; id: number }
  | { kind: "diary_orphan_answer"; answer: TranscriptEntry };

export interface DiaryRoomData {
  playerName: string;
  player: GamePlayer | undefined;
  entries: Array<{ question: TranscriptEntry; answer: TranscriptEntry | null }>;
}

export type ConnStatus = "connecting" | "live" | "disconnected" | "reconnecting" | "unavailable";
export type WatchConnStatus = ConnStatus | "replay";

export interface GameViewerProps {
  /** Use the host page as the shell; keep the existing player and transport. */
  contained?: boolean;
  gameId: string;
  completedMode?: "replay" | "results" | null;
  /**
   * If provided, renders in replay mode using the supplied data rather than
   * fetching client-side. Used for finished games loaded server-side.
   */
  initialGame?: GameDetail;
  initialMessages?: TranscriptEntry[];
  initialReplayFrames?: GameWatchReplayFrame[];
  initialPostgameMedia?: PublicPostgameMediaResponse;
  /** Canonical event sequence to open a completed replay at (path deep-link). */
  startSequence?: number;
}

export type SpectacleMessagePhase = "typing" | "revealing" | "done";

export interface FormatPresentationRosterPlayer {
  id: string;
  name: string;
  persona?: string;
  personaKey?: string;
  avatarUrl?: string;
  fullBodyReferenceUrl?: string | null;
  headRectangle?: import("@influence/engine/character-portrait").HeadRectangle;
  currentAgent?: GamePlayer["currentAgent"];
  modelPreference?: GamePlayer["modelPreference"];
}

export type FormatPresentationBallot =
  | {
      voterId: string;
      targetId: string;
      polarity: "save" | "eliminate" | null;
      forfeited?: never;
    }
  | {
      voterId: string;
      targetId: null;
      polarity: null;
      forfeited: true;
    };

export interface FormatEmpowerVoteReceipt {
  voterId: string;
  targetId: string;
  revoteTargetId: string | null;
}

export interface SafetyBouncePresentationSnapshot {
  starterId: string;
  currentActorId: string;
  pointers: Array<{ actorId: string; targetId: string; classification: "safe" | "vulnerable" }>;
  safePlayerIds: string[];
  vulnerablePlayerIds: string[];
  benchPlayerIds: string[];
}

export interface TwoNamesPresentationSnapshot {
  empoweredId: string | null;
  initialNomineeIds: [string, string] | null;
  overrideHolderId: string | null;
  overrideAction: "declined" | "used" | null;
  removedNomineeId: string | null;
  replacementNomineeId: string | null;
  finalistPlayerIds: [string, string] | null;
  completedMingleWindows: Array<"initial_names" | "final_names">;
  pleaCount: number;
}

export type FormatResolutionPresentation =
  Extract<ViewerDecisionEvent, { type: "format.resolved" }>["payload"];

export interface FormatPresentationSnapshot {
  round: number;
  phase: PhaseKey;
  canonicalSequence: number;
  empoweredId: string | null;
  empoweredTally: Record<string, number> | null;
  offeredFormatIds: [LaunchFormatId, LaunchFormatId] | null;
  activeFormatId: LaunchFormatId | null;
  safetyBounce: SafetyBouncePresentationSnapshot | null;
  twoNames?: TwoNamesPresentationSnapshot | null;
  resolution: FormatResolutionPresentation | null;
  revealedBallots: FormatPresentationBallot[];
  eliminatedId: string | null;
}

interface SpeechCue {
  /** Frozen presentation revision: absent on previously prepared exports. */
  resultsPresentation?: true;
  compactEmpower?: boolean;
  minimumDurationMs?: number;
  /** Spread a minimum across the sampled reading interval rather than its tail. */
  readingHold?: true;
  minimumThinkingMs?: number;
  /** Accepted delivery attached to a canonical ballot; never determines its target. */
  spokenMessage?: string;
  /** Exact accepted transcript row moved into its canonical decision shot. */
  decisionSpeechEntry?: TranscriptEntry;
  requiredDecisionSpeech?: {actorId: string; action: string};
  /** A separate, fully collected tally stop after a canonical roll call. */
  voteSummary?: boolean;
  /** The director stages bubbles independently from the surrounding image. */
  speechPresentation?: "solo" | "scene";
}

interface FormatPresentationCueBase extends SpeechCue {
  visualBallot?: { voterId: string; targetId: string; purpose: "empower"; revote?: boolean };
  source: "format";
  key: string;
  canonicalSequence: number;
  round: number;
  phase: PhaseKey;
  baseDurationMs: number;
  before: FormatPresentationSnapshot;
  after: FormatPresentationSnapshot;
}

export type FormatPresentationCue =
  | (FormatPresentationCueBase & {
      kind: "empowered_tally";
      empoweredId: string;
      counts: Record<string, number>;
      receipts: FormatEmpowerVoteReceipt[];
      resolutionMethod?: "revote" | "wheel" | "manual";
      countedVotes?: readonly { voterId: string; targetId: string }[];
    })
  | (FormatPresentationCueBase & {
      kind: "empowered_tie";
      counts: Record<string, number>;
      tiedPlayerIds: string[];
      receipts: FormatEmpowerVoteReceipt[];
    })
  | (FormatPresentationCueBase & {
      kind: "format_menu";
      empoweredId: string;
      offeredFormatIds: [LaunchFormatId, LaunchFormatId];
    })
  | (FormatPresentationCueBase & {
      kind: "format_selected";
      stage: "choice_legible" | "rules_reveal";
      repeatPick?: true;
      empoweredId: string;
      formatId: LaunchFormatId;
    })
  | (FormatPresentationCueBase & {
      kind: "safety_bounce_started";
      starterId: string;
    })
  | (FormatPresentationCueBase & {
      kind: "two_names_empowered_intro";
      empoweredId: string;
    })
  | (FormatPresentationCueBase & {
      kind: "two_names_initial_names";
      empoweredId: string;
      nomineeIds: [string, string];
    })
  | (FormatPresentationCueBase & {
      kind: "two_names_override_draw";
      overrideHolderId: string;
    })
  | (FormatPresentationCueBase & {
      kind: "two_names_mingle_complete";
      window: "initial_names" | "final_names";
      finalistPlayerIds: [string, string];
    })
  | (FormatPresentationCueBase & {
      kind: "two_names_override_declined";
      overrideHolderId: string;
      finalistPlayerIds: [string, string];
    })
  | (FormatPresentationCueBase & {
      kind: "two_names_override_removed";
      overrideHolderId: string;
      removedNomineeId: string;
    })
  | (FormatPresentationCueBase & {
      kind: "two_names_replacement";
      empoweredId: string;
      replacementNomineeId: string;
      finalistPlayerIds: [string, string];
    })
  | (FormatPresentationCueBase & {
      kind: "two_names_plea";
      speakerId: string;
      ordinal: 0 | 1;
      status: "accepted" | "absent";
      text: string | null;
    })
  | (FormatPresentationCueBase & {
      kind: "safety_bounce_pointer";
      actorId: string;
      targetId: string;
      classification: "safe" | "vulnerable";
      pointerCandidateIds: string[];
      pacing: "early" | "middle" | "closing";
    })
  | (FormatPresentationCueBase & {
      kind: "format_aggregate";
      resolution: FormatResolutionPresentation;
      ballotPresentationStatus: "revealed" | "not_applicable";
    })
  | (FormatPresentationCueBase & {
      kind: "format_roll_call";
      ballot: FormatPresentationBallot;
      rollCallIndex: number;
      rollCallCount: number;
      pacing: "brisk" | "decisive" | "final";
    })
  | (FormatPresentationCueBase & {
      kind: "format_tiebreak";
      tiebreakerId: string;
      tiedPlayerIds: string[];
    })
  | (FormatPresentationCueBase & {
      kind: "format_deciding_vote";
      tiebreakerId: string;
      targetId: string;
    })
  | (FormatPresentationCueBase & {
      kind: "format_elimination";
      eliminatedId: string;
      resolutionKind: "clear" | "auto";
    });

export interface ClassicPresentationCue extends SpeechCue {
  houseResultCue?: FormatPresentationCue | EndgamePresentationCue;
  joinsPreviousResult?: true;
  /** Historical dialogue is navigable but must not resume live playback. */
  liveCatchUp?: boolean;
  source: "classic";
  houseSummary?: boolean;
  key: string;
  canonicalSequence: number | null;
  round: number;
  phase: PhaseKey;
  kind: "classic_transcript";
  stage: SpectacleMessagePhase;
  baseDurationMs: number;
  sceneIndex: number;
  messageIndex: number;
}

export interface HousePresentationCue extends SpeechCue {
  source: "house";
  kind: "house_bridge";
  followingCueKey: string;
  key: string;
  canonicalSequence: number | null;
  round: number;
  phase: PhaseKey;
  title: string;
  liveCatchUp?: boolean;
  baseDurationMs: number;
}

export interface EndgamePresentationCue extends SpeechCue {
  resultEventSequence?: number;
  resultVotes?: Record<string,string>;
  resultJuryVotes?: Record<string,string>;
  source: "endgame";
  key: string;
  canonicalSequence: number;
  round: number;
  phase: PhaseKey;
  baseDurationMs: number;
  liveCatchUp?: boolean;
  kind: "endgame_ballot" | "endgame_elimination" | "endgame_winner";
  playerId: string;
  standings?: Array<{ playerId: string; placement: number | null }>;
  juryVoterIds?: string[];
  ballot?: { voterId: string; targetId: string; purpose: "eliminate" | "winner"; juryTiebreaker: boolean };
}

/** Editorial opening shots have no canonical game coordinate or game-state payload. */
export interface InfluenceOpeningCue extends SpeechCue {
  source: "opening";
  kind: "influence_opening";
  key: string;
  canonicalSequence: null;
  round: 0;
  phase: "INTRODUCTION";
  baseDurationMs: number;
  opening: {
    backgroundUrl: string; entranceVideoUrl: string; posterUrl: string; logoUrl: string; musicUrl: string;
    shot: "house" | "title" | "cast" | "enter";
    startMs: number;
    totalMs: number;
    player?: {id: string; name: string; avatarUrl?: string};
    castIndex?: number;
    castCount: number;
  };
}

export type PresentationCue = ClassicPresentationCue | FormatPresentationCue | HousePresentationCue | EndgamePresentationCue | InfluenceOpeningCue;
