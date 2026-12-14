"use client";

import { createContext, useContext, useSyncExternalStore, type ReactNode } from "react";
import type { CachedAsset } from "../../lib/replay-export/assets";

export interface PreviewAssetSnapshot {
  readonly version: number;
  readonly assets: Readonly<Record<string, CachedAsset>>;
}

const EMPTY_SNAPSHOT: PreviewAssetSnapshot = Object.freeze({
  version: 0,
  assets: Object.freeze({}),
});

const noopSubscribe = () => () => {};
const getEmptySnapshot = () => EMPTY_SNAPSHOT;

function assetEquals(a: CachedAsset | undefined, b: CachedAsset): boolean {
  return (
    a !== undefined &&
    a.path === b.path &&
    a.sha256 === b.sha256 &&
    a.mediaType === b.mediaType &&
    a.width === b.width &&
    a.height === b.height &&
    a.durationMs === b.durationMs &&
    a.sampleRate === b.sampleRate
  );
}

/**
 * External store that streams sliding-window resolved image dimensions, private blob URLs,
 * and voice audio ObjectURLs into Studio's ReplayFrame without mutating <Player inputProps>.
 */
export class PreviewAssetStore {
  private assets: Record<string, CachedAsset> = {};
  private snapshot: PreviewAssetSnapshot = { version: 0, assets: this.assets };
  private listeners = new Set<() => void>();

  constructor(initial?: Readonly<Record<string, CachedAsset>>) {
    if (initial && Object.keys(initial).length > 0) {
      this.assets = { ...initial };
      this.snapshot = { version: 1, assets: this.assets };
    }
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): PreviewAssetSnapshot => this.snapshot;

  /**
   * Merge newly resolved assets into the live preview store.
   * Returns true if any entry changed and subscribers were notified.
   */
  merge(entries: Readonly<Record<string, CachedAsset>>): boolean {
    let next: Record<string, CachedAsset> | null = null;
    for (const [key, asset] of Object.entries(entries)) {
      const current = (next ?? this.assets)[key];
      if (!assetEquals(current, asset)) {
        if (!next) next = { ...this.assets };
        next[key] = asset;
      }
      if (asset.path !== key) {
        const currentByPath = (next ?? this.assets)[asset.path];
        if (!assetEquals(currentByPath, asset)) {
          if (!next) next = { ...this.assets };
          next[asset.path] = asset;
        }
      }
    }
    if (!next) return false;
    this.assets = next;
    this.snapshot = { version: this.snapshot.version + 1, assets: this.assets };
    for (const listener of this.listeners) listener();
    return true;
  }

  reset(initial?: Readonly<Record<string, CachedAsset>>): void {
    this.assets = initial ? { ...initial } : {};
    this.snapshot = { version: this.snapshot.version + 1, assets: this.assets };
    for (const listener of this.listeners) listener();
  }
}

const PreviewAssetContext = createContext<PreviewAssetStore | null>(null);

export function PreviewAssetProvider({
  store,
  children,
}: {
  store: PreviewAssetStore | null;
  children: ReactNode;
}) {
  return (
    <PreviewAssetContext.Provider value={store}>
      {children}
    </PreviewAssetContext.Provider>
  );
}

export function usePreviewAssetSnapshot(enabled: boolean): PreviewAssetSnapshot {
  const store = useContext(PreviewAssetContext);
  return useSyncExternalStore(
    enabled && store ? store.subscribe : noopSubscribe,
    enabled && store ? store.getSnapshot : getEmptySnapshot,
    getEmptySnapshot,
  );
}
