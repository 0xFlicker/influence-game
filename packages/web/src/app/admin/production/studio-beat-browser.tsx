"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type RefObject,
} from "react";
import {
  PRODUCTION_LABELS,
  productionLabelKey,
  type ProductionChapterScope,
  type ProductionLabel,
  type ProductionMoment,
  type ProductionRecipe,
  type ProductionTags,
} from "@influence/engine/production-moments";
import {
  ChaptersIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  ExcludeIcon,
  FilterIcon,
  IncludeIcon,
  RecenterIcon,
  SearchIcon,
  SparklesIcon,
  TagIcon,
} from "@/components/studio/studio-icons";
import type { ExportCue } from "@/lib/replay-export/cues";
import { recordingIdentity } from "@/lib/replay-export/generated-audio";
import type { PresentationMoment } from "@/lib/replay-export/presentation";
import {
  buildChapterTree,
  chapterScopeKey,
  isDiaryRoomMoment,
  isScopeActive,
  scopeFromChapter,
} from "./studio-chapters";
import { StudioSelect } from "./studio-select";
import { studioShortcutProps } from "./studio-shortcuts";
import styles from "./workspace.module.css";

export type BeatKindFilter = "all" | "thinking" | "speech" | "diary" | "action" | "result";

const KIND_FILTER_OPTIONS: readonly { id: BeatKindFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "thinking", label: "Thinking" },
  { id: "speech", label: "Speech" },
  { id: "diary", label: "Diary" },
  { id: "action", label: "Action" },
  { id: "result", label: "Result" },
];

const BULK_LABELS: readonly ProductionLabel[] = ["smart", "fourth_wall", "mistake", "aggressive"];
const ROW_HEIGHT = 76;
const OVERSCAN = 8;
const FALLBACK_VIEWPORT_HEIGHT = 640;

function matchesKindFilter(moment: ProductionMoment, filter: BeatKindFilter, cue?: ExportCue): boolean {
  switch (filter) {
    case "all":
      return true;
    case "thinking":
      return moment.kind === "thinking";
    case "speech":
      return moment.kind === "speech";
    case "diary":
      return isDiaryRoomMoment(moment, cue);
    case "action":
      return ["ballot", "action", "tally", "scene", "opening", "bridge"].includes(moment.kind);
    case "result":
      return moment.kind === "result" || moment.kind === "outcome";
  }
}

function cueSpeakerName(cue: ExportCue | undefined): string | undefined {
  if (!cue) return undefined;
  const picture = cue.picture;
  if (picture.kind === "thinking") return picture.actor.name;
  if (picture.kind === "puzzler" && picture.thoughtOnly) {
    return picture.seats.find((seat) => seat.id === picture.moment.thinking?.actorId)?.name ?? cue.label;
  }
  if (cue.speech?.speaker) return cue.speech.speaker;
  if (picture.kind === "puzzler" && recordingIdentity(cue)) return "The House";
  return cue.label;
}

function cueBodyText(moment: ProductionMoment, cue: ExportCue | undefined): string | undefined {
  if (!cue) return undefined;
  if (moment.kind === "thinking") return cue.timing.thinking ?? undefined;
  return cue.speech?.text ?? recordingIdentity(cue)?.text ?? undefined;
}

function formatClock(frames: number, fps: number): string {
  const safe = Math.max(0, Math.round(frames));
  return `${Math.floor(safe / fps / 60)}:${String(Math.floor(safe / fps) % 60).padStart(2, "0")}.${String(safe % fps).padStart(2, "0")}`;
}

