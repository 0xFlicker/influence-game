import type { ProductionRecipe, ProductionTags } from "@influence/engine/production-moments";
import type { ProductionPresentationSettings } from "@influence/engine/production-moments/settings";

export const STUDIO_HISTORY_CAPACITY = 100;

export interface StudioTagChange {
  readonly momentId: string;
  readonly before: ProductionTags;
  readonly after: ProductionTags;
}

export type StudioHistoryEntry =
  | {
      readonly kind: "recipe";
      readonly label: string;
      readonly before: ProductionRecipe;
      readonly after: ProductionRecipe;
    }
  | {
      readonly kind: "settings";
      readonly label: string;
      readonly before: ProductionPresentationSettings;
      readonly after: ProductionPresentationSettings;
    }
  | {
      readonly kind: "tags";
      readonly label: string;
      readonly changes: readonly StudioTagChange[];
    };

export interface StudioHistoryState {
  readonly past: readonly StudioHistoryEntry[];
  readonly future: readonly StudioHistoryEntry[];
  readonly capacity: number;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`;
}

export function areStudioRecipesEqual(a: ProductionRecipe, b: ProductionRecipe): boolean {
  return stableStringify(a) === stableStringify(b);
}

export function areStudioSettingsEqual(
  a: ProductionPresentationSettings,
  b: ProductionPresentationSettings,
): boolean {
  return stableStringify(a) === stableStringify(b);
}

export function areStudioTagsEqual(a: ProductionTags, b: ProductionTags): boolean {
  return stableStringify(a) === stableStringify(b);
}

function cloneEntry(entry: StudioHistoryEntry): StudioHistoryEntry {
  switch (entry.kind) {
    case "recipe":
      return {
        kind: "recipe",
        label: entry.label,
        before: structuredClone(entry.before),
        after: structuredClone(entry.after),
      };
    case "settings":
      return {
        kind: "settings",
        label: entry.label,
        before: structuredClone(entry.before),
        after: structuredClone(entry.after),
      };
    case "tags":
      return {
        kind: "tags",
        label: entry.label,
        changes: entry.changes.map((change) => ({
          momentId: change.momentId,
          before: { ...change.before },
          after: { ...change.after },
        })),
      };
  }
}

export function createStudioHistory(capacity = STUDIO_HISTORY_CAPACITY): StudioHistoryState {
  const safeCapacity = Number.isSafeInteger(capacity) && capacity > 0 ? capacity : STUDIO_HISTORY_CAPACITY;
  return { past: [], future: [], capacity: safeCapacity };
}

export function clearStudioHistory(capacity = STUDIO_HISTORY_CAPACITY): StudioHistoryState {
  return createStudioHistory(capacity);
}

export function pushStudioHistory(
  state: StudioHistoryState,
  entry: StudioHistoryEntry,
): StudioHistoryState {
  if (entry.kind === "recipe" && areStudioRecipesEqual(entry.before, entry.after)) return state;
  if (entry.kind === "settings" && areStudioSettingsEqual(entry.before, entry.after)) return state;
  if (entry.kind === "tags") {
    const effective = entry.changes.filter((change) => !areStudioTagsEqual(change.before, change.after));
    if (effective.length === 0) return state;
    entry = { ...entry, changes: effective };
  }
  const cloned = cloneEntry(entry);
  const combined = [...state.past, cloned];
  const past = combined.length > state.capacity ? combined.slice(combined.length - state.capacity) : combined;
  return {
    past,
    future: [],
    capacity: state.capacity,
  };
}

export function canUndo(state: StudioHistoryState): boolean {
  return state.past.length > 0;
}

export function canRedo(state: StudioHistoryState): boolean {
  return state.future.length > 0;
}

export function peekUndo(state: StudioHistoryState): StudioHistoryEntry | null {
  return state.past.length > 0 ? state.past[state.past.length - 1]! : null;
}

export function peekRedo(state: StudioHistoryState): StudioHistoryEntry | null {
  return state.future.length > 0 ? state.future[state.future.length - 1]! : null;
}

export function stepUndo(
  state: StudioHistoryState,
): { state: StudioHistoryState; entry: StudioHistoryEntry } | null {
  if (state.past.length === 0) return null;
  const entry = state.past[state.past.length - 1]!;
  return {
    entry: cloneEntry(entry),
    state: {
      past: state.past.slice(0, -1),
      future: [...state.future, entry],
      capacity: state.capacity,
    },
  };
}

export function stepRedo(
  state: StudioHistoryState,
): { state: StudioHistoryState; entry: StudioHistoryEntry } | null {
  if (state.future.length === 0) return null;
  const entry = state.future[state.future.length - 1]!;
  const combined = [...state.past, entry];
  const past = combined.length > state.capacity ? combined.slice(combined.length - state.capacity) : combined;
  return {
    entry: cloneEntry(entry),
    state: {
      past,
      future: state.future.slice(0, -1),
      capacity: state.capacity,
    },
  };
}

/**
 * When every changed moment in a tag entry transforms by the exact same add/remove key delta
 * (e.g., bulk-adding or bulk-removing a label across N beats), returns a single uniform bulk
 * annotation patch so Undo/Redo executes in batched `/annotations/bulk` calls instead of N
 * individual writes. Returns null if moments require heterogeneous per-moment tag replacements.
 */
export function computeUniformBulkTagPatch(
  changes: readonly StudioTagChange[],
  direction: "undo" | "redo",
): { addTags?: ProductionTags; removeTagKeys?: string[] } | null {
  if (changes.length === 0) return null;
  let signature: string | null = null;
  let uniformAdd: Record<string, string> = {};
  let uniformRemove: string[] = [];

  for (const change of changes) {
    const fromTags = direction === "undo" ? change.after : change.before;
    const toTags = direction === "undo" ? change.before : change.after;
    const add: Record<string, string> = {};
    const remove: string[] = [];

    for (const [key, value] of Object.entries(toTags)) {
      if (fromTags[key] !== value) add[key] = value;
    }
    for (const key of Object.keys(fromTags)) {
      if (!(key in toTags)) remove.push(key);
    }
    remove.sort();
    const addKeys = Object.keys(add).sort();
    if (addKeys.length === 0 && remove.length === 0) return null;
    const currentSignature = `${addKeys.map((k) => `${k}=${add[k]}`).join("|")}::${remove.join(",")}`;
    if (signature === null) {
      signature = currentSignature;
      uniformAdd = add;
      uniformRemove = remove;
    } else if (signature !== currentSignature) {
      return null;
    }
  }

  return {
    ...(Object.keys(uniformAdd).length > 0 ? { addTags: uniformAdd } : {}),
    ...(uniformRemove.length > 0 ? { removeTagKeys: uniformRemove } : {}),
  };
}
