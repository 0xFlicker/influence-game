"use client";
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { stockVoiceById, type VoiceAssignment } from "@influence/engine/voice-catalog";
import { invalidateStudioTasks } from "@/lib/production-studio-tasks";
import { useAdminSession } from "../admin-session";
import { StudioSelect } from "./studio-select";
import styles from "./workspace.module.css";

type GeminiDeliveryMode = "flex" | "batch" | "flex_fallback" | "standard";

const GEMINI_MODE_LABELS: Record<GeminiDeliveryMode, string> = {
  flex: "Flex (50% off, synchronous)",
  batch: "Batch API (50% off, async up to 24h)",
  flex_fallback: "Flex with Standard fallback",
  standard: "Standard (full price, fastest)",
};

interface TrackClipCounts {
  total: number;
  ready: number;
  pending: number;
  generating: number;
  failed: number;
}

interface TrackSummary {
  id: string;
  status: string;
  error: string | null;
  retryable: boolean;
  geminiDeliveryMode?: GeminiDeliveryMode;
  retryAfterAt?: string | null;
  clipCounts?: TrackClipCounts;
  batchState?: {
    jobName: string;
    state: string;
    submittedAt: string;
    lastPolledAt: string;
    pollCount: number;
  } | null;
}

function formatClipProgressPercent(counts: TrackClipCounts): number {
  if (counts.total <= 0) return 0;
  if (counts.ready >= counts.total) return 100;
  return Math.min(99, Math.floor((counts.ready / counts.total) * 100));
}

function formatRemainingClipBreakdown(track: TrackSummary): string | null {
  const counts = track.clipCounts;
  if (!counts || counts.total <= 0) return null;
  const remaining = Math.max(0, counts.total - counts.ready);
  if (remaining === 0) return null;
  const parts: string[] = [];
  if (counts.generating > 0) {
    parts.push(
      track.batchState
        ? `${counts.generating} in batch`
        : track.status === "running"
          ? `${counts.generating} generating`
          : `${counts.generating} interrupted`,
    );
  }
  if (counts.failed > 0) parts.push(`${counts.failed} failed`);
  if (counts.pending > 0) parts.push(`${counts.pending} pending`);
  return parts.length ? `${remaining} remaining (${parts.join(", ")})` : `${remaining} remaining`;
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
    refetchInterval: (query) =>
      query.state.error
        ? false
        : query.state.data?.tracks.some(track => ["queued", "running"].includes(track.status))
          ? 3000
          : false,
    refetchIntervalInBackground: false,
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
      await Promise.all([
        client.invalidateQueries({ queryKey: ["admin", session.scope, `${root}/audio`] }),
        client.invalidateQueries({ predicate: query => query.queryKey[0] === "admin" && query.queryKey[1] === session.scope && String(query.queryKey[2]).endsWith(":generated-audio") }),
        invalidateStudioTasks(client, session.scope),
      ]);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Audio request failed"); }
    finally { setBusy(false); }
  }

  async function resume() {
    if (!preview.data?.resumeOwnerEpoch || busy) return;
    setBusy(true); setError(null);
    try {
      await session.execute(`operation:${root}/audio:resume`, `${root}/audio/resume`, { ownerEpoch: preview.data.resumeOwnerEpoch });
      await Promise.all([
        client.invalidateQueries({ queryKey: ["admin", session.scope, `${root}/audio`] }),
        invalidateStudioTasks(client, session.scope),
      ]);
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
        <StudioSelect
          label="Gemini TTS delivery mode"
          value={deliveryMode}
          disabled={busy}
          onChange={(value) => setDeliveryMode(value as GeminiDeliveryMode)}
          options={(Object.keys(GEMINI_MODE_LABELS) as GeminiDeliveryMode[]).map((mode) => ({
            value: mode,
            label: GEMINI_MODE_LABELS[mode],
          }))}
        />
      )}
      {data.tracks.length ? data.tracks.map(track => {
        const counts = track.clipCounts;
        const hasCounts = Boolean(counts && counts.total > 0);
        const remainingDetail = formatRemainingClipBreakdown(track);
        const retryBackoffActive = Boolean(
          track.status === "queued"
          && track.retryAfterAt
          && Date.parse(track.retryAfterAt) > Date.now(),
        );
        const batchPollLabel = track.batchState && track.batchState.pollCount > 0
          ? ` (poll ${track.batchState.pollCount})`
          : "";
        return (
          <div key={track.id} className={styles.audioPanel}>
            <p role="status">
              Audio: {track.status}
              {data.hasGeminiClips && track.geminiDeliveryMode ? ` (${track.geminiDeliveryMode})` : ""}
              {hasCounts && counts
                ? ` · ${counts.ready} / ${counts.total} clips ready (${formatClipProgressPercent(counts)}%)`
                : ""}
              {track.batchState
                ? track.batchState.state === "JOB_STATE_RUNNING"
                  ? ` · Batch running${batchPollLabel}`
                  : track.batchState.state === "JOB_STATE_PENDING"
                    ? ` · Batch queued with Google${batchPollLabel}`
                    : ` · Batch ${track.batchState.state}${batchPollLabel}`
                : ""}
            </p>
            {hasCounts && counts && track.status !== "ready" && (
              <progress
                className={styles.audioProgress}
                max={counts.total}
                value={counts.ready}
                aria-label={`Audio track progress: ${counts.ready} of ${counts.total} clips ready`}
              />
            )}
            {remainingDetail && <p className={styles.audioProgressDetail}>{remainingDetail}</p>}
            {retryBackoffActive && <p className={styles.audioProgressDetail}>Rate-limit backoff active — retrying automatically.</p>}
            {track.error && <p role="alert">{track.error}</p>}
            {track.retryable && (
              <div className={styles.actions}>
                <button disabled={busy} onClick={() => void generate(track.id)}>Retry missing clips</button>
              </div>
            )}
          </div>
        );
      }) : (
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
