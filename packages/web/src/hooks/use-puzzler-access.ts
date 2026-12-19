"use client";

import { useEffect, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { usePathname } from "next/navigation";
import { AUTH_GENERATION_KEY, useAuth } from "./use-auth";
import { apiFetch } from "@/lib/api";

/** Only an eligible operator needs a server check. Never probe this from the public library. */
export function usePuzzlerAccess() {
  const { account, authenticated, tokenClaims = null } = useAuth();
  const path = usePathname();
  const permissions = account?.permissions ?? (authenticated ? tokenClaims?.permissions : undefined) ?? [];
  const eligible = authenticated && permissions.includes("manage_competitions");
  const subjectKey = account?.id ?? tokenClaims?.userId ?? null;
  const generation = eligible && typeof window !== "undefined" ? localStorage.getItem(AUTH_GENERATION_KEY) : null;
  const access = useQuery({
    queryKey: ["puzzler-access", subjectKey, generation, eligible],
    enabled: eligible,
    queryFn: ({ signal }) => apiFetch<{ allowed: boolean }>("/api/admin/puzzler/access", { signal, cache: "no-store" }),
    staleTime: 0,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: true,
  });
  const lastPathRef = useRef(path);
  const refetchRef = useRef(access.refetch);
  useEffect(() => {
    refetchRef.current = access.refetch;
  }, [access.refetch]);
  useEffect(() => {
    if (lastPathRef.current === path) return;
    lastPathRef.current = path;
    if (eligible) {
      void refetchRef.current();
    }
  }, [path, eligible]);
  return {
    pending: eligible && access.isPending,
    allowed: eligible && access.isSuccess && access.isFetchedAfterMount && access.data.allowed === true,
  };
}
