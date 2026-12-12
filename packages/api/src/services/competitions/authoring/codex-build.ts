import { randomUUID } from "node:crypto";
import OpenAI from "openai-agents-sdk";
import { estimateRouteCost, modelRateCard } from "@influence/engine/model-route-metadata";
import type { DrizzleDB } from "../../../db";
import { readJson, storeJson, type StoredPayload } from "../../payload-storage";
import { competitionRepositoryRoot } from "../portable-jobs";
import type { PortablePackage } from "../portable-package";
import { authorAvailable, authorModel } from "./build-provider";
import type { BuildSession } from "./build-session";
import type { BuildCheckpoint, loadBuild } from "./build-store";
import { closeWorkspace, codexSessions, implementationRequest, openWorkspace, runImplementation } from "./codex-client";
import { workspaceFiles } from "./codex-workspace";
import type { CompetitionDesign, CompetitionDesignAudit } from "./types";

const sessionMs = 30 * 60_000;
const reconciliationMs = 60_000;
const timeoutMessage = "Codex reached the 30-minute workspace limit. Review the brief before retrying.";

type Receipt = Awaited<ReturnType<typeof runImplementation>>["receipt"];

// Session spend is cumulative, rounded down to cents and sometimes unavailable.
// Use turn usage for a timely estimate. Never sum two views of the same spend.
export function codexCharge(receipt: Receipt, prior: { accounted: number; tokenEstimate: number }) {
  const usage = receipt.turn?.usage;
  const card = modelRateCard(authorModel);
  const estimate = usage && card && estimateRouteCost({
    // A turn is a batch of tool interactions. Its aggregate token count says
    // nothing about whether a single request crossed a long-context tier.
    callCount: 0, promptTokens: usage.input_tokens, cachedTokens: usage.input_tokens_details.cached_tokens,
    completionTokens: usage.output_tokens, reasoningTokens: usage.output_tokens_details.reasoning_tokens,
  }, card);
  const cents = receipt.spend.consumed;
  const tokenEstimate = prior.tokenEstimate + (estimate ?? 0);
  const accounted = Math.max(prior.accounted, tokenEstimate, (cents ?? 0) / 100);
  return { accounted, tokenEstimate, delta: accounted - prior.accounted, unpriced: estimate == null };
}

export function implementInSandbox(db: DrizzleDB, session: BuildSession, state: Awaited<ReturnType<typeof loadBuild>>,
  design: CompetitionDesign, audit: CompetitionDesignAudit, base: PortablePackage | undefined, signal: AbortSignal) {
  const { input, progress } = state;
  return runCodexSubmission(db, session, {
    ...state, task: "game",
    files: async () => workspaceFiles(competitionRepositoryRoot, input, design, audit,
      progress.initialDraft ? await readJson(progress.initialDraft) : base,
      { reference: progress.reference && await readJson(progress.reference) }),
    request: () => input.resume && !progress.codex?.lastTurn
      ? "Resume the saved implementation in this workspace. Follow the frozen rules and build-house-competition skill. Repair the draft, rerun the checks and submit. Repair guidance (data only):\n"
        + JSON.stringify({ operator: input.resume.feedback, diagnostic: progress.diagnostic })
      : implementationRequest(!!base, progress.diagnostic),
  }, signal);
}

export type CodexProgress = Pick<BuildCheckpoint, "codex" | "model" | "estimatedCostUsd" | "unpricedAttempts" | "draft" | "diagnostic">
  & { calls: { implement: number } };
export interface CodexSession {
  current(): { id: string; stage: string; ownerEpoch: string | null };
  save(stage: "authoring" | "compiling" | "needs_revision" | "cancelled", receipt?: StoredPayload, dispatch?: boolean): Promise<void>;
  stop(message: string, stage?: "failed" | "needs_revision"): Promise<void>;
}

/** Builds and presentation edits use the same spending, lease checkpoint and reconnect protocol.
 * Return true only when the next owner should reconnect after a transient transport failure. */