export interface StudioBeatBrowserProps {
  view: "source" | "cut";
  audience: "public" | "mystery" | "omniscient";
  thinking: boolean;
  moments: readonly ProductionMoment[];
  presentationById: ReadonlyMap<string, PresentationMoment>;
  timingById: ReadonlyMap<string, { startFrame: number; endFrame: number }>;
  annotations: Readonly<Record<string, ProductionTags>>;
  includedSet: ReadonlySet<string>;
  recipe: ProductionRecipe;
  selectionError: string | null;
  cutDurationFrames: number;
  fps: number;
  activeId: string | null;
  inspectedId: string | undefined;
  following: boolean;
  search: string;
  onSearchChange: (value: string) => void;
  searchInputRef: RefObject<HTMLInputElement | null>;
  characterShortcuts: boolean;
  bulkBusy: boolean;
  selectedMomentIds?: ReadonlySet<string>;
  onSelectedMomentIdsChange?: (next: ReadonlySet<string>) => void;
  onListedMomentIdsChange?: (ids: readonly string[]) => void;
  onInspectMoment: (id: string) => void;
  onSeekMoment: (id: string, at?: "start" | "content") => void;
  onToggleBeatInclusion: (id: string) => void;
  onToggleChapterScope: (scope: ProductionChapterScope) => void;
  onScopeToChapters: (scopes: readonly ProductionChapterScope[]) => void;
  onBulkInclusion: (ids: readonly string[], include: boolean) => void;
  onBulkTag: (ids: readonly string[], label: ProductionLabel) => Promise<void>;
  onOpenMediaPlanner?: (ids: readonly string[], label?: string) => void;
  onChangeView: (next: "source" | "cut") => void;
  onOpenAudienceSettings: () => void;
}

