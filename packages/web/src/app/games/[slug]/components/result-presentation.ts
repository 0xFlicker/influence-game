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
    // A rules-reveal stage is the final selected-format frame, not the preceding menu reveal.
    const candidates = matches.filter(candidate => candidate.kind !== "format_selected" || candidate.stage === "rules_reveal" || candidate.repeatPick);
    if (candidates.length !== 1) continue;
    const target = candidates[0]!;
    if (target.source !== "format" && target.source !== "endgame") continue;
    // Keep both source identities. Playback can use the narrated shot for both
    // moments when the result is directly followed by its House announcement.
    const joinsPreviousResult = !(target.kind === "format_selected" && target.stage === "rules_reveal")
      && result[index-1]?.key === target.key;
    const minimumDurationMs = Math.max(
      resultReadingMs(target) ?? 6000,
      target.kind === "endgame_winner" ? target.minimumDurationMs ?? 0 : 0,
    );
    result[index] = {...cue, houseResultCue: target, ...(joinsPreviousResult && {joinsPreviousResult:true}),
      ...(target.kind === "endgame_winner" && {readingHold: target.readingHold}),
      minimumDurationMs, baseDurationMs: Math.max(minimumDurationMs, cue.baseDurationMs)};
  }
  return result;
}

export function joinsHouseResult(result: PresentationCue, next: PresentationCue | undefined): boolean {
  return next?.source === "classic" && next.joinsPreviousResult === true && next.houseResultCue?.key === result.key;
}
