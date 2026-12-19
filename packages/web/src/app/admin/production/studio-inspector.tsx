"use client";

import Link from "next/link";
import type { RefObject } from "react";
import { useRef } from "react";
import {
  PRODUCTION_LABELS,
  SPEECH_LABELS,
  THINKING_LABELS,
  productionLabelKey,
  validateProductionTags,
  type ProductionChapterScope,
  type ProductionMoment,
  type ProductionMomentKind,
  type ProductionRecipe,
  type ProductionTags,
} from "@influence/engine/production-moments";
import type { ProductionBoardMode } from "@influence/engine/production-moments/settings";
import type {
  AudioClipRetakeResponse,
  StudioTaskItem,
} from "@influence/engine/production-studio-contracts";
import { ApiError } from "@/lib/api";
import {
  productionGameRoot,
  type LoadedProductionSource,
  type MomentAnnotation,
  type ProductionLibraryGame,
} from "@/lib/production-studio";
import { recordingIdentity } from "@/lib/replay-export/generated-audio";
import type { PresentationMoment } from "@/lib/replay-export/presentation";
import type { BrowserSpeechImport } from "@/lib/replay-export/speech-browser";
import {
  AudioIcon,
  ExcludeIcon,
  ImageIcon,
  IncludeIcon,
  MicIcon,
  RefreshIcon,
  ScissorsIcon,
  SparklesIcon,
  TagIcon,
} from "@/components/studio/studio-icons";
import { useAdminSession, useAdminValue, type Operation } from "../admin-session";
import { AudioGenerationPanel } from "./audio-generation-panel";
import { ProductionSceneInspector, type CursorSceneContext } from "./production-scenes";
import {
  StudioAudioRetakeCard,
  type ActivatedAudioTakePayload,
} from "./studio-audio-retake-card";
import { isDiaryRoomMoment } from "./studio-chapters";
import { StudioCutRules, recipeSummary } from "./studio-cut-rules";
import { StudioSelect } from "./studio-select";
import { studioLayerOpen, studioSaveChord, studioShortcutProps } from "./studio-shortcuts";
import styles from "./workspace.module.css";

export type InspectorTab = "beat" | "rules" | "visual" | "audio";

function message(error: unknown) {
  return error instanceof Error ? error.message : "Production request failed";
}

function formatClock(frames: number, fps: number) {
  const safe = Math.max(0, Math.round(frames));
  return `${Math.floor(safe / fps / 60)}:${String(Math.floor(safe / fps) % 60).padStart(2, "0")}.${String(safe % fps).padStart(2, "0")}`;
}

export interface StudioInspectorProps {
  inspectorRef: RefObject<HTMLElement | null>;
  tab: InspectorTab;
  onTabChange: (tab: InspectorTab) => void;
  game: ProductionLibraryGame;
  audience: "public" | "mystery" | "omniscient";
  sourceThinking: boolean;
  loaded: LoadedProductionSource;
  inspected: ProductionMoment | undefined;
  annotation: MomentAnnotation | undefined;
  includedInCut: boolean;
  onToggleBeatInclusion: (momentId: string) => void;
  following: boolean;
  onFollowCurrent: () => void;
  characterShortcuts: boolean;
  keyboardAvailable: () => boolean;
  isCurrentWorkspace: () => boolean;
  onPin: (momentId: string) => void;
  onSavedAnnotation: (annotation: MomentAnnotation, previousTags?: ProductionTags) => void;
  /* Cut rules */
  recipe: ProductionRecipe;
  onRecipeChange: (next: ProductionRecipe) => void;
  availableKinds: readonly ProductionMomentKind[];
  availableScopes: readonly { scope: ProductionChapterScope; label: string }[];
  selectionError: string | null;
  selectedCount: number;
  cutDurationFrames: number;
  fps: number;
  cutNeedsReview: boolean;
  refreshing: boolean;
  onRefreshTags: () => Promise<void>;
  onWatchCut: () => void;
  onOpenDiaryCuration?: () => void;
  /* Visuals */
  contextSceneId: string | null | undefined;
  cursorSceneContext?: CursorSceneContext | null;
  tasks?: readonly StudioTaskItem[];
  pinnedSceneRequest?: { ref: string; seq: number } | null;
  onRefreshPublishedVisuals: () => Promise<void>;
  onOpenRecovery: () => void;
  boardMode?: ProductionBoardMode;
  onBoardModeChange?: (mode: ProductionBoardMode) => void;
  /* Audio & Phase 2 Media */
  audioStatusLabel: string;
  audioError: string | null;
  onReloadAudio: () => void;
  importingRecordings: boolean;
  speechImport: { id: string; value: BrowserSpeechImport } | null;
  onImportRecordings: (files: File[]) => Promise<void>;
  onRemoveLocalRecordings: () => void;
  selectedMomentIds?: readonly string[];
  presentationById?: ReadonlyMap<string, PresentationMoment>;
  chapterMomentIds?: readonly string[];
  onOpenMediaPlanner?: (momentIds: readonly string[], label?: string) => void;
  onPausePreview?: () => void;
  onActivatedAudioTake?: (payload: ActivatedAudioTakePayload) => Promise<void> | void;
  onRetakeQueued?: (response: AudioClipRetakeResponse) => void;
}