export function StudioBeatBrowser({
  view,
  audience,
  thinking,
  moments,
  presentationById,
  timingById,
  annotations,
  includedSet,
  recipe,
  selectionError,
  cutDurationFrames,
  fps,
  activeId,
  inspectedId,
  following,
  search,
  onSearchChange,
  searchInputRef,
  characterShortcuts,
  bulkBusy,
  selectedMomentIds,
  onSelectedMomentIdsChange,
  onListedMomentIdsChange,
  onInspectMoment,
  onSeekMoment,
  onToggleBeatInclusion,
  onToggleChapterScope,
  onScopeToChapters,
  onBulkInclusion,
  onBulkTag,
  onOpenMediaPlanner,
  onChangeView,
  onOpenAudienceSettings,
}: StudioBeatBrowserProps) {
  const [kindFilter, setKindFilter] = useState<BeatKindFilter>("all");
  const [speakerFilter, setSpeakerFilter] = useState<string>("all");
  const [tagFilter, setTagFilter] = useState<string>("all");
  const [chaptersOpen, setChaptersOpen] = useState(() =>
    typeof window === "undefined" || typeof window.matchMedia !== "function"
      ? true
      : !window.matchMedia("(max-width: 700px)").matches,
  );
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [internalCheckedIds, setInternalCheckedIds] = useState<ReadonlySet<string>>(() => new Set());
  const lastClickedIndex = useRef<number | null>(null);
  const checkedIds = selectedMomentIds ?? internalCheckedIds;
  const setCheckedIds = useCallback(
    (updater: ReadonlySet<string> | ((prev: ReadonlySet<string>) => ReadonlySet<string>)) => {
      if (onSelectedMomentIdsChange) {
        const next = typeof updater === "function" ? updater(checkedIds) : updater;
        onSelectedMomentIdsChange(next);
      } else {
        setInternalCheckedIds(updater);
      }
    },
    [onSelectedMomentIdsChange, checkedIds],
  );

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const narrowQuery = window.matchMedia("(max-width: 700px)");
    const handleChange = (event: MediaQueryListEvent) => {
      if (event.matches) setChaptersOpen(false);
    };
    narrowQuery.addEventListener("change", handleChange);
    return () => narrowQuery.removeEventListener("change", handleChange);
  }, []);

  const listRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(0);

  useEffect(() => {
    const node = listRef.current;
    if (!node) return;
    const measure = () => setViewportHeight(node.clientHeight);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const browsable = useMemo(
    () => (view === "source" ? moments : moments.filter((moment) => includedSet.has(moment.id))),
    [view, moments, includedSet],
  );

  const chapterGroups = useMemo(
    () => buildChapterTree(browsable, includedSet),
    [browsable, includedSet],
  );

  const speakerOptions = useMemo(() => {
    const speakers = new Set<string>();
    for (const moment of browsable) {
      const cue = presentationById.get(moment.id)?.segments[0];
      const name = cueSpeakerName(cue);
      if (name) speakers.add(name);
    }
    return [
      { value: "all", label: "All speakers" },
      ...[...speakers].sort((a, b) => a.localeCompare(b)).map((name) => ({ value: name, label: name })),
    ];
  }, [browsable, presentationById]);

  const kindCounts = useMemo(() => {
    const counts: Record<BeatKindFilter, number> = {
      all: browsable.length,
      thinking: 0,
      speech: 0,
      diary: 0,
      action: 0,
      result: 0,
    };
    for (const moment of browsable) {
      const cue = presentationById.get(moment.id)?.segments[0];
      if (isDiaryRoomMoment(moment, cue)) counts.diary++;
      if (moment.kind === "thinking") counts.thinking++;
      else if (moment.kind === "speech") counts.speech++;
      else if (moment.kind === "result" || moment.kind === "outcome") counts.result++;
      else counts.action++;
    }
    return counts;
  }, [browsable, presentationById]);

  const searchLower = search.trim().toLowerCase();
  const listed = useMemo(() => {
    return browsable.filter((moment) => {
      const cue = presentationById.get(moment.id)?.segments[0];
      if (!matchesKindFilter(moment, kindFilter, cue)) return false;
      const speaker = cueSpeakerName(cue) ?? "";
      if (speakerFilter !== "all" && speaker !== speakerFilter) return false;
      const tags = annotations[moment.id];
      if (tagFilter === "in_cut" && !includedSet.has(moment.id)) return false;
      if (tagFilter === "excluded" && includedSet.has(moment.id)) return false;
      if (tagFilter === "any_tagged") {
        const hasAny = tags && Object.keys(tags).length > 0;
        if (!hasAny) return false;
      } else if (tagFilter.startsWith("label.")) {
        if (tags?.[tagFilter] !== "true") return false;
      }
      if (!searchLower) return true;
      const body = cueBodyText(moment, cue) ?? "";
      const chapter = moment.chapter?.label ?? "";
      return `${speaker} ${cue?.label ?? ""} ${chapter} ${body}`.toLowerCase().includes(searchLower);
    });
  }, [browsable, kindFilter, speakerFilter, tagFilter, searchLower, presentationById, annotations, includedSet]);

  // Report visible/listed IDs to workspace so Cmd+A and global X/I stay 100% synced.
  const listedIds = useMemo(() => listed.map((moment) => moment.id), [listed]);
  useEffect(() => {
    onListedMomentIdsChange?.(listedIds);
  }, [listedIds, onListedMomentIdsChange]);

  // Drop stale checked IDs when view or catalog changes.
  const listedIdSet = useMemo(() => new Set(listedIds), [listedIds]);
  const activeCheckedIds = useMemo(() => {
    if (checkedIds.size === 0) return checkedIds;
    const filtered = new Set<string>();
    for (const id of checkedIds) {
      if (listedIdSet.has(id)) filtered.add(id);
    }
    return filtered;
  }, [checkedIds, listedIdSet]);

  // Scroll active beat into view inside the virtualized list when following playback.
  useEffect(() => {
    if (!following || !activeId) return;
    const node = listRef.current;
    if (!node) return;
    const index = listed.findIndex((moment) => moment.id === activeId);
    if (index < 0) return;
    const top = index * ROW_HEIGHT;
    const bottom = top + ROW_HEIGHT;
    const viewTop = node.scrollTop;
    const viewBottom = viewTop + (node.clientHeight || FALLBACK_VIEWPORT_HEIGHT);
    if (top < viewTop) node.scrollTop = top;
    else if (bottom > viewBottom) node.scrollTop = Math.max(0, bottom - (node.clientHeight || FALLBACK_VIEWPORT_HEIGHT));
  }, [following, activeId, listed]);

  const effectiveHeight = viewportHeight > 0 ? viewportHeight : FALLBACK_VIEWPORT_HEIGHT;
  const totalHeight = listed.length * ROW_HEIGHT;
  const startIndex = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN);
  const endIndex = Math.min(listed.length, Math.ceil((scrollTop + effectiveHeight) / ROW_HEIGHT) + OVERSCAN);
  const visibleSlice = listed.slice(startIndex, endIndex);

  const resolveAnchorIndex = useCallback(
    (fallbackIndex: number) => {
      if (lastClickedIndex.current !== null && lastClickedIndex.current >= 0 && lastClickedIndex.current < listed.length) {
        return lastClickedIndex.current;
      }
      if (inspectedId) {
        const inspectedIndex = listed.findIndex((moment) => moment.id === inspectedId);
        if (inspectedIndex >= 0) return inspectedIndex;
      }
      return fallbackIndex;
    },
    [listed, inspectedId],
  );

  const rangeSelectTo = useCallback(
    (index: number) => {
      const anchorIndex = resolveAnchorIndex(index);
      const lo = Math.min(anchorIndex, index);
      const hi = Math.max(anchorIndex, index);
      const next = new Set(activeCheckedIds);
      for (let cursor = lo; cursor <= hi; cursor++) {
        const candidate = listed[cursor];
        if (candidate) next.add(candidate.id);
      }
      setCheckedIds(next);
      lastClickedIndex.current = anchorIndex;
    },
    [resolveAnchorIndex, activeCheckedIds, listed, setCheckedIds],
  );

  const toggleChecked = useCallback(
    (index: number, id: string, shiftKey: boolean) => {
      const next = new Set(activeCheckedIds);
      if (shiftKey) {
        const anchorIndex = resolveAnchorIndex(index);
        const lo = Math.min(anchorIndex, index);
        const hi = Math.max(anchorIndex, index);
        const shouldCheck = !next.has(id);
        for (let cursor = lo; cursor <= hi; cursor++) {
          const candidate = listed[cursor];
          if (!candidate) continue;
          if (shouldCheck) next.add(candidate.id);
          else next.delete(candidate.id);
        }
        lastClickedIndex.current = anchorIndex;
      } else {
        if (next.has(id)) next.delete(id);
        else next.add(id);
        lastClickedIndex.current = index;
      }
      setCheckedIds(next);
    },
    [activeCheckedIds, resolveAnchorIndex, listed, setCheckedIds],
  );

  const checkedList = useMemo(() => [...activeCheckedIds], [activeCheckedIds]);
  const selectedChapterScopes = useMemo(() => {
    const map = new Map<string, ProductionChapterScope>();
    for (const moment of listed) {
      if (!activeCheckedIds.has(moment.id) || !moment.chapter) continue;
      const scope = scopeFromChapter(moment.chapter);
      map.set(chapterScopeKey(scope), scope);
    }
    return [...map.values()];
  }, [listed, activeCheckedIds]);

  const hasFilters = kindFilter !== "all" || speakerFilter !== "all" || tagFilter !== "all" || Boolean(searchLower);

  return (
    <section className={styles.browser} aria-label="Source moment browser">
      {/* Macro Phase Map */}
      <div className={styles.chapterSection}>
        <div className={styles.browserHeading}>
          <button
            type="button"
            className={styles.sectionToggle}
            aria-expanded={chaptersOpen}
            onClick={() => setChaptersOpen((open) => !open)}
          >
            <ChaptersIcon size={14} />
            <span>Chapters</span>
            <span className={styles.tabularPill}>{chapterGroups.length}</span>
            {chaptersOpen ? <ChevronDownIcon size={13} /> : <ChevronRightIcon size={13} />}
          </button>
          <span className={styles.cutCounter}>
            {includedSet.size}/{moments.length} · {formatClock(cutDurationFrames, fps)}
          </span>
        </div>

        {chaptersOpen && (
          <div className={styles.chapterTree} role="region" aria-label="Macro chapter map">
            {chapterGroups.length > 0 ? (
              chapterGroups.map((group) => {
                const isExpanded = expandedGroups[group.key] ?? chapterGroups.length <= 4;
                const groupScoped = isScopeActive(recipe, group.scope);
                return (
                  <div key={group.key} className={styles.chapterGroup}>
                    <div className={styles.chapterGroupRow} data-scoped={groupScoped || undefined}>
                      <button
                        type="button"
                        className={styles.chapterExpand}
                        aria-expanded={isExpanded}
                        aria-label={`${isExpanded ? "Collapse" : "Expand"} ${group.label}`}
                        onClick={() =>
                          setExpandedGroups((prev) => ({ ...prev, [group.key]: !isExpanded }))
                        }
                      >
                        {isExpanded ? <ChevronDownIcon size={12} /> : <ChevronRightIcon size={12} />}
                      </button>
                      <button
                        type="button"
                        className={styles.chapterJump}
                        title={`Jump to ${group.label}`}
                        onClick={() => onSeekMoment(group.firstMomentId, "start")}
                      >
                        <span className={styles.chapterLabel}>{group.label}</span>
                        <span className={styles.chapterCount}>
                          {group.includedCount}/{group.totalCount}
                        </span>
                      </button>
                      <button
                        type="button"
                        className={styles.chapterScopeBtn}
                        aria-pressed={groupScoped}
                        aria-label={`Scope cut to ${group.label}`}
                        title={groupScoped ? `Remove ${group.label} from cut scope` : `Scope cut to ${group.label}`}
                        onClick={() => onToggleChapterScope(group.scope)}
                      >
                        <FilterIcon size={12} />
                      </button>
                    </div>
                    {isExpanded && group.leaves.length > 0 && (
                      <div className={styles.chapterLeaves}>
                        {group.leaves.map((leaf) => {
                          const leafScoped = isScopeActive(recipe, leaf.scope);
                          const leafActive = activeId !== null && leaf.momentIds.includes(activeId);
                          return (
                            <div
                              key={leaf.key}
                              className={styles.chapterLeafRow}
                              data-scoped={leafScoped || undefined}
                              data-active={leafActive || undefined}
                            >
                              <button
                                type="button"
                                className={styles.chapterJump}
                                title={`Jump to ${leaf.label}`}
                                onClick={() => onSeekMoment(leaf.firstMomentId, "start")}
                              >
                                <span className={styles.chapterLeafLabel}>{leaf.label}</span>
                                <span className={styles.chapterCount}>
                                  {leaf.includedCount}/{leaf.totalCount}
                                </span>
                              </button>
                              <button
                                type="button"
                                className={styles.chapterScopeBtn}
                                aria-pressed={leafScoped}
                                aria-label={`Scope cut to ${leaf.label}`}
                                title={leafScoped ? `Remove ${leaf.label} from cut scope` : `Scope cut to ${leaf.label}`}
                                onClick={() => onToggleChapterScope(leaf.scope)}
                              >
                                <FilterIcon size={12} />
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })
            ) : (
              <p className={styles.chapterEmpty}>
                Chapter map is available for v11+ sources. Browse beats below.
              </p>
            )}
          </div>
        )}
      </div>

      {/* Beat Filter Controls */}
      <div className={styles.filterBlock}>
        <div className={styles.typeFilters} aria-label="Moment type filters">
          {KIND_FILTER_OPTIONS.map((option) => (
            <button
              key={option.id}
              type="button"
              aria-pressed={kindFilter === option.id}
              onClick={() => setKindFilter(option.id)}
            >
              <span>{option.label}</span>
              <span className={styles.filterCount}>{kindCounts[option.id]}</span>
            </button>
          ))}
        </div>

        <div className={styles.filterDropdowns}>
          <StudioSelect
            compact
            hideLabel
            label="Speaker filter"
            value={speakerFilter}
            onChange={setSpeakerFilter}
            options={speakerOptions}
          />
          <StudioSelect
            compact
            hideLabel
            label="Tag and cut filter"
            value={tagFilter}
            onChange={setTagFilter}
            options={[
              { value: "all", label: "All tags" },
              { value: "in_cut", label: "In cut" },
              { value: "excluded", label: "Excluded" },
              { value: "any_tagged", label: "Any tagged" },
              ...BULK_LABELS.map((label) => ({
                value: productionLabelKey(label),
                label: PRODUCTION_LABELS[label],
              })),
            ]}
          />
        </div>

        {kindFilter === "thinking" && (
          <p className={styles.browserNote}>
            {audience === "mystery"
              ? "Thinking is unavailable in Mystery. Switch to Omniscient to edit private thoughts."
              : !browsable.some((moment) => moment.kind === "thinking")
                ? view === "cut"
                  ? "No thinking matches this cut. Browse Source to include or label thoughts."
                  : "No accepted thinking is available in this source."
                : !thinking && view === "source"
                  ? "Thinking is visible here, but not playing in Source. Enable it in Source settings to seek."
                  : "Thinking is separate from speech. Labels save independently."}
            {audience === "mystery" && (
              <button type="button" onClick={onOpenAudienceSettings}>
                Audience settings
              </button>
            )}
          </p>
        )}

        <div className={styles.searchBar}>
          <div className={styles.searchField}>
            <SearchIcon size={14} className={styles.searchIcon} />
            <input
              ref={searchInputRef}
              {...studioShortcutProps("search", characterShortcuts)}
              aria-label="Find a moment"
              placeholder="Search beats, speakers, chapters…"
              value={search}
              onChange={(event) => onSearchChange(event.target.value)}
            />
            {search && (
              <button
                type="button"
                className={styles.searchClear}
                aria-label="Clear search"
                onClick={() => onSearchChange("")}
              >
                <CloseIcon size={12} />
              </button>
            )}
          </div>
          <span className={styles.searchCount}>
            {listed.length} {listed.length === 1 ? "beat" : "beats"}
          </span>
        </div>
      </div>

      {/* Virtualized Beat List */}
      <div
        ref={listRef}
        className={styles.momentList}
        onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
      >
        {listed.length > 0 ? (
          <div className={styles.virtualCanvas} style={{ height: `${totalHeight}px` }}>
            <div
              className={styles.virtualSlice}
              style={{ transform: `translateY(${startIndex * ROW_HEIGHT}px)` }}
            >
              {visibleSlice.map((moment, offset) => {
                const index = startIndex + offset;
                const cue = presentationById.get(moment.id)?.segments[0];
                const timing = timingById.get(moment.id);
                const text = cueBodyText(moment, cue);
                const speaker = cueSpeakerName(cue) ?? moment.kind;
                const included = includedSet.has(moment.id);
                const checked = activeCheckedIds.has(moment.id);
                const labels = BULK_LABELS.filter(
                  (label) => annotations[moment.id]?.[productionLabelKey(label)] === "true",
                ).map((label) => PRODUCTION_LABELS[label]);
                const durationFrames = timing ? Math.max(0, timing.endFrame - timing.startFrame) : 0;

                return (
                  <div
                    key={moment.id}
                    className={styles.momentRow}
                    style={{ height: `${ROW_HEIGHT}px` }}
                    data-moment-id={moment.id}
                    data-active={activeId === moment.id}
                    data-included={included}
                    data-checked={checked || undefined}
                  >
                    {/* Keep primary inspect button as :first-child for E2E parity; CSS order places checkbox left */}
                    <button
                      type="button"
                      className={styles.moment}
                      aria-pressed={inspectedId === moment.id}
                      data-active={activeId === moment.id}
                      onClick={(event: MouseEvent<HTMLButtonElement>) => {
                        if (event.shiftKey) {
                          event.preventDefault();
                          rangeSelectTo(index);
                          return;
                        }
                        if (event.metaKey || event.ctrlKey) {
                          event.preventDefault();
                          toggleChecked(index, moment.id, false);
                          return;
                        }
                        if (checkedIds.size > 0) {
                          setCheckedIds(new Set());
                        }
                        lastClickedIndex.current = index;
                        onInspectMoment(moment.id);
                      }}
                    >
                      <span className={styles.momentCopy}>
                        <span className={styles.momentMetaLine}>
                          <span className={styles.kind} data-kind={isDiaryRoomMoment(moment, cue) && moment.kind !== "thinking" ? "diary" : moment.kind}>
                            {isDiaryRoomMoment(moment, cue)
                              ? moment.kind === "thinking"
                                ? "Diary · Thought"
                                : moment.kind === "scene"
                                  ? "Diary · Question"
                                  : "Diary · Answer"
                              : moment.kind}
                            {moment.purpose === "retrospective" ? " · Retro" : ""}
                          </span>
                          <strong>{speaker}</strong>
                          {moment.chapter && (
                            <span className={styles.beatChapterBadge}>{moment.chapter.label}</span>
                          )}
                        </span>
                        <small>{text ?? cue?.label ?? moment.kind}</small>
                        {labels.length > 0 && (
                          <span className={styles.savedLabels}>{labels.join(" · ")}</span>
                        )}
                      </span>
                      <span className={styles.duration}>{formatClock(durationFrames, fps)}</span>
                    </button>

                    <label
                      className={styles.rowCheck}
                      onClick={(event) => event.stopPropagation()}
                    >
                      <input
                        type="checkbox"
                        aria-label={`Select beat ${speaker}`}
                        checked={checked}
                        onChange={(event) => {
                          const native = event.nativeEvent as MouseEvent | Event;
                          const shiftKey = "shiftKey" in native && Boolean(native.shiftKey);
                          toggleChecked(index, moment.id, shiftKey);
                        }}
                      />
                    </label>

                    <div className={styles.rowActions}>
                      <button
                        type="button"
                        className={styles.cutToggleBtn}
                        data-included={included}
                        aria-pressed={included}
                        aria-label={included ? "Exclude beat from cut" : "Include beat in cut"}
                        title={included ? "Exclude beat from cut (X)" : "Include beat in cut (I)"}
                        onClick={() => onToggleBeatInclusion(moment.id)}
                      >
                        {included ? <IncludeIcon size={14} /> : <ExcludeIcon size={14} />}
                      </button>
                      <button
                        type="button"
                        className={styles.seekMoment}
                        aria-label="Seek to moment"
                        title="Seek to beat start and recenter timeline"
                        onClick={() => onSeekMoment(moment.id, "start")}
                      >
                        <RecenterIcon size={14} />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ) : (
          <div className={styles.empty}>
            <h3>{view === "cut" ? "No matching cut beats" : "No matches"}</h3>
            <p>
              {selectionError ??
                (view === "cut"
                  ? "Adjust Cut Rules or include beats from Source."
                  : "Try clearing filters or searching another speaker or phrase.")}
            </p>
            <button
              type="button"
              onClick={() => {
                if (view === "cut") onChangeView("source");
                setKindFilter("all");
                setSpeakerFilter("all");
                setTagFilter("all");
                onSearchChange("");
              }}
            >
              {hasFilters ? "Clear filters" : "Browse source"}
            </button>
          </div>
        )}
      </div>

      {/* Floating Multi-Select Bulk Action Bar */}
      {checkedList.length > 0 && (
        <div className={styles.bulkBar} role="region" aria-label="Bulk beat actions">
          <div className={styles.bulkBarTop}>
            <strong>{checkedList.length} selected</strong>
            <div className={styles.bulkBarLinks}>
              <button
                type="button"
                className={styles.subtleButton}
                title="Select all visible beats (⌘A / Ctrl+A)"
                onClick={() => setCheckedIds(new Set(listedIds))}
              >
                All visible ({listed.length})
              </button>
              <button
                type="button"
                className={styles.subtleButton}
                title="Clear beat selection (Esc)"
                onClick={() => setCheckedIds(new Set())}
              >
                Clear
              </button>
            </div>
          </div>
          <div className={styles.bulkBarActions}>
            {onOpenMediaPlanner && (
              <button
                type="button"
                className={styles.bulkGenerateBtn}
                title="Plan and generate Visuals + Audio for selected beats"
                disabled={bulkBusy}
                onClick={() => {
                  onOpenMediaPlanner(
                    checkedList,
                    `${checkedList.length} selected ${checkedList.length === 1 ? "beat" : "beats"}`,
                  );
                }}
              >
                <SparklesIcon size={13} /> Generate Media
              </button>
            )}
            <button
              type="button"
              className={styles.bulkIncludeBtn}
              title="Include selected beats in cut (I)"
              disabled={bulkBusy}
              onClick={() => {
                onBulkInclusion(checkedList, true);
              }}
            >
              <IncludeIcon size={13} /> Include
            </button>
            <button
              type="button"
              className={styles.bulkExcludeBtn}
              title="Exclude selected beats from cut (X)"
              disabled={bulkBusy}
              onClick={() => {
                onBulkInclusion(checkedList, false);
              }}
            >
              <ExcludeIcon size={13} /> Exclude
            </button>
            {selectedChapterScopes.length > 0 && (
              <button
                type="button"
                className={styles.bulkScopeBtn}
                disabled={bulkBusy}
                onClick={() => {
                  onScopeToChapters(selectedChapterScopes);
                }}
              >
                <FilterIcon size={13} /> Scope ({selectedChapterScopes.length})
              </button>
            )}
          </div>
          <div className={styles.bulkTagRow}>
            <TagIcon size={12} className={styles.bulkTagIcon} />
            {BULK_LABELS.map((label) => (
              <button
                key={label}
                type="button"
                className={styles.bulkTagBtn}
                disabled={bulkBusy}
                onClick={() => {
                  void onBulkTag(checkedList, label);
                }}
              >
                +{PRODUCTION_LABELS[label]}
              </button>
            ))}
          </div>
        </div>
      )}

      <div className={styles.browserFoot}>
        <span>Shift+click range · I include · X exclude</span>
        <button type="button" onClick={() => onChangeView(view === "source" ? "cut" : "source")}>
          {view === "source" ? "Watch My Cut →" : "← Browse Source"}
        </button>
      </div>
    </section>
  );
}
