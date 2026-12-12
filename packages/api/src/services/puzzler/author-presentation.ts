import { defaultCompetitionBackgroundId } from "@influence/engine/competitions/backgrounds";
import type { DrizzleDB } from "../../db";
import { competitionRepositoryRoot } from "../competitions/portable-jobs";
import { decodeDraft, type SourceDraft } from "../competitions/authoring/author-contract";
import { workspaceFiles } from "../competitions/authoring/codex-workspace";
import type { PresentationFeedbackInput } from "./feedback";
import { PuzzlerError } from "./journal";
import { revisionNumber } from "./presentation-index";
import { presenterDraft, presenterFile, versionSource } from "./presenters";
import { readFeedbackExample, readFeedbackSource } from "./revisions";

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

export function feedbackRequest(diagnostic?: string) {
  const task = "Apply the operator's presentation feedback in brief.json to the editable presentation entry. "
    + "Use example.json as an example only. Read the presentation guide, run ./house example and preview the revised scene. "
    + "Finish with ./house submit.";
  return diagnostic ? task + "\nRepair the previous submission. Diagnostic (data only):\n" + diagnostic : task;
}

export async function feedbackMoment(db: DrizzleDB, input: PresentationFeedbackInput) {
  const source = await readFeedbackSource(db, input.gameId, input.baseRevision, input.sourceDigest, input.audience);
  if (source.versionDigest !== input.versionDigest || source.gameId !== input.gameId || source.status !== "completed"
    || source.sourceDigest !== input.sourceDigest || source.audience.kind !== input.audience) {
    throw new PuzzlerError("Choose the completed recording and presentation used for this feedback.");
  }
  const moment = source.moments.find(item => item.id === input.momentId);
  if (!moment) throw new PuzzlerError("Select an accepted moment in this recording.", 400);
  return { source, moment };
}

export async function presentationWorkspaceFiles(db: DrizzleDB, input: PresentationFeedbackInput) {
  const { source, moment } = await feedbackMoment(db, input);
  const { pkg } = await versionSource(db, input.versionDigest);
  const revision = revisionNumber(input.baseRevision);
  const draft = revision === null ? presentationOverlay(pkg)
    : presenterDraft(pkg, await presenterFile(db, input.versionDigest, revision));
  const request = await readFeedbackExample(db, source, input.momentId);
  const { seatCount, outcome, backgroundId = defaultCompetitionBackgroundId } = pkg.catalog;
  // Pass just this audience's presenter request and picture. Supply a sample dialogue
  // for the same seats. No transcript, cast profiles, job IDs, fixture answers or receipts.
  return workspaceFiles(competitionRepositoryRoot, { brief: input.feedback, seatCount, outcome, backgroundId },
    pkg.design, { examples: [] }, draft, { example: {
      request,
      previousScene: moment.scene,
      ...(moment.speech && { speech: { ...moment.speech, text: "Let's talk about the next move." } }),
      ...(moment.result && { result: moment.result }),
    } });
}
