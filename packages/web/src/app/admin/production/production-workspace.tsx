"use client";

import { DiaryCurationPanel } from "./diary-curation-panel";
import { isOrdinaryGameKind } from "@influence/engine/game-availability";
import type { PublishedAudioTrack } from "@influence/engine/audio-track";
import type { ProductionExportDescriptor } from "@influence/engine/production-moments/export";
import {
  PRODUCTION_LABELS,
  productionLabelKey,
  selectProductionMoments,
  type ProductionChapterScope,
  type ProductionLabel,
  type ProductionMomentKind,
  type ProductionRecipe,
  type ProductionTags,
} from "@influence/engine/production-moments";
import { decodeProductionReview, type ProductionReview } from "@influence/engine/production-moments/review";
import type {
  ProductionFrameRange,
  ProductionPresentationSettings,
} from "@influence/engine/production-moments/settings";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BULK_ANNOTATION_MAX_MOMENTS,
  decodeBulkMomentAnnotationResponse,
  type AudioClipRetakeResponse,
  type StudioMediaEnqueueResponse,
} from "@influence/engine/production-studio-contracts";
import { ApiError, apiFetch, resolveApiUrl } from "@/lib/api";
import { usePermissions } from "@/hooks/use-permissions";
import {
  bindPuzzlerProductionPresentation,
  buildPreviewAudioMetadata,
  builtinHouseImageAssets,
  findNearestPreviewClipIndex,
  loadProductionStudioSource,
  prefetchPreviewAudioWindow,
  preparePreviewCastMedia,
  preparePreviewMediaWindow,
  prewarmBuiltinHouseImages,
  productionGameRoot,
  productionLibraryFilters,
  type LoadedProductionSource,
  type MomentAnnotation,
  type PreviewMediaCache,
  type ProductionLibraryGame,
} from "@/lib/production-studio";
import { PreviewAssetProvider, PreviewAssetStore } from "@/remotion/house-replay/preview-asset-context";
import { invalidateStudioTasks, submitBulkMomentAnnotations } from "@/lib/production-studio-tasks";
import { usePublicMediaDelivery } from "@/lib/public-media-delivery-context";
import type { CachedAsset } from "@/lib/replay-export/assets";
import { compilePresentation } from "@/lib/replay-export/presentation";
import { parseTimingProfile } from "@/lib/replay-export/timing";
import {
  disposeBrowserSpeech,
  importBrowserSpeech,
  prepareBrowserSpeech,
  type BrowserSpeechImport,
} from "@/lib/replay-export/speech-browser";
import { clampPresentationRange, type ReplayManifest } from "@/lib/replay-export/manifest";
import { Nav } from "@/components/nav";
import {
  ArrowLeftIcon,
  ExportIcon,
  MenuIcon,
  OpsIcon,
  RedoIcon,
  TasksIcon,
  UndoIcon,
} from "@/components/studio/studio-icons";
import { ADMIN_ENTRIES, permitsAdminEntry } from "../admin-sections";
import { useAdminRead, useAdminSession, useAdminValue, type Operation } from "../admin-session";
import { EpisodeEditor } from "../episode-editor";
import { AdminPostgameMediaPanel } from "../admin-postgame-media";
import { GameProductionRecovery } from "../production-recovery-tools";
import { VisualOperations } from "../games/[id]/visual/visual-operations";
import { HouseCutsPanel } from "./house-cuts-panel";
import { ProductionPreview, type PresentationAnchor, type ProductionPreviewHandle } from "./production-preview";
import { extractCursorSceneContext } from "./production-scenes";
import { productionMediaIds } from "./production-media-selection";
import { StudioBeatBrowser } from "./studio-beat-browser";
import {
  applyBulkRecipeInclusion,
  buildChapterTree,
  chapterScopeKey,
  sanitizeRecipe,
  scopeFromChapter,
  setRecipeChapterScopes,
  toggleRecipeBeatInclusion,
  toggleRecipeChapterScope,
} from "./studio-chapters";
import { initialRecipe, recipeSummary } from "./studio-cut-rules";
import { StudioDialog } from "./studio-dialog";
import {
  areStudioRecipesEqual,
  areStudioSettingsEqual,
  areStudioTagsEqual,
  clearStudioHistory,
  computeUniformBulkTagPatch,
  createStudioHistory,
  peekRedo,
  peekUndo,
  pushStudioHistory,
  stepRedo,
  stepUndo,
  type StudioHistoryState,
  type StudioTagChange,
} from "./studio-history";
import type { ActivatedAudioTakePayload } from "./studio-audio-retake-card";
import { StudioInspector, type InspectorTab } from "./studio-inspector";
import { StudioMediaPlannerModal } from "./studio-media-planner-modal";
import { OPS_SECTION_TITLES, StudioOpsDrawer, type OpsSection } from "./studio-ops-drawer";
import { StudioSelect } from "./studio-select";
import { StudioSessionSpendPill } from "./studio-session-spend";
import {
  allowsStudioShortcut,
  isStudioTextEntryTarget,
  matchStudioShortcut,
  studioLayerOpen,
  studioRedoChord,
  studioSelectAllChord,
  studioShortcutProps,
  studioUndoChord,
} from "./studio-shortcuts";
import { StudioTaskDrawer, useStudioTaskQueue } from "./studio-task-drawer";
import {
  STUDIO_LEFT_PREF,
  STUDIO_RIGHT_PREF,
  STUDIO_TIMELINE_PREF,
  StudioWorkspaceLayout,
  studioGeometry,
  type StudioAspectRatio,
} from "./studio-workspace-layout";
import styles from "./workspace.module.css";

const initialSettings: ProductionPresentationSettings = {
  width: 1280,
  height: 720,
  fps: 30,
  reducedMotion: false,
  music: true,
  volume: 0.3,
  profile: parseTimingProfile(),
};

const gamePanels = ["episode", "trailer", "recovery", "cuts"] as const;
type GamePanel = (typeof gamePanels)[number];
type GamePanelContent = Record<GamePanel, ReactNode>;
const characterPreference = "house.studio.character-shortcuts.v1";

function message(error: unknown) {
  return error instanceof Error ? error.message : "Production request failed";
}

function snapshotCacheAssets(cache: PreviewMediaCache | undefined): Record<string, CachedAsset> {
  if (!cache) return {};
  const result: Record<string, CachedAsset> = {};
  for (const [key, asset] of cache.assets) {
    result[key] = asset;
    if (asset.path !== key) result[asset.path] = asset;
  }
  return result;
}

export function ProductionWorkspace({ gameId }: { gameId: string }) {
  const params = useSearchParams();
  const { hasPermission } = usePermissions();
  const canManageCompetitions = Boolean(hasPermission?.("manage_competitions"));
  const review = useMemo(() => {
    try {
      const raw = params.get("review");
      return { value: raw ? decodeProductionReview(raw) : undefined, error: null };
    } catch (error) {
      return { value: undefined, error: message(error) };
    }
  }, [params]);
  const metadata = useAdminRead<ProductionLibraryGame>(productionGameRoot(gameId));
  if (review.error) return <p role="alert">{review.error}</p>;
  if (!metadata.data) {
    return (
      <div className={styles.sourceProgress}>
        {metadata.error ? (
          <p role="alert">{metadata.error}</p>
        ) : (
          <p role="status">Loading game production capabilities…</p>
        )}
        <Link href="/admin/production">← Production library</Link>
      </div>
    );
  }
  if (!isOrdinaryGameKind(metadata.data.gameKind) && !(canManageCompetitions && metadata.data.gameKind === "puzzler")) {
    return <p role="alert">Game not found</p>;
  }
  const reviewMismatch = Boolean(
    review.value &&
      (metadata.data.gameKind === "influence"
        ? review.value.audience !== "public"
        : metadata.data.gameKind === "werewolf"
          ? review.value.audience === "public"
          : (review.value.audience !== "public" && review.value.audience !== "omniscient") ||
            (review.value.audience === "public" && review.value.thinking)),
  );
  if (reviewMismatch) {
    return <p role="alert">Review audience does not match this game. Request a new cut preview.</p>;
  }
  return <GameWorkspace key={`${gameId}:${params.get("review") ?? ""}`} game={metadata.data} review={review.value} />;
}

function GameWorkspace({ game, review }: { game: ProductionLibraryGame; review?: ProductionReview }) {
  const params = useSearchParams();
  const router = useRouter();
  const session = useAdminSession();
  const client = useQueryClient();
  const { roles, hasPermission } = usePermissions();

  // Strict producer-only RBAC for ordinary games; manage_competitions for Puzzler.
  const producer = roles.includes("producer");
  const canManageCompetitions = Boolean(hasPermission?.("manage_competitions"));
  const editorial = game.capabilities.editorial && (game.gameKind === "puzzler" ? canManageCompetitions : producer);
  const episodeRead = hasPermission("view_admin") || hasPermission("manage_roles");
  const episodeEdit = hasPermission("manage_postgame_media") || hasPermission("manage_roles");
  const visualRead =
    game.capabilities.visualRead &&
    game.gameKind !== "puzzler" &&
    (game.gameKind === "influence" ? hasPermission("view_admin") || (producer && game.status === "completed") : producer);
  const influenceRecovery = game.capabilities.influenceRecovery && hasPermission("start_game");

  const root = productionGameRoot(game.id);
  const [blocked] = useAdminValue(`access-denied:${root}`, false);
  const audience =
    review?.audience ??
    (game.gameKind === "influence"
      ? "public"
      : game.gameKind === "puzzler"
        ? (params.get("audience") ?? "omniscient") === "public"
          ? "public"
          : "omniscient"
        : (params.get("audience") ?? "omniscient") === "omniscient"
          ? "omniscient"
          : "mystery");
  const thinkingAvailable = audience !== "mystery" && !(game.gameKind === "puzzler" && audience === "public");
  const thinking =
    thinkingAvailable &&
    review?.thinking !== false &&
    (params.has("thinking") ? params.get("thinking") !== "off" : true);
  const library = productionLibraryFilters(new URLSearchParams(params.get("return") ?? ""));
  const requestedPanelParam = params.get("panel");
  const requestedGamePanel: GamePanel | null =
    requestedPanelParam && gamePanels.some((panel) => panel === requestedPanelParam)
      ? (requestedPanelParam as GamePanel)
      : null;
  const [gamePanelState, setGamePanelState] = useState<{ panel: GamePanel | null; dismissedParam: GamePanel | null }>({
    panel: null,
    dismissedParam: null,
  });
  const [navigation, setNavigation] = useState(false);
  const sourceGeneration = useRef(0);

  function changeScope(next: string) {
    if (next === audience) return;
    sourceGeneration.current++;
    session.clearMatching((key) => key.startsWith("draft:") && key.includes(root));
    const filter = {
      predicate: (query: { queryKey: readonly unknown[] }) =>
        query.queryKey[0] === "admin" &&
        query.queryKey[1] === session.scope &&
        String(query.queryKey[2]).startsWith(`${root}/source`),
    };
    void client.cancelQueries(filter);
    client.removeQueries(filter);
    const query = new URLSearchParams(params);
    query.delete("review");
    query.set("audience", next);
    query.delete("moment");
    query.delete("scene");
    query.delete("version");
    query.delete("thinking");
    router.replace(`/admin/production/games/${encodeURIComponent(game.id)}?${query}`);
  }

  const identity = (
    <div className={styles.identity}>
      <Link href={`/admin/production?${library}`} className={styles.backLink} aria-label="Back to production library">
        <ArrowLeftIcon size={15} />
      </Link>
      <div>
        <h1>{game.title ?? game.slug}</h1>
        <p>
          {game.gameKind === "werewolf" ? "Werewolf" : game.gameKind === "puzzler" ? "Puzzler" : "Influence"} ·{" "}
          {game.status === "suspended"
            ? "Paused accepted prefix"
            : game.status === "completed"
              ? "Completed episode"
              : `Visual operations · ${game.status.replaceAll("_", " ")}`}
        </p>
      </div>
    </div>
  );

  const gameContent: GamePanelContent = {
    cuts:
      game.gameKind !== "puzzler" && game.status === "completed" && !game.hidden && producer ? (
        <HouseCutsPanel gameId={game.id} slug={game.slug} />
      ) : null,
    episode:
      game.capabilities.episodeEdit && episodeEdit ? (
        <EpisodeEditor
          gameId={game.id}
          onSaved={async () => {
            await client.invalidateQueries({ queryKey: ["admin", session.scope, root] });
          }}
        />
      ) : null,
    trailer:
      game.capabilities.trailerRead && episodeRead ? (
        <AdminPostgameMediaPanel
          game={{ id: game.id, slug: game.slug }}
          canManage={game.capabilities.trailerRender && episodeEdit}
          embedded
        />
      ) : null,
    recovery: visualRead ? (
      game.gameKind === "influence" && (influenceRecovery || !editorial) ? (
        <VisualOperations gameId={game.id} hideIndependentMedia={editorial} embedded />
      ) : (
        <GameProductionRecovery gameId={game.id} />
      )
    ) : null,
  };
  const availableGamePanels = gamePanels.filter((panel) => gameContent[panel]);
  const gamePanel =
    gamePanelState.panel ??
    (requestedGamePanel && gamePanelState.dismissedParam !== requestedGamePanel && gameContent[requestedGamePanel]
      ? requestedGamePanel
      : null);
  const setGamePanel = (next: GamePanel | null) => {
    setGamePanelState({ panel: next, dismissedParam: requestedGamePanel });
    if (next === null && params.has("panel")) {
      const query = new URLSearchParams(params);
      query.delete("panel");
      const suffix = query.toString();
      router.replace(`/admin/production/games/${encodeURIComponent(game.id)}${suffix ? `?${suffix}` : ""}`, { scroll: false });
    }
  };
  const gameActions = (
    <>
      {availableGamePanels.map((panel) => (
        <button key={panel} type="button" onClick={() => setGamePanel(panel)}>
          {OPS_SECTION_TITLES[panel]}
        </button>
      ))}
    </>
  );

  const audienceOptions =
    game.gameKind === "werewolf"
      ? [
          { value: "mystery", label: "Mystery" },
          { value: "omniscient", label: "Omniscient" },
        ]
      : game.gameKind === "puzzler"
        ? [
            { value: "public", label: "Public" },
            { value: "omniscient", label: "Omniscient" },
          ]
        : null;

  const audienceSwitch = audienceOptions ? (
    <div className={styles.audienceBarSwitch}>
      <StudioSelect
        compact
        hideLabel
        label="Production audience"
        value={audience}
        onChange={changeScope}
        options={audienceOptions}
      />
    </div>
  ) : null;

  const scopeControls = (
    <>
      {audienceOptions && (
        <StudioSelect
          label="Production audience"
          value={audience}
          onChange={changeScope}
          options={audienceOptions}
        />
      )}
      {thinkingAvailable &&
        (review?.thinking === false ? (
          <p>This review’s pinned source does not include thinking.</p>
        ) : (
          <label className={styles.check}>
            <input
              aria-label="Play thinking in Source"
              type="checkbox"
              checked={thinking}
              onChange={(event) => {
                const query = new URLSearchParams(params);
                query.set("thinking", event.target.checked ? "on" : "off");
                query.delete("moment");
                router.replace(`/admin/production/games/${encodeURIComponent(game.id)}?${query}`, { scroll: false });
              }}
            />{" "}
            Play thinking in Source
          </label>
        ))}
    </>
  );

  return (
    <section className={styles.studio} data-production-workspace>
      {editorial && !blocked && (
        <MomentWorkspace
          key={`${game.id}:${audience}`}
          game={game}
          audience={audience}
          thinking={thinking}
          review={review}
          readScopeGeneration={() => sourceGeneration.current}
          identity={identity}
          audienceSwitch={audienceSwitch}
          gameContent={gameContent}
          scopeControls={scopeControls}
        />
      )}
      {(!editorial || blocked) && (
        <>
          <header className={styles.commandBar}>
            <div className={styles.commandLeft}>{identity}</div>
            <div className={styles.commandCenter} />
            <div className={styles.commands}>
              {gameActions}
              <button type="button" onClick={() => setNavigation(true)}>
                Navigation
              </button>
            </div>
          </header>
          <div className={styles.sourceProgress}>
            {blocked ? (
              <p role="alert">
                Production access changed. Private editing data has been cleared. Refresh to check current permissions.
              </p>
            ) : game.gameKind === "puzzler" ? (
              !canManageCompetitions ? (
                <p>Puzzler Studio editing requires competition management access.</p>
              ) : (
                <p>Puzzler Studio editing unlocks once this match completes.</p>
              )
            ) : !producer ? (
              <p>
                Studio editing requires the producer role. Use the game production tools available to your current permissions.
              </p>
            ) : (
              <p>
                The Studio editing deck unlocks once this game completes or pauses for visual recovery. Use the game production tools above in the meantime.
              </p>
            )}
          </div>
        </>
      )}
      {navigation && (
        <StudioDialog title="The House navigation" onClose={() => setNavigation(false)}>
          <StudioNavigation />
        </StudioDialog>
      )}
      {(!editorial || blocked) && gamePanel && gameContent[gamePanel] && (
        <StudioDialog
          title={OPS_SECTION_TITLES[gamePanel]}
          sidebar={
            <nav className={styles.dialogSidebar} aria-label="Game tools">
              {availableGamePanels.map((panel) => (
                <button
                  key={panel}
                  type="button"
                  aria-current={panel === gamePanel ? "page" : undefined}
                  onClick={() => setGamePanel(panel)}
                >
                  {OPS_SECTION_TITLES[panel]}
                </button>
              ))}
            </nav>
          }
          onClose={() => setGamePanel(null)}
        >
          <div className={styles.embeddedOpsPanel}>{gameContent[gamePanel]}</div>
        </StudioDialog>
      )}
    </section>
  );
}

