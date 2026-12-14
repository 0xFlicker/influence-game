import {
  matchesProductionChapterScope,
  selectProductionMoments,
  type ProductionCatalog,
  type ProductionChapterScope,
  type ProductionLabel,
  type ProductionMoment,
  type ProductionMomentChapter,
  type ProductionRecipe,
  type ProductionTags,
} from "@influence/engine/production-moments";
import type { ExportCue } from "@/lib/replay-export/cues";

/** Canonical detector for #531 curated Diary Room highlight beats (Question, Answer, and Thinking). */
export function isDiaryRoomMoment(moment: ProductionMoment, cue?: ExportCue): boolean {
  if (moment.chapter?.phase === "DIARY_ROOM") return true;
  if (!cue) return false;
  if (cue.picture.kind === "influence" && cue.picture.beat?.kind === "diary-highlight") return true;
  if (cue.picture.kind === "thinking" && cue.picture.diaryFraming) return true;
  return false;
}

export interface ChapterLeafNode {
  key: string;
  label: string;
  phase: string;
  scope: ProductionChapterScope;
  momentIds: string[];
  firstMomentId: string;
  includedCount: number;
  totalCount: number;
}

export interface ChapterGroupNode {
  key: string;
  unit: "round" | "day";
  index: number;
  label: string;
  scope: ProductionChapterScope;
  leaves: ChapterLeafNode[];
  momentIds: string[];
  firstMomentId: string;
  includedCount: number;
  totalCount: number;
}

export interface TimelineChapterBand {
  key: string;
  label: string;
  phase: string;
  scope: ProductionChapterScope;
  firstMomentId: string;
  startFrame: number;
  endFrame: number;
}

export function chapterScopeKey(scope: ProductionChapterScope): string {
  return [
    scope.unit,
    String(scope.index),
    scope.phase ?? "*",
    scope.roomId ?? "*",
    scope.huddleSessionId ?? "*",
  ].join(":");
}

export function scopeFromChapter(chapter: ProductionMomentChapter): ProductionChapterScope {
  return {
    unit: chapter.unit,
    index: chapter.index,
    phase: chapter.phase,
    ...(chapter.roomId !== undefined ? { roomId: chapter.roomId } : {}),
    ...(chapter.huddleSessionId !== undefined ? { huddleSessionId: chapter.huddleSessionId } : {}),
  };
}

export function formatChapterScopeLabel(scope: ProductionChapterScope): string {
  const unitLabel = scope.unit === "day"
    ? (scope.index === 0 ? "Opening" : `Day ${scope.index}`)
    : (scope.index === 0 ? "Opening" : `Round ${scope.index}`);
  const parts = [unitLabel];
  if (scope.phase) {
    parts.push(scope.phase.replaceAll("_", " "));
  }
  if (scope.roomId) {
    parts.push(`Room ${scope.roomId}`);
  }
  if (scope.huddleSessionId) {
    parts.push("Huddle");
  }
  return parts.join(" · ");
}

function groupTitle(unit: "round" | "day", index: number): string {
  if (index === 0) return "Opening";
  return unit === "day" ? `Day ${index}` : `Round ${index}`;
}

/** Group canonical moments by their ProductionMoment.chapter into a 2-level collapsible tree. */
export function buildChapterTree(
  moments: readonly ProductionMoment[],
  includedSet: ReadonlySet<string>,
): ChapterGroupNode[] {
  const groups = new Map<string, {
    node: ChapterGroupNode;
    leaves: Map<string, ChapterLeafNode>;
  }>();

  for (const moment of moments) {
    const chapter = moment.chapter;
    if (!chapter) continue;
    const groupScope: ProductionChapterScope = { unit: chapter.unit, index: chapter.index };
    const gKey = chapterScopeKey(groupScope);
    let entry = groups.get(gKey);
    if (!entry) {
      entry = {
        node: {
          key: gKey,
          unit: chapter.unit,
          index: chapter.index,
          label: groupTitle(chapter.unit, chapter.index),
          scope: groupScope,
          leaves: [],
          momentIds: [],
          firstMomentId: moment.id,
          includedCount: 0,
          totalCount: 0,
        },
        leaves: new Map(),
      };
      groups.set(gKey, entry);
    }

    const included = includedSet.has(moment.id);
    entry.node.momentIds.push(moment.id);
    entry.node.totalCount++;
    if (included) entry.node.includedCount++;

    const leafScope = scopeFromChapter(chapter);
    const lKey = chapterScopeKey(leafScope);
    let leaf = entry.leaves.get(lKey);
    if (!leaf) {
      leaf = {
        key: lKey,
        label: chapter.label,
        phase: chapter.phase,
        scope: leafScope,
        momentIds: [],
        firstMomentId: moment.id,
        includedCount: 0,
        totalCount: 0,
      };
      entry.leaves.set(lKey, leaf);
      entry.node.leaves.push(leaf);
    }
    leaf.momentIds.push(moment.id);
    leaf.totalCount++;
    if (included) leaf.includedCount++;
  }

  return [...groups.values()].map((entry) => entry.node);
}

