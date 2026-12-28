import { ruleSheetForFormat } from "../../format-pressure";
import { formatSurfaceId } from "../../format-vocabulary";
import { displayNameForFormat, getFormatRegistration, type LaunchFormatId } from "../../formats";
import type { PhaseContext } from "../../game-runner.types";
import { Phase, type UUID } from "../../types";

function formatVisibilityGuidance(formatId: LaunchFormatId): string {
  if (formatId === "safety_bounce") {
    return "Safety Bounce pointers are public as they happen; the final exit ballot is sealed until the House reveal.";
  }
  return "This format's ballot is sealed until the House reveal.";
}

export function buildFormatPressureSection(ctx: PhaseContext): string {
  const pressure = ctx.formatPressure;
  if (!pressure) return "";
  const offeredNames =
    pressure.offeredFormatNames?.length === 2
      ? pressure.offeredFormatNames
      : pressure.offeredFormats.map((id) => displayNameForFormat(id));
  if (!pressure.selectedFormat) {
    return `## Current Format Pressure
- Empowered chooser: ${pressure.empoweredName}
- Offered formats: ${offeredNames.join(" vs ")} (format ids: ${pressure.offeredFormats.map(formatSurfaceId).join(", ")})
- No format is locked yet. Treat plans for either offered format as contingent until the empowered player chooses. Prefer full public names in speech.`;
  }

  const lockedName = pressure.selectedFormatName ?? displayNameForFormat(pressure.selectedFormat);
  const saveOrExitGuidance =
    pressure.selectedFormat === "save_or_eliminate" && ctx.phase === Phase.FORMAT_MINGLE
      ? `\n\n## Save-or-Exit Coordination
- Each remaining contestant has one sealed ballot for one action (SAVE or EXIT) and one target.
- A reciprocal SAVE uses both partners' ballots. Any EXIT in the same plan must come from a different contestant.`
      : "";
  // Ballot requests receive this same guidance from the sealed decision surface.
  const shortListGuidance =
    pressure.selectedFormat === "vote_bomb" && ctx.phase !== Phase.FORMAT_RESOLVE
      ? `\n\n## The Short List Coordination\n${getFormatRegistration("vote_bomb").decision.strategyGuidance}`
      : "";
  const board = pressure.bounceBoard;
  const names = (ids: UUID[]) =>
    ids.map((id) => ctx.alivePlayers.find((player) => player.id === id)?.name ?? id).join(", ");
  const bounceGuidance = board
    ? `\n\n## Safety Bounce board\nSafe: ${names(board.safe)}\nVulnerable: ${names(board.vulnerable)}\nUnclassified: ${names(board.unclassified)}\n${
        board.unclassified.length === 0
          ? board.vulnerable.length === 1
            ? "Classification is complete. The sole vulnerable player exits automatically; there is no ballot."
            : `${board.safe.includes(ctx.selfId) ? "You are safe from elimination this round. Use Mingle to decide whom to vote against and negotiate support or commitments." : "You are vulnerable and can exit this round. Use Mingle to build support, discourage elimination votes against you, and coordinate alternatives."} All living players vote to eliminate one of the vulnerable players; the highest total exits. ${pressure.empoweredName} breaks an exit tie.`
          : "The chain is still running; only unclassified players can be picked."
      }`
    : "";
  return `## Current Format Pressure
- Locked round format: ${lockedName} (format id: ${formatSurfaceId(pressure.selectedFormat)})
- Empowered chooser and format tiebreaker: ${pressure.empoweredName}
- Active rule sheet: ${pressure.ruleSheetSummary ?? ruleSheetForFormat(pressure.selectedFormat)}
- Visibility: ${formatVisibilityGuidance(pressure.selectedFormat)}
Use only this locked format for the current round. Prefer the full public name in speech. Do not import rules from an unselected format or the retired default Power-to-Council loop.${saveOrExitGuidance}${shortListGuidance}${bounceGuidance}`;
}

export function buildRestrictedHistoryLegalitySection(ctx: PhaseContext): string {
  if (ctx.formatPressure?.selectedFormat !== "restricted_history") return "";
  const legality = ctx.restrictedHistoryLegality;
  if (!legality) {
    throw new Error(`Restricted History prompt context missing for ${ctx.selfId}`);
  }
  const priorTargets = legality.priorTargetNames.length > 0 ? legality.priorTargetNames.join(", ") : "none";
  const legalTargets =
    legality.legalTargetNames.length > 0
      ? legality.legalTargetNames.join(", ")
      : "none (your ballot will be forfeited)";
  return `## Restricted History Legal Ledger (authoritative)
- This ledger is specific to you. Other players may have different legal and unavailable targets; do not infer their eligibility from yours.
- Previous EXIT-ballot targets, unavailable this round: ${priorTargets}
- Only legal remaining ballot targets this round: ${legalTargets}
- Do not promise, coordinate, or describe an unavailable target as your ballot.
- If the legal list is empty, your ballot is forfeited; do not invent a target.`;
}

