"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import type { ProductionBoardMode, ProductionPresentationSettings } from "@influence/engine/production-moments/settings";
import type { LoadedProductionSource, ProductionLibraryGame } from "@/lib/production-studio";
import type { Operation } from "../admin-session";
import { CloseIcon, CopyIcon, DownloadIcon, ExportIcon, OpsIcon } from "@/components/studio/studio-icons";
import { RenderJobsPanel } from "./render-jobs-panel";
import { StudioSelect } from "./studio-select";
import { StudioShortcutHints } from "./studio-shortcut-hints";
import { studioAspectRatio, studioGeometry } from "./studio-workspace-layout";
import styles from "./workspace.module.css";

export type OpsSection =
  | "presentation"
  | "diary"
  | "export"
  | "episode"
  | "trailer"
  | "cuts"
  | "recovery"
  | "keyboard";

export const OPS_SECTION_TITLES: Readonly<Record<OpsSection, string>> = {
  presentation: "Presentation & Source",
  diary: "Diary Room",
  export: "Export & Cloud Render",
  episode: "Episode Copy",
  trailer: "Trailer & Poster",
  cuts: "House Cuts",
  recovery: "Visual Recovery",
  keyboard: "Keyboard Shortcuts",
};

const OPS_ORDER: readonly OpsSection[] = [
  "presentation",
  "diary",
  "export",
  "episode",
  "trailer",
  "cuts",
  "recovery",
  "keyboard",
];

function formatClock(frames: number, fps: number) {
  const safe = Math.max(0, Math.round(frames));
  return `${Math.floor(safe / fps / 60)}:${String(Math.floor(safe / fps) % 60).padStart(2, "0")}.${String(safe % fps).padStart(2, "0")}`;
}

export interface StudioOpsDrawerProps {
  section: OpsSection | null;
  onSelectSection: (section: OpsSection) => void;
  onClose: () => void;
  game: ProductionLibraryGame;
  audience: "public" | "mystery" | "omniscient";
  loaded: LoadedProductionSource | null | undefined;
  view: "source" | "cut";
  onChangeView: (view: "source" | "cut") => void;
  settings: ProductionPresentationSettings;
  onUpdateSettings: (next: ProductionPresentationSettings) => void;
  onTimingChange: (key: "readingRate" | "thinkingRate" | "conversationGapMs" | "motionScale", value: string) => void;
  scopeControls: ReactNode;
  onPauseForControlChange: () => void;
  onResetLayout: () => void;
  characterShortcuts: boolean;
  onCharacterShortcutsChange: (enabled: boolean) => void;
  /* Export & Cloud render */
  selectedCount: number;
  cutDurationFrames: number;
  hasBase: boolean;
  selectionError: string | null;
  cutConflict: boolean;
  cutNeedsReview: boolean;
  reviewPending: boolean;
  refreshing: boolean;
  onRefreshTags: () => Promise<void>;
  onReviewRefreshedCut: () => void;
  selectionOperation: Operation | undefined;
  cloudOperation: Operation | undefined;
  cloudBusy: boolean;
  exportCommand: string | null;
  onDownloadSelection: (retryExact?: boolean) => Promise<void>;
  onOrderCloudRender: (retryExact?: boolean) => Promise<void>;
  /* Embedded game panels */
  diaryPanel?: ReactNode;
  gamePanels: Partial<Record<"episode" | "trailer" | "cuts" | "recovery", ReactNode>>;
  notice: string | null;
}