/** Build contiguous macro chapter bands for the timeline's top lane. */
export function buildTimelineChapterBands(
  moments: readonly ProductionMoment[],
  timingById: ReadonlyMap<string, { startFrame: number; endFrame: number }>,
): TimelineChapterBand[] {
  const bands: TimelineChapterBand[] = [];
  for (const moment of moments) {
    if (!moment.chapter) continue;
    const timing = timingById.get(moment.id);
    if (!timing || timing.endFrame <= timing.startFrame) continue;
    const scope = scopeFromChapter(moment.chapter);
    const key = chapterScopeKey(scope);
    const prev = bands.at(-1);
    if (prev && prev.key === key && timing.startFrame >= prev.startFrame) {
      prev.endFrame = Math.max(prev.endFrame, timing.endFrame);
    } else {
      bands.push({
        key,
        label: moment.chapter.label,
        phase: moment.chapter.phase,
        scope,
        firstMomentId: moment.id,
        startFrame: timing.startFrame,
        endFrame: timing.endFrame,
      });
    }
  }
  return bands;
}

export function sanitizeRecipe(recipe: ProductionRecipe): ProductionRecipe {
  const scopes = recipe.scopes?.length ? recipe.scopes : undefined;
  const includeIds = recipe.includeIds?.length ? [...new Set(recipe.includeIds)] : undefined;
  const excludeIds = recipe.excludeIds?.length ? [...new Set(recipe.excludeIds)] : undefined;
  const excludeLabels = recipe.excludeLabels?.length ? [...new Set(recipe.excludeLabels)] : undefined;
  return {
    mode: "recipe",
    thinking: recipe.thinking,
    base: recipe.base,
    policies: recipe.policies,
    ...(scopes ? { scopes } : {}),
    ...(includeIds ? { includeIds } : {}),
    ...(excludeIds ? { excludeIds } : {}),
    ...(excludeLabels ? { excludeLabels } : {}),
  };
}

export function isScopeActive(recipe: ProductionRecipe, scope: ProductionChapterScope): boolean {
  const target = chapterScopeKey(scope);
  return (recipe.scopes ?? []).some((item) => chapterScopeKey(item) === target);
}

export function toggleRecipeChapterScope(recipe: ProductionRecipe, scope: ProductionChapterScope): ProductionRecipe {
  const target = chapterScopeKey(scope);
  const current = recipe.scopes ?? [];
  const exists = current.some((item) => chapterScopeKey(item) === target);
  const nextScopes = exists
    ? current.filter((item) => chapterScopeKey(item) !== target)
    : [...current, scope];
  return sanitizeRecipe({ ...recipe, scopes: nextScopes });
}

export function setRecipeChapterScopes(
  recipe: ProductionRecipe,
  scopes: readonly ProductionChapterScope[],
): ProductionRecipe {
  const deduped = new Map<string, ProductionChapterScope>();
  for (const scope of scopes) {
    deduped.set(chapterScopeKey(scope), scope);
  }
  return sanitizeRecipe({ ...recipe, scopes: [...deduped.values()] });
}

export function toggleRecipeExcludeLabel(recipe: ProductionRecipe, label: ProductionLabel): ProductionRecipe {
  const current = recipe.excludeLabels ?? [];
  const next = current.includes(label)
    ? current.filter((item) => item !== label)
    : [...current, label];
  return sanitizeRecipe({ ...recipe, excludeLabels: next });
}

/**
 * Evaluate whether a moment would be included by the recipe without per-beat includeIds/excludeIds overrides.
 * Keeps includeIds/excludeIds minimal when toggling beats back to their natural rule state.
 */
function naturalInclusionSet(
  catalog: ProductionCatalog,
  recipe: ProductionRecipe,
  annotations: Readonly<Record<string, ProductionTags>>,
): Set<string> {
  const baseRecipe = sanitizeRecipe({
    ...recipe,
    includeIds: undefined,
    excludeIds: undefined,
  });
  return new Set(selectProductionMoments(catalog, baseRecipe, annotations).map((moment) => moment.id));
}

export function applyBulkRecipeInclusion(
  recipe: ProductionRecipe,
  catalog: ProductionCatalog,
  annotations: Readonly<Record<string, ProductionTags>>,
  momentIds: readonly string[],
  include: boolean,
): ProductionRecipe {
  if (momentIds.length === 0) return recipe;
  const natural = naturalInclusionSet(catalog, recipe, annotations);
  const includeSet = new Set(recipe.includeIds ?? []);
  const excludeSet = new Set(recipe.excludeIds ?? []);
  const momentsById = new Map(catalog.moments.map((moment) => [moment.id, moment]));

  for (const id of momentIds) {
    const moment = momentsById.get(id);
    if (!moment) continue;
    // Hard privacy gate: cannot include thinking when recipe.thinking is false.
    if (include && moment.kind === "thinking" && !recipe.thinking) continue;
    if (include) {
      excludeSet.delete(id);
      if (natural.has(id)) includeSet.delete(id);
      else includeSet.add(id);
    } else {
      includeSet.delete(id);
      if (natural.has(id)) excludeSet.add(id);
      else excludeSet.delete(id);
    }
  }

  return sanitizeRecipe({
    ...recipe,
    includeIds: [...includeSet],
    excludeIds: [...excludeSet],
  });
}

export function toggleRecipeBeatInclusion(
  recipe: ProductionRecipe,
  catalog: ProductionCatalog,
  annotations: Readonly<Record<string, ProductionTags>>,
  momentId: string,
  currentlyIncluded: boolean,
): ProductionRecipe {
  return applyBulkRecipeInclusion(recipe, catalog, annotations, [momentId], !currentlyIncluded);
}

/** Check if any chapter scope matches a given moment. */
export function momentMatchesRecipeScopes(
  moment: ProductionMoment,
  scopes: readonly ProductionChapterScope[] | undefined,
): boolean {
  if (!scopes || scopes.length === 0) return true;
  return scopes.some((scope) => matchesProductionChapterScope(moment.chapter, scope));
}
