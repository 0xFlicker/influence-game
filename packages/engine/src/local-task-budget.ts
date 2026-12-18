import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createHash } from "node:crypto";
import { lock } from "proper-lockfile";
import { modelRateCard } from "./model-route-metadata";
import { EmbeddingBudgetAdmissionError } from "./seat-memory-index";
import type { ProviderAttemptIntent, ProviderAttemptRecord, ProviderExecutionHooks } from "./provider-execution";

type Currency = "openaiUsd" | "katanaCredits" | "xaiUsd" | "metaUsd" | "anthropicUsd" | "googleUsd";
type Entry = { id: string; currency: Currency; reserved: number; charged: number; state: "reserved" | "settled" | "not_dispatched"; catalogId: string; gameId?: string; inputRate?: number; outputRate?: number; continuationRounds?: number[] };
export interface LocalTaskLedger { version: 1; limits: Record<Currency, number>; prior: Record<Currency, number>; allowedGameIds: string[]; entries: Entry[]; perGameLimits?: Record<string,Partial<Record<Currency,number>>> }
const queues = new Map<string, Promise<void>>();
const CREDIT_USD = 0.0052;
const finite = (value: number) => Number.isFinite(value) && value >= 0;

export function localTaskBudgetPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const path = env.INFLUENCE_LOCAL_TASK_BUDGET;
  if (path && env.NODE_ENV === "production") throw new Error("Local task budget cannot run in production");
  return path ? resolve(path) : undefined;
}

export function localTaskBudgetIdentity(env: NodeJS.ProcessEnv = process.env): string | null {
  const path = localTaskBudgetPath(env);
  return path ? createHash("sha256").update(path).digest("hex") : null;
}

/** Cross-process lock, atomic replacement, and fail-closed persistence before dispatch. */
export async function updateLocalTaskLedger(path: string, mutate: (ledger: LocalTaskLedger) => void) {
  const previous = queues.get(path) ?? Promise.resolve();
  const pending = previous.then(async () => {
    await mkdir(dirname(path), { recursive: true });
    // A maintained heartbeat lock serializes separate gateway/game workers and
    // recovers abandoned locks after a crash. A compromised owner fails closed.
    const release = await lock(path, { realpath: false, stale: 10_000, update: 2_000,
      retries: { retries: 80, minTimeout: 50, maxTimeout: 250, randomize: true } });
    try {
      const ledger = JSON.parse(await readFile(path, "utf8")) as LocalTaskLedger;
      if (ledger.version !== 1 || !Array.isArray(ledger.entries) || !Array.isArray(ledger.allowedGameIds)) throw new Error("Invalid local task ledger");
      // Older ledgers authorize no Meta spending until explicitly allocated.
      ledger.limits.metaUsd ??= 0;
      ledger.prior.metaUsd ??= 0;
      ledger.limits.anthropicUsd ??= 0;
      ledger.prior.anthropicUsd ??= 0;
      ledger.limits.googleUsd ??= 0;
      ledger.prior.googleUsd ??= 0;
      for (const currency of ["openaiUsd", "katanaCredits", "xaiUsd", "metaUsd", "anthropicUsd", "googleUsd"] as const) {
        if (!finite(ledger.limits[currency]) || !finite(ledger.prior[currency])) throw new Error("Invalid task budget amount");
      }
      if (ledger.entries.some(e => !finite(e.reserved) || !finite(e.charged) || !(e.currency in ledger.limits))) throw new Error("Invalid task budget entry");
      mutate(ledger);
      const temporary = `${path}.${process.pid}.tmp`;
      await writeFile(temporary, JSON.stringify(ledger, null, 2), { mode: 0o600 });
      await rename(temporary, path);
    } finally { await release(); }
  });
  const settled = pending.then(() => {}, () => {});
  queues.set(path, settled);
  try { await pending; } finally { if (queues.get(path) === settled) queues.delete(path); }
}

async function reserve(path: string, entry: Entry) {
  let created = false;
  await updateLocalTaskLedger(path, ledger => {
    if (entry.gameId && !ledger.allowedGameIds.includes(entry.gameId)) throw new Error("Game is outside the authorized local task budget");
    const existing = ledger.entries.find(e => e.id === entry.id);
    if (existing?.state === "not_dispatched") throw new Error("Rejected local task attempt requires a new attempt ID");
    if (existing) return;
    const committed = ledger.prior[entry.currency] + ledger.entries.filter(e => e.currency === entry.currency).reduce((sum, e) => sum + e.charged, 0);
    if (committed + entry.reserved > ledger.limits[entry.currency]) throw new Error(`Local task ${entry.currency} allowance exhausted before dispatch`);
    const gameLimit = entry.gameId ? ledger.perGameLimits?.[entry.gameId]?.[entry.currency] : undefined;
    if (gameLimit !== undefined) {
      if (!finite(gameLimit)) throw new Error("Invalid per-game task allowance");
      const gameCommitted = ledger.entries.filter(e => e.gameId === entry.gameId && e.currency === entry.currency).reduce((sum,e) => sum+e.charged,0);
      if (gameCommitted+entry.reserved > gameLimit) throw new Error(`Local game ${entry.currency} allowance exhausted before dispatch`);
    }
    ledger.entries.push(entry);
    created = true;
  });
  return created;
}

