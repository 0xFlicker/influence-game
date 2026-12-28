import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import sharp from "sharp";
import { schema } from "../db";
import { setCloudJobTransportForTests } from "../services/cloud-job-dispatcher";
import { applyBuildControl, readBuildActivity, readBuildImage } from "../services/competitions/authoring/build-controls";
import { cancelBuild, createPresentationEditBuild, listBuilds, readBuild } from "../services/competitions/authoring/build-store";
import { runAuthorBuild } from "../services/competitions/authoring/build-worker";
import { runNamedPuzzlerLibraryJob } from "../services/puzzler/library-worker";
import { uploadPresentationAttachment, verifyPresentationAttachmentToken } from "../services/puzzler/presentation-attachments";
import { listPresentationRevisions, registerPresentationEditRevision } from "../services/puzzler/revisions";
import { createRecordedGame, updatedDraft } from "./puzzler-presenter-fixture";
import { hostedTransport } from "./puzzler-codex-fixture";
import { grantTestAuthority } from "./rbac-fixtures";
import { setupTestDB } from "./test-utils";

const settings = {
  OPENAI_API_KEY: "fixture",
  OPENAI_PUZZLER_API_KEY: "puzzler-codex-fixture",
  HOUSE_GAME_LAUNCH_QUEUE_URL: "https://sqs.example.test/game-launch",
};
const prior = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]));
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  setCloudJobTransportForTests(null);
  for (const [key, value] of Object.entries(prior)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function makeTinyPng(): Promise<Buffer> {
  return sharp({
    create: { width: 64, height: 36, channels: 4, background: { r: 220, g: 40, b: 60, alpha: 1 } },
  }).png().toBuffer();
}

async function setup() {
  const db = await setupTestDB();
  const actorId = crypto.randomUUID();
  await db.insert(schema.users).values({ id: actorId });
  await grantTestAuthority(db, actorId, ["manage_competitions"]);
  const { gameId, versionDigest, source, draft } = await createRecordedGame(db, actorId);
  const baseInput = {
    requestId: "edit-1",
    gameId,
    versionDigest,
    sourceDigest: source.sourceDigest,
    baseRevision: "original",
    generalFeedback: "Show the token count in the title.",
    annotations: [{ momentId: source.moments[0]!.id, ordinal: 1, label: "Rules", note: "Highlight the token counter." }],
  };
  Object.assign(process.env, settings);
  const messages: object[] = [];
  setCloudJobTransportForTests({
    async send({ body }) {
      messages.push(JSON.parse(body));
      return { messageId: String(messages.length) };
    },
  });
  const drafts: unknown[] = [];
  const hosted = hostedTransport(drafts);
  const hooks: { submitted: () => void | Promise<void> } = { submitted: () => {} };
  globalThis.fetch = Object.assign(
    async (url: Request | URL | string, options?: RequestInit) => {
      const req = url instanceof Request ? url : new Request(String(url), options);
      if (!req.url.includes("/agents/sessions")) {
        throw new Error("No contestant or other model requests are permitted");
      }
      const response = await hosted.respond(req);
      if (req.url.endsWith("/events")) await hooks.submitted();
      return response;
    },
    { preconnect: originalFetch.preconnect },
  );
  const create = (patch: object = {}) => createPresentationEditBuild(db, actorId, { ...baseInput, ...patch });
  const run = (id: string, signal?: AbortSignal) => runNamedPuzzlerLibraryJob(db, "puzzler_build", id, signal);
  const read = (id: string) => readBuild(db, actorId, id);
  const cancel = (id: string) => cancelBuild(db, actorId, id);
  return { actorId, db, source, baseInput, drafts, draft, hosted, hooks, messages, create, run, read, cancel };
}

test("presentation edit validates recording, annotations, and attachment tokens before enqueue", async () => {
  const { db, create, cancel, run, baseInput, messages, hosted, actorId } = await setup();
  for (const change of [
    { generalFeedback: "   ", annotations: [] },
    { baseRevision: "published" },
    { audience: "operator" },
    { audience: "public" },
    { gameId: "different" },
    { annotations: [{ momentId: "absent", note: "Missing" }] },
    { sourceDigest: baseInput.versionDigest },
    { versionDigest: baseInput.sourceDigest },
    { maxBuildCostUsd: 0 },
  ]) {
    await expect(create(change)).rejects.toThrow();
  }
  expect(messages).toHaveLength(0);

  // Attachment tokens are strictly owner-scoped and tamper-proof.
  const png = await makeTinyPng();
  const uploaded = await uploadPresentationAttachment(db, actorId, png, "image/png");
  expect(verifyPresentationAttachmentToken(actorId, uploaded.token)).toMatchObject({
    mimeType: "image/png",
    width: 64,
    height: 36,
  });
  expect(() => verifyPresentationAttachmentToken("other-operator", uploaded.token)).toThrow();
  expect(() => verifyPresentationAttachmentToken(actorId, uploaded.token + "x")).toThrow();

  delete process.env.OPENAI_PUZZLER_API_KEY;
  await expect(create()).rejects.toThrow("OPENAI_PUZZLER_API_KEY");
  expect(messages).toHaveLength(0);
  process.env.OPENAI_PUZZLER_API_KEY = settings.OPENAI_PUZZLER_API_KEY;
  const job = await create();
  expect(job.kind).toBe("presentation_edit");
  expect(await create({ audience: "combined" })).toEqual(job);
  await expect(create({ generalFeedback: "something else" })).rejects.toThrow("already used");
  expect(messages).toMatchObject([{ jobKind: "puzzler_build", targetId: job.id }]);
  expect(await cancel(job.id)).toMatchObject({ stage: "cancelled" });
  await run(job.id);
  expect(hosted.workspaces).toHaveLength(0);
  expect(await db.select().from(schema.puzzlerVersionPresenters)).toHaveLength(0);
});

test("a presentation edit returning from validation checks the worker key before opening a session", async () => {
  const { db, create, run, read, hosted } = await setup();
  const job = await create();
  // A validation checkpoint with no draft routes straight back to authoring.
  const builds = schema.competitionBuilds;
  await db.update(builds).set({ stage: "checking" }).where(eq(builds.id, job.id));
  delete process.env.OPENAI_PUZZLER_API_KEY;
  await run(job.id);
  const stopped = await read(job.id);
  expect(stopped.stage).toBe("failed");
  expect(stopped.diagnostic).toContain("OPENAI_PUZZLER_API_KEY");
  expect(hosted.workspaces).toHaveLength(0);
});

test("unified presentation edit sends multimodal markup images + match review, repairs invalid edits, and supports warm follow-up steering", async () => {
  const { db, create, run, read, source, baseInput, draft, drafts, hosted, actorId } = await setup();
  const png = await makeTinyPng();
  const uploaded = await uploadPresentationAttachment(db, actorId, png, "image/png");

  const invalid = updatedDraft(structuredClone(draft), "Broken");
  invalid.sourceFiles[0]!.content += "\n// illegal gameplay change";
  drafts.push(invalid, updatedDraft(draft, "Token count"));

  const job = await create({
    annotations: [
      {
        momentId: source.moments[0]!.id,
        ordinal: 1,
        label: "Rules",
        note: "Pin 1: add token count badge.",
        markupToken: uploaded.token,
      },
    ],
  });
  expect(await run(job.id)).toBe("review_ready");
  const ready = await read(job.id);
  expect(ready.stage).toBe("review_ready");
  expect(ready.presentationEdit?.revisionId).toBe("r1");
  expect(ready.estimatedCostUsd).toBeGreaterThan(0);

  // Verify workspace received match-review.json, annotations/, and NO forbidden PII/IDs.
  expect(hosted.workspaces).toHaveLength(1);
  const workspace = hosted.workspaces[0]!;
  expect(workspace.instructions).toContain("./house review");
  expect(workspace.files).toContain("match-review.json");
  expect(workspace.files).toContain("annotations/manifest.json");
  expect(workspace.files.some(f => f.startsWith("annotations/01-") && f.endsWith(".png"))).toBe(true);
  expect(workspace.files).not.toContain("fixtures.json");
  expect(workspace.matchReview).toMatchObject({
    audience: "combined",
    totalMoments: source.moments.length,
    annotations: [{ index: 1, momentId: source.moments[0]!.id, note: "Pin 1: add token count badge." }],
  });
  for (const forbidden of [actorId, baseInput.gameId, baseInput.sourceDigest, "ownerId", "agentProfileId", "cannot-steal-turn"]) {
    expect(JSON.stringify(workspace)).not.toContain(forbidden);
  }

  // First turn sent the operator's markup PNG directly as a multimodal input_image!
  expect(hosted.messages[0]?.body).toContain('"type":"input_image"');
  expect(hosted.messages[0]?.body).toContain("data:image/png;base64,");
  // Second turn repaired the illegal gameplay edit automatically in the same workspace!
  expect(hosted.messages[1]?.body).toContain("Repair the previous submission");
  expect(new Set(hosted.messages.map(m => m.key)).size).toBe(2);

  // Operator markup image is also served cleanly from the build's activity gallery!
  const activity = await readBuildActivity(db, actorId, job.id);
  const turnImg = activity.entries.flatMap(e => e.images ?? []).find(img => img.id.startsWith("annotation-1-"));
  expect(turnImg).toBeDefined();
  const served = await readBuildImage(db, actorId, job.id, turnImg!.id);
  expect(served.mimeType).toBe("image/png");
  expect(served.bytes.byteLength).toBe(png.byteLength);

  // Workspace stayed warm after review_ready so operator can refine r1 -> r2 in the same session!
  expect(hosted.closed).toHaveLength(0);
  drafts.push(updatedDraft(draft, "Refined balances"));
  const continued = await applyBuildControl(db, actorId, job.id, {
    action: "continue",
    steeringNote: "Also make the score header gold.",
  });
  expect(continued.stage).toBe("authoring");
  expect(await run(job.id)).toBe("review_ready");
  const refined = await read(job.id);
  expect(refined.presentationEdit?.revisionId).toBe("r2");
  expect(hosted.workspaces).toHaveLength(1); // Reused warm workspace!

  const revisions = await listPresentationRevisions(db, baseInput.gameId);
  expect(revisions.revisions.map(r => r.id)).toEqual(["original", "r1", "r2"]);
  expect(revisions.revisions.find(r => r.id === "r2")?.buildId).toBe(job.id);

  // Appears in unified listBuilds cleanly
  const listed = await listBuilds(db, actorId);
  expect(listed.builds[0]).toMatchObject({ id: job.id, kind: "presentation_edit" });
  expect(await runAuthorBuild(db, job.id)).toBe(false);
}, 30_000);

test("registerPresentationEditRevision recovers an already-registered proposal after crash before review_ready and rejects mismatched code", async () => {
  const { db, create, source, baseInput, draft, actorId } = await setup();
  const job = await create();
  const revisedDraft = updatedDraft(draft, "Recovered title after crash");
  const baseRegistration = {
    actorId,
    buildId: job.id,
    attemptNumber: 1,
    versionDigest: baseInput.versionDigest,
    gameId: baseInput.gameId,
    baseRevision: baseInput.baseRevision,
    sourceDigest: baseInput.sourceDigest,
    audience: "combined" as const,
    momentIds: [source.moments[0]!.id],
  };

  const first = await registerPresentationEditRevision(db, {
    ...baseRegistration,
    draft: revisedDraft,
  });
  expect(first.revisionId).toBe("r1");

  // Re-running registration for the same build attempt (e.g. after preemption before session.save("review_ready"))
  // must recover r1 cleanly instead of crashing on puzzler_version_presenter_feedback_unique.
  const recovered = await registerPresentationEditRevision(db, {
    ...baseRegistration,
    draft: revisedDraft,
  });
  expect(recovered.revisionId).toBe("r1");
  expect(await db.select().from(schema.puzzlerVersionPresenters)).toHaveLength(1);

  // Supplying different presenter code for the same (buildId, attemptNumber) fails closed with 409.
  await expect(
    registerPresentationEditRevision(db, {
      ...baseRegistration,
      draft: updatedDraft(draft, "Conflicting presenter code"),
    }),
  ).rejects.toThrow("different presenter code");
});
