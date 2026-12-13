import type {PresentationCue, ReplayScene} from "./types";

/** Reading minimums are base-clock time, shared by viewer and exports. */
export function resultReadingMs(cue: PresentationCue): number | null {
  switch (cue.kind) {
    case "format_aggregate": return 8000;
    case "format_selected": return cue.repeatPick ? 2500 : 6000;
    case "empowered_tally": case "empowered_tie": case "format_menu":
    case "format_elimination": case "format_tiebreak": case "format_deciding_vote":
    case "endgame_elimination": case "endgame_winner": return 6000;
    case "house_bridge": return 3000;
    default: return null;
  }
}

/** Exact engine associations only. Historical unbound speech keeps its original position. */
export function withResultPresentation(cues: readonly PresentationCue[], scenes: readonly ReplayScene[], compactEmpower = true): PresentationCue[] {
  const result: PresentationCue[] = cues.map(cue => ({...cue, resultsPresentation: true, compactEmpower,
    baseDurationMs: Math.max(cue.baseDurationMs + (cue.source === "classic" && cue.houseSummary && !scenes[cue.sceneIndex]?.messages[cue.messageIndex]?.allianceIntroduction ? 2000 : 0), resultReadingMs(cue) ?? 0)}));
  for (let index = 0; index < result.length; index++) {
    const cue = result[index]!;
    if (cue.source !== "classic" || !cue.houseSummary) continue;
    const message = scenes[cue.sceneIndex]?.messages[cue.messageIndex];
    const association = message?.houseResult;
    if (!association) continue;
    const matches = result.slice(0,index).filter(candidate => (candidate.source === "endgame" ? candidate.resultEventSequence ?? candidate.canonicalSequence : candidate.canonicalSequence) === association.eventSequence
      && candidate.round === cue.round && (!compactEmpower || candidate.source !== "format" || !candidate.visualBallot && !candidate.voteSummary)
      && (candidate.source === "format" || candidate.source === "endgame")
      && ["empowered_tally", "empowered_tie", ...(compactEmpower ? ["format_menu"] : []), "format_selected", "format_elimination", "endgame_elimination", "endgame_winner"].includes(candidate.kind));
    // When compactEmpower is active and choice_legible has an offered pair, pair the House
    // announcement with choice_legible BEFORE rules_reveal so it merges seamlessly into
    // the unified Empowered selection stage instead of playing as a trailing beat after instructions.
    const choiceTarget = compactEmpower
      ? matches.find(candidate => candidate.kind === "format_selected" && candidate.stage === "choice_legible" && Boolean(candidate.before.offeredFormatIds))
      : undefined;
    const candidates = choiceTarget
      ? [choiceTarget]
      : matches.filter(candidate => candidate.kind !== "format_selected" || candidate.stage === "rules_reveal" || candidate.repeatPick);
    if (candidates.length !== 1) continue;
    const target = candidates[0]!;
    if (target.source !== "format" && target.source !== "endgame") continue;
    const previousCue = result[index - 1];
    const rulesBetween = Boolean(
      choiceTarget
      && index >= 2
      && result[index - 2]?.key === target.key
      && previousCue?.kind === "format_selected"
      && previousCue.stage === "rules_reveal",
    );
    // Keep both source identities. Playback can use the narrated shot for both
    // moments when the result is directly followed by its House announcement.
    const joinsPreviousResult = !(target.kind === "format_selected" && target.stage === "rules_reveal")
      && (previousCue?.key === target.key || rulesBetween);
    const minimumDurationMs = Math.max(
      resultReadingMs(target) ?? 6000,
      target.kind === "endgame_winner" ? target.minimumDurationMs ?? 0 : 0,
    );
    const linked = {
      ...cue,
      houseResultCue: target,
      ...(joinsPreviousResult ? { joinsPreviousResult: true as const } : {}),
      ...(target.kind === "endgame_winner" ? { readingHold: target.readingHold } : {}),
      minimumDurationMs,
      baseDurationMs: Math.max(minimumDurationMs, cue.baseDurationMs),
    };
    if (rulesBetween && previousCue) {
      result[index] = previousCue;
      result[index - 1] = linked;
    } else {
      result[index] = linked;
    }
  }
  return result;
}

export function joinsHouseResult(result: PresentationCue, next: PresentationCue | undefined): boolean {
  return next?.source === "classic" && next.joinsPreviousResult === true && next.houseResultCue?.key === result.key;
}
