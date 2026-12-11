"use client";
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { stockVoiceById, type VoiceAssignment } from "@influence/engine/voice-catalog";
import { useAdminSession } from "../admin-session";
import styles from "./workspace.module.css";

type GeminiDeliveryMode = "flex" | "batch" | "flex_fallback" | "standard";

const GEMINI_MODE_LABELS: Record<GeminiDeliveryMode, string> = {
  flex: "Flex (50% off, synchronous)",
  batch: "Batch API (50% off, async up to 24h)",
  flex_fallback: "Flex with Standard fallback",
  standard: "Standard (full price, fastest)",
};

interface TrackSummary {
  id: string;
  status: string;
  error: string | null;
  retryable: boolean;
  geminiDeliveryMode?: GeminiDeliveryMode;
  batchState?: {
    jobName: string;
    state: string;
    submittedAt: string;
    lastPolledAt: string;
    pollCount: number;
  } | null;
}

interface Preview {
  resumeOwnerEpoch: string | null;
  previewHash: string;
  voices: Record<string, VoiceAssignment>;
  clipCount: number;
  characters: number;
  hasGeminiClips?: boolean;
  estimateUsd: number;
  retryBudgetUsd: number;
  estimatesByMode?: Record<GeminiDeliveryMode, { estimateUsd: number; retryBudgetUsd: number }>;
  tracks: TrackSummary[];
}

export function AudioGenerationPanel({ root }: { root: string }) {
  const session = useAdminSession(), client = useQueryClient();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState<string | null>(null),
    [deliveryMode, setDeliveryMode] = useState<GeminiDeliveryMode>("flex");
  const preview = useQuery({
    queryKey: ["admin", session.scope, `${root}/audio`],
    queryFn: ({ signal }) => session.read<Preview>(`${root}/audio`, signal),
    refetchInterval: query => query.state.data?.tracks.some(track => ["queued", "running"].includes(track.status)) ? 3000 : false,
  });

  async function generate(trackId?: string) {
    if (!preview.data || busy) return;
    setBusy(true); setError(null);
    try {
      const modePayload = preview.data.hasGeminiClips ? { geminiDeliveryMode: deliveryMode } : {};
      await session.execute(
        `operation:${root}/audio:${trackId ?? "first-track"}`,
        trackId ? `${root}/audio/${trackId}/retry` : `${root}/audio`,
        trackId ? modePayload : { previewHash: preview.data.previewHash, ...modePayload },
      );
      await client.invalidateQueries({ queryKey: ["admin", session.scope, `${root}/audio`] });
      await client.invalidateQueries({ predicate: query => query.queryKey[0] === "admin" && query.queryKey[1] === session.scope && String(query.queryKey[2]).endsWith(":generated-audio") });
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Audio request failed"); }
    finally { setBusy(false); }
  }

  async function resume() {
    if (!preview.data?.resumeOwnerEpoch || busy) return;
    setBusy(true); setError(null);
    try {
      await session.execute(`operation:${root}/audio:resume`, `${root}/audio/resume`, { ownerEpoch: preview.data.resumeOwnerEpoch });
      await client.invalidateQueries({ queryKey: ["admin", session.scope, `${root}/audio`] });
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Game could not resume"); }
    finally { setBusy(false); }
  }

  if (preview.error) return <p role="alert">Audio preview unavailable: {preview.error.message}</p>;
  if (!preview.data) return <p role="status">Preparing audio estimate…</p>;
  const data = preview.data;
  const activeEstimate = data.estimatesByMode?.[deliveryMode] ?? { estimateUsd: data.estimateUsd, retryBudgetUsd: data.retryBudgetUsd };
  const houseLabel = stockVoiceById(data.voices.house?.voiceId)?.name ?? "Helios";
  const playerLabels = [...new Set(
    Object.entries(data.voices)
      .filter(([id]) => id !== "house")
      .map(([, voice]) => stockVoiceById(voice.voiceId)?.name ?? voice.voiceId),
  )];
  const showModeSelector = Boolean(data.hasGeminiClips) && (!data.tracks.length || data.tracks.some(track => track.retryable));

  return (
    <section aria-label="Generate game audio" className={styles.audioPanel}>
      <h3>Game audio</h3>
      <p>
        {data.clipCount} speech and thinking clips. Estimated ${activeEstimate.estimateUsd.toFixed(3)}, with up to ${activeEstimate.retryBudgetUsd.toFixed(3)} including retries.
      </p>
      <p>
        House: {houseLabel}. Player presets: {playerLabels.join(", ")}.
      </p>
      <p>Voices freeze when generation starts. Existing clips are kept when retrying.</p>
      {showModeSelector && (
        <label className={styles.settingField}>
          Gemini TTS mode
          <select
            aria-label="Gemini TTS delivery mode"
            value={deliveryMode}
            disabled={busy}
            onChange={(event) => setDeliveryMode(event.target.value as GeminiDeliveryMode)}
          >
            {(Object.keys(GEMINI_MODE_LABELS) as GeminiDeliveryMode[]).map((mode) => (
              <option key={mode} value={mode}>
                {GEMINI_MODE_LABELS[mode]}
              </option>
            ))}
          </select>
        </label>
      )}
      {data.tracks.length ? data.tracks.map(track => (
        <div key={track.id} className={styles.audioPanel}>
          <p role="status">
            Audio: {track.status}
            {data.hasGeminiClips && track.geminiDeliveryMode ? ` (${track.geminiDeliveryMode})` : ""}
            {track.batchState
              ? track.batchState.state === "JOB_STATE_RUNNING"
                ? " · Batch running"
                : track.batchState.state === "JOB_STATE_PENDING"
                  ? " · Batch queued with Google"
                  : ` · Batch ${track.batchState.state}`
              : ""}
          </p>
          {track.error && <p role="alert">{track.error}</p>}
          {track.retryable && (
            <div className={styles.actions}>
              <button disabled={busy} onClick={() => void generate(track.id)}>Retry missing clips</button>
            </div>
          )}
        </div>
      )) : (
        <div className={styles.actions}>
          <button disabled={busy || !data.clipCount} onClick={() => void generate()}>
            {busy ? "Starting…" : "Generate full audio track"}
          </button>
        </div>
      )}
      {data.resumeOwnerEpoch && (
        <div className={styles.actions}>
          <button disabled={busy} onClick={() => void resume()}>Resume game with ready audio</button>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