/** onReserve has rejected before the coordinator can dispatch. Retain the receipt. */
async function rejectAdmission(path: string, id: string) {
  await updateLocalTaskLedger(path, ledger => {
    const entry = ledger.entries.find(entry => entry.id === id);
    if (!entry || entry.state !== "reserved") throw new Error("Local task admission reservation changed before rejection");
    entry.state = "not_dispatched";
    entry.charged = 0;
  });
}

async function reserveContinuation(path: string, round: number, extra: Entry) {
  let added = false;
  await updateLocalTaskLedger(path, ledger => {
    const existing = ledger.entries.find(e => e.id === extra.id);
    if (!existing || existing.state !== "reserved") {
      throw new Error(`Missing active local task reservation for continuation attempt ${extra.id}`);
    }
    if (existing.currency !== extra.currency) {
      throw new Error("Local task continuation currency mismatch");
    }
    if (existing.continuationRounds?.includes(round)) return;
    const committed = ledger.prior[existing.currency] + ledger.entries.filter(e => e.currency === existing.currency).reduce((sum, e) => sum + e.charged, 0);
    if (committed + extra.reserved > ledger.limits[existing.currency]) {
      throw new Error(`Local task ${existing.currency} allowance exhausted before dispatch`);
    }
    const gameLimit = existing.gameId ? ledger.perGameLimits?.[existing.gameId]?.[existing.currency] : undefined;
    if (gameLimit !== undefined) {
      if (!finite(gameLimit)) throw new Error("Invalid per-game task allowance");
      const gameCommitted = ledger.entries.filter(e => e.gameId === existing.gameId && e.currency === existing.currency).reduce((sum, e) => sum + e.charged, 0);
      if (gameCommitted + extra.reserved > gameLimit) {
        throw new Error(`Local game ${existing.currency} allowance exhausted before dispatch`);
      }
    }
    existing.reserved += extra.reserved;
    existing.charged += extra.reserved;
    existing.continuationRounds = [...(existing.continuationRounds ?? []), round];
    added = true;
  });
  return added;
}

async function rollbackContinuation(path: string, id: string, round: number, amount: number) {
  await updateLocalTaskLedger(path, ledger => {
    const entry = ledger.entries.find(e => e.id === id);
    if (!entry || entry.state !== "reserved") throw new Error("Local task continuation reservation changed before rejection");
    entry.reserved = Math.max(0, entry.reserved - amount);
    entry.charged = Math.max(0, entry.charged - amount);
    entry.continuationRounds = (entry.continuationRounds ?? []).filter(r => r !== round);
  });
}

function textReservation(intent: ProviderAttemptIntent): Entry {
  const catalogId = intent.preparedRequest.catalogId;
  const body = intent.preparedRequest.body as Record<string, unknown>;
  if (!catalogId || !body || typeof body !== "object") throw new Error("Task budget requires a catalog and bounded request");
  const provider = catalogId.split(":")[0];
  // xAI's visible-output cap does not bound billable reasoning. Until a native
  // total-token ceiling is verified, never pretend a finite task budget is safe.
  if (provider === "xai") throw new Error("Local xAI evaluation requires a verified total reasoning-token spending bound");
  if (!["openai", "katana", "anthropic", "google"].includes(provider!) && catalogId !== "meta-muse:muse-spark-1.3-contributor" && catalogId !== "meta-muse:muse-ember-1.1") throw new Error(`Task budget rejects provider ${provider}`);
  const card = modelRateCard(catalogId);
  if (!card) throw new Error(`Task budget rejects unpriced model ${catalogId}`);
  const rows = [card.rates, ...(card.rates.tiers ?? [])];
  // Twice the most expensive documented tier; no cache or Flex discount.
  const inputRate = 2 * Math.max(...rows.flatMap(r => [r.inputPer1M, r.cachedInputPer1M, r.cacheWriteInputPer1M ?? 0]));
  const outputRate = 2 * Math.max(...rows.map(r => r.outputPer1M));
  const generationConfig = body.generation_config && typeof body.generation_config === "object" && !Array.isArray(body.generation_config)
    ? body.generation_config as Record<string, unknown>
    : undefined;
  const output = body.max_output_tokens ?? body.max_completion_tokens ?? body.max_tokens ?? generationConfig?.max_output_tokens;
  if (typeof output !== "number" || !Number.isSafeInteger(output) || output <= 0) throw new Error("Task budget requires an explicit output token limit");
  const input = Buffer.byteLength(JSON.stringify(body)) + 16_384;
  const usd = Math.max(card.minimumUsd ?? 0, (input * inputRate + output * outputRate) / 1_000_000) + (card.roundingUsd ?? 0);
  const currency = provider === "katana" ? "katanaCredits" : provider === "meta-muse" ? "metaUsd" : provider === "anthropic" ? "anthropicUsd" : provider === "google" ? "googleUsd" : "openaiUsd";
  const amount = currency === "katanaCredits" ? Math.ceil(usd / CREDIT_USD * 10) / 10 : usd;
  return { id: intent.attemptId, currency, reserved: amount, charged: amount, state: "reserved", catalogId,
    gameId: intent.coordinate.gameId, inputRate, outputRate };
}