export function buildGameRulesSection(ctx: PhaseContext): string {
  if (ctx.phase === Phase.COUNCIL) {
    return `## Council Vote Rules
- This is not the standard empower vote.
- The only exit choices are the two current Council candidates.
- Council candidates do not cast Council votes.
- The empowered player's Council choice is tiebreaker-only when applicable; it is not a normal ballot.`;
  }
  if (ctx.phase === Phase.POWER) {
    return `## Power Rules
- The standard Vote has resolved; the Empowered contestant now chooses pass, protect/shield, or an available exit action.
- The exposure bench has already resolved the initial Council pair when expose votes can do so.
- Protecting/shielding a current candidate removes them from Council danger. Replacement comes from the remaining exposure bench first; all-player fallback applies only when the bench cannot fill the slot.
- This is not the standard empower vote.`;
  }
  if ((ctx.phase === Phase.MINGLE || ctx.phase === Phase.POST_VOTE_MINGLE) && ctx.postVotePressure) {
    // Classic post-vote pressure path only (not format-kernel default). EXPOSE language kept for legacy classic lane.
    return `## Post-Vote Mingle Rules
- The standard Vote is locked and revealed. Do not cast another empower ballot in Mingle.
- Mingle rooms are private: only current room occupants hear current room messages.
- Use the revealed vote and pressure state to bargain, explain, count votes, seek protection, redirect danger, or stay guarded with a reason.`;
  }
  if (ctx.phase === Phase.FORMAT_MINGLE && ctx.formatPressure?.selectedFormat) {
    return `## Locked Format Mingle Rules
- Current Format Pressure below is the only active format rule sheet.
- Mingle rooms are private: only current room occupants hear current room messages.
- Coordinate legal actions and name real targets under the locked rule sheet. Do not pressure the empowered player for a retired Power ceremony.`;
  }
  if (ctx.phase === Phase.FORMAT_MENU || ctx.phase === Phase.FORMAT_PICK) {
    return `## Format Pick Rules
- The empower tally selected the format chooser, not an immune player.
- The House offers exactly two named formats. No format is locked until the empowered player chooses.
- Any plan for an offered format remains contingent until that choice is accepted.
- Prefer full public names (Save-or-Exit, The Short List, Safety Bounce) in speech; structured responses use snake_case ids.`;
  }
  if (ctx.phase === Phase.VOTE) {
    return `## Standard Vote Rules
- Cast one empower vote: who chooses the round format and who breaks format exit ties.
- Self-empower is illegal: empower another remaining contestant only.
- No one has won this vote's empowerment yet, no format is locked, and empowerment does not grant immunity.
- Optimize for *who* should hold the chooser seat. Do not invent a format menu before House offers it.
- Empower votes are public after Vote resolves. Everyone can use the revealed empower record as social evidence.`;
  }
  return `## Game Rules
- Standard Vote is one empower ballot. Empower selects the round-format chooser and format tiebreaker.
- The round exit is resolved only by the locked format after the format pick.
- Empower votes are public after Vote resolves. Everyone can use the revealed empower record as social evidence.
- When the House offers two named formats after the empower vote, the empowered player chooses alone. There is no group discussion, consultation, or approval between the vote and the choice. Prefer full public format names in speech.
- Empowerment is not immunity. The Empowered contestant still participates and can exit under the locked format.
- After the pick, Mingle rooms are private and the locked format's own rules resolve the exit.
- Pre-pick: prioritize people (trust, threats, empower plans). Format math only after the menu or lock is real.`;
}

