"use client";

import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import {
  autoUpdate,
  flip,
  FloatingFocusManager,
  FloatingPortal,
  offset,
  shift,
  useClick,
  useDismiss,
  useFloating,
  useInteractions,
  useMergeRefs,
  useRole,
} from "@floating-ui/react";
import {
  CREDIT_OPERATION_KINDS,
  formatCredits,
  formatUsdFromMicrousd,
  millicreditsToRetailUsd,
  type CreditOperationKind,
} from "@influence/engine/credit-metering";
import {
  fetchStudioSessionSpend,
  getStudioSessionSpendSnapshot,
  resetStudioSessionId,
  setStudioSpendWarningCredits,
  studioSpendExceedsWarningThreshold,
  subscribeStudioSessionSpend,
} from "@/lib/studio-session";
import { AlertIcon, CloseIcon, CoinsIcon, RefreshIcon } from "@/components/studio/studio-icons";
import { useAdminSession } from "../admin-session";
import styles from "./workspace.module.css";

export const CREDIT_OPERATION_KIND_LABELS: Readonly<Record<CreditOperationKind, string>> = {
  visual_scene: "Visual Scenes",
  audio_track: "Audio Tracks",
  audio_clip_retake: "Audio Retakes",
  render_export: "Cloud Exports",
  render_trailer: "Trailers",
  house_cut: "House Cuts",
  episode_name: "Episode Copy",
  studio_copilot: "Copilot",
};

export function formatRetailUsd(millicredits: number): string {
  const usd = millicreditsToRetailUsd(millicredits);
  if (usd === 0) return "$0.00";
  const maxFractionDigits = usd < 0.01 ? 4 : 2;
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: maxFractionDigits,
  }).format(usd);
}

export interface StudioSessionSpendPillProps {
  /** Only active for Producer Studio workspaces while access is granted. */
  enabled?: boolean;
}

/**
 * Live Admin Session Credit Spend Counter for the Neon Studio Deck command bar.
 *
 * Aurora 0-ACU safe:
 * - Hydrates ONLY on initial mount, explicit Refresh/Reset, or window focus while active holds exist.
 * - Zero background intervals or idle polling; live updates arrive piggybacked on Studio mutations & active task polls.
 */
