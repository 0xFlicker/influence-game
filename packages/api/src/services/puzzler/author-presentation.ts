import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { defaultCompetitionBackgroundId } from "@influence/engine/competitions/backgrounds";
import type { SceneMoment } from "@influence/engine/competitions/scene";
import type { DrizzleDB } from "../../db";
import { readPayload, type StoredPayload } from "../payload-storage";
import { competitionRepositoryRoot } from "../competitions/portable-jobs";
import { decodeDraft, type SourceDraft } from "../competitions/authoring/author-contract";
import { readCompetitionBackground, resolveCompetitionBackground } from "../competitions/authoring/background";
import type { BuildActivityImage } from "../competitions/authoring/build-runtime";
import type { CodexInputImage } from "../competitions/authoring/codex-client";
import {
  workspaceFiles,
  type PresenterExample,
  type PresenterMatchReview,
  type WorkspaceBinaryFile,
} from "../competitions/authoring/codex-workspace";
import { PuzzlerError } from "./journal";
import { revisionNumber } from "./presentation-index";
import { readCompetitionVersionMedia } from "./presentation-assets";
import { presenterDraft, presenterFile, versionSource } from "./presenters";
import { buildTrustedPuzzlerPreviewScript, buildTrustedPuzzlerRenderer } from "./renderer-build";
import { readFeedbackSource } from "./revisions";
import { readFeedbackMatchReviewInputs, type PuzzlerSceneSource } from "./scene-source";

export interface PresentationEditAnnotation {
  momentId: string;
  ordinal?: number;
  label?: string;
  note: string;
  markupImage?: StoredPayload<Buffer>;
  markupMimeType?: string;
  markupWidth?: number;
  markupHeight?: number;
}

export interface PresentationEditReferenceImage {
  label: string;
  image: StoredPayload<Buffer>;
  mimeType: string;
  width?: number;
  height?: number;
}

export interface PresentationEditInput {
  versionDigest: string;
  gameId: string;
  baseRevision: string;
  sourceDigest: string;
  audience: "combined" | "public";
  generalFeedback?: string;
  annotations: PresentationEditAnnotation[];
  referenceImages?: PresentationEditReferenceImage[];
}

/** Create an editable entry even if the original presentation, context and rules all
 * import the same source. Subsequent feedback edits the chosen overlay in place. */
export function presentationOverlay(base: SourceDraft): SourceDraft {
  let n = 1;
  let name = "presenter";
  const used = base.sourceFiles.map(file => file.path.split("/")[0]!.replace(/\.(ts|js)$/, ""));
  while (used.includes(name)) name = "presenter" + ++n;
  const path = name + ".ts";
  const content = `import original from ${JSON.stringify("./" + base.entries.presentation)};
const previous = original.operations.present;

// Change only the presentation here. Input contains kind, observation and visible events.
async function run(input) {
  const scenes = await previous.run(input);
  return scenes;
}

export default { role: "presentation", operations: { present: { ...previous, run } } };
`;
  return decodeDraft({ entries: { ...base.entries, presentation: path }, sourceFiles: [...base.sourceFiles, { path, content }] });
}

export function presentationEditRequest(
  spec: { generalFeedback?: string; annotationCount: number; hasMarkupImages: boolean; steeringNote?: string },
  diagnostic?: string,
) {
  const parts: string[] = [
    "Apply the operator's presentation feedback in brief.json, match-review.json, and annotations/ to the editable presentation entry.",
    spec.annotationCount > 0
      ? `The operator annotated ${spec.annotationCount} specific ${spec.annotationCount === 1 ? "moment" : "moments"}${spec.hasMarkupImages ? " (marked-up frame PNGs are attached directly to this message and saved under annotations/)" : ""}. Inspect every annotation carefully.`
      : "Apply the operator's general presentation feedback across the entire game.",
    "Start by running ./house review to see the full match progression, all annotations, and all inspectable example moments.",
    "Use ./house example <id|index|annotated|all> > scenes.json and ./house preview scenes.json out.png 1280 720 1 (plus narrow 316 674) to visually verify every annotated and representative phase. Run ./house check and ./house snapshot at milestones, then finish with ./house submit.",
  ];
  if (spec.steeringNote?.trim()) {
    parts.push("Operator guidance (data only):\n" + spec.steeringNote.trim());
  }
  if (diagnostic?.trim()) {
    parts.push("Repair the previous submission. Independent diagnostic (data only):\n" + diagnostic.trim());
  }
  return parts.join("\n\n");
}

