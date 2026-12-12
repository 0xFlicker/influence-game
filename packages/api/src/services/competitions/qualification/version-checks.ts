import { and, eq } from "drizzle-orm";
import { packageDigest } from "@influence/engine/competitions/package-integrity";
import type { CompetitionManifest } from "@influence/engine/competitions/manifest";
import { canonicalDigest } from "@influence/engine/competitions/schemas";
import type { HouseCommission } from "@influence/engine/competitions/result";
import { schema, type DrizzleDB } from "../../../db";
import { readJson, readPayload } from "../../payload-storage";
import { PuzzlerError, verifiedJson } from "../../puzzler/journal";
import { parsePortablePackage } from "../portable-package";
import { competitionFixtureBindings, verifyCompetitionFixtureReport, type CompetitionFixtureReport } from "./fixture-runner";
import { fixtureHarnessDigest } from "./harness-sources";

const versions = schema.competitionVersions;
type Version = typeof versions.$inferSelect;
type Candidate = Pick<Version, "digest" | "status" | "qualification" | "portableSourceDigest">;
export interface RulesCheck {
  kind: "rules_checked";
  status: "rules_checked";
  environment: string;
  sourceDigest: string;
  commission: HouseCommission;
  report: CompetitionFixtureReport;
}
const environment = () => process.env.INFLUENCE_DEPLOYMENT_ENVIRONMENT ?? process.env.NODE_ENV ?? "development";

/** Both authoring and package import freeze the same independent cases in the base archive.
 * Rebind them to the installed manifest without running contestant code in the API. */
async function verifyReport(version: Version, report: CompetitionFixtureReport): Promise<RulesCheck> {
  if (!version.portableArchive || !version.portableSourceDigest) throw new PuzzlerError("Missing installed game source");
  const manifest = await readJson(version.manifest) as CompetitionManifest;
  const digest = packageDigest(manifest);
  const pkg = parsePortablePackage(await readPayload(version.portableArchive));
  if (digest !== version.digest || pkg.baseDigest !== version.portableSourceDigest || pkg.catalog.seatCount !== manifest.game?.seatCount) {
    throw new PuzzlerError("Rules checks belong to a different game version");
  }
  const commission: HouseCommission = {
    outcome: pkg.catalog.outcome, consequence: { kind: "record_result" },
    criteriaId: pkg.design.criteriaId, tiePolicyId: pkg.design.tiePolicyId,
  };
  const bindings = await competitionFixtureBindings({ manifest, packageDigest: digest }, pkg.fixtures, commission);
  verifyCompetitionFixtureReport(report, pkg.fixtures, bindings);
  return { kind: "rules_checked", status: "rules_checked", environment: environment(), sourceDigest: pkg.baseDigest, commission, report };
}

export async function prepareRulesCheck(db: Pick<DrizzleDB, "select">, digest: string, report: CompetitionFixtureReport) {
  const [version] = await db.select().from(versions).where(eq(versions.digest, digest));
  if (!version || version.status === "rejected") throw new PuzzlerError("Game version unavailable for checks");
  return verifiedJson(await verifyReport(version, report));
}

/** A release always wins a race with a delayed check. Only the release operation can admit ordinary play. */
export async function saveRulesCheck(db: Pick<DrizzleDB, "update">, digest: string, check: NonNullable<Version["qualification"]>) {
  await db.update(versions).set({ qualification: check }).where(and(eq(versions.digest, digest), eq(versions.status, "candidate")));
}

export async function currentRulesCheck(version: Candidate) {
  if (version.status !== "candidate" || !version.qualification) return null;
  const check = await readJson(version.qualification) as RulesCheck;
  if (check.kind !== "rules_checked" || check.environment !== environment() || check.sourceDigest !== version.portableSourceDigest ||
      check.report.bindings.packageDigest !== version.digest || check.report.bindings.harnessDigest !== fixtureHarnessDigest()) return null;
  return check;
}

export async function requireRulesCheck(db: DrizzleDB, versionDigest: string, commission?: HouseCommission) {
  const [version] = await db.select().from(versions).where(eq(versions.digest, versionDigest));
  const check = version && await currentRulesCheck(version);
  if (!check || !version.qualification) throw new PuzzlerError("Check the rules of this candidate before starting or releasing a playtest");
  if (commission && canonicalDigest(commission) !== check.report.bindings.commissionDigest) {
    throw new PuzzlerError("The playtest must use the outcome and stakes checked for this version", 400);
  }
  if (canonicalDigest(await verifyReport(version, check.report)) !== canonicalDigest(check)) throw new PuzzlerError("The installed rules check has changed");
  return { check, reference: version.qualification };
}