export function StudioInspector({
  inspectorRef,
  tab,
  onTabChange,
  game,
  audience,
  sourceThinking,
  loaded,
  inspected,
  annotation,
  includedInCut,
  onToggleBeatInclusion,
  following,
  onFollowCurrent,
  characterShortcuts,
  keyboardAvailable,
  isCurrentWorkspace,
  onPin,
  onSavedAnnotation,
  recipe,
  onRecipeChange,
  availableKinds,
  availableScopes,
  selectionError,
  selectedCount,
  cutDurationFrames,
  fps,
  cutNeedsReview,
  refreshing,
  onRefreshTags,
  onWatchCut,
  onOpenDiaryCuration,
  contextSceneId,
  cursorSceneContext,
  tasks,
  pinnedSceneRequest,
  onRefreshPublishedVisuals,
  onOpenRecovery,
  boardMode,
  onBoardModeChange,
  audioStatusLabel,
  audioError,
  onReloadAudio,
  importingRecordings,
  speechImport,
  onImportRecordings,
  onRemoveLocalRecordings,
  selectedMomentIds,
  presentationById,
  chapterMomentIds,
  onOpenMediaPlanner,
  onPausePreview,
  onActivatedAudioTake,
  onRetakeQueued,
}: StudioInspectorProps) {
  const root = productionGameRoot(game.id);
  const inspectedCue = inspected
    ? (presentationById?.get(inspected.id) ?? loaded.presentation.find((item) => item.id === inspected.id))?.segments[0]
    : undefined;
  const hasRecording = Boolean(inspectedCue?.timing.recording);
  const isSpeakable = Boolean(inspectedCue && recordingIdentity(inspectedCue));

  return (
    <aside
      ref={inspectorRef}
      tabIndex={-1}
      className={styles.properties}
      aria-label="Moment properties"
      data-selected-moment={inspected?.id}
    >
      <div className={styles.inspectorHeader}>
        <nav className={styles.inspectorTabs} aria-label="Inspector sections">
          <button type="button" aria-pressed={tab === "beat"} onClick={() => onTabChange("beat")}>
            <TagIcon size={13} /> Beat
          </button>
          <button
            type="button"
            aria-label="Cut rules"
            title={recipeSummary(recipe)}
            aria-pressed={tab === "rules"}
            onClick={() => onTabChange("rules")}
          >
            <ScissorsIcon size={13} /> Cut
            <span className={styles.tabularPill}>{selectedCount}</span>
          </button>
          <button type="button" aria-pressed={tab === "visual"} onClick={() => onTabChange("visual")}>
            <ImageIcon size={13} /> Visual
          </button>
          <button type="button" aria-pressed={tab === "audio"} onClick={() => onTabChange("audio")}>
            <AudioIcon size={13} /> Audio
          </button>
        </nav>
        {!following && tab === "beat" && (
          <button
            type="button"
            className={styles.subtleButton}
            {...studioShortcutProps("follow", characterShortcuts)}
            onClick={onFollowCurrent}
          >
            Follow
          </button>
        )}
      </div>

      {tab === "beat" && inspected && (
        <BeatInspectorBody
          key={inspected.id}
          gameId={game.id}
          gameKind={game.gameKind}
          audience={audience}
          thinking={sourceThinking}
          loaded={loaded}
          moment={inspected}
          annotation={annotation ?? { momentId: inspected.id, tags: {}, revision: 0 }}
          includedInCut={includedInCut}
          onToggleBeatInclusion={() => onToggleBeatInclusion(inspected.id)}
          hasScene={Boolean(contextSceneId)}
          hasRoomSceneCandidate={Boolean(cursorSceneContext?.roomId)}
          hasRecording={hasRecording}
          isSpeakable={isSpeakable}
          chapterMomentIds={chapterMomentIds}
          onOpenMediaPlanner={onOpenMediaPlanner}
          audioStatusLabel={audioStatusLabel}
          onOpenVisualTab={() => onTabChange("visual")}
          onOpenAudioTab={() => onTabChange("audio")}
          keyboardAvailable={keyboardAvailable}
          isCurrentWorkspace={isCurrentWorkspace}
          onPin={() => onPin(inspected.id)}
          onSaved={onSavedAnnotation}
        />
      )}

      {tab === "rules" && (
        <div className={styles.propertiesBody}>
          <StudioCutRules
            recipe={recipe}
            onChange={onRecipeChange}
            kinds={availableKinds}
            availableScopes={availableScopes}
            onOpenDiaryCuration={onOpenDiaryCuration}
          />
          {selectionError && (
            <p role="alert" className={styles.warning}>
              {selectionError}
            </p>
          )}
          <p className={styles.dialogIntro}>
            {recipeSummary(recipe)} · <strong>{selectedCount}</strong> beats ·{" "}
            <span className={styles.tabular}>{formatClock(cutDurationFrames, fps)}</span>
          </p>
          <div className={styles.actions}>
            <button
              type="button"
              disabled={!!selectionError}
              className={styles.primary}
              onClick={onWatchCut}
            >
              Watch My Cut
            </button>
            <button type="button" disabled={refreshing} onClick={() => void onRefreshTags()}>
              <RefreshIcon size={13} /> Refresh tags
            </button>
            {cutNeedsReview && (
              <button type="button" onClick={onWatchCut}>
                Review refreshed cut
              </button>
            )}
          </div>
        </div>
      )}

      {tab === "visual" && (
        <div className={styles.propertiesBody}>
          {game.gameKind === "puzzler" ? (
            <section aria-label="Scene inspector" className={styles.inlineCard}>
              <h4>Puzzler stage &amp; board</h4>
              <p className={styles.ruleHint}>
                Puzzler room artwork and presenter overlays are authored per game version in Puzzler Presentation Studio.
              </p>
              {boardMode && onBoardModeChange && (
                <StudioSelect
                  label="Board visibility"
                  value={boardMode}
                  onChange={(value) => onBoardModeChange(value as ProductionBoardMode)}
                  options={[
                    { value: "auto", label: "Auto (show when active)" },
                    { value: "show", label: "Always show board" },
                    { value: "hide", label: "Hide board" },
                  ]}
                />
              )}
              <div className={styles.actions}>
                <Link href="/admin/puzzler">Open Puzzler Library →</Link>
                <button type="button" disabled={refreshing} onClick={() => void onRefreshPublishedVisuals()}>
                  <RefreshIcon size={13} /> Refresh pinned presentation
                </button>
              </div>
            </section>
          ) : (
            <>
              <ProductionSceneInspector
                game={game}
                source={loaded}
                audience={audience}
                contextSceneId={contextSceneId}
                cursorContext={cursorSceneContext}
                tasks={tasks}
                pinnedSceneRequest={pinnedSceneRequest}
                onOpenGameTools={onOpenRecovery}
              />
              <div className={styles.actions}>
                <button type="button" disabled={refreshing} onClick={() => void onRefreshPublishedVisuals()}>
                  <RefreshIcon size={13} /> Refresh published visuals
                </button>
              </div>
              <p className={styles.dialogIntro}>
                Publishing and gameplay resume stay separate. Refresh explicitly to pull new visuals into the pinned preview.
              </p>
            </>
          )}
        </div>
      )}

      {tab === "audio" && (
        <div className={styles.propertiesBody}>
          <StudioAudioRetakeCard
            gameId={game.id}
            moment={inspected}
            momentCue={inspectedCue}
            selectedMomentIds={selectedMomentIds}
            presentationById={presentationById}
            onPausePreview={onPausePreview ?? (() => {})}
            onActivatedTake={onActivatedAudioTake ?? (() => {})}
            onRetakeQueued={onRetakeQueued}
          />
          <AudioGenerationPanel root={root} />
          <div className={styles.actions}>
            <button type="button" onClick={onReloadAudio}>
              <RefreshIcon size={13} /> Load ready audio into preview
            </button>
          </div>
          {audioError && (
            <p role="alert" className={styles.warning}>
              {audioError}
            </p>
          )}
          <div className={styles.inlineCard}>
            <h4>Local WAV / JSON speech import</h4>
            <p className={styles.ruleHint}>
              Select a speech manifest JSON alongside its audio files. Local recordings stay in this browser until you order a cloud render.
            </p>
            <label className={styles.settingField}>
              Speech manifest and audio
              <input
                aria-label="Import local recordings"
                type="file"
                multiple
                accept=".json,audio/*,.wav,.mp3,.m4a,.ogg"
                disabled={importingRecordings}
                onChange={(event) => {
                  const files = [...(event.target.files ?? [])];
                  event.target.value = "";
                  if (files.length) void onImportRecordings(files);
                }}
              />
            </label>
            {importingRecordings && <p role="status">Validating speech manifest…</p>}
            {speechImport && (
              <div className={styles.actions}>
                <span>{speechImport.value.bindings.size} local recordings attached</span>
                <button type="button" onClick={onRemoveLocalRecordings}>
                  Remove local recordings
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </aside>
  );
}

function BeatInspectorBody({
  gameId,
  gameKind,
  audience,
  thinking,
  loaded,
  moment,
  annotation,
  includedInCut,
  onToggleBeatInclusion,
  hasScene,
  hasRoomSceneCandidate,
  hasRecording,
  isSpeakable,
  chapterMomentIds,
  onOpenMediaPlanner,
  audioStatusLabel,
  onOpenVisualTab,
  onOpenAudioTab,
  isCurrentWorkspace,
  keyboardAvailable,
  onSaved,
  onPin,
}: {
  gameId: string;
  gameKind: ProductionLibraryGame["gameKind"];
  audience: string;
  thinking: boolean;
  loaded: LoadedProductionSource;
  moment: ProductionMoment;
  annotation: MomentAnnotation;
  includedInCut: boolean;
  onToggleBeatInclusion: () => void;
  hasScene: boolean;
  hasRoomSceneCandidate: boolean;
  hasRecording: boolean;
  isSpeakable: boolean;
  chapterMomentIds?: readonly string[];
  onOpenMediaPlanner?: (momentIds: readonly string[], label?: string) => void;
  audioStatusLabel: string;
  onOpenVisualTab: () => void;
  onOpenAudioTab: () => void;
  isCurrentWorkspace: () => boolean;
  keyboardAvailable: () => boolean;
  onSaved: (annotation: MomentAnnotation, previousTags?: ProductionTags) => void;
  onPin: () => void;
}) {
  const session = useAdminSession();
  const root = productionGameRoot(gameId);
  const operationKey = `operation:${root}/moments/${moment.id}/annotation`;
  const [operation] = useAdminValue<Operation | undefined>(operationKey, undefined);
  const initialDraft = useRef({ revision: annotation.revision, rows: Object.entries(annotation.tags) }).current;
  const draftKey = `draft:${root}:${audience}:moment:${moment.id}`;
  const [draft, setDraft] = useAdminValue<{ revision: number; rows: [string, string][] }>(draftKey, initialDraft);
  const [error, setError] = useAdminValue<string | null>(`${draftKey}:error`, null);
  const [conflict, setConflict] = useAdminValue<MomentAnnotation | null>(`${draftKey}:conflict`, null);
  const locked = operation?.phase === "submitting" || operation?.phase === "unknown";
  const mac = typeof navigator !== "undefined" && navigator.platform.toLowerCase().includes("mac");
  const labels =
    moment.kind === "thinking"
      ? THINKING_LABELS
      : moment.kind === "speech"
        ? SPEECH_LABELS
        : [];
  const dirty =
    draft.rows.length !== Object.keys(annotation.tags).length ||
    draft.rows.some(([key, value]) => annotation.tags[key] !== value);
  const cue = loaded.presentation.find((item) => item.id === moment.id)?.segments[0];
  const cueRec = cue ? recordingIdentity(cue) : null;
  const cuePicture = cue?.picture;
  const speaker =
    cuePicture?.kind === "thinking"
      ? cuePicture.actor.name
      : cuePicture?.kind === "puzzler" && cuePicture.thoughtOnly
        ? cuePicture.seats.find((seat) => seat.id === cuePicture.moment.thinking?.actorId)?.name ?? cue?.label ?? moment.kind
        : cue?.speech?.speaker ?? (cuePicture?.kind === "puzzler" && cueRec ? "The House" : cue?.label ?? moment.kind);
  const text = moment.kind === "thinking" ? cue?.timing.thinking : cue?.speech?.text ?? cueRec?.text;

  async function save(revision = draft.revision, rows = draft.rows, labelsOnly = false) {
    const current = session.get<Operation>(operationKey);
    if (current?.phase === "submitting" || (labelsOnly && (current?.phase === "unknown" || conflict))) return;
    onPin();
    setDraft({ revision, rows });
    setError(null);
    try {
      const labelKeys = new Set(labels.map(productionLabelKey));
      let input: Record<string, unknown>;
      if (current?.phase === "unknown") input = current.body;
      else {
        const replacement = labelsOnly
          ? [
              ...Object.entries(annotation.tags).filter(([key]) => !labelKeys.has(key)),
              ...rows.filter(([key]) => labelKeys.has(key)),
            ]
          : rows;
        if (new Set(replacement.map(([key]) => key)).size !== replacement.length) {
          throw new Error("Tag keys must be unique");
        }
        const tags = validateProductionTags(Object.fromEntries(replacement));
        input = { snapshot: loaded.snapshot, audience, thinking, expectedRevision: revision, tags };
      }
      const previousTags = { ...annotation.tags };
      const result = await session.execute<MomentAnnotation>(
        operationKey,
        `${root}/moments/${encodeURIComponent(moment.id)}/annotation`,
        input,
      );
      if (result && isCurrentWorkspace() && session.active && !session.get(`access-denied:${root}`)) {
        const pending = rows.filter(
          ([key, value]) =>
            !labelKeys.has(key) &&
            (annotation.tags[key] !== value || rows.filter(([otherKey]) => otherKey === key).length > 1),
        );
        const removed = new Set(
          Object.keys(annotation.tags).filter((key) => !labelKeys.has(key) && !rows.some(([dKey]) => dKey === key)),
        );
        const settled = Object.entries(result.tags).filter(
          ([key]) => !removed.has(key) && !pending.some(([dKey]) => dKey === key),
        );
        onSaved(result, previousTags);
        setDraft({ revision: result.revision, rows: [...settled, ...pending] });
        setConflict(null);
      }
    } catch (failure) {
      if (!isCurrentWorkspace() || !session.active || session.get(`access-denied:${root}`)) return;
      if (failure instanceof ApiError && failure.status === 409 && failure.payload?.current) {
        const currentSaved = failure.payload.current as MomentAnnotation;
        if (currentSaved.momentId === moment.id) {
          setConflict(currentSaved);
          onSaved(currentSaved);
        }
      }
      setError(message(failure));
    }
  }

  return (
    <div
      className={styles.inspector}
      onKeyDown={(event) => {
        if (
          keyboardAvailable() &&
          isCurrentWorkspace() &&
          session.active &&
          !session.get(`access-denied:${root}`) &&
          !studioLayerOpen(document) &&
          studioSaveChord(event.nativeEvent, mac)
        ) {
          event.preventDefault();
          event.stopPropagation();
          if (dirty && !locked && !conflict) void save();
        }
      }}
    >
      <div
        className={styles.propertiesBody}
        onFocusCapture={(event) => {
          if (event.target instanceof HTMLInputElement) onPin();
        }}
      >
        {/* Beat Header + 1-click Include/Exclude */}
        <div className={styles.beatInspectHead}>
          <div className={styles.propertyTitle}>
            <span className={styles.kind} data-kind={isDiaryRoomMoment(moment, cue) && moment.kind !== "thinking" ? "diary" : moment.kind}>
              {isDiaryRoomMoment(moment, cue)
                ? moment.kind === "thinking"
                  ? "Diary · Thought"
                  : moment.kind === "scene"
                    ? "Diary · Question"
                    : "Diary · Answer"
                : moment.kind}
            </span>
            {moment.chapter && <span className={styles.chapterPill}>{moment.chapter.label}</span>}
            <h3>{speaker}</h3>
          </div>
          <button
            type="button"
            className={includedInCut ? styles.cutPillIncluded : styles.cutPillExcluded}
            aria-pressed={includedInCut}
            onClick={onToggleBeatInclusion}
          >
            {includedInCut ? (
              <>
                <IncludeIcon size={13} /> In Cut
              </>
            ) : (
              <>
                <ExcludeIcon size={13} /> Excluded
              </>
            )}
          </button>
        </div>

        <p className={styles.fullText}>{text ?? "This beat presents accepted game facts or room staging."}</p>

        {labels.length > 0 && (
          <fieldset className={styles.labelChoices} disabled={locked || !!conflict}>
            <legend>Labels for this {moment.kind}</legend>
            {labels.map((label) => (
              <label className={styles.tagCheckPill} key={label}>
                <input
                  type="checkbox"
                  checked={draft.rows.some(([key, value]) => key === productionLabelKey(label) && value === "true")}
                  onChange={(event) => {
                    const nextRows = draft.rows.filter(([key]) => key !== productionLabelKey(label));
                    if (event.target.checked) nextRows.push([productionLabelKey(label), "true"]);
                    void save(draft.revision, nextRows, true);
                  }}
                />
                {PRODUCTION_LABELS[label]}
              </label>
            ))}
          </fieldset>
        )}

        <p className={styles.draftStatus} role="status">
          {operation?.phase === "submitting"
            ? "Saving labels…"
            : conflict
              ? "Labels conflict. Compare the saved edit before retrying."
              : operation?.phase === "unknown"
                ? "Save response unavailable. Retry the exact label request."
                : error
                  ? "Changes are unsaved. Review the error and retry."
                  : dirty
                    ? "Unsaved metadata changes."
                    : "Checkbox labels save immediately."}
        </p>

        {/* Inline Context Cards for Scene Visual & Audio Clip */}
        <div className={styles.contextCards}>
          {onOpenMediaPlanner && ((!hasScene && hasRoomSceneCandidate) || (isSpeakable && !hasRecording)) && (
            <div className={styles.beatMediaQuickActions}>
              <button
                type="button"
                className={styles.primarySmall}
                onClick={() => onOpenMediaPlanner([moment.id], `Current beat (${speaker})`)}
              >
                <SparklesIcon size={12} /> {gameKind === "puzzler" ? "Generate Audio" : "Generate Visuals + Audio"}
              </button>
              {chapterMomentIds && chapterMomentIds.length > 1 && moment.chapter && (
                <button
                  type="button"
                  className={styles.subtleButton}
                  onClick={() =>
                    onOpenMediaPlanner(
                      chapterMomentIds,
                      `${moment.chapter!.label} (${chapterMomentIds.length} beats)`,
                    )
                  }
                >
                  Chapter ({chapterMomentIds.length})
                </button>
              )}
            </div>
          )}
          <button type="button" className={styles.contextCard} onClick={onOpenVisualTab}>
            <ImageIcon size={14} />
            <div>
              <strong>{gameKind === "puzzler" ? "Stage & Board" : "Scene Visual"}</strong>
              <span>
                {gameKind === "puzzler"
                  ? "Puzzler room stage & board visibility"
                  : hasScene
                    ? "Published scene attached"
                    : hasRoomSceneCandidate
                      ? "Room scene missing · Generate in Visual"
                      : "Portrait / room framing"}
              </span>
            </div>
            <span className={styles.contextCardCta}>Inspect →</span>
          </button>
          <button type="button" className={styles.contextCard} onClick={onOpenAudioTab}>
            <AudioIcon size={14} />
            <div>
              <strong>Audio Clip</strong>
              <span>{hasRecording ? "Voice clip attached" : audioStatusLabel}</span>
            </div>
            <span className={styles.contextCardCta}>Manage →</span>
          </button>
          {isSpeakable && (
            <button
              type="button"
              className={styles.contextCard}
              onClick={onOpenAudioTab}
            >
              <MicIcon size={14} />
              <div>
                <strong>Voice direction &amp; retakes</strong>
                <span>Mood presets, inline vocal cues, and A/B takes</span>
              </div>
              <span className={styles.contextCardCta}>Voice direction &amp; retakes →</span>
            </button>
          )}
        </div>

        <p className={styles.provenance}>
          {moment.purpose === "retrospective"
            ? `Retrospective · speaker ${moment.retrospectiveSource!.ordinal + 1} · event ${moment.retrospectiveSource!.eventSequence} · `
            : ""}
          {moment.source.kind}
          {"eventSequence" in moment.source
            ? ` · event ${moment.source.eventSequence}`
            : "transcriptId" in moment.source
              ? ` · response ${moment.source.transcriptId}`
              : ""}
        </p>

        <details className={styles.metadata}>
          <summary>Custom metadata tags</summary>
          <div className={styles.tagHeading}>
            <h3>Flat key/value tags</h3>
          </div>
          <div className={styles.tagRows}>
            {draft.rows.map(([key, value], index) => (
              <div className={styles.tagRow} key={index}>
                <label>
                  Key
                  <input
                    aria-label={`Tag key ${index + 1}`}
                    disabled={locked}
                    value={key}
                    onChange={(event) =>
                      setDraft({
                        ...draft,
                        rows: draft.rows.map((row, at) => (at === index ? [event.target.value, row[1]] : row)),
                      })
                    }
                  />
                </label>
                <label>
                  Value
                  <input
                    aria-label={`Tag value ${index + 1}`}
                    disabled={locked}
                    value={value}
                    onChange={(event) =>
                      setDraft({
                        ...draft,
                        rows: draft.rows.map((row, at) => (at === index ? [row[0], event.target.value] : row)),
                      })
                    }
                  />
                </label>
                <button
                  type="button"
                  aria-label={`Remove tag ${index + 1}`}
                  disabled={locked}
                  onClick={() => {
                    onPin();
                    setDraft({ ...draft, rows: draft.rows.filter((_, at) => at !== index) });
                  }}
                >
                  ×
                </button>
              </div>
            ))}
          </div>
          <button
            type="button"
            data-add-tag
            disabled={locked || draft.rows.length >= 32}
            onClick={() => {
              onPin();
              setDraft({ ...draft, rows: [...draft.rows, ["", ""]] });
            }}
          >
            Add tag
          </button>
        </details>

        {operation?.phase === "unknown" && (
          <p role="alert" className={styles.warning}>
            The save response is unavailable. Retry the exact saved request before changing this draft.
          </p>
        )}
        {error && (
          <p role="alert" className={styles.warning}>
            {error}
          </p>
        )}
        {conflict && (
          <div className={styles.warning}>
            <strong>Another edit was saved</strong>
            <p>
              Saved:{" "}
              {Object.entries(conflict.tags)
                .map(([key, value]) => `${key}=${value}`)
                .join(" · ") || "No labels or tags"}
            </p>
            <button
              type="button"
              disabled={locked}
              onClick={() => {
                onPin();
                setDraft({ revision: conflict.revision, rows: Object.entries(conflict.tags) });
                setConflict(null);
                setError(null);
              }}
            >
              Use saved labels
            </button>
            <button type="button" disabled={locked} onClick={() => void save(conflict.revision)}>
              Retry my draft at rev {conflict.revision}
            </button>
          </div>
        )}
      </div>

      <div className={styles.propertiesFoot}>
        <span role="status">
          Rev {annotation.revision} ·{" "}
          {operation?.phase === "submitting"
            ? "Saving…"
            : conflict
              ? "Conflict"
              : operation?.phase === "unknown"
                ? "Unknown"
                : error
                  ? "Failed"
                  : dirty
                    ? "Unsaved"
                    : "Saved"}
        </span>
        <button
          type="button"
          aria-keyshortcuts={mac ? "Meta+Enter" : "Control+Enter"}
          title={`Save changed metadata (${mac ? "⌘" : "Ctrl"}+Enter)`}
          className={styles.primary}
          disabled={operation?.phase === "submitting" || (!!conflict && operation?.phase !== "unknown")}
          onClick={() => void save()}
        >
          {operation?.phase === "submitting"
            ? "Saving…"
            : operation?.phase === "unknown"
              ? "Retry exact label request"
              : "Save labels"}
        </button>
      </div>
    </div>
  );
}
