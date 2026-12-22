"use client";

import { useContext, useEffect, useState } from "react";
import { InfluenceAuthContext } from "@/hooks/use-auth";
import { getAuthToken } from "@/lib/api";
import { getUserBillingWallet } from "@/lib/billing-api";
import { HOUSE_PRODUCTION_UPGRADE_CHANGED_EVENT } from "@/lib/production-upgrade-api";
import { readSessionTokenClaims } from "@/lib/session-token";

interface CachedWalletEntry {
  ownerId: string;
  totalCredits: number;
  fetchedAt: number;
}

const CACHE_TTL_MS = 15_000;
let cachedWallet: CachedWalletEntry | null = null;
let inflightRequest: { ownerId: string; generation: number; promise: Promise<number | null> } | null = null;
let requestGeneration = 0;
let globalListenersAttached = false;
const subscribers = new Set<(entry: { ownerId: string; totalCredits: number } | null) => void>();
let activeOwnerId: string | null = null;

function notifySubscribers(entry: { ownerId: string; totalCredits: number } | null): void {
  for (const listener of subscribers) {
    listener(entry);
  }
}

function tokenMatchesOwner(ownerId: string): boolean {
  const token = getAuthToken();
  if (!token) return false;
  const claims = readSessionTokenClaims(token);
  // If JWT claims are decodable, enforce exact owner match (prevents cross-tab bleed);
  // opaque non-JWT tokens used in isolated tests fall through to API verification.
  if (claims && claims.userId !== ownerId) return false;
  return true;
}

function readSharedWalletCredits(ownerId: string, force = false): Promise<number | null> {
  if (!tokenMatchesOwner(ownerId)) {
    if (cachedWallet?.ownerId === ownerId) {
      cachedWallet = null;
    }
    notifySubscribers(null);
    return Promise.resolve(null);
  }
  if (
    !force &&
    cachedWallet &&
    cachedWallet.ownerId === ownerId &&
    Date.now() - cachedWallet.fetchedAt < CACHE_TTL_MS
  ) {
    return Promise.resolve(cachedWallet.totalCredits);
  }
  if (!force && inflightRequest && inflightRequest.ownerId === ownerId) {
    return inflightRequest.promise;
  }
  const gen = ++requestGeneration;
  const promise = getUserBillingWallet()
    .then((summary) => {
      if (gen !== requestGeneration || activeOwnerId !== ownerId || !tokenMatchesOwner(ownerId)) {
        return null;
      }
      const total = summary.wallet.totalCredits;
      cachedWallet = { ownerId, totalCredits: total, fetchedAt: Date.now() };
      notifySubscribers({ ownerId, totalCredits: total });
      return total;
    })
    .catch(() => {
      if (gen === requestGeneration && activeOwnerId === ownerId) {
        notifySubscribers(null);
      }
      return null;
    })
    .finally(() => {
      if (inflightRequest?.promise === promise) {
        inflightRequest = null;
      }
    });
  inflightRequest = { ownerId, generation: gen, promise };
  return promise;
}

function handleGlobalRefresh(): void {
  const ownerId = activeOwnerId;
  requestGeneration += 1;
  cachedWallet = null;
  inflightRequest = null;
  if (ownerId && tokenMatchesOwner(ownerId)) {
    void readSharedWalletCredits(ownerId, true);
  } else {
    notifySubscribers(null);
  }
}

function ensureGlobalListeners(): void {
  if (globalListenersAttached || typeof window === "undefined") return;
  globalListenersAttached = true;
  window.addEventListener("auth:session-ready", handleGlobalRefresh);
  window.addEventListener("storage", handleGlobalRefresh);
  window.addEventListener(HOUSE_PRODUCTION_UPGRADE_CHANGED_EVENT, handleGlobalRefresh);
}

/** Reset module cache in tests between isolated cases. */
export function resetCanUpgradeMediaCacheForTests(): void {
  requestGeneration += 1;
  cachedWallet = null;
  inflightRequest = null;
  activeOwnerId = null;
}

/**
 * Shared, deduplicated hook that reports whether the signed-in account should see
 * the `✨` post-game upgrade trigger (credits > 0, or admin/sysop/producer role).
 * Verifies browser token ownership before caching/broadcasting so cross-tab account
 * switches can never attribute another account's balance to the previous owner.
 */
export function useCanUpgradeMedia(): {
  canUpgrade: boolean;
  walletCredits: number | null;
  isOperator: boolean;
  ownerId: string | null;
} {
  const auth = useContext(InfluenceAuthContext);
  const authenticated = Boolean(auth?.authenticated);
  const account = authenticated ? (auth?.account ?? null) : null;
  const claims = authenticated && !account ? (auth?.tokenClaims ?? null) : null;
  const accountId = account?.id ?? claims?.userId ?? null;
  const roles = account?.roles ?? claims?.roles ?? [];
  const isOperator = Boolean(
    authenticated &&
      roles.some((role) => role === "admin" || role === "sysop" || role === "producer"),
  );

  const [state, setState] = useState<{ ownerId: string; totalCredits: number } | null>(() =>
    accountId && cachedWallet?.ownerId === accountId && tokenMatchesOwner(accountId)
      ? { ownerId: accountId, totalCredits: cachedWallet.totalCredits }
      : null,
  );

  useEffect(() => {
    if (!authenticated || !accountId || isOperator) {
      if (activeOwnerId === accountId) {
        activeOwnerId = null;
        requestGeneration += 1;
      }
      return;
    }
    ensureGlobalListeners();
    if (activeOwnerId !== accountId) {
      requestGeneration += 1;
      inflightRequest = null;
    }
    activeOwnerId = accountId;
    let active = true;
    const onUpdate = (entry: { ownerId: string; totalCredits: number } | null) => {
      if (!active) return;
      if (entry && entry.ownerId === accountId) {
        setState(entry);
      } else if (entry === null) {
        setState(null);
      }
    };
    subscribers.add(onUpdate);
    if (tokenMatchesOwner(accountId)) {
      void readSharedWalletCredits(accountId, false).then((total) => {
        if (!active) return;
        if (total !== null) {
          setState({ ownerId: accountId, totalCredits: total });
        } else {
          setState(null);
        }
      });
    }
    return () => {
      active = false;
      subscribers.delete(onUpdate);
    };
  }, [accountId, authenticated, isOperator]);

  const walletCredits =
    authenticated && accountId && state?.ownerId === accountId ? state.totalCredits : null;
  const canUpgrade = Boolean(
    authenticated && accountId && (isOperator || (walletCredits !== null && walletCredits > 0)),
  );

  return { canUpgrade, walletCredits, isOperator, ownerId: accountId };
}