export function buildCurrentStakesSection(ctx: PhaseContext): string {
  const formatPressure = ctx.formatPressure;
  const classicDecisionPhase =
    !formatPressure &&
    (((ctx.phase === Phase.MINGLE || ctx.phase === Phase.POST_VOTE_MINGLE) && Boolean(ctx.postVotePressure)) ||
      ctx.phase === Phase.POWER ||
      ctx.phase === Phase.REVEAL ||
      ctx.phase === Phase.PRE_COUNCIL_HUDDLE ||
      ctx.phase === Phase.COUNCIL);
  const pressure = classicDecisionPhase ? ctx.postVotePressure : undefined;
  const selfPressure = pressure?.players.find((player) => player.id === ctx.selfId);
  const statusLine = selfPressure
    ? `- Your immediate risk status: ${
        selfPressure.status === "locked_at_risk"
          ? "you are locked into the council danger lane by expose votes"
          : selfPressure.status === "empowered_selected"
            ? "you are in the council danger lane because the empowered player selected you"
            : selfPressure.status === "current_at_risk"
              ? "you are currently in the council danger lane"
              : selfPressure.status === "replacement_risk"
                ? "you could enter danger from the remaining exposure bench if the empowered player grants a shield"
                : selfPressure.status === "fallback_risk"
                  ? "you could enter danger only if all-player fallback opens"
                  : selfPressure.status === "selectable_exposed"
                    ? "you received expose votes and are selectable if unresolved pressure opens"
                    : selfPressure.status === "empowered"
                      ? "you are empowered and will decide the Power ceremony"
                      : "you are not currently in the council danger lane"
      }`
    : "";

  const nextPowerLine = pressure
    ? `- Next major decision: Power. ${pressure.empowered.name} can pass, protect/shield a contestant to change who faces Council, or use an available exit action.`
    : "";
  const formatLine = formatPressure
    ? formatPressure.selectedFormat
      ? `- Locked format: ${formatPressure.selectedFormatName ?? displayNameForFormat(formatPressure.selectedFormat)}. Play only its legal actions and visibility rules.`
      : `- No format is locked. ${formatPressure.empoweredName} will choose between ${(formatPressure.offeredFormatNames ?? formatPressure.offeredFormats.map((id) => displayNameForFormat(id))).join(" and ")}; keep branches contingent.`
    : "";

  const phaseObjective: Partial<Record<Phase, string>> = {
    [Phase.INTRODUCTION]: "Introduce a human persona. Do not play strategy out loud yet.",
    [Phase.LOBBY]:
      "Public table talk before voting. Build cover, test reads, create reasons people might empower someone.",
    [Phase.MINGLE_I]:
      "Form or respond to official named-alliance proposals before the vote. Prioritize people and trust; format math waits for House's pair.",
    [Phase.PRE_VOTE_HUDDLE]:
      "Coordinate people and empower plans inside the alliance huddle — who to empower, who is a threat, what heat is real.",
    // EXPOSE REMOVED from VOTE phase objective (format-kernel).
    [Phase.VOTE]:
      "Cast the empower ballot. Empower chooses who picks the round format and breaks format exit ties.",
    [Phase.FORMAT_MENU]:
      "Read the two House-offered formats by full public name without inventing a locked choice.",
    [Phase.FORMAT_PICK]: "Choose one offered format. The choice grants no immunity.",
    [Phase.FORMAT_MINGLE]:
      "Build a concrete vote bloc under the locked format: room negotiation, official named-alliance action, then scarce huddle commitments.",
    [Phase.FORMAT_RESOLVE]: "Take the current legal action under the locked round format.",
    [Phase.MINGLE]:
      "Private room dealmaking after the vote. Use the room to pitch, probe, trade information, redirect targets, or decide who deserves protection.",
    [Phase.POST_VOTE_MINGLE]:
      "Private room dealmaking after the public vote reveal. Use receipts and pressure to repair, betray, bargain, or redirect danger.",
    [Phase.POWER]:
      "The Empowered contestant resolves the round's pressure by passing, protecting/shielding, or using exit when available.",
    [Phase.REVEAL]: "The Power outcome is becoming public. React to what changed and who is newly vulnerable.",
    [Phase.PRE_COUNCIL_HUDDLE]: formatPressure?.selectedFormat
      ? `Coordinate legal commitments under locked ${formatPressure.selectedFormatName ?? displayNameForFormat(formatPressure.selectedFormat)} inside the active alliance huddle.`
      : "Coordinate inside House-scheduled active alliance huddles before Council.",
    [Phase.COUNCIL]:
      "Council decides which candidate leaves. Survive, secure votes, justify your target, or manage jury risk.",
    [Phase.DIARY_ROOM]:
      "Private producer-facing reflection. Be candid about strategy, fear, deals, and what you will do next.",
  };

  const goodPlayGuidance = classicDecisionPhase
    ? "Choose the move your personality would actually make, but stay aware of who has classic Power, who is exposed, who can be protected, and who may need a deal."
    : "Choose the move your personality would actually make, but stay aware of who chooses the format, which actions are public or sealed, who is legally vulnerable, and what commitments may matter.";

  return `## Current Stakes
- Phase objective: ${phaseObjective[ctx.phase] ?? "Advance your position while staying faithful to your personality and current evidence."}
${statusLine}
${nextPowerLine}
${formatLine}
- Good play is not forced aggression. ${goodPlayGuidance}`;
}