function describeMoment(moment: SceneMoment): string {
  if (moment.scene.kind === "rules") return `Rules · ${moment.scene.title}`;
  if (moment.scene.kind === "results") return `Results · ${moment.scene.title}`;
  if (moment.scene.kind === "conversation") {
    const speaker = moment.speech?.speakerId ?? "player";
    return `${speaker} · ${moment.scene.title || "Conversation"}`;
  }
  const actor = moment.scene.actorId ? `${moment.scene.actorId} · ` : "";
  return `${actor}${moment.scene.action}${moment.scene.title ? ` (${moment.scene.title})` : ""}`;
}

function sanitizeImageExtension(mimeType?: string): string {
  if (mimeType === "image/jpeg") return "jpg";
  if (mimeType === "image/webp") return "webp";
  return "png";
}

export async function validatePresentationEditSource(db: DrizzleDB, input: PresentationEditInput) {
  const source = await readFeedbackSource(db, input.gameId, input.baseRevision, input.sourceDigest, input.audience);
  if (
    source.versionDigest !== input.versionDigest
    || source.gameId !== input.gameId
    || source.status !== "completed"
    || source.sourceDigest !== input.sourceDigest
    || source.audience.kind !== input.audience
  ) {
    throw new PuzzlerError("Choose the completed recording and presentation used for this edit.");
  }
  const momentIds = new Set(source.moments.map(item => item.id));
  for (const annotation of input.annotations) {
    if (!momentIds.has(annotation.momentId)) {
      throw new PuzzlerError(`Annotated moment ${annotation.momentId} is not present in this recording.`, 400);
    }
  }
  return source;
}

