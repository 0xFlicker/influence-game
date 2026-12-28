import { gamePathSegment } from "../game-links";
import { apiFetch } from "./transport";

export interface EpisodeCast {
  id: string;
  name: string;
  avatarUrl: string | null;
  personaKey: string | null;
}
export interface EpisodeFrame {
  id: string;
  kind: "scene" | "cast" | "house";
  label: string;
  imageUrl?: string;
  players?: EpisodeCast[];
  text?: string;
}
export interface EpisodePresentation {
  title: string;
  description: string;
  episodeNumber: number | null;
  cast: EpisodeCast[];
  coverUrl: string | null;
  status: "unrequested" | "queued" | "generating" | "ready" | "failed";
  locked: boolean;
  revision: number;
  frameOrder: string[];
}
export interface EpisodePreview {
  episode: EpisodePresentation;
  frames: EpisodeFrame[];
  media: PublicPostgameMediaResponse;
}
export function getEpisodePreview(id: string): Promise<EpisodePreview> {
  return apiFetch(`/api/games/${gamePathSegment(id)}/episode`);
}
export function getAdminEpisode(id: string): Promise<EpisodePreview & { failure: string | null }> {
  return apiFetch(`/api/admin/games/${gamePathSegment(id)}/episode`);
}
export function saveEpisode(
  id: string,
  body: Pick<EpisodePresentation, "title" | "description" | "coverUrl" | "locked" | "revision" | "frameOrder">,
) {
  return apiFetch(`/api/admin/games/${gamePathSegment(id)}/episode`, {
    method: "PATCH",
    body: JSON.stringify(body),
  });
}
export function backfillEpisodes(
  gameIds: string[],
  regenerate: boolean,
  preview: boolean,
): Promise<{ gameIds: string[]; calls: number; skipped: number; queued: boolean }> {
  return apiFetch("/api/admin/episodes/backfill", {
    method: "POST",
    body: JSON.stringify({ gameIds, regenerate, preview }),
  });
}

export type PublicPostgameMediaStatus =
  | "not_requested"
  | "waiting_inputs"
  | "waiting_music"
  | "queued"
  | "rendering"
  | "ready"
  | "failed";

export type PublicPostgameMediaResponse =
  | {
      schemaVersion: 1;
      mediaType: "house_highlights_trailer";
      status: Exclude<PublicPostgameMediaStatus, "ready">;
    }
  | {
      schemaVersion: 1;
      mediaType: "house_highlights_trailer";
      status: "ready";
      renderVersion: number;
      durationSeconds: number;
      publishedAt: string;
      preview: {
        title: string;
        description: string;
      };
      video: {
        url: string;
        contentType: string;
        width: number;
        height: number;
      };
      poster: {
        url: string;
        contentType: string;
        altText: string;
      };
      captions: {
        url: string;
        contentType: string;
        language: string;
        label: string;
      };
      manifest: {
        url: string;
        contentType: string;
      };
    };

export type ReadyPostgameMediaResponse = Extract<PublicPostgameMediaResponse, { status: "ready" }>;

export interface PublicPostgameTrailerIndexEntry {
  slug: string;
  gameKind: "influence" | "werewolf";
  gameTitle: string;
  media: Pick<
    ReadyPostgameMediaResponse,
    "status" | "durationSeconds" | "publishedAt" | "preview" | "video" | "poster"
  >;
}

export interface PublicPostgameTrailerIndexResponse {
  schemaVersion: 1;
  generatedAt?: string;
  trailers: PublicPostgameTrailerIndexEntry[];
}

export async function getPostgameMedia(gameIdOrSlug: string): Promise<PublicPostgameMediaResponse> {
  return apiFetch(`/api/games/${gamePathSegment(gameIdOrSlug)}/postgame/media`);
}

export type AdminPostgameMediaStatus =
  | "waiting_inputs"
  | "waiting_music"
  | "queued"
  | "claimed"
  | "rendering"
  | "composing"
  | "uploading"
  | "ready"
  | "failed";

export interface AdminPostgameMediaArtifact {
  publicUrl: string;
  objectKey: string;
  contentType: string;
  byteLength: number;
  sha256: string;
}

export interface AdminPostgameMediaArtifactMetadata {
  preview: { title: string; description: string };
  video: AdminPostgameMediaArtifact & { width: number; height: number };
  poster: AdminPostgameMediaArtifact & { altText: string };
  captions: AdminPostgameMediaArtifact & { language: string; label: string };
  manifest: AdminPostgameMediaArtifact;
  storage: { provider: string; bucket: string };
}

export type AdminPostgameMediaResponse =
  | {
      schemaVersion: 1;
      mediaType: "house_highlights_trailer";
      status: "not_requested";
    }
  | {
      schemaVersion: 1;
      mediaType: "house_highlights_trailer";
      status: AdminPostgameMediaStatus;
      renderVersion: number;
      artifactVersion?: string;
      attemptNumber: number;
      lease?: { active: boolean; expiresAt: string | null };
      failure?: { category: string | null; message: string | null };
      artifactMetadata?: AdminPostgameMediaArtifactMetadata;
      cueMetadata?: Record<string, unknown>;
      diagnostics?: Record<string, unknown>;
      provenance?: {
        renderInputSnapshotHash: string;
        renderInputSnapshotVersion: number;
        rendererVersion: string;
        timingContractVersion: string;
        musicAssetId: string;
      };
      currentReady?: {
        renderVersion: number;
        durationSeconds: number;
        publishedAt: string;
        artifactMetadata: AdminPostgameMediaArtifactMetadata;
      };
      timestamps: {
        createdAt: string;
        updatedAt: string;
        claimedAt: string | null;
        attemptStartedAt: string | null;
        attemptFinishedAt: string | null;
      };
    };

export type AdminPostgameMediaAction = "backfill" | "rerender";

export async function getAdminPostgameMedia(gameIdOrSlug: string): Promise<AdminPostgameMediaResponse> {
  return apiFetch(`/api/admin/games/${gamePathSegment(gameIdOrSlug)}/postgame/media`);
}

export async function requestAdminPostgameMedia(
  gameIdOrSlug: string,
  action: AdminPostgameMediaAction,
  reason: string,
): Promise<{ outcome: string }> {
  return apiFetch(`/api/admin/games/${gamePathSegment(gameIdOrSlug)}/postgame/media/${action}`, {
    method: "POST",
    body: JSON.stringify({ reason, confirmation: action.toUpperCase() }),
  });
}