/** Unified Producer Publishing & Ops Slide-Over Drawer (replaces the 10-tab Tools modal). */
export function StudioOpsDrawer({
  section,
  onSelectSection,
  onClose,
  game,
  audience,
  loaded,
  view,
  onChangeView,
  settings,
  onUpdateSettings,
  onTimingChange,
  scopeControls,
  onPauseForControlChange,
  onResetLayout,
  characterShortcuts,
  onCharacterShortcutsChange,
  selectedCount,
  cutDurationFrames,
  hasBase,
  selectionError,
  cutConflict,
  cutNeedsReview,
  reviewPending,
  refreshing,
  onRefreshTags,
  onReviewRefreshedCut,
  selectionOperation,
  cloudOperation,
  cloudBusy,
  exportCommand,
  onDownloadSelection,
  onOrderCloudRender,
  diaryPanel,
  gamePanels,
  notice,
}: StudioOpsDrawerProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const isOpen = Boolean(section);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!isOpen || !dialog) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!dialog.open) dialog.showModal();
    return () => {
      if (dialog.open) dialog.close();
      previous?.focus();
    };
  }, [isOpen]);

  useEffect(() => {
    bodyRef.current?.scrollTo({ top: 0 });
  }, [section]);

  if (!section) return null;

  const availableSections = OPS_ORDER.filter((key) => {
    if (key === "diary") {
      return game.gameKind === "influence" && Boolean(diaryPanel);
    }
    if (key === "episode" || key === "trailer" || key === "cuts" || key === "recovery") {
      return Boolean(gamePanels[key]);
    }
    return true;
  });

  const ratio = studioAspectRatio(settings.width, settings.height);
  const exportBlocked =
    view !== "cut" ||
    !hasBase ||
    !selectedCount ||
    Boolean(selectionError) ||
    cutConflict ||
    cutNeedsReview ||
    reviewPending ||
    game.status !== "completed" ||
    selectionOperation?.phase === "submitting" ||
    selectionOperation?.phase === "unknown";

  async function copyCli() {
    if (!exportCommand) return;
    try {
      await navigator.clipboard.writeText(exportCommand);
      setCopiedCmd(true);
      setTimeout(() => setCopiedCmd(false), 2000);
    } catch {
      /* Clipboard fallback handled by selectable <code> block */
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className={styles.opsDrawerDialog}
      aria-label={OPS_SECTION_TITLES[section]}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <header className={styles.opsHeader}>
        <div className={styles.drawerTitle}>
          {section === "export" ? <ExportIcon size={16} /> : <OpsIcon size={16} />}
          <h2>{OPS_SECTION_TITLES[section]}</h2>
        </div>
        <button type="button" autoFocus className={styles.iconBtnSmall} aria-label="Close panel" onClick={onClose}>
          <CloseIcon size={15} />
        </button>
      </header>

      <div className={styles.opsLayout}>
        <nav className={styles.opsSidebar} aria-label="Publishing & Ops">
          {availableSections.map((key) => (
            <button
              key={key}
              type="button"
              aria-current={key === section ? "page" : undefined}
              disabled={!loaded && key === "export"}
              onClick={() => onSelectSection(key)}
            >
              {OPS_SECTION_TITLES[key]}
            </button>
          ))}
        </nav>

        <div ref={bodyRef} className={styles.opsBody}>
          {section === "presentation" && (
            <>
              <div className={styles.inlineCard}>
                <h3>Pinned source boundary</h3>
                <p className={styles.dialogIntro}>
                  {loaded
                    ? `Source pinned at event ${loaded.snapshot.throughEventSequence}${loaded.snapshot.throughCursor ? ` · audience cursor ${loaded.snapshot.throughCursor}` : ""}. Visuals remain pinned until refreshed.`
                    : "Loading the complete accepted source prefix and media metadata…"}
                </p>
                <div className={styles.checks} onChangeCapture={onPauseForControlChange}>
                  {scopeControls}
                </div>
                <p className={styles.ruleHint}>
                  {audience === "mystery"
                    ? "Thinking is unavailable in Mystery. Switch to Omniscient to edit private thoughts."
                    : game.gameKind === "puzzler" && audience === "public"
                      ? "Thinking is unavailable in Public. Switch to Omniscient to edit private thoughts."
                      : "Source playback toggles do not alter Cut Rules or browser filters."}
                </p>
              </div>

              <div className={styles.inlineCard}>
                <h3>Movie geometry & timing</h3>
                <div className={styles.settingsGrid}>
                  <StudioSelect
                    label="Aspect ratio"
                    value={ratio}
                    disabled={!loaded}
                    onChange={(value) =>
                      onUpdateSettings({ ...settings, ...studioGeometry(value, Math.max(settings.width, settings.height)) })
                    }
                    options={[
                      { value: "16:9", label: "Landscape · 16:9" },
                      { value: "9:16", label: "Portrait · 9:16" },
                      { value: "1:1", label: "Square · 1:1" },
                    ]}
                  />
                  <StudioSelect
                    label="Output size"
                    value={String(Math.max(settings.width, settings.height))}
                    disabled={!loaded}
                    onChange={(value) =>
                      onUpdateSettings({ ...settings, ...studioGeometry(ratio, Number(value)) })
                    }
                    options={[
                      { value: "640", label: "640 px · draft" },
                      { value: "1280", label: "1280 px · HD" },
                      { value: "1920", label: "1920 px · Full HD" },
                    ]}
                  />
                  <StudioSelect
                    label="Frame rate"
                    value={String(settings.fps)}
                    disabled={!loaded}
                    onChange={(value) => onUpdateSettings({ ...settings, fps: Number(value) })}
                    options={[
                      { value: "24", label: "24 fps" },
                      { value: "30", label: "30 fps" },
                      { value: "60", label: "60 fps" },
                    ]}
                  />
                  {game.gameKind === "puzzler" && (
                    <StudioSelect
                      label="Board visibility"
                      value={settings.boardMode ?? "auto"}
                      disabled={!loaded}
                      onChange={(value) => onUpdateSettings({ ...settings, boardMode: value as ProductionBoardMode })}
                      options={[
                        { value: "auto", label: "Auto (show when active)" },
                        { value: "show", label: "Always show board" },
                        { value: "hide", label: "Hide board" },
                      ]}
                    />
                  )}
                  <div className={styles.checks}>
                    <label className={styles.check}>
                      <input
                        type="checkbox"
                        checked={settings.reducedMotion}
                        onChange={(event) =>
                          onUpdateSettings({ ...settings, reducedMotion: event.target.checked })
                        }
                      />
                      Reduced motion
                    </label>
                    <label className={styles.check}>
                      <input
                        type="checkbox"
                        checked={settings.music}
                        onChange={(event) => onUpdateSettings({ ...settings, music: event.target.checked })}
                      />
                      Background score music
                    </label>
                  </div>
                </div>

                <div className={styles.settingsGrid}>
                  {(["readingRate", "thinkingRate", "conversationGapMs", "motionScale"] as const).map((key) => (
                    <label key={key} className={styles.settingField}>
                      <span>
                        {
                          {
                            readingRate: "Speech reading rate",
                            thinkingRate: "Thought reading rate",
                            conversationGapMs: "Conversation gap",
                            motionScale: "Motion scale",
                          }[key]
                        }
                      </span>
                      <small>
                        {key === "conversationGapMs"
                          ? "Milliseconds between conversations"
                          : key === "motionScale"
                            ? "Camera and fade duration multiplier"
                            : "1× is default; higher reads faster"}
                      </small>
                      <div>
                        <input
                          aria-label={key}
                          type="number"
                          min={key === "conversationGapMs" ? 0 : 0.1}
                          step={key === "conversationGapMs" ? 50 : 0.1}
                          value={settings.profile[key] ?? ""}
                          placeholder={key === "conversationGapMs" ? "Default" : "1.0"}
                          onChange={(event) => onTimingChange(key, event.target.value)}
                        />
                        <span>{key === "conversationGapMs" ? "ms" : "×"}</span>
                        <button type="button" onClick={() => onTimingChange(key, "")}>
                          Reset
                        </button>
                      </div>
                    </label>
                  ))}
                </div>
              </div>

              <div className={styles.inlineCard}>
                <h3>Workspace layout</h3>
                <p className={styles.ruleHint}>Reset desktop dock proportions without changing movie geometry.</p>
                <button type="button" onClick={onResetLayout}>
                  Reset layout
                </button>
              </div>
            </>
          )}

          {section === "diary" && game.gameKind === "influence" && (
            <div className={styles.embeddedOpsPanel}>
              {diaryPanel ?? <p>Diary Room curation requires the producer role.</p>}
            </div>
          )}

          {section === "export" && (
            <>
              <div className={styles.exportHero}>
                <div>
                  <strong>
                    {settings.width} × {settings.height} · {settings.fps} fps · {ratio}
                  </strong>
                  <p>
                    {selectedCount} beats · {formatClock(cutDurationFrames, settings.fps)}
                    {settings.range
                      ? ` · Trimmed ${formatClock(settings.range.fromFrame, settings.fps)}–${formatClock(settings.range.untilFrame, settings.fps)}`
                      : ""}
                  </p>
                </div>
                <div className={styles.settingsGridCompact}>
                  <StudioSelect
                    compact
                    label="Output size"
                    value={String(Math.max(settings.width, settings.height))}
                    onChange={(value) => onUpdateSettings({ ...settings, ...studioGeometry(ratio, Number(value)) })}
                    options={[
                      { value: "640", label: "640 px · draft" },
                      { value: "1280", label: "1280 px · HD" },
                      { value: "1920", label: "1920 px · Full HD" },
                    ]}
                  />
                  <StudioSelect
                    compact
                    label="Frames per second"
                    value={String(settings.fps)}
                    onChange={(value) => onUpdateSettings({ ...settings, fps: Number(value) })}
                    options={[
                      { value: "24", label: "24 fps" },
                      { value: "30", label: "30 fps" },
                      { value: "60", label: "60 fps" },
                    ]}
                  />
                </div>
              </div>

              {game.status === "suspended" && (
                <p className={styles.warning}>
                  Paused games preview a fixed accepted prefix. Export requires a completed game.
                </p>
              )}
              {view !== "cut" && (
                <div className={styles.warning}>
                  <p>Switch to My Cut to review the exact sequence before exporting.</p>
                  <button
                    type="button"
                    onClick={() => {
                      onChangeView("cut");
                    }}
                  >
                    Watch My Cut
                  </button>
                </div>
              )}
              {cutConflict && (
                <p role="alert" className={styles.warning}>
                  Saved tags changed after this cut was reviewed. Refresh saved tags and review before exporting.
                </p>
              )}
              {(cutConflict || cutNeedsReview) && (
                <div className={styles.actions}>
                  <button type="button" disabled={refreshing} onClick={() => void onRefreshTags()}>
                    Refresh saved tags
                  </button>
                  {cutNeedsReview && (
                    <button type="button" onClick={onReviewRefreshedCut}>
                      Review refreshed cut
                    </button>
                  )}
                </div>
              )}
              {selectionError && (
                <p role="alert" className={styles.warning}>
                  {selectionError}
                </p>
              )}
              {selectionOperation?.phase === "unknown" && (
                <div role="alert" className={styles.warning}>
                  <strong>Export response unavailable</strong>
                  <p>Your exact request is retained. Retry it before starting another export.</p>
                  <button type="button" onClick={() => void onDownloadSelection(true)}>
                    Retry exact export request
                  </button>
                </div>
              )}

              <div className={styles.inlineCard}>
                <h3>Cloud Render</h3>
                <p className={styles.ruleHint}>
                  Queues an asynchronous cloud render job. The selected cut and pinned visuals stay frozen after ordering; progress streams in the Task Queue.
                </p>
                <div className={styles.actions}>
                  {cloudOperation && (
                    <button type="button" disabled={cloudBusy} onClick={() => void onOrderCloudRender(true)}>
                      Resume exact render order
                    </button>
                  )}
                  <button
                    type="button"
                    className={styles.primary}
                    disabled={cloudBusy || Boolean(cloudOperation) || exportBlocked}
                    onClick={() => void onOrderCloudRender()}
                  >
                    <ExportIcon size={14} /> {cloudBusy ? "Ordering render…" : "Render video"}
                  </button>
                </div>
                <RenderJobsPanel gameId={game.id} />
              </div>

              <div className={styles.inlineCard}>
                <h3>Local CLI Export</h3>
                <p className={styles.ruleHint}>
                  Download the frozen selection JSON, then run the command from the repository root to encode locally into <code>.renders/</code>.
                </p>
                <div className={styles.actions}>
                  <button
                    type="button"
                    disabled={exportBlocked}
                    onClick={() => void onDownloadSelection()}
                  >
                    <DownloadIcon size={14} />{" "}
                    {selectionOperation?.phase === "submitting"
                      ? "Freezing selection…"
                      : "Download selected export"}
                  </button>
                  {exportCommand && (
                    <button type="button" onClick={() => void copyCli()}>
                      <CopyIcon size={13} /> {copiedCmd ? "Copied command" : "Copy CLI command"}
                    </button>
                  )}
                </div>
                {exportCommand && (
                  <div className={styles.exportSummary}>
                    <code>{exportCommand}</code>
                  </div>
                )}
              </div>
            </>
          )}

          {section === "keyboard" && (
            <StudioShortcutHints
              characters={characterShortcuts}
              onCharactersChange={onCharacterShortcutsChange}
            />
          )}

          {(section === "episode" || section === "trailer" || section === "cuts" || section === "recovery") && (
            <div className={styles.embeddedOpsPanel}>
              {gamePanels[section] ?? <p>These tools are unavailable with your current permissions.</p>}
            </div>
          )}

          {notice && (
            <p role="status" className={styles.status}>
              {notice}
            </p>
          )}
        </div>
      </div>
    </dialog>
  );
}
