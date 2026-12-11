import { eq } from "drizzle-orm";
import { schema, type DrizzleDB } from "../db/index.js";
import {
  PLAYER_VOICES,
  XAI_VOICE_CATALOG_VERSION,
  assignPlayerVoice,
  playerVoiceById,
  type VoiceProvider,
} from "@influence/engine/voice-catalog";
import {
  AudioProviderFailure,
  generateClipAudio,
  measureAudio,
  type AudioProvider,
} from "./audio-provider.js";
import { audioRecipe } from "./audio-source.js";
import { readJson, readPayload, storeBinary, storeJson } from "./payload-storage.js";

export const VOICE_SAMPLE_TEXT =
  "Every promise matters. Let's see who keeps theirs.";

/** Preserve historical xAI sample IDs while versioning Google samples independently. */
export const voiceSampleId = (voiceId: string) => {
  const entry = playerVoiceById(voiceId);
  if (!entry || entry.provider === "xai") {
    return `${XAI_VOICE_CATALOG_VERSION}:gameplay-v1:${voiceId}`;
  }
  return `${entry.auditionVersion}:${entry.id}`;
};

const MAX_RETRYABLE_ATTEMPTS = 6;
const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function isUnbilledRateLimitFailure(
  evidenceRef: typeof schema.voiceSamples.$inferSelect["evidence"],
): Promise<boolean> {
  if (!evidenceRef) return false;
  try {
    const doc = await readJson(evidenceRef);
    const failure = doc && typeof doc === "object" ? (doc as Record<string, unknown>).failure : null;
    return Boolean(failure && typeof failure === "object" && (failure as Record<string, unknown>).status === 429);
  } catch {
    return false;
  }
}

/** Explicit operator preparation only; readers never dispatch speech generation. */
export async function prepareVoiceSamples(
  db: DrizzleDB,
  options?: {
    provider?: VoiceProvider;
    audioProvider?: AudioProvider;
    sleepMs?: (ms: number) => Promise<void>;
    log?: (message: string) => void;
  },
) {
  const synthesize = options?.audioProvider ?? generateClipAudio;
  const sleep = options?.sleepMs ?? defaultSleep;
  const log = options?.log ?? console.log;
  const targets = options?.provider
    ? PLAYER_VOICES.filter((voice) => voice.provider === options.provider)
    : PLAYER_VOICES;

  for (const [index, voice] of targets.entries()) {
    const id = voiceSampleId(voice.id);
    const [existing] = await db
      .select()
      .from(schema.voiceSamples)
      .where(eq(schema.voiceSamples.id, id));
    if (existing?.status === "ready") continue;
    if (existing) {
      const canResume429 =
        existing.status === "needs_reconciliation"
        && await isUnbilledRateLimitFailure(existing.evidence);
      if (!canResume429) {
        throw new Error(
          `Voice sample ${voice.id} needs reconciliation before another request`,
        );
      }
      await db
        .update(schema.voiceSamples)
        .set({ status: "running" })
        .where(eq(schema.voiceSamples.id, id));
    } else {
      await db.insert(schema.voiceSamples).values({ id, status: "running" });
    }

    const recipe = audioRecipe(
      {
        momentId: id,
        speakerId: null,
        text: VOICE_SAMPLE_TEXT,
        synthesisText: VOICE_SAMPLE_TEXT,
        context: "speech",
        eventSequence: 0,
        audiences: ["omniscient"],
      },
      assignPlayerVoice(id, null, voice.id),
    );

    let result;
    for (let attempt = 0; attempt < MAX_RETRYABLE_ATTEMPTS; attempt++) {
      try {
        result = await synthesize(
          recipe,
          undefined,
          voice.provider === "google" ? { geminiServiceTier: "flex" } : undefined,
        );
        break;
      } catch (error) {
        const canRetry =
          error instanceof AudioProviderFailure
          && error.retryable
          && attempt + 1 < MAX_RETRYABLE_ATTEMPTS;
        if (canRetry) {
          const fallbackWaitMs = Math.min(60_000, 5_000 * 2 ** attempt);
          const waitMs = Math.max(fallbackWaitMs, error.retryAfterMs ?? 0);
          log(
            `[voice-samples] ${voice.id} (${index + 1}/${targets.length}) hit ${error.status ?? "retryable error"}; waiting ${Math.ceil(waitMs / 1000)}s before retry ${attempt + 1}/${MAX_RETRYABLE_ATTEMPTS - 1}...`,
          );
          await sleep(waitMs);
          continue;
        }
        const evidence = await storeJson({
          recipe,
          failure:
            error instanceof AudioProviderFailure
              ? error.evidence
              : {
                  message:
                    error instanceof Error
                      ? error.message
                      : "Unknown audio failure",
                },
        });
        await db
          .update(schema.voiceSamples)
          .set({ status: "needs_reconciliation", evidence })
          .where(eq(schema.voiceSamples.id, id));
        throw error;
      }
    }
    if (!result) {
      throw new Error(`Voice sample ${voice.id} failed without result`);
    }

    const audio = await storeBinary(result.bytes);
    await readPayload(audio);
    const providerEvidence = await storeJson({ ...result.evidence, recipe });
    await db
      .update(schema.voiceSamples)
      .set({ audio, evidence: providerEvidence })
      .where(eq(schema.voiceSamples.id, id));
    const evidence = await storeJson({
      ...result.evidence,
      durationMs: await measureAudio(result.bytes),
      recipe,
    });
    await db
      .update(schema.voiceSamples)
      .set({ audio, evidence, status: "ready" })
      .where(eq(schema.voiceSamples.id, id));
    log(`[voice-samples] ${voice.id} (${index + 1}/${targets.length}) ready`);
  }
}