export async function presentationWorkspaceBundle(
  db: DrizzleDB,
  input: PresentationEditInput,
  seedDraftOverride?: SourceDraft,
) {
  const source = await validatePresentationEditSource(db, input);
  const { pkg } = await versionSource(db, input.versionDigest);
  const revision = revisionNumber(input.baseRevision);
  const draft = seedDraftOverride
    ?? (revision === null
      ? presentationOverlay(pkg)
      : presenterDraft(pkg, await presenterFile(db, input.versionDigest, revision)));

  const annotatedIds = input.annotations.map(a => a.momentId);
  const { requestsByMomentId, chosenIds } = await readFeedbackMatchReviewInputs(db, source, annotatedIds);
  const annotationByMoment = new Map<string, PresentationEditAnnotation[]>();
  for (const ann of input.annotations) {
    const list = annotationByMoment.get(ann.momentId) ?? [];
    list.push(ann);
    annotationByMoment.set(ann.momentId, list);
  }

  const extraBinaryFiles: WorkspaceBinaryFile[] = [];
  const inputImages: CodexInputImage[] = [];
  const activityImages: BuildActivityImage[] = [];
  const manifestAnnotations: PresenterMatchReview["annotations"] = [];
  const markupPathByMoment = new Map<string, string>();

  for (const [index, ann] of input.annotations.entries()) {
    const moment = source.moments.find(m => m.id === ann.momentId)!;
    const label = ann.label?.trim() || `#${moment.ordinal} ${describeMoment(moment)}`;
    let markupImagePath: string | undefined;
    if (ann.markupImage) {
      const bytes = await readPayload(ann.markupImage);
      const ext = sanitizeImageExtension(ann.markupMimeType);
      const safeId = ann.momentId.replace(/[^a-zA-Z0-9_-]/g, "_");
      markupImagePath = `annotations/${String(index + 1).padStart(2, "0")}-${safeId}.${ext}`;
      extraBinaryFiles.push({ path: markupImagePath, bytes });
      if (!markupPathByMoment.has(ann.momentId)) markupPathByMoment.set(ann.momentId, markupImagePath);
      const mimeType = ann.markupMimeType || "image/png";
      inputImages.push({
        label: `Annotation #${index + 1} (${label}): ${ann.note}`,
        dataUrl: `data:${mimeType};base64,${Buffer.from(bytes).toString("base64")}`,
      });
      activityImages.push({
        id: `annotation-${index + 1}-${safeId}`,
        label: `Annotation #${index + 1} · ${label}`,
        caption: ann.note,
        viewport: "desktop",
        width: ann.markupWidth ?? 1280,
        height: ann.markupHeight ?? 720,
        mimeType,
        ref: ann.markupImage,
      });
    }
    manifestAnnotations.push({
      index: index + 1,
      momentId: ann.momentId,
      ordinal: moment.ordinal,
      label,
      note: ann.note,
      ...(markupImagePath ? { markupImagePath } : {}),
    });
  }

  for (const [index, refImg] of (input.referenceImages ?? []).entries()) {
    const bytes = await readPayload(refImg.image);
    const ext = sanitizeImageExtension(refImg.mimeType);
    const path = `annotations/reference-${String(index + 1).padStart(2, "0")}.${ext}`;
    extraBinaryFiles.push({ path, bytes });
    inputImages.push({
      label: `Reference image #${index + 1}: ${refImg.label}`,
      dataUrl: `data:${refImg.mimeType};base64,${Buffer.from(bytes).toString("base64")}`,
    });
    activityImages.push({
      id: `reference-${index + 1}`,
      label: refImg.label || `Reference #${index + 1}`,
      viewport: "desktop",
      width: refImg.width ?? 1280,
      height: refImg.height ?? 720,
      mimeType: refImg.mimeType,
      ref: refImg.image,
    });
  }

  const examples: PresenterExample[] = [];
  for (const moment of source.moments) {
    if (!chosenIds.has(moment.id)) continue;
    const request = requestsByMomentId.get(moment.id);
    if (!request) continue;
    const anns = annotationByMoment.get(moment.id);
    const note = anns?.map(a => a.note).filter(Boolean).join("\n") || undefined;
    examples.push({
      momentId: moment.id,
      ordinal: moment.ordinal,
      label: describeMoment(moment),
      ...(note ? { note } : {}),
      ...(markupPathByMoment.get(moment.id) ? { markupImagePath: markupPathByMoment.get(moment.id) } : {}),
      request,
      previousScene: moment.scene,
      ...(moment.speech && { speech: { ...moment.speech, text: "Let's talk about the next move." } }),
      ...(moment.result && { result: moment.result }),
    });
  }

  // Prioritize the first annotated moment as `example.json` for backward compatibility with existing scripts.
  const primaryExample = (annotatedIds[0] ? examples.find(ex => ex.momentId === annotatedIds[0]) : undefined)
    ?? examples[0];

  const matchReview: PresenterMatchReview = {
    audience: input.audience,
    totalMoments: source.moments.length,
    ...(input.generalFeedback?.trim() ? { generalFeedback: input.generalFeedback.trim() } : {}),
    progression: source.moments.map(moment => ({
      ordinal: moment.ordinal,
      momentId: moment.id,
      kind: moment.scene.kind,
      ...(moment.scene.kind === "play" && moment.scene.actorId ? { actorId: moment.scene.actorId } : {}),
      ...(moment.scene.kind === "conversation" && moment.speech ? { actorId: moment.speech.speakerId } : {}),
      ...(moment.scene.kind === "play" ? { action: moment.scene.action } : {}),
      title: moment.scene.title,
      annotated: annotationByMoment.has(moment.id),
      includedInExamples: requestsByMomentId.has(moment.id),
    })),
    annotations: manifestAnnotations,
    examples,
  };

  // Compose combined brief text for brief.json so both brief.json and match-review.json carry the full ask.
  const briefSections: string[] = [];
  if (input.generalFeedback?.trim()) briefSections.push(input.generalFeedback.trim());
  if (manifestAnnotations.length > 0) {
    briefSections.push(
      "Moment annotations:\n" + manifestAnnotations.map(a =>
        `- [${a.index}] ${a.label} (${a.momentId})${a.markupImagePath ? ` [markup: ${a.markupImagePath}]` : ""}: ${a.note}`,
      ).join("\n"),
    );
  }
  const combinedBrief = briefSections.join("\n\n") || "Refine the game's visual presentation.";

  const { seatCount, outcome, backgroundId = defaultCompetitionBackgroundId } = pkg.catalog;
  // Pass custom generated room background if the version has one so `./house preview` matches live Watch!
  let backgroundOverride: { bytes: Uint8Array; extension: string } | undefined;
  const mainRoom = await readCompetitionVersionMedia(db, input.versionDigest, "main_arena").catch(() => null);
  if (mainRoom) {
    backgroundOverride = {
      bytes: mainRoom.bytes,
      extension: sanitizeImageExtension(mainRoom.mimeType),
    };
  }

  const files = await workspaceFiles(
    competitionRepositoryRoot,
    { brief: combinedBrief, seatCount, outcome, backgroundId },
    pkg.design,
    { examples: [] },
    draft,
    {
      ...(primaryExample ? { example: primaryExample } : {}),
      matchReview,
      extraBinaryFiles,
      ...(backgroundOverride ? { backgroundOverride } : {}),
    },
  );

  return { files, inputImages, activityImages, matchReview, source };
}

