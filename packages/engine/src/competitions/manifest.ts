import type { Digest } from "./schemas";
import type { BundleRole, OperationContracts } from "./protocol";
import type { CommunicationPhasePolicy } from "./communication";
export const competitionSeatCount = { type: "integer", minimum: 2, maximum: 12 } as const;
export const competitionRosterBounds = { minItems: competitionSeatCount.minimum, maxItems: competitionSeatCount.maximum };
/** One match-local identity per entrant, in the operator's chosen seating order. */
export function competitionRoster(seatCount: number): string[] {
  return Array.from({ length: seatCount }, (_, index) => `p${index + 1}`);
}

export type ArtifactRole = BundleRole | "source" | "handoff" | "asset";
export interface PackageFile { path: string; role: ArtifactRole; sha256: Digest; byteLength: number }
export interface CompetitionMediaAsset {
  id: string;
  role: "background";
  path: string;
  sha256: Digest;
  byteLength: number;
  mimeType: "image/jpeg" | "image/png" | "image/webp";
  width: number;
  height: number;
  /** Decorative media available in every presentation perspective; not a storage ACL. */
  audience: "all";
  provenance: { kind: "library"; libraryId: string } | { kind: "generated"; jobId: string; requestDigest: Digest };
}
export interface ScenePresentationManifest {
  version: 3;
  viewContract: "scene.v1";
  backgroundAssetId: string;
  assets: CompetitionMediaAsset[];
}
export type CompetitionPresentationManifest = ScenePresentationManifest;
export interface CompetitionGameConfiguration {
  seatCount: number;
  criteriaId: string;
  tiePolicyId: string;
  config: unknown;
  communication: CommunicationPhasePolicy[];
}
export interface CompetitionManifest {
  protocolVersion: 1;
  sdkVersion: "3";
  packageId: string;
  title: string;
  version: string;
  handoffDigest: Digest;
  buildImage: Digest;
  runtimeImage: Digest;
  platform: "wasm32";
  rendererDigest: Digest;
  entries: Record<BundleRole, string>;
  files: PackageFile[];
  contracts: OperationContracts;
  presentation: CompetitionPresentationManifest;
  game: CompetitionGameConfiguration;
}
export interface BuiltCompetitionPackage { manifest: CompetitionManifest; packageDigest: Digest; directory: string }