async function settleText(path: string, record: ProviderAttemptRecord) {
  await updateLocalTaskLedger(path, ledger => {
    const entry = ledger.entries.find(e => e.id === record.attemptId);
    if (!entry || entry.state === "settled") return;
    if (entry.state === "not_dispatched") throw new Error("Undispatched local task attempt cannot have a provider receipt");
    const accounting = record.accounting, usage = accounting?.usage;
    const actual = (accounting?.actualCostMicrousd ?? 0) / 1_000_000;
    if (!finite(actual)) throw new Error("Invalid task receipt");
    const native = entry.currency === "katanaCredits" && accounting?.providerNativeUnit === "katana_credit" ? Number(accounting.providerNativeAmount) : 0;
    if (!finite(native)) throw new Error("Invalid Katana credit receipt");
    if (accounting?.partialUsage || !usage || usage.promptTokens === undefined || usage.completionTokens === undefined) {
      // Missing or partial multi-round tokens never erase a known provider charge or release the reservation.
      entry.charged = Math.max(entry.charged, entry.currency === "katanaCredits" ? actual / CREDIT_USD : actual, native);
      return;
    }
    if (![usage.promptTokens, usage.completionTokens, usage.reasoningTokens ?? 0].every(finite)) throw new Error("Invalid task usage");
    const usd = (usage.promptTokens * entry.inputRate! + Math.max(usage.completionTokens, usage.reasoningTokens ?? 0) * entry.outputRate!) / 1_000_000;
    let charged = Math.max(usd, actual);
    if (entry.currency === "katanaCredits") {
      charged = Math.max(Math.ceil(charged / CREDIT_USD * 10) / 10 + 0.1, native);
    }
    entry.charged = charged;
    entry.state = "settled";
  });
}

export function withLocalTaskBudget(base: ProviderExecutionHooks, env: NodeJS.ProcessEnv = process.env): ProviderExecutionHooks {
  const path = localTaskBudgetPath(env);
  if (!path) return base;
  const newHolds = new WeakSet<ProviderAttemptIntent>();
  return { ...base,
    onReserve: async intent => {
      const created = await reserve(path, textReservation(intent));
      try {
        await base.onReserve?.(intent);
        if (created) newHolds.add(intent);
      }
      catch (error) {
        // A pre-existing hold may describe an uncertain dispatch. Only this
        // invocation's new reservation is proven safe to release.
        if (created) await rejectAdmission(path, intent.attemptId);
        throw error;
      }
    },
    ...(base.onReleaseUndispatched && {
      onReleaseUndispatched: async (intent: ProviderAttemptIntent) => {
        await base.onReleaseUndispatched!(intent);
        if (newHolds.delete(intent)) await rejectAdmission(path, intent.attemptId);
      },
    }),
    onReserveContinuation: async continuation => {
      const extra = textReservation(continuation);
      const added = await reserveContinuation(path, continuation.round, extra);
      try { await base.onReserveContinuation?.(continuation); }
      catch (error) {
        if (added) await rollbackContinuation(path, continuation.attemptId, continuation.round, extra.reserved);
        throw error;
      }
    },
    onTerminal: async record => { const result = await base.onTerminal?.(record); await settleText(path, record); return result; },
  };
}

export interface LocalTaskAudioBudgetOptions {
  provider?: "xai" | "google";
  serviceTier?: "flex" | "standard" | "batch";
  env?: NodeJS.ProcessEnv;
}

