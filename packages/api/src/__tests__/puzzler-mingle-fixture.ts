import { eq } from "drizzle-orm";
import { DEFAULT_MODEL_CATALOG_ID, resolveProviderManifest } from "@influence/engine";
import { defaultCompetitionBackgroundId } from "@influence/engine/competitions/backgrounds";
import type { MinglePolicy } from "@influence/engine/competitions/communication";
import { schema, type DrizzleDB } from "../db";
import { counterDraft } from "../competition-authoring/workbench/test-counter";
import { packAuthorDraft } from "../services/competitions/authoring/author-contract";
import { authoredCommission } from "../services/competitions/authoring/package";
import { fixtureAudit, fixtureDesign } from "../services/competitions/authoring/test-fixtures";
import { restoreCompetitionPackage } from "../services/competitions/package-storage";
import { compileAndInstall, competitionRepositoryRoot } from "../services/competitions/portable-jobs";
import { parsePortablePackage } from "../services/competitions/portable-package";
import { storePayload } from "../services/payload-storage";
import { claimPuzzler } from "../services/puzzler/journal";
import {
  createPackageMatch, initializePackageMatch, loadPackageAdmission, type PackageRun,
} from "../services/puzzler/package-runtime";
import { grantTestAuthority } from "./rbac-fixtures";

const source = `
import { packageOperations } from "./competitions/package-contract";
import { objectSchema } from "./competitions/schemas";
const empty = objectSchema({});
const state = objectSchema({ done: { type: "boolean" } });
const view = objectSchema({ seat: { type: "string" } });
const eligible = ["p1","p2","p3","p4"];
export const modules = packageOperations({
  configSchema: objectSchema({tokenValue:{type:"integer"}}), stateSchema:state, eventSchema:state,
  observationSchema:view, actionSchema:empty, automaticSchema:{type:"null"}, lookupInputSchema:empty, lookupResultSchema:view,
  implement: {
    initialize: () => ({state:{done:false},events:[{done:false}]}),
    next: ({state}) => state.done ? {kind:"terminal"} : {kind:"mingle",policyId:"discuss",phaseId:"meet",eligible},
    propose: ({command, state}) => {
      if (state.done || command.kind !== "communication_completed" || command.phaseId !== "meet") throw new Error("Unexpected command");
      return {state:{done:true},events:[{done:true}]};
    },
    replay: ({events}) => ({state:events.at(-1)}),
    observe: ({audience}) => ({observation:{seat:audience.playerId ?? "table"}}),
    context: ({observation,dialogue,opportunity}) => ({system:"Negotiate for the key.",user:JSON.stringify({observation,dialogue,opportunity}),compactableHistory:[]}),
    lookup: ({observation,actorId,toolId}) => {
      if (toolId !== "peek" || actorId !== observation.seat) throw new Error("Wrong scope");
      return {data:observation};
    },
    present: ({kind}) => kind === "play" ? [] : [{kind,title:"Key exchange",...(kind==="rules"?{rules:["Negotiate."]}:{})}],
    result: () => ({orderedPlayerIds:eligible}),
  }
});
`;

/** A single phase through the actual package sandbox. Never installed outside the disposable test DB. */
export async function startMingleTest(db: DrizzleDB) {
  const ownerId = crypto.randomUUID();
  await db.insert(schema.users).values({ id: ownerId });
  await grantTestAuthority(db, ownerId, ["manage_competitions"]);
  const policy: MinglePolicy = {
    kind: "mingle", id: "discuss", maxOccurrences: 1, start: "shared", maxActions: 24, totalBytes: 7680, messageBytes: 320,
    tools: [{ id: "peek", label: "Check my seat", inputSchema: JSON.stringify({ type: "object", properties: {}, required: [], additionalProperties: false }) }],
  };
  const design = { ...fixtureDesign, communication: [policy] };
  const outcome = { kind: "ranking" } as const;
  const roster = ["p1", "p2", "p3", "p4"];
  const bytes = await packAuthorDraft(competitionRepositoryRoot, "mingle-test", {
    seatCount: roster.length, backgroundId: defaultCompetitionBackgroundId, brief: "Negotiate for a key", outcome,
  }, design, fixtureAudit, counterDraft(source));
  const digest = await compileAndInstall(db, ownerId, parsePortablePackage(bytes), await storePayload<Buffer>(bytes, "binary"));
  const artifact = await restoreCompetitionPackage(db, digest, "qualification");
  try {
    const commission = authoredCommission({ outcome, consequence: { kind: "record_result" } }, design);
    const model = DEFAULT_MODEL_CATALOG_ID;
    const providerRoute = resolveProviderManifest([{ catalogId: model }])[0]!;
    const seats = roster.map(id => ({ id, name: id, model, providerRoute, agentProfileId: null, ownerId,
      avatarUrl: null, fullBodyReferenceUrl: null, headPosition: null, portraitCrop: null }));
    const gameId = await createPackageMatch(db, ownerId, crypto.randomUUID(), artifact, {
      sdk: 3, purpose: "qualification", initialize: { seed: "negotiation", roster, commission, config: { tokenValue: 2 } }, seats,
    });
    const { input } = await loadPackageAdmission(db, gameId);
    const deadline = Date.now() + 120_000;
    const [game] = await db.select({ config: schema.games.config }).from(schema.games).where(eq(schema.games.id, gameId));
    await db.update(schema.games).set({
      status: "in_progress", config: JSON.stringify({ ...JSON.parse(game!.config), executionDeadlineMs: deadline }),
    }).where(eq(schema.games.id, gameId));
    await db.update(schema.puzzlerMatches).set({ status: "running" }).where(eq(schema.puzzlerMatches.gameId, gameId));
    const epoch = await claimPuzzler(db, gameId, {});
    const run: PackageRun = { db, gameId, epoch, input, artifact, deadline, signal: new AbortController().signal };
    await initializePackageMatch(run);
    return { run, dispose: () => artifact.dispose() };
  } catch (error) {
    await artifact.dispose();
    throw error;
  }
}
