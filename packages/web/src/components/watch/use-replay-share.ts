"use client";
import {useMemo, useSyncExternalStore} from "react";
import {hasReplaySharePreferences, parseReplayShare} from "@/lib/replay-share";
const subscribe = () => () => {};
const clientSearch = () => window.location.search;
const serverSearch = () => null;
/** Hydrate the URL before preferences and the clock initialize; no storage required. */
export function useReplayShare(enabled = true) {
  const search = useSyncExternalStore(subscribe, clientSearch, serverSearch);
  return useMemo(() => {
    if (!enabled) return {ready:true};
    if (search === null) return {ready:false};
    try {
      const params = new URLSearchParams(search);
      const state = parseReplayShare(params);
      return {ready:true, state, preferences: state && hasReplaySharePreferences(params) ? state : undefined};
    }
    catch (error) { return {ready:true, error:error instanceof Error ? error.message : "Invalid replay link."}; }
  },[search,enabled]);
}