function MomentWorkspace({
  game,
  audience,
  thinking,
  review,
  readScopeGeneration,
  identity,
  audienceSwitch,
  scopeControls,
  gameContent,
}: {
  review?: ProductionReview;
  game: ProductionLibraryGame;
  audience: "public" | "mystery" | "omniscient";
  thinking: boolean;
  readScopeGeneration: () => number;
  identity: ReactNode;
  audienceSwitch: ReactNode;
  scopeControls: ReactNode;
  gameContent: GamePanelContent;
}) {
  const params = useSearchParams();
  const router = useRouter();
  const session = useAdminSession();
  const client = useQueryClient();
  const publicDelivery = usePublicMediaDelivery();
  const sourceThinking =
    review?.thinking ?? (audience !== "mystery" && !(game.gameKind === "puzzler" && audience === "public"));
  const root = productionGameRoot(game.id);
  const scope = `${root}/source?audience=${audience}&thinking=${sourceThinking ? "on" : "off"}`;
  const [blocked] = useAdminValue(`access-denied:${root}`, false);

  const [settings, setSettings] = useState<ProductionPresentationSettings>(() => ({
    ...initialSettings,
    ...(game.gameKind === "puzzler" ? { boardMode: "auto" as const } : {}),
    ...(review ? { music: review.music, volume: review.volume } : {}),
  }));
  const [saved, setSaved] = useState<Record<string, MomentAnnotation>>({});
  const [selection, setSelection] = useState<ProductionRecipe>(() => review?.recipe ?? initialRecipe(sourceThinking));
  const [history, setHistory] = useState<StudioHistoryState>(() => createStudioHistory());
  const [historyBusy, setHistoryBusy] = useState(false);
  const [selectedMomentIds, setSelectedMomentIds] = useState<ReadonlySet<string>>(() => new Set());
  const [listedMomentIds, setListedMomentIds] = useState<readonly string[]>([]);
  const [leftCollapsed, setLeftCollapsed] = useState(false);
  const [rightCollapsed, setRightCollapsed] = useState(false);
  const [pinnedSceneRequest, setPinnedSceneRequest] = useState<{ ref: string; seq: number } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [exportCommand, setExportCommand] = useState<string | null>(null);
  const settingsRef = useRef(settings);
  const selectionRef = useRef(selection);
  const savedRef = useRef(saved);
  const historyRef = useRef(history);
  const historyQueueRef = useRef<Promise<void>>(Promise.resolve());
  const jumpSeqRef = useRef(0);
  const prevTaskDrawerOpenRef = useRef(false);
  const latestKeyHandlerRef = useRef<(event: KeyboardEvent) => void>(() => {});

  useEffect(() => {
    settingsRef.current = settings;
  }, [settings]);
  useEffect(() => {
    selectionRef.current = selection;
  }, [selection]);
  useEffect(() => {
    savedRef.current = saved;
  }, [saved]);
  useEffect(() => {
    historyRef.current = history;
  }, [history]);
  useEffect(() => {
    const fresh = clearStudioHistory();
    historyRef.current = fresh;
    setHistory(fresh);
  }, [game.id, audience]);

  const requestedPanelParam = params.get("panel");
  const requestedGamePanel: GamePanel | null =
    requestedPanelParam && gamePanels.some((key) => key === requestedPanelParam)
      ? (requestedPanelParam as GamePanel)
      : null;
  const [opsSectionState, setOpsSectionState] = useState<{ section: OpsSection | null; dismissedParam: GamePanel | null }>({
    section: null,
    dismissedParam: null,
  });
  const opsSection =
    opsSectionState.section ??
    (requestedGamePanel && opsSectionState.dismissedParam !== requestedGamePanel && gameContent[requestedGamePanel]
      ? requestedGamePanel
      : null);
  const setOpsSection = (next: OpsSection | null) => {
    setOpsSectionState({ section: next, dismissedParam: requestedGamePanel });
    if (next === null && params.has("panel")) {
      const query = new URLSearchParams(params);
      query.delete("panel");
      const suffix = query.toString();
      router.replace(`/admin/production/games/${encodeURIComponent(game.id)}${suffix ? `?${suffix}` : ""}`, { scroll: false });
    }
  };
  const [taskDrawerOpen, setTaskDrawerOpen] = useState(false);
  const [taskDrawerWarning, setTaskDrawerWarning] = useState<string | null>(null);
  const [navigationOpen, setNavigationOpen] = useState(false);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("beat");
  const [mediaPlanner, setMediaPlanner] = useState<{ momentIds: readonly string[]; label?: string } | null>(null);

  const [search, setSearch] = useState("");
  const [mobilePanel, setMobilePanel] = useState("moments");
  const [characterShortcuts, setCharacterShortcuts] = useState(true);
  const [focusRequest, setFocusRequest] = useState<"search" | "tags" | null>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const propertiesNode = useRef<HTMLElement>(null);
  const capturedPointers = useRef(new Map<number, Element[]>());
  const [layoutReset, setLayoutReset] = useState(0);

  const [activeId, setActiveId] = useState<string | null>(null);
  const [following, setFollowing] = useState(true);
  const [pinnedId, setPinnedId] = useState(params.get("moment"));
  const [cutConflict, setCutConflict] = useState(false);
  const [cutNeedsReview, setCutNeedsReview] = useState(false);
  const [refreshed, setRefreshed] = useState<{ scope: string; source: LoadedProductionSource } | null>(null);

  const selectionOperationKey = `operation:${root}/selection`;
  const [selectionOperation] = useAdminValue<Operation | undefined>(selectionOperationKey, undefined);
  const cloudOperationKey = `operation:${root}/render-orders`;
  const [cloudOperation] = useAdminValue<Operation | undefined>(cloudOperationKey, undefined);
  const [cloudBusy, setCloudBusy] = useState(false);

  const [speechImport, setSpeechImport] = useState<{ id: string; value: BrowserSpeechImport } | null>(null);
  const [importing, setImporting] = useState(false);
  const importRequest = useRef<AbortController | null>(null);

  const anchor = useRef<PresentationAnchor>(params.get("moment") ? { momentId: params.get("moment")!, offsetMs: 0 } : null);
  const readAnchor = useCallback(() => anchor.current, []);
  const retainAnchor = useCallback((next: PresentationAnchor) => {
    anchor.current = next;
  }, []);

  const [playback, setPlayback] = useState({ muted: true, volume: 0.5 });
  const preview = useRef<ProductionPreviewHandle>(null);
  const alive = useRef(true);
  const settlementGeneration = useRef(readScopeGeneration()).current;
  const assetCaches = useRef(new Map<string, PreviewMediaCache>());

  // Sliding-window media & audio prefetch state (never blocks initial Player mount or changes inputProps/playerKey).
  const [playheadCueIndex, setPlayheadCueIndex] = useState(0);
  const [audioProbeVersion, setAudioProbeVersion] = useState(0);
  const [prefetchLabel, setPrefetchLabel] = useState<string | null>(null);
  const lastPrefetchRef = useRef<{ key: string; cueIndex: number } | null>(null);
  const cloudAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    alive.current = true;
    const pointers = capturedPointers.current;
    return () => {
      alive.current = false;
      pointers.clear();
    };
  }, []);

  useEffect(() => {
    try {
      setCharacterShortcuts(localStorage.getItem(characterPreference) !== "off");
    } catch (error) {
      setNotice(`Keyboard preference unavailable: ${message(error)}`);
    }
  }, []);

  useLayoutEffect(() => {
    if (!focusRequest) return;
    if (focusRequest === "search") {
      searchInput.current?.focus({ preventScroll: true });
    } else {
      const metadata = propertiesNode.current?.querySelector<HTMLDetailsElement>("details");
      if (metadata) {
        metadata.open = true;
        const target = metadata.querySelector<HTMLElement>("input:not(:disabled),[data-add-tag]:not(:disabled)");
        (target ?? propertiesNode.current)?.focus({ preventScroll: true });
      }
    }
    setFocusRequest(null);
  }, [focusRequest, mobilePanel, inspectorTab]);

  function setCharacterPreference(enabled: boolean) {
    setCharacterShortcuts(enabled);
    try {
      localStorage.setItem(characterPreference, enabled ? "on" : "off");
    } catch (error) {
      setNotice(`Keyboard preference lasts for this workspace only: ${message(error)}`);
    }
  }
  useEffect(() => () => { importRequest.current?.abort(); cloudAbortRef.current?.abort(); }, []);
  useEffect(() => () => { if (speechImport) disposeBrowserSpeech(speechImport.value); }, [speechImport]);

  const readSource = useCallback(
    <T,>(url: string, signal: AbortSignal, init?: { method?: "GET" | "POST"; body?: unknown }) =>
      init?.method === "POST"
        ? session.read<T>(url, signal, () =>
            apiFetch<T>(url, { method: "POST", signal, cache: "no-store", body: JSON.stringify(init.body) }),
          )
        : session.read<T>(url, signal),
    [session],
  );

  const query = useQuery({
    queryKey: ["admin", session.scope, scope],
    enabled: !blocked,
    staleTime: Infinity,
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: ({ signal }) =>
      loadProductionStudioSource(readSource, {
        gameId: game.id,
        gameKind: game.gameKind,
        audience,
        thinking: sourceThinking,
        signal,
      }),
  });
  const loaded = blocked ? null : refreshed?.scope === scope ? refreshed.source : query.data;

  // Source-scoped ObjectURL cache cleanup
  useEffect(() => {
    for (const [hash, cache] of assetCaches.current) {
      if (hash !== loaded?.snapshot.sourceHash) {
        const filter = {
          predicate: (candidate: { queryKey: readonly unknown[] }) => {
            const resource = String(candidate.queryKey[2]);
            return (
              candidate.queryKey[0] === "admin" &&
              candidate.queryKey[1] === session.scope &&
              resource.startsWith(`${root}/source?`) &&
              [":media", ":recordings", ":generated-audio"].some((suffix) => resource.endsWith(suffix)) &&
              candidate.queryKey[3] === hash
            );
          },
        };
        void client.cancelQueries(filter);
        client.removeQueries(filter);
        cache.urls.forEach((url) => URL.revokeObjectURL(url));
        cache.decodedImages?.clear();
        assetCaches.current.delete(hash);
      }
    }
  }, [loaded?.snapshot.sourceHash, client, root, session.scope]);

  useEffect(() => {
    const caches = assetCaches.current;
    return () => {
      const filter = {
        predicate: (candidate: { queryKey: readonly unknown[] }) =>
          candidate.queryKey[0] === "admin" &&
          candidate.queryKey[1] === session.scope &&
          String(candidate.queryKey[2]).startsWith(`${root}/source?`),
      };
      void client.cancelQueries(filter);
      client.removeQueries(filter);
      caches.forEach((cache) => {
        cache.urls.forEach((url) => URL.revokeObjectURL(url));
        cache.decodedImages?.clear();
      });
      caches.clear();
    };
  }, [client, root, session.scope]);

  const audioPublication = useQuery({
    queryKey: ["admin", session.scope, `${scope}:audio-publication`, loaded?.snapshot.sourceHash],
    enabled: Boolean(loaded) && !blocked,
    retry: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    queryFn: ({ signal }) =>
      session.read<PublishedAudioTrack | null>(
        `${root}/audio/manifest?audience=${audience}&thinking=${sourceThinking ? "on" : "off"}`,
        signal,
      ),
  });

  const audioLoadedIso = useMemo(
    () => (audioPublication.dataUpdatedAt > 0 ? new Date(audioPublication.dataUpdatedAt).toISOString() : null),
    [audioPublication.dataUpdatedAt],
  );

  // Persistent Unified Task Queue (Aurora-safe: polls every 4s ONLY while summary.active > 0)
  const taskQueue = useStudioTaskQueue(
    {
      gameId: game.id,
      visualPublishedCutoff: loaded?.snapshot.publicationCutoff ?? null,
      audioUpdatedCutoff: audioLoadedIso,
    },
    !blocked,
  );
  const refetchTasks = taskQueue.refetch;
  useEffect(() => {
    if (taskDrawerOpen && !prevTaskDrawerOpenRef.current && !blocked) {
      void refetchTasks();
    }
    prevTaskDrawerOpenRef.current = taskDrawerOpen;
  }, [taskDrawerOpen, blocked, refetchTasks]);

  const annotations = useMemo(
    () =>
      Object.fromEntries(
        [...(loaded?.annotations ?? []), ...Object.values(saved)].map((annotation) => [
          annotation.momentId,
          annotation.tags,
        ]),
      ),
    [loaded, saved],
  );

  const reviewCheck = useQuery({
    queryKey: ["admin", session.scope, `${scope}:review`, loaded?.snapshot.sourceHash, review?.fingerprint],
    enabled: Boolean(review) && Boolean(loaded) && !blocked,
    retry: false,
    refetchOnWindowFocus: false,
    staleTime: Infinity,
    queryFn: ({ signal }) =>
      session.read<{
        fingerprint: string;
        audio: { eligible: number; covered: number; missing: number; mismatched: number; unverifiable: number };
      }>(`${root}/cut-preview`, signal, () =>
        apiFetch(`${root}/cut-preview`, {
          method: "POST",
          signal,
          body: JSON.stringify({
            audience,
            thinking: sourceThinking,
            snapshot: loaded!.snapshot,
            recipe: review!.recipe,
            music: review!.music,
            volume: review!.volume,
          }),
        }),
      ),
  });
  const reviewPending = Boolean(review) && !reviewCheck.data;
  const reviewChanged = Boolean(reviewCheck.data) && reviewCheck.data!.fingerprint !== review?.fingerprint;
  useEffect(() => {
    if (reviewChanged) setCutNeedsReview(true);
  }, [reviewChanged]);

  const view: "source" | "cut" =
    params.get("view") === "cut" || (Boolean(review) && !params.has("view")) ? "cut" : "source";

  const { selectionError, selectedIds } = useMemo(() => {
    if (!loaded) return { selectionError: null as string | null, selectedIds: [] as string[] };
    try {
      return {
        selectionError: null,
        selectedIds: selectProductionMoments(loaded.catalog, selection, annotations).map((moment) => moment.id),
      };
    } catch (error) {
      return { selectionError: message(error), selectedIds: [] as string[] };
    }
  }, [loaded, selection, annotations]);

  const selectedKey = JSON.stringify(selectedIds);
  const stableSelectedIds = useMemo(() => JSON.parse(selectedKey) as string[], [selectedKey]);
  const includedSet = useMemo(() => new Set(stableSelectedIds), [stableSelectedIds]);

  const playableIds = useMemo(
    () =>
      view === "source"
        ? (loaded?.catalog.moments.filter((moment) => thinking || moment.kind !== "thinking").map((moment) => moment.id) ?? [])
        : stableSelectedIds,
    [view, loaded, stableSelectedIds, thinking],
  );
  const preparationIds = useMemo(
    () => productionMediaIds(playableIds, stableSelectedIds),
    [playableIds, stableSelectedIds],
  );

  const effectivePresentation = useMemo(() => {
    if (!loaded) return null;
    if (game.gameKind === "puzzler" && loaded.puzzlerSource) {
      return bindPuzzlerProductionPresentation(
        loaded.puzzlerSource,
        loaded.catalog,
        settings.boardMode ?? "auto",
      );
    }
    return loaded.presentation;
  }, [loaded, game.gameKind, settings.boardMode]);

  // Local browser WAV/JSON import remains exact & validated when present.
  const recordings = useQuery({
    queryKey: [
      "admin",
      session.scope,
      `${scope}:recordings`,
      loaded?.snapshot.sourceHash,
      speechImport?.id,
      settings.boardMode ?? "auto",
      JSON.stringify(preparationIds),
    ],
    enabled: Boolean(speechImport) && Boolean(effectivePresentation) && !blocked,
    staleTime: Infinity,
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: ({ signal }) => prepareBrowserSpeech(speechImport!.value, effectivePresentation!, preparationIds, signal),
  });

  // Fast non-blocking synchronous preview metadata from catalog + PublishedAudioTrack (0 downloads upfront!)
  const previewAudioMeta = useMemo(() => {
    if (!effectivePresentation || speechImport || !audioPublication.isSuccess) return null;
    return buildPreviewAudioMetadata(effectivePresentation, audioPublication.data ?? null);
  }, [effectivePresentation, speechImport, audioPublication.isSuccess, audioPublication.data]);

  const attachedPresentation = speechImport ? (recordings.data?.source ?? null) : (previewAudioMeta?.source ?? null);
  const selectedRecordings = speechImport ? recordings.data?.recordings : previewAudioMeta?.recordings;

  // Source-scoped live preview asset store so sliding-window images/audio stream into ReplayFrame
  // without mutating <Player inputProps>, re-running localize(), or deferring mid-playback commits.
  const sourceHash = loaded?.snapshot.sourceHash ?? null;
  const previewAssetStore = useMemo(
    () => new PreviewAssetStore(builtinHouseImageAssets()),
    // Re-create cleanly per pinned sourceHash so revoked ObjectURLs never linger across reloads.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sourceHash],
  );

  // Pre-warm static House room plates + brand logo once per browser session for frame-0 transitions.
  useEffect(() => {
    prewarmBuiltinHouseImages(game.gameKind);
  }, [game.gameKind]);

  // Compilation assets stay decoupled from sliding-window media hydration so manifest & <Player inputProps> never churn.
  const compileAssets = useMemo<Record<string, CachedAsset> | null>(() => {
    if (!loaded) return null;
    const builtins = builtinHouseImageAssets();
    const cache = assetCaches.current.get(loaded.snapshot.sourceHash);
    const cached = snapshotCacheAssets(cache);
    if (speechImport) {
      if (!recordings.data) return null;
      return { ...builtins, ...cached, ...recordings.data.assets };
    }
    if (!previewAudioMeta) return null;
    return { ...builtins, ...previewAudioMeta.assets, ...cached };
    // audioProbeVersion only bumps when a non-builtin score track had to be probed before initial compile.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded, speechImport, recordings.data, previewAudioMeta, audioProbeVersion]);

  // Compile synchronously for immediate Player mount; if a non-builtin score track still needs probing, catch cleanly.
  const compiledResult = useMemo(() => {
    if (!attachedPresentation || !compileAssets) return { compiled: null, missingAudioError: null as string | null };
    try {
      const compiled = compilePresentation({
        source: attachedPresentation,
        selectedIds: playableIds,
        profile: settings.profile,
        fps: settings.fps,
        assets: compileAssets,
        music: settings.music,
        volume: settings.volume,
      });
      return { compiled, missingAudioError: null };
    } catch (error) {
      return { compiled: null, missingAudioError: message(error) };
    }
  }, [attachedPresentation, playableIds, compileAssets, settings]);

  const all = compiledResult.compiled;

  // Prioritized initial burst: preload the game's bounded set of cast cutouts, portraits, and wolf forms
  // once per source so ComposedRoom, SoloPresentation, VotePresentation, and DiaryRoomStage are ready across the whole episode.
  useEffect(() => {
    if (!loaded || blocked || !attachedPresentation) return;
    const sourceCues = attachedPresentation.flatMap((moment) => moment.segments);
    if (!sourceCues.length) return;
    const hash = loaded.snapshot.sourceHash;
    let cache = assetCaches.current.get(hash);
    if (!cache) {
      cache = { assets: new Map(), urls: new Map(), decodedImages: new Map() };
      assetCaches.current.set(hash, cache);
    }
    const existing = snapshotCacheAssets(cache);
    if (Object.keys(existing).length > 0) {
      previewAssetStore.merge(existing);
    }
    const controller = new AbortController();
    const { signal } = controller;
    void preparePreviewCastMedia(sourceCues, {
      signal,
      cache,
      privateMedia: {
        read: (url, abort) => session.readMedia(url, abort),
        urls: cache.urls,
      },
      publicDelivery,
      concurrency: 6,
      onAssetReady: (url, asset) => {
        if (!signal.aborted && alive.current) {
          previewAssetStore.merge({ [url]: asset });
        }
      },
    })
      .then((resolved) => {
        if (!signal.aborted && alive.current && Object.keys(resolved).length > 0) {
          previewAssetStore.merge(resolved);
        }
      })
      .catch(() => {
        // Cast preload is best-effort; sliding-window prefetch and stage handlers cover retries/errors.
      });
    return () => {
      controller.abort();
    };
  }, [loaded, blocked, attachedPresentation, session, publicDelivery, previewAssetStore]);

  // Bounded-concurrency sliding-window media & audio prefetch around playhead (Strict Mode safe, never blocks Player mount!)
  useEffect(() => {
    if (!loaded || blocked || !attachedPresentation) return;
    const cues = all?.cues ?? attachedPresentation.flatMap((moment) => moment.segments);
    if (!cues.length) return;
    const hash = loaded.snapshot.sourceHash;
    let cache = assetCaches.current.get(hash);
    if (!cache) {
      cache = { assets: new Map(), urls: new Map(), decodedImages: new Map() };
      assetCaches.current.set(hash, cache);
    }
    const windowKey = `${hash}:${view}:${view === "cut" ? selectedKey : "all"}:${audioPublication.dataUpdatedAt}:${speechImport?.id ?? "pub"}:${JSON.stringify(publicDelivery ?? null)}`;
    const previous = lastPrefetchRef.current;
    if (previous && previous.key === windowKey && Math.abs(playheadCueIndex - previous.cueIndex) < 4) {
      return;
    }

    const controller = new AbortController();
    const { signal } = controller;
    const clips = !speechImport && previewAudioMeta ? previewAudioMeta.clips : [];
    const clipIndex = clips.length
      ? findNearestPreviewClipIndex(cues, playheadCueIndex, previewAudioMeta!.clipIndexByMomentId)
      : 0;

    void (async () => {
      try {
        const [mediaRes, audioRes] = await Promise.all([
          preparePreviewMediaWindow(cues, playheadCueIndex, {
            signal,
            cache,
            privateMedia: {
              read: (url, abort) => session.readMedia(url, abort),
              urls: cache.urls,
            },
            publicDelivery,
            radius: 12,
            concurrency: 6,
            includeMusic: true,
            onAssetReady: (url, asset) => {
              if (!signal.aborted && alive.current) {
                previewAssetStore.merge({ [url]: asset });
              }
            },
            onProgress: (progress) => {
              if (!signal.aborted && alive.current && progress.total > 0) {
                setPrefetchLabel(
                  progress.loaded < progress.total
                    ? `Hydrating preview ${progress.loaded}/${progress.total}`
                    : null,
                );
              }
            },
          }),
          clips.length > 0
            ? prefetchPreviewAudioWindow(clips, clipIndex, {
                signal,
                cache,
                read: (url, abort) => session.readMedia(url, abort),
                radius: 12,
                concurrency: 6,
                onClipReady: (clip, asset, progress) => {
                  if (!signal.aborted && alive.current) {
                    previewAssetStore.merge({ [clip.url]: asset });
                    setPrefetchLabel(
                      progress.loaded < progress.total
                        ? `Audio window ${progress.loaded}/${progress.total}`
                        : null,
                    );
                  }
                },
              })
            : Promise.resolve(null),
        ]);
        if (signal.aborted || !alive.current) return;
        // Commit window watermark ONLY after successful non-aborted completion (Strict Mode safe!).
        lastPrefetchRef.current = { key: windowKey, cueIndex: playheadCueIndex };
        const mergedResolved: Record<string, CachedAsset> = {
          ...mediaRes.resolved,
          ...(audioRes ? audioRes.resolved : {}),
        };
        setPrefetchLabel(null);
        if (Object.keys(mergedResolved).length > 0) {
          previewAssetStore.merge(mergedResolved);
          if (compiledResult.missingAudioError) {
            setAudioProbeVersion((version) => version + 1);
          }
        }
      } catch (error) {
        if (!signal.aborted && alive.current) {
          setPrefetchLabel(null);
          if (compiledResult.missingAudioError) {
            setNotice(message(error));
          }
        }
      }
    })();

    return () => {
      controller.abort();
    };
  }, [
    loaded,
    blocked,
    attachedPresentation,
    all,
    view,
    selectedKey,
    playheadCueIndex,
    audioPublication.dataUpdatedAt,
    speechImport,
    previewAudioMeta,
    session,
    publicDelivery,
    compiledResult.missingAudioError,
    previewAssetStore,
  ]);

  // Stable base.revision & base.assets: does NOT churn on tag toggles, sliding-window prefetch hydration,
  // or activating a replacement audio take (so <Player key={playerKey}> stays mounted in place).
  const stableAudioRev = speechImport?.id ?? "published";
  const base = useMemo<ReplayManifest | null>(
    () =>
      loaded && all && compileAssets
        ? {
            schema: "house.replay-export",
            version: 2,
            game: {
              id: game.id,
              slug: game.slug,
              kind: game.gameKind,
              ...(audience !== "public" ? { audience } : {}),
            },
            ...settings,
            thinking: view === "source" ? thinking : sourceThinking,
            cues: all.cues,
            timeline: all.timeline,
            audio: all.audio,
            assets: compileAssets,
            staticFiles: {},
            boundary: {
              eventSequence: loaded.snapshot.throughEventSequence,
              cursor: loaded.snapshot.throughCursor,
              publicationCutoff: loaded.snapshot.publicationCutoff,
            },
            range: { fromFrame: 0, untilFrame: Math.max(1, Math.ceil((all.audio.durationMs * settings.fps) / 1000)) },
            revision: `${loaded.snapshot.sourceHash}:${stableAudioRev}`,
            dirty: false,
          }
        : null,
    [loaded, all, compileAssets, settings, game.id, game.slug, game.gameKind, audience, thinking, sourceThinking, view, stableAudioRev],
  );
  const visibleMoments = useMemo(() => loaded?.catalog.moments ?? [], [loaded]);
  const inspected =
    visibleMoments.find((moment) => moment.id === (following ? activeId : pinnedId)) ??
    visibleMoments.find((moment) => moment.id === params.get("moment")) ??
    visibleMoments[0];

  const presentationById = useMemo(
    () => new Map((effectivePresentation ?? loaded?.presentation ?? []).map((moment) => [moment.id, moment])),
    [effectivePresentation, loaded],
  );
  const attachedPresentationById = useMemo(
    () => new Map((attachedPresentation ?? effectivePresentation ?? loaded?.presentation ?? []).map((moment) => [moment.id, moment])),
    [attachedPresentation, effectivePresentation, loaded],
  );
  const inspectedChapterMomentIds = useMemo(() => {
    if (!inspected?.chapter) return [];
    const targetKey = chapterScopeKey(scopeFromChapter(inspected.chapter));
    return visibleMoments
      .filter((moment) => moment.chapter && chapterScopeKey(scopeFromChapter(moment.chapter)) === targetKey)
      .map((moment) => moment.id);
  }, [inspected, visibleMoments]);

  const inspectedCue = inspected ? presentationById.get(inspected.id)?.segments[0] : undefined;
  const cursorSceneContext = useMemo(
    () => extractCursorSceneContext(inspected, inspectedCue),
    [inspected, inspectedCue],
  );
  const contextSceneId = cursorSceneContext?.sceneId ?? null;
  const effectiveSelectedIds = useMemo(
    () => (selectedMomentIds.size === 0 ? [] : listedMomentIds.filter((id) => selectedMomentIds.has(id))),
    [listedMomentIds, selectedMomentIds],
  );

  const visiblePresentation = useMemo(() => {
    const visible = new Set(
      visibleMoments
        .filter((moment) => view !== "source" || thinking || moment.kind !== "thinking")
        .map((moment) => moment.id),
    );
    return attachedPresentation?.filter((moment) => visible.has(moment.id));
  }, [attachedPresentation, visibleMoments, view, thinking]);

  const sourceTimings = useMemo(() => {
    if (!all || !attachedPresentation || !compileAssets) return all;
    if (view !== "source" || thinking) return all;
    try {
      return compilePresentation({
        source: attachedPresentation,
        selectedIds: visibleMoments.map((moment) => moment.id),
        profile: settings.profile,
        fps: settings.fps,
        assets: compileAssets,
        music: false,
        volume: 0,
      });
    } catch {
      return all;
    }
  }, [all, attachedPresentation, compileAssets, view, thinking, visibleMoments, settings.profile, settings.fps]);

  const timingById = useMemo(() => {
    const timings = new Map(sourceTimings?.moments.map((moment) => [moment.id, moment]));
    for (const [resultId, summaryId] of Object.entries(sourceTimings?.joinedResults ?? {})) {
      const summary = timings.get(summaryId);
      if (summary) timings.set(resultId, summary);
    }
    return timings;
  }, [sourceTimings]);

  const cutTiming = useMemo(() => {
    if (!attachedPresentation || !compileAssets) return null;
    if (view === "cut") return all;
    try {
      return compilePresentation({
        source: attachedPresentation,
        selectedIds: stableSelectedIds,
        profile: settings.profile,
        fps: settings.fps,
        assets: compileAssets,
        music: settings.music,
        volume: settings.volume,
      });
    } catch {
      return null;
    }
  }, [view, all, attachedPresentation, stableSelectedIds, settings.profile, settings.fps, settings.music, settings.volume, compileAssets]);

  const fullCutDuration = Math.ceil(((cutTiming?.audio.durationMs ?? 0) * settings.fps) / 1000);
  const effectiveCutRange = useMemo(
    () => (fullCutDuration > 0 && settings.range ? clampPresentationRange(fullCutDuration, settings.range) : undefined),
    [fullCutDuration, settings.range],
  );
  const cutDuration = effectiveCutRange
    ? effectiveCutRange.untilFrame - effectiveCutRange.fromFrame
    : fullCutDuration;

  const availableScopes = useMemo(() => {
    const tree = buildChapterTree(visibleMoments, includedSet);
    const items: { scope: ProductionChapterScope; label: string }[] = [];
    for (const group of tree) {
      items.push({ scope: group.scope, label: group.label });
      for (const leaf of group.leaves) {
        items.push({ scope: leaf.scope, label: leaf.label });
      }
    }
    return items;
  }, [visibleMoments, includedSet]);

  const onActiveMomentChange = useCallback(
    (state: { momentId: string | null; view: "source" | "cut"; revision: string }) => {
      if (state.view === view && state.revision === base?.revision) setActiveId(state.momentId);
    },
    [view, base?.revision],
  );

  function navigate(key: string, value: string) {
    const next = new URLSearchParams(params);
    next.set(key, value);
    router.replace(`/admin/production/games/${encodeURIComponent(game.id)}?${next}`, { scroll: false });
  }

  function edit(action: () => void) {
    preview.current?.pauseAndRetainAnchor();
    action();
  }

  function commitHistoryEntry(entry: Parameters<typeof pushStudioHistory>[1]) {
    const nextHistory = pushStudioHistory(historyRef.current, entry);
    historyRef.current = nextHistory;
    setHistory(nextHistory);
  }

  function applyRecipeChange(
    updater: ProductionRecipe | ((prev: ProductionRecipe) => ProductionRecipe),
    label: string,
  ): boolean {
    const prev = selectionRef.current;
    const next = typeof updater === "function" ? updater(prev) : updater;
    if (areStudioRecipesEqual(prev, next)) return false;
    edit(() => {
      selectionRef.current = next;
      setSelection(next);
    });
    commitHistoryEntry({ kind: "recipe", label, before: prev, after: next });
    return true;
  }

  function applySettingsChange(
    updater: ProductionPresentationSettings | ((prev: ProductionPresentationSettings) => ProductionPresentationSettings),
    label: string,
  ): boolean {
    const prev = settingsRef.current;
    const next = typeof updater === "function" ? updater(prev) : updater;
    if (areStudioSettingsEqual(prev, next)) return false;
    edit(() => {
      settingsRef.current = next;
      setSettings(next);
    });
    commitHistoryEntry({ kind: "settings", label, before: prev, after: next });
    return true;
  }

  function syncAnnotationDrafts(records: readonly MomentAnnotation[]) {
    for (const rec of records) {
      const draftKey = `draft:${root}:${audience}:moment:${rec.momentId}`;
      if (session.get(draftKey) !== undefined) {
        session.set(draftKey, { revision: rec.revision, rows: Object.entries(rec.tags) });
      }
      session.delete(`${draftKey}:conflict`);
      session.delete(`${draftKey}:error`);
    }
  }

  async function applyTagChangesToServer(
    changes: readonly StudioTagChange[],
    direction: "undo" | "redo",
  ): Promise<void> {
    if (!loaded || changes.length === 0) return;
    const byId = new Map<string, MomentAnnotation>([
      ...loaded.annotations.map((item): [string, MomentAnnotation] => [item.momentId, item]),
      ...Object.values(savedRef.current).map((item): [string, MomentAnnotation] => [item.momentId, item]),
    ]);

    const applyRecords = (records: readonly MomentAnnotation[]) => {
      const nextSaved = { ...savedRef.current };
      for (const rec of records) {
        nextSaved[rec.momentId] = rec;
        byId.set(rec.momentId, rec);
      }
      savedRef.current = nextSaved;
      if (alive.current) {
        setSaved(nextSaved);
        syncAnnotationDrafts(records);
      }
    };

    const uniformPatch = changes.length > 1 ? computeUniformBulkTagPatch(changes, direction) : null;
    if (uniformPatch) {
      const ids = changes.map((change) => change.momentId);
      let conflictsCount = 0;
      for (let start = 0; start < ids.length; start += BULK_ANNOTATION_MAX_MOMENTS) {
        const chunk = ids.slice(start, start + BULK_ANNOTATION_MAX_MOMENTS);
        const expectedRevisions: Record<string, number> = {};
        for (const id of chunk) expectedRevisions[id] = byId.get(id)?.revision ?? 0;
        const response = await submitBulkMomentAnnotations(
          (key, url, body, retryUnknown) => session.execute(key, url, body, retryUnknown),
          game.id,
          {
            snapshot: loaded.snapshot as unknown as Record<string, unknown>,
            audience,
            thinking: sourceThinking,
            momentIds: chunk,
            ...(uniformPatch.addTags ? { addTags: uniformPatch.addTags } : {}),
            ...(uniformPatch.removeTagKeys ? { removeTagKeys: uniformPatch.removeTagKeys } : {}),
            expectedRevisions,
          },
        );
        if (response) {
          applyRecords([...response.annotations, ...(response.conflicts ?? [])]);
          conflictsCount += response.conflicts?.length ?? 0;
        }
      }
      if (conflictsCount > 0) {
        setCutConflict(true);
        throw new Error(`${conflictsCount} ${conflictsCount === 1 ? "beat had" : "beats had"} newer saved revisions.`);
      }
      return;
    }

    for (const change of changes) {
      const targetTags = direction === "undo" ? change.before : change.after;
      const expectedRevision = byId.get(change.momentId)?.revision ?? 0;
      const result = await session.execute<MomentAnnotation>(
        `operation:${root}/moments/${change.momentId}/annotation:history:${crypto.randomUUID()}`,
        `${root}/moments/${encodeURIComponent(change.momentId)}/annotation`,
        {
          snapshot: loaded.snapshot,
          audience,
          thinking: sourceThinking,
          expectedRevision,
          tags: targetTags,
        },
        false,
      );
      if (result) applyRecords([result]);
    }
  }

  function enqueueHistoryStep(direction: "undo" | "redo") {
    historyQueueRef.current = historyQueueRef.current
      .catch(() => {})
      .then(async () => {
        if (!alive.current || !loaded) return;
        const current = historyRef.current;
        const candidate = direction === "undo" ? peekUndo(current) : peekRedo(current);
        if (!candidate) return;

        if (candidate.kind === "recipe") {
          const stepped = direction === "undo" ? stepUndo(current) : stepRedo(current);
          if (!stepped || stepped.entry.kind !== "recipe") return;
          const target = direction === "undo" ? stepped.entry.before : stepped.entry.after;
          edit(() => {
            selectionRef.current = target;
            setSelection(target);
          });
          historyRef.current = stepped.state;
          setHistory(stepped.state);
          setNotice(`${direction === "undo" ? "Undid" : "Redid"}: ${stepped.entry.label}`);
          return;
        }

        if (candidate.kind === "settings") {
          const stepped = direction === "undo" ? stepUndo(current) : stepRedo(current);
          if (!stepped || stepped.entry.kind !== "settings") return;
          const target = direction === "undo" ? stepped.entry.before : stepped.entry.after;
          edit(() => {
            settingsRef.current = target;
            setSettings(target);
          });
          historyRef.current = stepped.state;
          setHistory(stepped.state);
          setNotice(`${direction === "undo" ? "Undid" : "Redid"}: ${stepped.entry.label}`);
          return;
        }

        setHistoryBusy(true);
        preview.current?.pauseAndRetainAnchor();
        try {
          await applyTagChangesToServer(candidate.changes, direction);
          if (!alive.current) return;
          const stepped = direction === "undo" ? stepUndo(historyRef.current) : stepRedo(historyRef.current);
          if (stepped) {
            historyRef.current = stepped.state;
            setHistory(stepped.state);
            setNotice(`${direction === "undo" ? "Undid" : "Redid"}: ${stepped.entry.label}`);
          }
        } catch (error) {
          if (!alive.current) return;
          if (error instanceof ApiError && error.status === 409 && error.payload) {
            try {
              const conflictPayload = error.payload as { current?: MomentAnnotation };
              if (conflictPayload.current?.momentId) {
                const nextSaved = { ...savedRef.current, [conflictPayload.current.momentId]: conflictPayload.current };
                savedRef.current = nextSaved;
                setSaved(nextSaved);
                syncAnnotationDrafts([conflictPayload.current]);
                setCutConflict(true);
              } else {
                const bulkConflict = decodeBulkMomentAnnotationResponse(error.payload);
                const merged = [...bulkConflict.annotations, ...(bulkConflict.conflicts ?? [])];
                const nextSaved = { ...savedRef.current };
                for (const rec of merged) nextSaved[rec.momentId] = rec;
                savedRef.current = nextSaved;
                setSaved(nextSaved);
                syncAnnotationDrafts(merged);
                setCutConflict(true);
              }
            } catch {
              setCutConflict(true);
            }
          }
          setNotice(`${direction === "undo" ? "Undo" : "Redo"} failed: ${message(error)}`);
        } finally {
          if (alive.current) setHistoryBusy(false);
        }
      });
  }

  function changeView(next: "source" | "cut") {
    edit(() => navigate("view", next));
    setSearch("");
    setSelectedMomentIds(new Set());
    setFollowing(true);
    setMobilePanel("moments");
  }

  function followCurrentMoment() {
    setFollowing(true);
  }

  function toggleBeatInclusion(momentId: string) {
    if (!loaded) return;
    const currentlyIncluded = includedSet.has(momentId);
    applyRecipeChange(
      (prev) => toggleRecipeBeatInclusion(prev, loaded.catalog, annotations, momentId, currentlyIncluded),
      currentlyIncluded ? "Exclude 1 beat" : "Include 1 beat",
    );
  }

  function bulkInclusion(ids: readonly string[], include: boolean) {
    if (!loaded || !ids.length) return;
    const changed = applyRecipeChange(
      (prev) => applyBulkRecipeInclusion(prev, loaded.catalog, annotations, ids, include),
      `${include ? "Include" : "Exclude"} ${ids.length} ${ids.length === 1 ? "beat" : "beats"}`,
    );
    if (!changed) {
      if (include && !selectionRef.current.thinking) {
        const momentById = new Map(loaded.catalog.moments.map((item) => [item.id, item]));
        if (ids.every((id) => momentById.get(id)?.kind === "thinking")) {
          setNotice("Thinking is unavailable in Mystery. Switch to Omniscient to include thoughts.");
          return;
        }
      }
      setNotice(
        ids.length === 1
          ? `Beat is already ${include ? "included in" : "excluded from"} My Cut.`
          : `All ${ids.length} beats are already ${include ? "included in" : "excluded from"} My Cut.`,
      );
      return;
    }
    setNotice(`${include ? "Included" : "Excluded"} ${ids.length} ${ids.length === 1 ? "beat" : "beats"} in My Cut.`);
  }

  async function handleBulkTag(ids: readonly string[], label: ProductionLabel) {
    if (!loaded || !ids.length || bulkBusy) return;
    setBulkBusy(true);
    setNotice(null);
    preview.current?.pauseAndRetainAnchor();
    try {
      const byId = new Map<string, MomentAnnotation>([
        ...loaded.annotations.map((item): [string, MomentAnnotation] => [item.momentId, item]),
        ...Object.values(savedRef.current).map((item): [string, MomentAnnotation] => [item.momentId, item]),
      ]);
      const beforeById = new Map<string, ProductionTags>();
      for (const id of ids) {
        beforeById.set(id, { ...(byId.get(id)?.tags ?? {}) });
      }
      const recordedChanges: StudioTagChange[] = [];
      let totalUpdated = 0;
      let totalConflicts = 0;
      for (let start = 0; start < ids.length; start += BULK_ANNOTATION_MAX_MOMENTS) {
        const chunk = ids.slice(start, start + BULK_ANNOTATION_MAX_MOMENTS);
        const expectedRevisions: Record<string, number> = {};
        for (const id of chunk) {
          expectedRevisions[id] = byId.get(id)?.revision ?? 0;
        }
        const response = await submitBulkMomentAnnotations(
          (key, url, body, retryUnknown) => session.execute(key, url, body, retryUnknown),
          game.id,
          {
            snapshot: loaded.snapshot as unknown as Record<string, unknown>,
            audience,
            thinking: sourceThinking,
            momentIds: chunk,
            addTags: { [productionLabelKey(label)]: "true" },
            expectedRevisions,
          },
        );
        if (response && alive.current) {
          totalUpdated += response.updatedCount;
          totalConflicts += response.conflicts?.length ?? 0;
          const nextSaved = { ...savedRef.current };
          for (const rec of response.annotations) {
            const before = beforeById.get(rec.momentId) ?? {};
            if (!areStudioTagsEqual(before, rec.tags)) {
              recordedChanges.push({ momentId: rec.momentId, before, after: { ...rec.tags } });
            }
            nextSaved[rec.momentId] = rec;
            byId.set(rec.momentId, rec);
          }
          if (response.conflicts) {
            for (const rec of response.conflicts) {
              nextSaved[rec.momentId] = rec;
              byId.set(rec.momentId, rec);
            }
          }
          savedRef.current = nextSaved;
          setSaved(nextSaved);
          syncAnnotationDrafts([...response.annotations, ...(response.conflicts ?? [])]);
        }
      }
      if (alive.current) {
        if (recordedChanges.length > 0) {
          commitHistoryEntry({
            kind: "tags",
            label: `Tag ${recordedChanges.length} ${recordedChanges.length === 1 ? "beat" : "beats"} as ${PRODUCTION_LABELS[label]}`,
            changes: recordedChanges,
          });
        }
        if (totalConflicts > 0) {
          setCutConflict(true);
          setNotice(
            `Tagged ${totalUpdated} beats as ${PRODUCTION_LABELS[label]}; ${totalConflicts} had newer revisions.`,
          );
        } else {
          setNotice(`Tagged ${totalUpdated} beats as ${PRODUCTION_LABELS[label]}.`);
        }
      }
    } catch (error) {
      if (!alive.current) return;
      if (error instanceof ApiError && error.status === 409 && error.payload) {
        try {
          const conflictRes = decodeBulkMomentAnnotationResponse(error.payload);
          const nextSaved = { ...savedRef.current };
          for (const rec of conflictRes.annotations) nextSaved[rec.momentId] = rec;
          if (conflictRes.conflicts) {
            for (const rec of conflictRes.conflicts) nextSaved[rec.momentId] = rec;
          }
          savedRef.current = nextSaved;
          setSaved(nextSaved);
          syncAnnotationDrafts([...conflictRes.annotations, ...(conflictRes.conflicts ?? [])]);
          setCutConflict(true);
          const count = conflictRes.conflicts?.length ?? conflictRes.annotations.length;
          setNotice(
            `Bulk tag conflict: ${count} ${count === 1 ? "beat had" : "beats had"} newer saved revisions. Latest tags loaded; review and retry.`,
          );
          return;
        } catch {
          setCutConflict(true);
        }
      }
      setNotice(message(error));
    } finally {
      if (alive.current) setBulkBusy(false);
    }
  }

  function resolveCutFrame(absFrame: number, momentId: string | null, offsetFrames: number): number | null {
    if (view === "cut") return absFrame;
    if (!momentId || !cutTiming) return null;
    const cutMoment = cutTiming.moments.find(
      (item) => item.id === (cutTiming.joinedResults?.[momentId] ?? momentId),
    );
    if (!cutMoment) return null;
    return Math.min(cutMoment.endFrame - 1, cutMoment.startFrame + Math.max(0, offsetFrames));
  }

  function handleMarkIn(absFrame: number, momentId: string | null, offsetFrames: number) {
    if (fullCutDuration <= 0) return;
    const cutFrame = resolveCutFrame(absFrame, momentId, offsetFrames);
    if (cutFrame === null) {
      setNotice("Current beat is excluded from My Cut. Press I to include it or switch to My Cut to set In.");
      return;
    }
    const clampedFrom = Math.max(0, Math.min(fullCutDuration - 1, Math.round(cutFrame)));
    const existingUntil = settingsRef.current.range?.untilFrame ?? fullCutDuration;
    const untilFrame = existingUntil > clampedFrom ? Math.min(fullCutDuration, existingUntil) : fullCutDuration;
    const nextRange: ProductionFrameRange = { fromFrame: clampedFrom, untilFrame };
    applySettingsChange((prev) => ({ ...prev, range: nextRange }), `Mark In at frame ${clampedFrom}`);
    setNotice(`Marked In at frame ${clampedFrom}.`);
  }

  function handleMarkOut(absFrame: number, momentId: string | null, offsetFrames: number) {
    if (fullCutDuration <= 0) return;
    const cutFrame = resolveCutFrame(absFrame, momentId, offsetFrames);
    if (cutFrame === null) {
      setNotice("Current beat is excluded from My Cut. Press I to include it or switch to My Cut to set Out.");
      return;
    }
    const clampedUntil = Math.max(1, Math.min(fullCutDuration, Math.round(cutFrame) + 1));
    const existingFrom = settingsRef.current.range?.fromFrame ?? 0;
    const fromFrame = existingFrom < clampedUntil ? Math.max(0, existingFrom) : 0;
    const nextRange: ProductionFrameRange = { fromFrame, untilFrame: clampedUntil };
    applySettingsChange((prev) => ({ ...prev, range: nextRange }), `Mark Out at frame ${clampedUntil}`);
    setNotice(`Marked Out at frame ${clampedUntil}.`);
  }

  function handleClearRange() {
    applySettingsChange((prev) => {
      const next = { ...prev };
      delete next.range;
      return next;
    }, "Clear In/Out range");
    setNotice("Cleared In/Out trim range.");
  }

  function handleAspectRatioChange(ratio: StudioAspectRatio) {
    const changed = applySettingsChange(
      (prev) => ({ ...prev, ...studioGeometry(ratio, Math.max(prev.width, prev.height)) }),
      `Aspect ratio ${ratio}`,
    );
    if (changed) setNotice(`Monitor & export aspect ratio set to ${ratio}.`);
  }

  // Project settings.range onto Source timeline for visual brackets when browsing Source
  const displayRange = useMemo<ProductionFrameRange | undefined>(() => {
    if (!effectiveCutRange) return undefined;
    if (view === "cut") return effectiveCutRange;
    if (!cutTiming || !all) return undefined;
    const fromMoment = cutTiming.moments.find(
      (item) => effectiveCutRange.fromFrame >= item.startFrame && effectiveCutRange.fromFrame < item.endFrame,
    );
    const untilMoment = cutTiming.moments.find(
      (item) =>
        effectiveCutRange.untilFrame - 1 >= item.startFrame && effectiveCutRange.untilFrame - 1 < item.endFrame,
    );
    if (!fromMoment || !untilMoment) return undefined;
    const srcFrom = all.moments.find((item) => item.id === fromMoment.id);
    const srcUntil = all.moments.find((item) => item.id === untilMoment.id);
    if (!srcFrom || !srcUntil) return undefined;
    const mappedFrom = srcFrom.startFrame + (effectiveCutRange.fromFrame - fromMoment.startFrame);
    const mappedUntil = srcUntil.startFrame + (effectiveCutRange.untilFrame - untilMoment.startFrame);
    if (mappedUntil <= mappedFrom) return undefined;
    return { fromFrame: mappedFrom, untilFrame: mappedUntil };
  }, [effectiveCutRange, view, cutTiming, all]);

  function keyboardAvailable() {
    for (const [id, targets] of capturedPointers.current) {
      if (targets.every((target) => !target.isConnected)) capturedPointers.current.delete(id);
    }
    return (
      alive.current &&
      !blocked &&
      session.active &&
      readScopeGeneration() === settlementGeneration &&
      !Array.from(capturedPointers.current).some(([id, targets]) =>
        targets.some((target) => target.isConnected && target.hasPointerCapture(id)),
      )
    );
  }

  function handleWindowKeyDown(event: KeyboardEvent) {
    if (!keyboardAvailable() || event.defaultPrevented || studioLayerOpen(document)) {
      return;
    }

    // Platform Select All visible beats (Cmd+A / Ctrl+A) outside text-entry controls
    if (studioSelectAllChord(event) && !isStudioTextEntryTarget(event.target)) {
      if (!loaded) return;
      event.preventDefault();
      if (listedMomentIds.length === 0) {
        setNotice("No visible beats to select.");
        return;
      }
      setSelectedMomentIds(new Set(listedMomentIds));
      setNotice(
        `Selected ${listedMomentIds.length} visible ${listedMomentIds.length === 1 ? "beat" : "beats"} · X to exclude, I to include, Esc to clear`,
      );
      return;
    }

    // Generous 100-step Undo / Redo outside text-entry controls
    if (studioUndoChord(event) && !isStudioTextEntryTarget(event.target)) {
      if (!loaded || !peekUndo(historyRef.current)) return;
      event.preventDefault();
      enqueueHistoryStep("undo");
      return;
    }
    if (studioRedoChord(event) && !isStudioTextEntryTarget(event.target)) {
      if (!loaded || !peekRedo(historyRef.current)) return;
      event.preventDefault();
      enqueueHistoryStep("redo");
      return;
    }

    // Escape clears active multi-select when no modal/menu layer is open
    if (
      event.key === "Escape" &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      !isStudioTextEntryTarget(event.target) &&
      effectiveSelectedIds.length > 0
    ) {
      event.preventDefault();
      setSelectedMomentIds(new Set());
      setNotice("Cleared beat selection.");
      return;
    }

    if (!allowsStudioShortcut(event.target, event.key)) {
      return;
    }

    const binding = matchStudioShortcut(event, characterShortcuts);
    if (!binding || (binding.id !== "help" && binding.id !== "tasks" && !loaded)) return;
    const command = binding.id;
    switch (command) {
      case "source":
        changeView("source");
        break;
      case "cut":
        changeView("cut");
        break;
      case "search":
        preview.current?.pauseAndRetainAnchor();
        setPinnedId(activeId ?? inspected?.id ?? null);
        setFollowing(false);
        setLeftCollapsed(false);
        setMobilePanel("moments");
        setFocusRequest("search");
        break;
      case "tags":
        if (!inspected) return;
        preview.current?.pauseAndRetainAnchor();
        setPinnedId(inspected.id);
        setFollowing(false);
        setRightCollapsed(false);
        setInspectorTab("beat");
        setMobilePanel("properties");
        setFocusRequest("tags");
        break;
      case "exclude": {
        const targets =
          effectiveSelectedIds.length > 0
            ? effectiveSelectedIds
            : inspected?.id ?? activeId
              ? [inspected?.id ?? activeId!]
              : [];
        if (!targets.length) return;
        bulkInclusion(targets, false);
        break;
      }
      case "include": {
        const targets =
          effectiveSelectedIds.length > 0
            ? effectiveSelectedIds
            : inspected?.id ?? activeId
              ? [inspected?.id ?? activeId!]
              : [];
        if (!targets.length) return;
        bulkInclusion(targets, true);
        break;
      }
      case "follow":
        followCurrentMoment();
        break;
      case "tasks":
        setTaskDrawerOpen((open) => !open);
        break;
      case "export":
        openOps("export");
        break;
      case "help":
        openOps("keyboard");
        break;
      default:
        if (!preview.current?.runShortcut(command)) return;
    }
    event.preventDefault();
  }

  useEffect(() => {
    latestKeyHandlerRef.current = handleWindowKeyDown;
  });

  useEffect(() => {
    const listener = (event: KeyboardEvent) => latestKeyHandlerRef.current(event);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);

  function inspectMoment(id: string) {
    setPinnedId(id);
    setFollowing(false);
    if (inspectorTab !== "visual") setInspectorTab("beat");
    seekMoment(id, "content");
    const next = new URLSearchParams(params);
    next.set("moment", id);
    next.delete("scene");
    next.delete("version");
    router.replace(`/admin/production/games/${encodeURIComponent(game.id)}?${next}`, { scroll: false });
  }

  function seekMoment(id: string, at: "start" | "content" = "start") {
    const moment = visibleMoments.find((item) => item.id === id);
    if (view === "source" && moment?.kind === "thinking" && !thinking) {
      preview.current?.pauseAndRetainAnchor();
      setNotice("Thinking is not playing in Source. Enable Play thinking in Source in Presentation & Source settings.");
      return;
    }
    if (view === "cut" && !includedSet.has(id)) {
      preview.current?.pauseAndRetainAnchor();
      setNotice("This beat is omitted from My Cut. Switch to Source to seek it.");
      return;
    }
    anchor.current = at === "content" ? { momentId: id, at } : { momentId: id, offsetMs: 0 };
    preview.current?.seekMoment(id, at);
    setPinnedId(id);
    setFollowing(at === "start");
    setNotice(null);
  }

  function openMediaPlanner(momentIds: readonly string[], label?: string) {
    if (!momentIds.length) return;
    preview.current?.pauseAndRetainAnchor();
    setMediaPlanner({ momentIds: Array.from(new Set(momentIds)), label });
  }

  function handleMediaPlannerEnqueued(result: StudioMediaEnqueueResponse) {
    setMediaPlanner(null);
    setTaskDrawerOpen(true);
    const parts: string[] = [];
    if (result.queuedVisualJobs.length > 0) {
      parts.push(
        `${result.queuedVisualJobs.length} visual ${result.queuedVisualJobs.length === 1 ? "scene" : "scenes"}`,
      );
    }
    if (result.audioQueuedClipCount > 0) {
      parts.push(
        `${result.audioQueuedClipCount} voice ${result.audioQueuedClipCount === 1 ? "clip" : "clips"}${result.audioCoverage ? ` (${result.audioCoverage})` : ""}`,
      );
    }
    const skippedNote =
      result.skippedVisualScenes.length > 0
        ? ` (${result.skippedVisualScenes.length} skipped)`
        : "";
    const audioWarning = result.audioError
      ? `Voice audio was not queued: ${result.audioError.message}`
      : null;
    setTaskDrawerWarning(audioWarning);
    setNotice(
      parts.length > 0
        ? `Queued ${parts.join(" and ")}${skippedNote}.${audioWarning ? ` ${audioWarning}` : ""} Tracking live in Task Queue.`
        : `Media generation processed${skippedNote}.${audioWarning ? ` ${audioWarning}` : ""} Check Task Queue for status.`,
    );
  }

  async function handleActivatedAudioTake(payload: ActivatedAudioTakePayload) {
    preview.current?.pauseAndRetainAnchor();
    const hash = loaded?.snapshot.sourceHash;
    const urlsToEvict = [payload.previousAudioUrl, payload.audioUrl].filter(
      (value): value is string => Boolean(value),
    );
    if (hash && urlsToEvict.length > 0) {
      const cache = assetCaches.current.get(hash);
      if (cache) {
        for (const url of urlsToEvict) {
          const existingBlob = cache.urls.get(url);
          if (existingBlob) {
            URL.revokeObjectURL(existingBlob);
            cache.urls.delete(url);
          }
          cache.assets.delete(url);
        }
      }
    }
    previewAssetStore.evict(urlsToEvict);
    lastPrefetchRef.current = null;
    await audioPublication.refetch();
    if (alive.current) {
      setNotice("Activated replacement audio take in preview without resetting playback.");
    }
  }

  function handleRetakeQueued(response: AudioClipRetakeResponse) {
    setNotice(
      `Queued audio retake for ${response.momentIds.length} ${response.momentIds.length === 1 ? "clip" : "clips"}. Tracking live in Task Queue.`,
    );
  }

  function openOps(section: OpsSection) {
    preview.current?.pauseAndRetainAnchor();
    setOpsSection(section);
  }

  function setTiming(key: "readingRate" | "thinkingRate" | "conversationGapMs" | "motionScale", value: string) {
    const profile = { ...settingsRef.current.profile };
    if (!value) delete profile[key];
    else profile[key] = Number(value);
    try {
      const parsed = parseTimingProfile(profile);
      applySettingsChange((prev) => ({ ...prev, profile: parsed }), `Update timing (${key})`);
      setNotice(null);
    } catch (error) {
      setNotice(message(error));
    }
  }

  async function refreshPublished() {
    if (!loaded) return;
    preview.current?.pauseAndRetainAnchor();
    setRefreshing(true);
    setNotice(null);
    try {
      const result = await loadProductionStudioSource(readSource, {
        gameId: game.id,
        gameKind: game.gameKind,
        audience,
        thinking: sourceThinking,
        signal: AbortSignal.timeout(120_000),
        snapshot: loaded.snapshot,
        refreshVisuals: true,
      });
      if (alive.current) {
        lastPrefetchRef.current = null;
        setRefreshed({ scope, source: result });
        await audioPublication.refetch();
        await taskQueue.refetch();
        setNotice("Studio visuals and audio pins refreshed at the same accepted source boundary.");
      }
    } catch (error) {
      if (alive.current) setNotice(message(error));
    } finally {
      if (alive.current) setRefreshing(false);
    }
  }

  async function reloadCanonicalSource(reason: string) {
    preview.current?.pauseAndRetainAnchor();
    setRefreshing(true);
    setNotice(null);
    try {
      const result = await loadProductionStudioSource(readSource, {
        gameId: game.id,
        gameKind: game.gameKind,
        audience,
        thinking: sourceThinking,
        signal: AbortSignal.timeout(120_000),
      });
      if (alive.current) {
        lastPrefetchRef.current = null;
        setRefreshed({ scope, source: result });
        setCutConflict(false);
        setCutNeedsReview(true);
        await audioPublication.refetch();
        await taskQueue.refetch();
        setNotice(reason);
      }
    } catch (error) {
      if (alive.current) setNotice(message(error));
    } finally {
      if (alive.current) setRefreshing(false);
    }
  }

  function exportSettingsPayload(): ProductionPresentationSettings {
    const cleanRange =
      effectiveCutRange && (effectiveCutRange.fromFrame > 0 || effectiveCutRange.untilFrame < fullCutDuration)
        ? effectiveCutRange
        : undefined;
    return {
      width: settings.width,
      height: settings.height,
      fps: settings.fps,
      reducedMotion: settings.reducedMotion,
      music: settings.music,
      volume: settings.volume,
      profile: settings.profile,
      ...(game.gameKind === "puzzler" && settings.boardMode ? { boardMode: settings.boardMode } : {}),
      ...(cleanRange ? { range: cleanRange } : {}),
    };
  }
  async function freeze(retryExact = false) {
    if (!retryExact && (!loaded || !selectedIds.length || selectionError || cutConflict || cutNeedsReview || reviewPending || !base)) {
      return;
    }
    if (retryExact && selectionOperation?.phase !== "unknown") return;
    preview.current?.pauseAndRetainAnchor();
    setNotice(null);
    try {
      const input = retryExact
        ? selectionOperation!.body
        : {
            snapshot: loaded!.snapshot,
            audience,
            thinking: sourceThinking,
            selection: sanitizeRecipe(selection),
            expectedMomentIds: stableSelectedIds,
            recordings: selectedRecordings?.filter((recording) => includedSet.has(recording.momentId)) ?? [],
            settings: exportSettingsPayload(),
            copy: { title: loaded!.title ?? game.title ?? game.slug },
          };
      const descriptor = await session.execute<Record<string, unknown>>(
        selectionOperationKey,
        `${root}/selection`,
        input,
      );
      if (!descriptor || !alive.current) return;
      const url = URL.createObjectURL(new Blob([JSON.stringify(descriptor, null, 2)], { type: "application/json" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = `${game.slug}-selection.json`;
      link.click();
      URL.revokeObjectURL(url);
      const hasRecordings = Boolean(speechImport && Array.isArray(descriptor.recordings) && descriptor.recordings.length > 0);
      const apiOrigin = new URL(resolveApiUrl("/api/auth/me"), window.location.origin).origin;
      setExportCommand(
        `bun run replay:export -- --selection "$HOME/Downloads/${game.slug}-selection.json" --api-base-url ${apiOrigin} --web-base-url ${window.location.origin}${hasRecordings ? " --speech-manifest your-speech-manifest.json" : ""} --output .renders/${game.slug}.mp4`,
      );
      setNotice("Frozen selection JSON downloaded. Run the local CLI command shown in Export to encode.");
    } catch (error) {
      if (alive.current) {
        if (error instanceof ApiError && error.status === 409) setCutConflict(true);
        setNotice(message(error));
      }
    }
  }

  async function orderCloud(retryExact = false) {
    if (
      cloudBusy ||
      (!retryExact &&
        (!loaded || !base || !selectedIds.length || selectionError || cutConflict || cutNeedsReview || reviewPending))
    ) {
      return;
    }
    setCloudBusy(true);
    setNotice(null);
    preview.current?.pauseAndRetainAnchor();
    try {
      let body: Record<string, unknown>;
      if (retryExact && cloudOperation) {
        body = cloudOperation.body;
      } else {
        const descriptor = await session.execute<ProductionExportDescriptor>(
          selectionOperationKey,
          `${root}/selection`,
          {
            snapshot: loaded!.snapshot,
            audience,
            thinking: sourceThinking,
            selection: sanitizeRecipe(selection),
            expectedMomentIds: stableSelectedIds,
            recordings: selectedRecordings?.filter((r) => includedSet.has(r.momentId)) ?? [],
            settings: exportSettingsPayload(),
            copy: { title: loaded!.title ?? game.title ?? game.slug },
          },
        );
        if (!descriptor) return;
        const files = [...new Set(descriptor.recordings.filter((r) => !r.versionId).map((r) => r.sha256))].map(
          (hash) => {
            const recording = descriptor.recordings.find((r) => r.sha256 === hash)!;
            const file = speechImport?.value.bindings.get(recording.momentId)?.file;
            if (!file) throw new Error("Choose the imported recording files before ordering this cut");
            return { path: `assets/${hash}`, sha256: hash, byteLength: file.size };
          },
        );
        body = { descriptor, files, requestKey: crypto.randomUUID() };
      }
      const job = await session.execute<{ id: string; state: string; failure?: string | null }>(
        cloudOperationKey,
        `${root}/render-orders`,
        body,
      );
      if (!job) return;
      const filesList = Array.isArray(body.files) ? body.files : [];
      let resolvedJob = job;
      if (resolvedJob.state === "preparing" && filesList.length > 0) {
        cloudAbortRef.current?.abort();
        const pollController = new AbortController();
        cloudAbortRef.current = pollController;
        const deadline = Date.now() + 60_000;
        if (alive.current) {
          setNotice("Preparing render order before uploading local recordings…");
        }
        while (resolvedJob.state === "preparing" && alive.current && !pollController.signal.aborted) {
          if (Date.now() >= deadline) {
            throw new Error(
              "Render is still preparing on the worker. Check Task Queue or click Resume exact render order once ready for upload.",
            );
          }
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 1000);
            pollController.signal.addEventListener("abort", () => {
              clearTimeout(timer);
              resolve();
            }, { once: true });
          });
          if (!alive.current || pollController.signal.aborted) return;
          resolvedJob = await session.read<{ id: string; state: string; failure?: string | null }>(
            `/api/admin/renders/${encodeURIComponent(resolvedJob.id)}`,
            pollController.signal,
          );
        }
        if (resolvedJob.state === "failed" || resolvedJob.state === "cancelled") {
          throw new Error(
            `Render preparation ${resolvedJob.state}${resolvedJob.failure ? `: ${resolvedJob.failure}` : ""}.`,
          );
        }
      }
      if (resolvedJob.state === "uploading_inputs") {
        const path = `/api/admin/renders/${resolvedJob.id}/input-targets`;
        const targets = await session.read<{
          files: Array<{ path: string; sha256: string; url: string; headers: Record<string, string> }>;
        }>(path, undefined, () => apiFetch(path, { method: "POST" }));
        for (const target of targets.files) {
          const descriptor = body.descriptor as ProductionExportDescriptor;
          const recording = descriptor.recordings.find((r) => r.sha256 === target.sha256);
          const file = recording && speechImport?.value.bindings.get(recording.momentId)?.file;
          if (!file) throw new Error("Reselect the same imported recordings to finish this upload");
          const response = await fetch(target.url, {
            method: "PUT",
            headers: target.headers,
            body: file,
            redirect: "error",
          });
          if (!response.ok && response.status !== 412) {
            throw new Error("Recording upload failed; resume this exact render order");
          }
        }
        await session.execute(
          `operation:${root}/render-orders/${resolvedJob.id}/queue`,
          `/api/admin/renders/${resolvedJob.id}/queue`,
          {},
        );
      }
      await Promise.all([
        client.invalidateQueries({
          predicate: (candidate) =>
            candidate.queryKey[0] === "admin" &&
            candidate.queryKey[1] === session.scope &&
            String(candidate.queryKey[2]).startsWith("/api/admin/renders/jobs"),
        }),
        invalidateStudioTasks(client, session.scope, game.id),
      ]);
      session.delete(cloudOperationKey);
      if (alive.current) {
        setNotice(`Render queued (${resolvedJob.state}): ${resolvedJob.id}. Tracking live in Task Queue.`);
        setOpsSection(null);
        setTaskDrawerOpen(true);
      }
    } catch (error) {
      if (alive.current) setNotice(message(error));
    } finally {
      if (alive.current) setCloudBusy(false);
    }
  }

  async function refreshTags() {
    if (!loaded) return;
    preview.current?.pauseAndRetainAnchor();
    setRefreshing(true);
    setNotice(null);
    try {
      const result = await loadProductionStudioSource(readSource, {
        gameId: game.id,
        gameKind: game.gameKind,
        audience,
        thinking: sourceThinking,
        signal: AbortSignal.timeout(120_000),
        snapshot: loaded.snapshot,
      });
      if (alive.current) {
        setRefreshed({ scope, source: result });
        setSaved((current) => {
          const revisions = new Map(result.annotations.map((annotation) => [annotation.momentId, annotation.revision]));
          return Object.fromEntries(
            Object.entries(current).filter(([id, annotation]) => annotation.revision > (revisions.get(id) ?? 0)),
          );
        });
        setCutConflict(false);
        setCutNeedsReview(true);
        setNotice("Saved tags refreshed at the pinned source boundary. Review My Cut before exporting.");
      }
    } catch (error) {
      if (alive.current) setNotice(message(error));
    } finally {
      if (alive.current) setRefreshing(false);
    }
  }

  async function importRecordings(files: File[]) {
    if (!loaded) return;
    preview.current?.pauseAndRetainAnchor();
    importRequest.current?.abort();
    const request = new AbortController();
    importRequest.current = request;
    setImporting(true);
    setNotice(null);
    try {
      const value = await importBrowserSpeech(files, loaded.presentation, request.signal);
      if (request.signal.aborted || !alive.current) {
        disposeBrowserSpeech(value);
        return;
      }
      setSpeechImport({ id: crypto.randomUUID(), value });
      setNotice(`${value.bindings.size} local recording references imported.`);
    } catch (error) {
      if (!request.signal.aborted && alive.current) setNotice(message(error));
    } finally {
      if (!request.signal.aborted && alive.current) setImporting(false);
    }
  }
  const taskSummary = taskQueue.data?.summary ?? { active: 0, failed: 0, needsReconciliation: 0, succeeded: 0 };
  const taskIssues = taskSummary.failed + taskSummary.needsReconciliation;
  const hasStalePins = Boolean(
    taskQueue.data?.stalePins.visualsBehind || taskQueue.data?.stalePins.audioBehind,
  );

  const diaryPanel =
    game.gameKind === "influence" ? (
      <DiaryCurationPanel
        gameId={game.id}
        gameStatus={game.status}
        loadedSource={loaded ?? null}
        selectedCutMomentIds={stableSelectedIds}
        onSeekMoment={(momentId) => {
          if (view === "cut" && !stableSelectedIds.includes(momentId)) changeView("source");
          seekMoment(momentId);
          setOpsSection(null);
        }}
        onPublished={(next) =>
          reloadCanonicalSource(
            `Published Diary Room Rev ${next.revision} (${next.liveCount} live). Reloaded canonical Studio source.`,
          )
        }
      />
    ) : null;

  const undoEntry = peekUndo(history);
  const redoEntry = peekRedo(history);
  const isMac = typeof navigator !== "undefined" && navigator.platform.toLowerCase().includes("mac");

  const header = (
    <header className={styles.commandBar}>
      <div className={styles.commandLeft}>
        {identity}
        {audienceSwitch}
      </div>
      <div className={styles.commandCenter}>
        <div className={styles.segmented} role="group" aria-label="Studio monitor view">
          <button
            type="button"
            {...studioShortcutProps("source", characterShortcuts)}
            aria-pressed={view === "source"}
            onClick={() => changeView("source")}
          >
            Source
          </button>
          <button
            type="button"
            {...studioShortcutProps("cut", characterShortcuts)}
            title={`${studioShortcutProps("cut", characterShortcuts).title} · ${recipeSummary(selection)}`}
            aria-pressed={view === "cut"}
            onClick={() => changeView("cut")}
          >
            My Cut
            <span className={styles.tabularPill}>{selectedIds.length}</span>
          </button>
        </div>
        <div className={styles.historyGroup} role="group" aria-label="Undo and redo">
          <button
            type="button"
            className={styles.iconBtnSmall}
            aria-label="Undo"
            aria-keyshortcuts={isMac ? "Meta+z" : "Control+z"}
            title={
              undoEntry
                ? `Undo: ${undoEntry.label} (${isMac ? "⌘Z" : "Ctrl+Z"})`
                : `Nothing to undo (${isMac ? "⌘Z" : "Ctrl+Z"})`
            }
            disabled={!loaded || !undoEntry || historyBusy || bulkBusy}
            onClick={() => enqueueHistoryStep("undo")}
          >
            <UndoIcon size={13} />
          </button>
          <button
            type="button"
            className={styles.iconBtnSmall}
            aria-label="Redo"
            aria-keyshortcuts={isMac ? "Meta+Shift+z" : "Control+Shift+z"}
            title={
              redoEntry
                ? `Redo: ${redoEntry.label} (${isMac ? "⌘⇧Z" : "Ctrl+Shift+Z"})`
                : `Nothing to redo (${isMac ? "⌘⇧Z" : "Ctrl+Shift+Z"})`
            }
            disabled={!loaded || !redoEntry || historyBusy || bulkBusy}
            onClick={() => enqueueHistoryStep("redo")}
          >
            <RedoIcon size={13} />
          </button>
        </div>
      </div>
      <div className={styles.commandCreditSlot} data-studio-credit-slot>
        <StudioSessionSpendPill enabled={!blocked} />
      </div>
      <div className={styles.commands}>
        {game.gameKind === "influence" && (
          <button
            type="button"
            onClick={() => openOps("diary")}
          >
            Diary Room
          </button>
        )}
        <button
          type="button"
          className={styles.taskTriggerBtn}
          data-active={taskSummary.active > 0 || undefined}
          data-failed={taskIssues > 0 || undefined}
          aria-expanded={taskDrawerOpen}
          aria-label="Tasks"
          {...studioShortcutProps("tasks", characterShortcuts)}
          onClick={() => setTaskDrawerOpen((open) => !open)}
        >
          <TasksIcon size={14} />
          <span>Tasks</span>
          {taskSummary.active > 0 && <span className={styles.taskBadgeActive}>{taskSummary.active}</span>}
          {taskIssues > 0 && <span className={styles.taskBadgeFailed}>{taskIssues}</span>}
          {hasStalePins && <span className={styles.staleDot} title="New published visuals or audio available" />}
        </button>
        <button
          type="button"
          aria-label="Publishing & Ops"
          onClick={() => openOps("presentation")}
        >
          <OpsIcon size={14} />
          <span>Ops</span>
        </button>
        <button
          type="button"
          {...studioShortcutProps("export", characterShortcuts)}
          disabled={!loaded}
          className={styles.primary}
          onClick={() => openOps("export")}
        >
          <ExportIcon size={14} />
          <span>Export</span>
        </button>
        <button
          type="button"
          className={styles.iconBtn}
          aria-label="The House navigation"
          title="The House navigation"
          onClick={() => {
            preview.current?.pauseAndRetainAnchor();
            setNavigationOpen(true);
          }}
        >
          <MenuIcon size={15} />
        </button>
      </div>
    </header>
  );

  const browser = (
    <StudioBeatBrowser
      view={view}
      audience={audience}
      thinking={thinking}
      moments={visibleMoments}
      presentationById={presentationById}
      timingById={timingById}
      annotations={annotations}
      includedSet={includedSet}
      recipe={selection}
      selectionError={selectionError}
      cutDurationFrames={cutDuration}
      fps={settings.fps}
      activeId={activeId}
      inspectedId={inspected?.id}
      following={following}
      search={search}
      onSearchChange={setSearch}
      searchInputRef={searchInput}
      characterShortcuts={characterShortcuts}
      bulkBusy={bulkBusy || historyBusy}
      selectedMomentIds={selectedMomentIds}
      onSelectedMomentIdsChange={setSelectedMomentIds}
      onListedMomentIdsChange={setListedMomentIds}
      onInspectMoment={inspectMoment}
      onSeekMoment={seekMoment}
      onToggleBeatInclusion={toggleBeatInclusion}
      onToggleChapterScope={(scopeItem) =>
        applyRecipeChange((prev) => toggleRecipeChapterScope(prev, scopeItem), "Toggle chapter scope")
      }
      onScopeToChapters={(scopes) =>
        applyRecipeChange(
          (prev) => setRecipeChapterScopes(prev, scopes),
          `Scope cut to ${scopes.length} ${scopes.length === 1 ? "chapter" : "chapters"}`,
        )
      }
      onBulkInclusion={bulkInclusion}
      onBulkTag={handleBulkTag}
      onOpenMediaPlanner={openMediaPlanner}
      onChangeView={changeView}
      onOpenAudienceSettings={() => openOps("presentation")}
    />
  );

  const audioStatusLabel = speechImport
    ? `${speechImport.value.bindings.size} local recordings`
    : audioPublication.data?.clips.length
      ? `${audioPublication.data.clips.length} published voice clips`
      : "No voice track yet";

  const properties = loaded ? (
    <StudioInspector
      inspectorRef={propertiesNode}
      tab={inspectorTab}
      onTabChange={setInspectorTab}
      game={game}
      audience={audience}
      sourceThinking={sourceThinking}
      loaded={loaded}
      inspected={inspected}
      annotation={
        inspected
          ? (saved[inspected.id] ??
            loaded.annotations.find((item) => item.momentId === inspected.id) ?? {
              momentId: inspected.id,
              tags: {},
              revision: 0,
            })
          : undefined
      }
      includedInCut={inspected ? includedSet.has(inspected.id) : false}
      onToggleBeatInclusion={toggleBeatInclusion}
      following={following}
      onFollowCurrent={followCurrentMoment}
      characterShortcuts={characterShortcuts}
      keyboardAvailable={keyboardAvailable}
      isCurrentWorkspace={() => alive.current && readScopeGeneration() === settlementGeneration}
      onPin={(momentId) => {
        setPinnedId(momentId);
        setFollowing(false);
        preview.current?.pauseAndRetainAnchor();
      }}
      onSavedAnnotation={(annotation, previousTags) => {
        const nextSaved = { ...savedRef.current, [annotation.momentId]: annotation };
        savedRef.current = nextSaved;
        setSaved(nextSaved);
        if (previousTags && !areStudioTagsEqual(previousTags, annotation.tags)) {
          commitHistoryEntry({
            kind: "tags",
            label: "Edit beat tags",
            changes: [{ momentId: annotation.momentId, before: previousTags, after: annotation.tags }],
          });
        }
      }}
      recipe={selection}
      onRecipeChange={(next) => applyRecipeChange(next, "Edit cut rules")}
      availableKinds={[...new Set(visibleMoments.map((moment) => moment.kind))] as ProductionMomentKind[]}
      availableScopes={availableScopes}
      selectionError={selectionError}
      selectedCount={selectedIds.length}
      cutDurationFrames={cutDuration}
      fps={settings.fps}
      cutNeedsReview={cutNeedsReview}
      refreshing={refreshing}
      onRefreshTags={refreshTags}
      onWatchCut={() => {
        changeView("cut");
        setCutNeedsReview(false);
      }}
      onOpenDiaryCuration={game.gameKind === "influence" ? () => openOps("diary") : undefined}
      contextSceneId={contextSceneId}
      cursorSceneContext={cursorSceneContext}
      tasks={taskQueue.data?.tasks}
      pinnedSceneRequest={pinnedSceneRequest}
      onRefreshPublishedVisuals={refreshPublished}
      onOpenRecovery={() => openOps("recovery")}
      boardMode={game.gameKind === "puzzler" ? (settings.boardMode ?? "auto") : undefined}
      onBoardModeChange={
        game.gameKind === "puzzler"
          ? (nextBoardMode) =>
              applySettingsChange((prev) => ({ ...prev, boardMode: nextBoardMode }), `Board visibility (${nextBoardMode})`)
          : undefined
      }
      audioStatusLabel={audioStatusLabel}
      audioError={audioPublication.error ? message(audioPublication.error) : null}
      onReloadAudio={() =>
        edit(() => {
          lastPrefetchRef.current = null;
          void audioPublication.refetch();
        })
      }
      importingRecordings={importing}
      speechImport={speechImport}
      onImportRecordings={importRecordings}
      onRemoveLocalRecordings={() => edit(() => setSpeechImport(null))}
      selectedMomentIds={effectiveSelectedIds}
      presentationById={attachedPresentationById}
      chapterMomentIds={inspectedChapterMomentIds}
      onOpenMediaPlanner={openMediaPlanner}
      onPausePreview={() => preview.current?.pauseAndRetainAnchor()}
      onActivatedAudioTake={handleActivatedAudioTake}
      onRetakeQueued={handleRetakeQueued}
    />
  ) : (
    <aside className={styles.properties} aria-label="Moment properties" />
  );

  const panelControls = (
    <nav className={styles.mobileTabs} aria-label="Editor panels">
      <button type="button" aria-pressed={mobilePanel === "moments"} onClick={() => setMobilePanel("moments")}>
        Beats
      </button>
      <button type="button" aria-pressed={mobilePanel === "properties"} onClick={() => setMobilePanel("properties")}>
        Inspector
      </button>
      <span>
        {audience === "mystery"
          ? "Mystery"
          : audience === "omniscient"
            ? "Omniscient"
            : game.gameKind === "puzzler"
              ? "Public"
              : "Influence"}
      </span>
      <button type="button" onClick={() => openOps("presentation")}>
        Source
      </button>
    </nav>
  );

  const renderLayout = (monitor: ReactNode, transport: ReactNode) => (
    <StudioWorkspaceLayout
      browser={browser}
      properties={properties}
      monitor={monitor}
      transport={transport}
      mobilePanel={mobilePanel}
      panelControls={panelControls}
      resetSignal={layoutReset}
      leftCollapsed={leftCollapsed}
      rightCollapsed={rightCollapsed}
      onLeftCollapsedChange={setLeftCollapsed}
      onRightCollapsedChange={setRightCollapsed}
    />
  );

  return (
    <div
      className={styles.editingWorkspace}
      data-studio-shortcuts
      onPointerDown={(event) =>
        capturedPointers.current.set(
          event.pointerId,
          Array.from(event.currentTarget.querySelectorAll('[role="separator"],[role="slider"]')),
        )
      }
      onPointerUp={(event) => capturedPointers.current.delete(event.pointerId)}
      onPointerCancel={(event) => capturedPointers.current.delete(event.pointerId)}
      onGotPointerCapture={(event) => {
        if (event.target instanceof Element) capturedPointers.current.set(event.pointerId, [event.target]);
      }}
      onLostPointerCapture={(event) => capturedPointers.current.delete(event.pointerId)}
    >
      {header}

      {!loaded ? (
        <div className={styles.sourceProgress}>
          {query.error ? (
            <>
              <p role="alert">
                {message(query.error)}{" "}
                <button type="button" onClick={() => void query.refetch()}>
                  Retry source
                </button>
              </p>
              <button type="button" onClick={() => openOps("presentation")}>
                Presentation & Source
              </button>
            </>
          ) : (
            <p role="status">Loading the complete accepted source prefix and media metadata…</p>
          )}
        </div>
      ) : base && attachedPresentation && all ? (
        <PreviewAssetProvider store={previewAssetStore}>
          <ProductionPreview
            ref={preview}
            compiled={all}
            onActiveMomentChange={onActiveMomentChange}
            readAnchor={readAnchor}
            onAnchorChange={retainAnchor}
            playback={playback}
            onPlaybackChange={setPlayback}
            base={base}
            source={visiblePresentation!}
            selectedIds={stableSelectedIds}
            view={view}
            onViewChange={changeView}
            renderLayout={renderLayout}
            onOpenHints={() => openOps("keyboard")}
            characterShortcuts={characterShortcuts}
            keyboardAvailable={keyboardAvailable}
            emptyLabel={selectionError ?? "No beats match these rules. Include beats in Source or adjust Cut Rules."}
            moments={visibleMoments}
            includedSet={includedSet}
            range={effectiveCutRange}
            displayRange={displayRange}
            onMarkIn={handleMarkIn}
            onMarkOut={handleMarkOut}
            onClearRange={handleClearRange}
            onToggleBeatInclusion={toggleBeatInclusion}
            onPlayheadCueChange={setPlayheadCueIndex}
            prefetchLabel={prefetchLabel}
            onAspectRatioChange={handleAspectRatioChange}
            leftCollapsed={leftCollapsed}
            rightCollapsed={rightCollapsed}
            onToggleLeftPanel={() => setLeftCollapsed((collapsed) => !collapsed)}
            onToggleRightPanel={() => setRightCollapsed((collapsed) => !collapsed)}
            onToggleStageFocus={() => {
              const focusBoth = !(leftCollapsed && rightCollapsed);
              setLeftCollapsed(focusBoth);
              setRightCollapsed(focusBoth);
            }}
          />
        </PreviewAssetProvider>
      ) : (
        renderLayout(
          <section className={styles.monitor} aria-label="Playable preview">
            <div className={styles.sectionHeading}>
              <h2>{view === "source" ? "Source monitor" : "My Cut monitor"}</h2>
            </div>
            <div className={styles.monitorStage}>
              <div className={styles.empty}>
                {audioPublication.error ? (
                  <p role="alert">
                    {message(audioPublication.error)}{" "}
                    <button type="button" onClick={() => void audioPublication.refetch()}>
                      Retry game audio
                    </button>
                  </p>
                ) : recordings.error ? (
                  <p role="alert">
                    {message(recordings.error)}{" "}
                    <button type="button" onClick={() => void recordings.refetch()}>
                      Retry local recordings
                    </button>
                  </p>
                ) : (
                  <p role="status">
                    {compiledResult.missingAudioError
                      ? "Probing score audio metadata…"
                      : `Preparing ${view === "source" ? "source monitor" : "My Cut"}…`}
                  </p>
                )}
              </div>
            </div>
            <div className={styles.monitorCaption}>
              <span>{prefetchLabel ?? "Preparing preview"}</span>
              <span>Pinned published visuals</span>
            </div>
          </section>,
          <section className={styles.timelinePanel}>
            <p className={styles.statusLine}>Preparing the intended preview. Seek to a beat to retain its position.</p>
          </section>,
        )
      )}

      {review && (
        <div className={styles.statusLine} role={reviewChanged || reviewCheck.error ? "alert" : "status"}>
          {reviewCheck.error
            ? `Could not verify this proposed cut: ${message(reviewCheck.error)}. Refresh to retry.`
            : reviewPending
              ? "Checking proposed cut…"
              : reviewChanged
                ? "This cut changed since it was proposed. Review the current cut before exporting."
                : "Proposed cut loaded for review."}
          {reviewCheck.data &&
            ` Voice: ${reviewCheck.data.audio.covered}/${reviewCheck.data.audio.eligible} verified lines; ${reviewCheck.data.audio.missing} missing, ${reviewCheck.data.audio.mismatched} mismatched, ${reviewCheck.data.audio.unverifiable} unverified.`}
        </div>
      )}
      {notice && (
        <div className={styles.statusLine} role="status" title={notice}>
          {notice}
        </div>
      )}

      {/* Persistent Non-Modal Unified Task Queue Drawer */}
      <StudioTaskDrawer
        open={taskDrawerOpen}
        gameId={game.id}
        data={taskQueue.data}
        isFetching={taskQueue.isFetching}
        error={taskQueue.error}
        warningBanner={taskDrawerWarning}
        onDismissWarning={() => setTaskDrawerWarning(null)}
        refreshingPins={refreshing}
        onRefreshQueue={() => taskQueue.refetch()}
        onRefreshPins={refreshPublished}
        onClose={() => setTaskDrawerOpen(false)}
        onJumpToVisual={(sceneKey) => {
          setInspectorTab("visual");
          setRightCollapsed(false);
          setMobilePanel("properties");
          if (sceneKey) {
            jumpSeqRef.current += 1;
            setPinnedSceneRequest({ ref: sceneKey, seq: jumpSeqRef.current });
            const next = new URLSearchParams(params);
            next.set("scene", sceneKey);
            next.delete("version");
            router.replace(`/admin/production/games/${encodeURIComponent(game.id)}?${next}`, { scroll: false });
          }
          setTaskDrawerOpen(false);
        }}
        onJumpToAudioBeat={(momentId) => {
          if (momentId) {
            if (view === "cut" && !includedSet.has(momentId)) {
              changeView("source");
            }
            setPinnedId(momentId);
            setFollowing(false);
            seekMoment(momentId, "content");
          }
          setInspectorTab("audio");
          setRightCollapsed(false);
          setMobilePanel("properties");
          setTaskDrawerOpen(false);
        }}
        onJumpToHouseCuts={() => {
          setTaskDrawerOpen(false);
          openOps("cuts");
        }}
      />

      {/* Producer-Only Publishing & Ops Slide-Over Drawer */}
      <StudioOpsDrawer
        section={opsSection}
        onSelectSection={setOpsSection}
        onClose={() => setOpsSection(null)}
        game={game}
        audience={audience}
        loaded={loaded}
        view={view}
        onChangeView={changeView}
        settings={settings}
        onUpdateSettings={(next) => {
          const prev = settingsRef.current;
          const label =
            prev.width !== next.width || prev.height !== next.height
              ? `Output geometry ${next.width}×${next.height}`
              : prev.fps !== next.fps
                ? `Frame rate ${next.fps} fps`
                : prev.music !== next.music
                  ? next.music
                    ? "Enable score music"
                    : "Disable score music"
                  : prev.reducedMotion !== next.reducedMotion
                    ? next.reducedMotion
                      ? "Enable reduced motion"
                      : "Disable reduced motion"
                    : "Update presentation settings";
          applySettingsChange(next, label);
        }}
        onTimingChange={setTiming}
        scopeControls={scopeControls}
        onPauseForControlChange={() => preview.current?.pauseAndRetainAnchor()}
        onResetLayout={() => {
          localStorage.removeItem(STUDIO_LEFT_PREF);
          localStorage.removeItem(STUDIO_RIGHT_PREF);
          localStorage.removeItem(STUDIO_TIMELINE_PREF);
          setLeftCollapsed(false);
          setRightCollapsed(false);
          setLayoutReset((value) => value + 1);
          setNotice("Workspace layout reset. Export geometry is unchanged.");
        }}
        characterShortcuts={characterShortcuts}
        onCharacterShortcutsChange={setCharacterPreference}
        selectedCount={selectedIds.length}
        cutDurationFrames={cutDuration}
        hasBase={Boolean(base)}
        selectionError={selectionError}
        cutConflict={cutConflict}
        cutNeedsReview={cutNeedsReview}
        reviewPending={reviewPending}
        refreshing={refreshing}
        onRefreshTags={refreshTags}
        onReviewRefreshedCut={() => {
          changeView("cut");
          setCutNeedsReview(false);
          setOpsSection(null);
        }}
        selectionOperation={selectionOperation}
        cloudOperation={cloudOperation}
        cloudBusy={cloudBusy}
        exportCommand={exportCommand}
        onDownloadSelection={freeze}
        onOrderCloudRender={orderCloud}
        diaryPanel={diaryPanel}
        gamePanels={gameContent}
        notice={notice}
      />

      {mediaPlanner && (
        <StudioMediaPlannerModal
          open
          gameId={game.id}
          gameKind={game.gameKind}
          audience={audience}
          thinking={sourceThinking}
          momentIds={mediaPlanner.momentIds}
          selectionLabel={mediaPlanner.label}
          onClose={() => setMediaPlanner(null)}
          onEnqueued={handleMediaPlannerEnqueued}
        />
      )}

      {navigationOpen && (
        <StudioDialog title="The House navigation" onClose={() => setNavigationOpen(false)}>
          <StudioNavigation />
        </StudioDialog>
      )}
    </div>
  );
}

function StudioNavigation() {
  const access = usePermissions();
  return (
    <>
      <Nav menu />
      <nav aria-label="Administration" className={styles.actions}>
        {ADMIN_ENTRIES.filter((entry) => permitsAdminEntry(entry, access)).map((entry) => (
          <Link key={entry.href} href={entry.href}>
            {entry.label}
          </Link>
        ))}
      </nav>
    </>
  );
}
