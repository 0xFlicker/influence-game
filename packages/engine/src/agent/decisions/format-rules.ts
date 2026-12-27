import { ruleSheetForFormat } from "../../format-pressure";
import type { LaunchFormatId } from "../../formats";
import type { FormatDecisionProvenance, PhaseContext, StrategicDecisionMetadata } from "../../game-runner.types";
import type { UUID } from "../../types";

export type FormatDecisionResult<T extends object> = T &
  FormatDecisionProvenance &
  StrategicDecisionMetadata & {
    thinking?: string;
    reasoningContext?: string;
  };

export function formatPlayersForIds(
  ctx: PhaseContext,
  ids: readonly UUID[],
  options: { excludeSelf?: boolean } = {},
): Array<{ id: UUID; name: string }> {
  return ids
    .filter((id) => !options.excludeSelf || id !== ctx.selfId)
    .map((id) => ctx.alivePlayers.find((player) => player.id === id))
    .filter((player): player is { id: UUID; name: string } => player !== undefined);
}

export function activeFormatRule(ctx: PhaseContext, formatId: LaunchFormatId): string {
  if (ctx.formatPressure?.selectedFormat === formatId && ctx.formatPressure.ruleSheetSummary) {
    return ctx.formatPressure.ruleSheetSummary;
  }
  return ruleSheetForFormat(formatId);
}

function lockedFormatRule(ctx: PhaseContext): string {
  if (ctx.formatPressure?.ruleSheetSummary) return ctx.formatPressure.ruleSheetSummary;
  const selectedFormat = ctx.formatPressure?.selectedFormat;
  return selectedFormat ? ruleSheetForFormat(selectedFormat) : "No locked format rule sheet is available.";
}

export function supplementalActiveFormatRule(ctx: PhaseContext, formatId: LaunchFormatId): string {
  return ctx.formatPressure?.selectedFormat === formatId
    ? ""
    : `Active rule sheet: ${activeFormatRule(ctx, formatId)}\n`;
}

export function supplementalLockedFormatRule(ctx: PhaseContext): string {
  return ctx.formatPressure?.ruleSheetSummary ? "" : `Active rule sheet: ${lockedFormatRule(ctx)}\n`;
}

/** Rules-legal fallbacks belong to phase runners. Here only validated model decisions are returned. */
export const ACCEPTED_FORMAT_DECISION = {
  decisionSource: "llm",
  fallbackReason: null,
} as const satisfies FormatDecisionProvenance;