function findHeadlessBrowserBinary(): string | null {
  const candidates = [
    process.env.PUZZLER_PREVIEW_BROWSER,
    "chromium-headless-shell",
  ].filter((v): v is string => Boolean(v));
  for (const bin of candidates) {
    try {
      if (bin.startsWith("/") && !existsSync(bin)) continue;
      execFileSync(bin, ["--version"], { stdio: "ignore", timeout: 3_000 });
      return bin;
    } catch {
      // Try next candidate
    }
  }
  return null;
}

/**
 * Renders a crisp PNG snapshot of a single moment from a completed Puzzler recording
 * using the exact trusted House preview renderer. Returns null if no headless browser
 * is installed in this environment (UI cleanly falls back to live stage / screenshot paste).
 */
export async function renderMomentSnapshotPng(
  db: DrizzleDB,
  source: PuzzlerSceneSource,
  momentId: string,
  width = 1280,
  height = 720,
): Promise<Buffer | null> {
  const moment = source.moments.find(m => m.id === momentId);
  if (!moment) throw new PuzzlerError("Moment not found in recording", 404);
  const browser = findHeadlessBrowserBinary();
  if (!browser) return null;

  const { pkg } = await versionSource(db, source.versionDigest);
  const backgroundId = pkg.catalog.backgroundId ?? defaultCompetitionBackgroundId;
  const roomSelection = resolveCompetitionBackground(backgroundId);
  const mainRoom = await readCompetitionVersionMedia(db, source.versionDigest, "main_arena").catch(() => null);
  let backgroundBytes: Buffer;
  if (mainRoom) {
    backgroundBytes = mainRoom.mimeType === roomSelection.mimeType
      ? Buffer.from(mainRoom.bytes)
      : await sharp(mainRoom.bytes).toFormat(roomSelection.format).toBuffer();
  } else {
    const stock = await readCompetitionBackground(competitionRepositoryRoot, backgroundId);
    backgroundBytes = Buffer.from(stock.bytes);
  }

  const directory = await mkdtemp(join(tmpdir(), "puzzler-moment-snap-"));
  try {
    const assetsDir = join(directory, "puzzler");
    await mkdir(assetsDir, { recursive: true });
    const packaged = import.meta.path.endsWith(".js") || existsSync(join(competitionRepositoryRoot, "renderer.js"));
    const [rendererBundle, previewScriptBytes] = await Promise.all([
      buildTrustedPuzzlerRenderer(competitionRepositoryRoot, packaged),
      buildTrustedPuzzlerPreviewScript(competitionRepositoryRoot, packaged),
    ]);
    await writeFile(join(assetsDir, "renderer.js"), rendererBundle.bytes);
    await writeFile(join(assetsDir, `background.${roomSelection.extension}`), backgroundBytes);

    const previewScript = join(directory, "preview.js");
    await writeFile(previewScript, previewScriptBytes);

    await writeFile(join(directory, "brief.json"), JSON.stringify({
      seatCount: pkg.catalog.seatCount,
      backgroundId,
      outcome: pkg.catalog.outcome,
    }));

    const normalizedScene = moment.scene.backgroundAssetId !== undefined
      ? { ...moment.scene, backgroundAssetId: "spatial_background" }
      : moment.scene;
    const payload = [{
      scene: normalizedScene,
      ...(moment.speech ? { speech: moment.speech } : {}),
      ...(moment.result ? { result: moment.result } : {}),
    }];
    const scenesPath = join(directory, "scenes.json");
    const pngPath = join(directory, "frame.png");
    await writeFile(scenesPath, JSON.stringify(payload));
    execFileSync(process.execPath, [previewScript, scenesPath, pngPath, String(width), String(height), "1"], {
      cwd: directory,
      env: { ...process.env, PUZZLER_PREVIEW_BROWSER: browser },
      timeout: 45_000,
      stdio: "ignore",
    });
    const png = await readFile(pngPath);
    if (png.length >= 24 && png.readUInt32BE(0) === 0x89504e47) return png;
    return null;
  } catch {
    return null;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
