import { desc, eq, sql } from "drizzle-orm";
import { canonicalDigest } from "@influence/engine/competitions/schemas";
import { competitionComponentCatalog, competitionComponentCatalogDigest } from "@influence/engine/competitions/components";
import { validateHouseHandoff, type DesignInputManifest, type HouseHandoff } from "@influence/engine/competitions/handoff";
import type { HouseCommission } from "@influence/engine/competitions/result";
import type { BuiltCompetitionPackage, CompetitionPresentationManifest } from "@influence/engine/competitions/manifest";
import { schema, type DrizzleDB } from "../../../db";
import { storePayload, storeText, type StoredPayload } from "../../payload-storage";
import { buildCompetitionPackage, type BuildCompetitionInput } from "../package-build";
import { persistCompetitionPackage } from "../package-storage";
import { buildTrustedPuzzlerRenderer } from "../../puzzler/renderer-build";
import { readCompetitionBackground, resolveCompetitionBackground } from "./background";
import type { PortableDesignRequest, CompetitionDesign } from "./types";
import { authoredGame } from "./conformance";

export function authoredCommission(request: Pick<PortableDesignRequest, "outcome" | "consequence">, design: CompetitionDesign): HouseCommission {
  return { outcome: request.outcome, consequence: request.consequence, criteriaId: design.criteriaId, tiePolicyId: design.tiePolicyId };
}

type DesignInputs = PortableDesignRequest & { seatCount: number };
export function competitionHandoff(request: DesignInputs, design: CompetitionDesign, examples: HouseHandoff["independentExamples"]) {
  const commission = authoredCommission(request, design);
  const background = request.backgroundId ? resolveCompetitionBackground(request.backgroundId) : null;
  const selection = request.outcome.kind === "ranking" ? "The House records the complete ranking." : `The House records the ${request.outcome.direction} ${request.outcome.count}.`;
  const specification = `# ${design.title}\n\n${design.rules.map((rule, i) => `${i + 1}. ${rule.text}`).join("\n")}\n\n${selection}\n`;
  const inputManifest: DesignInputManifest = { version: 1, mode: "blind", seatCount: request.seatCount, brief: request.brief, commission,
    budget: { maxBuildAttempts: request.budget.maxBuildAttempts, maxImageRequests: 0, maxProviderCostUsd: request.budget.maxProviderCostUsd },
    sources: [{ id: "operator-brief", digest: canonicalDigest(request.brief), kind: "brief", use: "design" }],
    capabilities: [{ id: "competition-components", version: competitionComponentCatalog.version, digest: competitionComponentCatalogDigest }, { id: "competition-design", version: 2, digest: canonicalDigest(design) }],
  };
  const envelope: HouseHandoff = { version: 1, inputDigest: canonicalDigest(inputManifest), specificationDigest: canonicalDigest(specification),
    rules: design.rules, communicationPolicyDigest: canonicalDigest(design.communication),
    presentation: [
      { kind: "rules", requirements: "Readable human rules and plain-English action names from the sealed plan." },
      { kind: "progression", requirements: "Render accepted moments with typed House scenes, including any board, allowed dialogue, or revealed evidence in the frozen design." },
      { kind: "assets", requirements: background ? `Use the selected House room, ${background.label} (${background.id}), and the supplied cast artwork.` : "Use the frozen House library background and supplied cast artwork." },
      { kind: "visual_mode", requirements: "Provide complete actor-visible text. The host may also send an actor-scoped rendered board to image-capable routes. Stage the watch experience on existing House room art." },
      { kind: "results", requirements: "Show the accepted House selection or ranking and its frozen consequence." },
    ], independentExamples: examples, issues: [],
  };
  validateHouseHandoff(envelope, inputManifest, specification);
  return { specification, envelope, inputManifest };
}

export async function buildDesignedPackage(input: Pick<BuildCompetitionInput, "sourceFiles" | "entries" | "packageId" | "version" | "outputDirectory" | "rendererDigest" | "handoff" | "images">
  & { repositoryRoot: string; backgroundId?: PortableDesignRequest["backgroundId"]; design: CompetitionDesign }) {
  const { repositoryRoot, backgroundId, design, ...build } = input;
  const { asset, bytes } = await readCompetitionBackground(repositoryRoot, backgroundId);
  const presentation: CompetitionPresentationManifest = { version: 3, viewContract: "scene.v1", backgroundAssetId: asset.id, assets: [asset] };
  return buildCompetitionPackage({ ...build, title: design.title, handoffDigest: canonicalDigest(build.handoff.envelope),
    game: authoredGame(design, build.handoff.inputManifest.seatCount), presentation: { manifest: presentation, files: [{ path: asset.path, bytes }] } });
}

export type CommitCheck = (tx: Parameters<Parameters<DrizzleDB["transaction"]>[0]>[0]) => Promise<void>;
export async function saveDesignedPackage(db: DrizzleDB, ownerId: string, competitionId: string, artifact: BuiltCompetitionPackage,
  renderer: Awaited<ReturnType<typeof buildTrustedPuzzlerRenderer>>, specificationText: string, source: { archive: StoredPayload; digest: string },
  commitCheck?: CommitCheck) {
  const rendererBody = await storePayload<Buffer>(renderer.bytes, "binary");
  await db.insert(schema.competitionRuntimeArtifacts).values({ digest: renderer.digest, kind: "renderer", platform: "browser", body: rendererBody }).onConflictDoNothing();
  const specification = await storeText(specificationText);
  await db.transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${competitionId}))`);
    await tx.insert(schema.competitions).values({ id: competitionId, ownerId, slug: artifact.manifest.packageId, title: artifact.manifest.title, specification }).onConflictDoNothing();
    const [existing] = await tx.select().from(schema.competitionVersions).where(eq(schema.competitionVersions.digest, artifact.packageDigest));
    if (existing) {
      if (existing.competitionId !== competitionId) throw new Error("Package version belongs to another library entry");
    } else {
      const [latest] = await tx.select({ version: schema.competitionVersions.version }).from(schema.competitionVersions).where(eq(schema.competitionVersions.competitionId, competitionId)).orderBy(desc(schema.competitionVersions.version)).limit(1);
      await persistCompetitionPackage(tx, competitionId, (latest?.version ?? 0) + 1, artifact);
    }
    if (existing?.portableSourceDigest && existing.portableSourceDigest !== source.digest) throw new Error("Immutable source archive conflict");
    if (!existing?.portableSourceDigest) await tx.update(schema.competitionVersions).set({
      portableSourceDigest: source.digest, portableArchive: source.archive,
    }).where(eq(schema.competitionVersions.digest, artifact.packageDigest));
    await commitCheck?.(tx);
  });
}