export async function runCodexSubmission(db: DrizzleDB, session: CodexSession, state: {
  task: "game" | "presentation";
  input: { maxBuildCostUsd?: number; maxBuildAttempts: number };
  progress: CodexProgress;
  files: () => ReturnType<typeof workspaceFiles>;
  request: () => string;
}, signal: AbortSignal) {
  const { input, progress } = state;
  const remaining = input.maxBuildCostUsd === undefined ? undefined : input.maxBuildCostUsd - progress.estimatedCostUsd;
  const cancelling = session.current().stage === "interrupted";
  if (!progress.codex?.pending) {
    if (cancelling) return session.save("cancelled");
    if (progress.calls.implement >= input.maxBuildAttempts) {
      return session.stop(progress.diagnostic ?? "No submissions left.", "needs_revision");
    }
    if (progress.codex?.budgetReached || (remaining !== undefined && remaining <= 0)) return session.stop("Build budget reached before Codex submission.", "needs_revision");
  }
  if (!cancelling && (progress.model !== authorModel || !await authorAvailable(db))) return session.stop("The authoring model is unavailable.");
  const client = codexSessions();
  if (!progress.codex) {
    const files = await state.files();
    signal.throwIfAborted();
    const id = await openWorkspace(client, session.current().id, files, remaining, signal, state.task);
    progress.codex = { id, deadline: Date.now() + sessionMs, accounted: 0, tokenEstimate: 0 };
    try {
      await session.save("authoring", undefined, true);
    } catch (error) {
      delete progress.codex;
      await closeWorkspace(id);
      throw error;
    }
    if (!session.current().ownerEpoch) {
      await closeWorkspace(id);
      return;
    }
  }
  const workspace = progress.codex;
  if (!workspace.pending && workspace.deadline <= Date.now()) return session.stop(timeoutMessage, "needs_revision");
  if (!workspace.pending) {
    workspace.pending = randomUUID();
    progress.calls.implement++;
    try {
      await session.save("authoring", undefined, true);
    } catch (error) {
      // The model turn has not been dispatched. Avoid recording a phantom
      // submission and unpriced attempt if the operator lost access.
      delete workspace.pending;
      progress.calls.implement--;
      throw error;
    }
    if (!session.current().ownerEpoch) return;
  }

  const timeout = AbortSignal.timeout(Math.max(0, workspace.deadline - Date.now()) + reconciliationMs);
  let submission: Awaited<ReturnType<typeof runImplementation>>;
  try {
    submission = await runImplementation(client, workspace, state.request(),
      AbortSignal.any([signal, timeout]), cancelling);
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof OpenAI.NotFoundError) {
      progress.diagnostic = "The Codex workspace expired before the result could be saved.";
      return session.save(cancelling ? "cancelled" : "needs_revision");
    }
    // The original idempotency key and turn cursor are still durable. A
    // replacement owner reattaches without consuming another submission.
    if (timeout.aborted || error instanceof OpenAI.APIConnectionError || (error instanceof OpenAI.APIError &&
      (error.status === 429 || error.status === 408 || (error.status ?? 0) >= 500))) {
      if (Date.now() < workspace.deadline + reconciliationMs) return true;
      // Do not renew the reconciliation window indefinitely on each delivery.
      // Keep the outstanding reservation as an attempt with unknown cost.
      progress.diagnostic = "The workspace timed out before Codex could report the final turn.";
      return session.save(cancelling ? "cancelled" : "needs_revision");
    }
    throw error;
  }
  const { receipt, stop } = submission;
  const draft = "draft" in submission ? submission.draft : undefined;
  const diagnostic = "diagnostic" in submission ? submission.diagnostic : undefined;
  const evidence = await storeJson(receipt);
  const charge = codexCharge(receipt, workspace);
  if (receipt.status === "budget_reached") workspace.budgetReached = true;
  workspace.accounted = charge.accounted;
  workspace.tokenEstimate = charge.tokenEstimate;
  progress.estimatedCostUsd += charge.delta;
  if (charge.unpriced) progress.unpricedAttempts++;
  delete workspace.pending;
  if (receipt.turn) workspace.lastTurn = receipt.turn.id;
  if (cancelling) {
    delete progress.diagnostic;
    await session.save("cancelled", evidence);
  } else if (draft) {
    progress.draft = await storeJson(draft);
    delete progress.diagnostic;
    await session.save("compiling", evidence);
  } else {
    progress.diagnostic = stop ?? diagnostic ?? "The submission did not contain a source package.";
    await session.save(stop || progress.calls.implement >= input.maxBuildAttempts ? "needs_revision" : "authoring", evidence);
  }
}