/** Charge every TTS dispatch, including retries and uncertain responses, in full. */
export async function reserveLocalTaskAudio(
  id: string,
  text: string,
  gameId: string,
  envOrOptions: NodeJS.ProcessEnv | LocalTaskAudioBudgetOptions = process.env,
) {
  const isOptions =
    envOrOptions !== process.env
    && typeof envOrOptions === "object"
    && envOrOptions !== null
    && ("provider" in envOrOptions || "serviceTier" in envOrOptions || "env" in envOrOptions);
  const options: LocalTaskAudioBudgetOptions = isOptions
    ? (envOrOptions as LocalTaskAudioBudgetOptions)
    : { env: envOrOptions as NodeJS.ProcessEnv };
  const path = localTaskBudgetPath(options.env ?? process.env);
  if (!path) return;
  const provider = options.provider ?? "xai";
  const bytes = Buffer.byteLength(text);
  if (provider === "google") {
    // 2x conservative ceiling against Jan 1, 2027 standard/flex Gemini 3.8 Flash TTS rates.
    const usdPerMillionBytes = options.serviceTier === "standard" ? 80 : 40;
    const amount = (bytes * usdPerMillionBytes) / 1_000_000;
    await reserve(path, {
      id,
      gameId,
      catalogId: "google:gemini-3.8-flash-tts",
      currency: "googleUsd",
      reserved: amount,
      charged: amount,
      state: "reserved",
    });
    return;
  }
  // UTF-8 bytes conservatively cover character billing, including all delivery markup.
  const amount = (bytes * 30) / 1_000_000;
  await reserve(path, { id, gameId, catalogId: "xai:tts", currency: "xaiUsd", reserved: amount, charged: amount, state: "reserved" });
}

const KNOWN_EMBEDDING_RATES_PER_1M: Record<string, number> = {
  "google:gemini-embedding-2": 0.20,
};

/** Reserve conservative `googleUsd` allowance before dispatching a Gemini memory-embedding batch. */
export async function reserveLocalTaskEmbedding(input: {
  id: string;
  gameId: string;
  catalogId: string;
  texts: readonly string[];
  env?: NodeJS.ProcessEnv;
}): Promise<{ reserved: boolean; releaseOnAdmissionReject: () => Promise<void> }> {
  const path = localTaskBudgetPath(input.env);
  if (!path) {
    return { reserved: false, releaseOnAdmissionReject: async () => {} };
  }
  const provider = input.catalogId.split(":")[0];
  if (provider !== "google") {
    throw new Error(`Task budget rejects embedding provider ${provider}`);
  }
  const baseInputPer1M =
    modelRateCard(input.catalogId)?.rates.inputPer1M
    ?? KNOWN_EMBEDDING_RATES_PER_1M[input.catalogId];
  if (baseInputPer1M === undefined) {
    throw new Error(`Task budget rejects unpriced embedding model ${input.catalogId}`);
  }
  // Twice documented input rate + framing margin, matching textReservation's safety bound.
  const inputRate = 2 * baseInputPer1M;
  const inputTokens = Buffer.byteLength(JSON.stringify(input.texts), "utf8") + 1_024;
  const usd = (inputTokens * inputRate) / 1_000_000;
  try {
    const created = await reserve(path, {
      id: input.id,
      gameId: input.gameId,
      catalogId: input.catalogId,
      currency: "googleUsd",
      reserved: usd,
      charged: usd,
      state: "reserved",
      inputRate,
      outputRate: 0,
    });
    return {
      reserved: created,
      releaseOnAdmissionReject: async () => {
        if (created) await rejectAdmission(path, input.id);
      },
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (
      msg.includes("allowance exhausted before dispatch")
      || msg.includes("outside the authorized local task budget")
      || msg.includes("requires a new attempt ID")
    ) {
      throw new EmbeddingBudgetAdmissionError(msg, { cause: error });
    }
    throw error;
  }
}

/** Settle a reserved Gemini memory-embedding batch from reported promptTokens (ambiguous failures keep full hold). */
export async function settleLocalTaskEmbedding(input: {
  id: string;
  promptTokens?: number;
  env?: NodeJS.ProcessEnv;
}): Promise<void> {
  const path = localTaskBudgetPath(input.env);
  if (!path) return;
  await updateLocalTaskLedger(path, ledger => {
    const entry = ledger.entries.find(e => e.id === input.id);
    if (!entry || entry.state === "settled") return;
    if (entry.state === "not_dispatched") {
      throw new Error("Undispatched local task attempt cannot have a provider receipt");
    }
    if (input.promptTokens === undefined) {
      return;
    }
    if (!finite(input.promptTokens)) throw new Error("Invalid task usage");
    entry.charged = (input.promptTokens * entry.inputRate!) / 1_000_000;
    entry.state = "settled";
  });
}
