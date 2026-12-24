"use client";

import { useQuery } from "@tanstack/react-query";
import { getModerationPendingCount, type ModerationPendingCount } from "@/lib/api";

export const MODERATION_PENDING_COUNT_QUERY_KEY = ["moderation", "pending-count"] as const;

export function useModerationPendingCount(enabled: boolean, principalScope = "anonymous") {
  return useQuery<ModerationPendingCount>({
    queryKey: [...MODERATION_PENDING_COUNT_QUERY_KEY, principalScope],
    queryFn: getModerationPendingCount,
    enabled,
    staleTime: 60_000,
    refetchOnWindowFocus: true,
    retry: false,
  });
}