export function StudioSessionSpendPill({ enabled = true }: StudioSessionSpendPillProps) {
  const session = useAdminSession();
  const snapshot = useSyncExternalStore(
    subscribeStudioSessionSpend,
    getStudioSessionSpendSnapshot,
    getStudioSessionSpendSnapshot,
  );
  const { sessionId, summary, warningCredits } = snapshot;

  const [open, setOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [thresholdDraft, setThresholdDraft] = useState(() =>
    warningCredits !== null ? String(warningCredits) : "",
  );
  const [portalRoot, setPortalRoot] = useState<HTMLElement | undefined>(undefined);

  const headingId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const activeHoldsRef = useRef(summary.activeHolds > 0 || summary.heldMillicredits > 0);
  const mountedRef = useRef(true);

  useEffect(() => {
    activeHoldsRef.current = summary.activeHolds > 0 || summary.heldMillicredits > 0;
  }, [summary.activeHolds, summary.heldMillicredits]);

  useEffect(() => {
    setThresholdDraft(warningCredits !== null ? String(warningCredits) : "");
  }, [warningCredits]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    };
  }, []);

  const hydrateSpend = useCallback(
    async (targetSessionId: string, surfaceError: boolean) => {
      if (!enabled) return;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      setRefreshing(true);
      if (surfaceError) setError(null);
      try {
        await fetchStudioSessionSpend(
          (url, signal) => session.read(url, signal),
          targetSessionId,
          controller.signal,
        );
        if (mountedRef.current && !controller.signal.aborted) {
          setError(null);
        }
      } catch (cause) {
        if (!mountedRef.current || controller.signal.aborted) return;
        if (surfaceError) {
          setError(cause instanceof Error ? cause.message : "Session spend unavailable");
        }
      } finally {
        if (mountedRef.current && !controller.signal.aborted) {
          setRefreshing(false);
        }
      }
    },
    [enabled, session],
  );

  // Hydrate once on initial mount (or when Studio session ID changes after explicit Reset).
  useEffect(() => {
    if (!enabled) return;
    void hydrateSpend(sessionId, false);
  }, [enabled, sessionId, hydrateSpend]);

  // Refresh on window focus ONLY when this session had active credit holds (Aurora 0-ACU safe).
  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;
    const onFocus = () => {
      if (!activeHoldsRef.current) return;
      void hydrateSpend(sessionId, false);
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [enabled, sessionId, hydrateSpend]);

  const onOpenChange = useCallback((nextOpen: boolean) => {
    if (nextOpen && typeof document !== "undefined") {
      const fullscreen =
        document.fullscreenElement instanceof HTMLElement ? document.fullscreenElement : undefined;
      setPortalRoot(triggerRef.current?.closest<HTMLElement>("dialog") ?? fullscreen);
    }
    setOpen(nextOpen);
  }, []);

  const {
    refs: { setReference, setFloating },
    floatingStyles,
    context,
  } = useFloating({
    open,
    onOpenChange,
    placement: "bottom-end",
    strategy: "fixed",
    whileElementsMounted: autoUpdate,
    middleware: [offset(8), flip({ padding: 12 }), shift({ padding: 12 })],
  });

  const referenceRef = useMergeRefs([triggerRef, setReference]);
  const click = useClick(context);
  const dismiss = useDismiss(context);
  const role = useRole(context, { role: "dialog" });
  const { getReferenceProps, getFloatingProps } = useInteractions([click, dismiss, role]);

  const settledCreditsLabel = formatCredits(summary.settledMillicredits);
  const settledUsdLabel = formatRetailUsd(summary.settledMillicredits);
  const heldCreditsLabel =
    summary.heldMillicredits > 0 ? `+${formatCredits(summary.heldMillicredits)} held` : null;
  const totalCommittedMillicredits = summary.settledMillicredits + summary.heldMillicredits;
  const thresholdExceeded = studioSpendExceedsWarningThreshold(summary, warningCredits);
  const hasUnpriced = summary.unpricedCount > 0;
  const hasUncertain = summary.uncertainCount > 0;
  const hasAlertFlag = hasUnpriced || hasUncertain;
  const alertLabel =
    hasUnpriced && hasUncertain
      ? "Unpriced · Uncertain"
      : hasUncertain
        ? "Uncertain"
        : hasUnpriced
          ? "Unpriced"
          : null;

  const breakdownRows = CREDIT_OPERATION_KINDS.filter((kind) => {
    const item = summary.byKind[kind];
    return Boolean(item && (item.count > 0 || item.heldMillicredits > 0 || item.settledMillicredits > 0));
  }).map((kind) => ({
    kind,
    label: CREDIT_OPERATION_KIND_LABELS[kind],
    item: summary.byKind[kind]!,
  }));

  function handleThresholdChange(raw: string) {
    setThresholdDraft(raw);
    const trimmed = raw.trim();
    if (!trimmed) {
      setStudioSpendWarningCredits(null);
      return;
    }
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed) && parsed > 0) {
      setStudioSpendWarningCredits(parsed);
    }
  }

  function handleResetSession() {
    setError(null);
    resetStudioSessionId();
  }

  const pillTitle = thresholdExceeded && warningCredits !== null
    ? `Session spend (${formatCredits(totalCommittedMillicredits)}) exceeded warning threshold (${warningCredits} cr)`
    : "View Studio session credit spend breakdown";

  return (
    <>
      <button
        {...getReferenceProps()}
        ref={referenceRef}
        type="button"
        className={styles.sessionSpendPill}
        data-studio-session-spend-pill
        data-warning={thresholdExceeded ? "true" : undefined}
        data-alert={hasAlertFlag ? "true" : undefined}
        aria-expanded={open}
        aria-haspopup="dialog"
        title={pillTitle}
      >
        <CoinsIcon size={13} className={styles.sessionSpendIcon} />
        <span className={styles.sessionSpendMain}>
          Session: {settledCreditsLabel} ({settledUsdLabel})
        </span>
        {heldCreditsLabel && (
          <span className={styles.sessionSpendHeld} data-studio-spend-held>
            {heldCreditsLabel}
          </span>
        )}
        {alertLabel && (
          <span className={styles.sessionSpendFlag} data-studio-spend-flag>
            <span className={styles.sessionSpendFlagDot} aria-hidden="true" />
            {alertLabel}
          </span>
        )}
      </button>

      {open && (
        <FloatingPortal root={portalRoot}>
          <FloatingFocusManager context={context} modal={false} initialFocus={-1} returnFocus={triggerRef}>
            <div
              {...getFloatingProps()}
              ref={setFloating}
              style={floatingStyles}
              aria-labelledby={headingId}
              className={styles.sessionSpendPopover}
              data-studio-session-spend-popover
              data-studio-shortcuts-suspended
            >
              <header className={styles.sessionSpendHead}>
                <div>
                  <h3 id={headingId}>Session spend</h3>
                  <span className={styles.sessionSpendId}>
                    Session {sessionId.slice(0, 8)} · Admin metered
                  </span>
                </div>
                <button
                  type="button"
                  className={styles.iconBtnSmall}
                  aria-label="Close session spend"
                  onClick={() => setOpen(false)}
                >
                  <CloseIcon size={13} />
                </button>
              </header>

              {thresholdExceeded && warningCredits !== null && (
                <div className={styles.sessionSpendWarningBanner} role="status">
                  <AlertIcon size={14} />
                  <span>
                    Committed spend ({formatCredits(totalCommittedMillicredits)}) reached your{" "}
                    {warningCredits} cr warning threshold.
                  </span>
                </div>
              )}

              <div className={styles.sessionSpendMetrics}>
                <div className={styles.sessionSpendMetric}>
                  <span>Billed credits</span>
                  <strong>{settledCreditsLabel}</strong>
                  <small>{settledUsdLabel} retail</small>
                </div>
                <div className={styles.sessionSpendMetric}>
                  <span>Provider COGS</span>
                  <strong>{formatUsdFromMicrousd(summary.providerCostMicrousd)}</strong>
                  <small>Actual recorded cost</small>
                </div>
                <div className={styles.sessionSpendMetric}>
                  <span>Active holds</span>
                  <strong>{formatCredits(summary.heldMillicredits)}</strong>
                  <small>
                    {summary.activeHolds} {summary.activeHolds === 1 ? "hold" : "holds"} in flight
                  </small>
                </div>
                <div
                  className={styles.sessionSpendMetric}
                  data-alert={hasAlertFlag ? "true" : undefined}
                >
                  <span>Unpriced / Uncertain</span>
                  <strong>
                    {summary.unpricedCount} / {summary.uncertainCount}
                  </strong>
                  <small>{hasAlertFlag ? "Needs audit review" : "All metered cleanly"}</small>
                </div>
              </div>

              <div className={styles.sessionSpendSection}>
                <h4>Breakdown by operation</h4>
                {breakdownRows.length > 0 ? (
                  <ul className={styles.sessionSpendBreakdown}>
                    {breakdownRows.map(({ kind, label, item }) => (
                      <li key={kind} className={styles.sessionSpendRow}>
                        <div className={styles.sessionSpendRowLabel}>
                          <strong>{label}</strong>
                          <span>
                            {item.count} {item.count === 1 ? "op" : "ops"}
                            {item.unpricedCount > 0 ? ` · ${item.unpricedCount} unpriced` : ""}
                            {item.uncertainCount > 0 ? ` · ${item.uncertainCount} uncertain` : ""}
                          </span>
                        </div>
                        <div className={styles.sessionSpendRowCost}>
                          <strong>{formatCredits(item.settledMillicredits)}</strong>
                          {item.heldMillicredits > 0 && (
                            <span className={styles.sessionSpendRowHeld}>
                              +{formatCredits(item.heldMillicredits)} held
                            </span>
                          )}
                          <small>{formatUsdFromMicrousd(item.providerCostMicrousd)}</small>
                        </div>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className={styles.sessionSpendEmpty}>
                    No metered operations recorded in this browser session yet.
                  </p>
                )}
              </div>

              <div className={styles.sessionSpendThreshold}>
                <label className={styles.sessionSpendThresholdLabel}>
                  <span>Soft warning threshold (credits)</span>
                  <input
                    type="number"
                    min="0"
                    step="10"
                    inputMode="decimal"
                    placeholder="e.g. 200"
                    aria-label="Soft warning threshold in credits"
                    value={thresholdDraft}
                    onChange={(event) => handleThresholdChange(event.target.value)}
                  />
                </label>
              </div>

              {error && (
                <p role="alert" className={styles.warning}>
                  {error}
                </p>
              )}

              <footer className={styles.sessionSpendFoot}>
                <button
                  type="button"
                  className={styles.subtleButton}
                  disabled={refreshing}
                  onClick={() => void hydrateSpend(sessionId, true)}
                >
                  <RefreshIcon size={12} /> {refreshing ? "Refreshing…" : "Refresh"}
                </button>
                <button
                  type="button"
                  className={styles.subtleButton}
                  disabled={refreshing}
                  onClick={handleResetSession}
                >
                  Reset session
                </button>
              </footer>
            </div>
          </FloatingFocusManager>
        </FloatingPortal>
      )}
    </>
  );
}
