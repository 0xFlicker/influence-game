"use client";

import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type TouchEvent } from "react";
import Image from "next/image";
import Link from "next/link";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  deleteAgent,
  isDatabaseWakingError,
  listAgents,
  type SavedAgent,
} from "@/lib/api";
import type { AgentRosterQuota } from "@/lib/billing-api";
import { PERSONAS } from "@/lib/personas";
import { OwnedCharacterImage } from "@/components/owned-character-image";
import { agentModelLabel } from "@/components/agent-model-label";
import {
  DEFAULT_COLD_START_THRESHOLDS,
  HouseColdStartError,
  HouseWakeNotice,
  useColdStartStage,
  type ColdStartThresholds,
} from "@/components/cold-start/house-cold-start";
import { AgentWorkspacePanel } from "./agent-workspace-panel";
import { withManagementReturn } from "./agent-management-navigation";
import styles from "./agent-roster-limit-stage.module.css";

const SWIPE_THRESHOLD_PX = 44;
const SWIPE_HORIZONTAL_RATIO = 1.2;
const GAME_MASTER_ROSTER_LIMIT = 10;
const EMPTY_AGENTS: SavedAgent[] = [];

export function resolveRosterStagePageSize(viewportWidth: number): number {
  if (viewportWidth < 640) return 1;
  if (viewportWidth < 960) return 2;
  return 3;
}

function useResponsivePageSize(): number {
  const [pageSize, setPageSize] = useState<number>(() => {
    if (typeof window === "undefined") return 3;
    return resolveRosterStagePageSize(window.innerWidth);
  });

  useEffect(() => {
    if (typeof window === "undefined") return;
    const update = () => {
      const next = resolveRosterStagePageSize(window.innerWidth);
      setPageSize((prev) => (prev === next ? prev : next));
    };
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);

  return pageSize;
}

function resolveAgentStageImage(agent: SavedAgent): string | null {
  if (agent.submittedArtwork?.imageUrl) {
    return agent.submittedArtwork.imageUrl;
  }
  return (
    agent.transparentBodyUrl ??
    agent.fullBodyReferenceUrl ??
    agent.transparentAvatarUrl ??
    agent.avatarUrl ??
    null
  );
}

function resolveAgentCaptionMeta(agent: SavedAgent): string {
  const persona = PERSONAS.find((option) => option.key === agent.personaKey);
  const personaLabel = persona?.name ?? "Agent";
  const modelLabel = agentModelLabel(agent.modelPreference) ?? "Standard";
  return `${personaLabel} · ${modelLabel}`;
}

export function AgentRosterLimitStage({
  quota,
  accountId,
  quotaStale = false,
  quotaChecking = false,
  onRefreshQuota,
  coldStartThresholds = DEFAULT_COLD_START_THRESHOLDS,
}: {
  quota: AgentRosterQuota;
  accountId?: string | null;
  quotaStale?: boolean;
  quotaChecking?: boolean;
  onRefreshQuota?: () => Promise<void>;
  coldStartThresholds?: ColdStartThresholds;
}) {
  const queryClient = useQueryClient();
  const pageSize = useResponsivePageSize();
  const [rawPageIndex, setRawPageIndex] = useState(0);
  const [archiveTarget, setArchiveTarget] = useState<SavedAgent | null>(null);
  const [archiving, setArchiving] = useState(false);
  const [archiveError, setArchiveError] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [quotaRefreshError, setQuotaRefreshError] = useState<string | null>(null);
  const [retryingQuotaRefresh, setRetryingQuotaRefresh] = useState(false);

  const touchOrigin = useRef<{ x: number; y: number } | null>(null);

  const castQuery = useQuery({
    queryKey: ["agent-roster-limit-cast", accountId],
    queryFn: ({ signal }) => listAgents(signal),
    retry: false,
  });

  const showCastLoading =
    castQuery.isPending || (castQuery.isError && castQuery.isFetching);
  const castWakeStage = useColdStartStage(showCastLoading, coldStartThresholds);
  const castErrorIsWaking = castQuery.isError && isDatabaseWakingError(castQuery.error);

  const agents = castQuery.data ?? EMPTY_AGENTS;
  const totalPages = Math.max(1, Math.ceil(agents.length / pageSize));
  const pageIndex = Math.min(rawPageIndex, totalPages - 1);

  const visibleAgents = useMemo(() => {
    const start = pageIndex * pageSize;
    return agents.slice(start, start + pageSize);
  }, [agents, pageIndex, pageSize]);

  const isFree = quota.planId === "free";
  const limit = quota.limit ?? 2;
  const activeCount = quota.activeCount;
  const archivesNeededToCreate = Math.max(1, activeCount - limit + 1);
  const upgradeUnlocksSlot = isFree && activeCount < GAME_MASTER_ROSTER_LIMIT;
  const remainingAfterOneArchive = Math.max(0, activeCount - 1);
  const moreNeededAfterOneArchive = Math.max(0, remainingAfterOneArchive - limit + 1);
  const upgradeUnlocksAfterArchive =
    isFree && remainingAfterOneArchive < GAME_MASTER_ROSTER_LIMIT;
  const eyebrowText = isFree
    ? `Agent Roster · ${activeCount} of ${limit} free slots`
    : `Agent Roster · ${activeCount} of ${limit} slots`;

  const goToPage = (nextIndex: number) => {
    const clamped = Math.max(0, Math.min(totalPages - 1, nextIndex));
    setRawPageIndex(clamped);
  };

  const handleTouchStart = (event: TouchEvent<HTMLDivElement>) => {
    if (totalPages <= 1 || event.touches.length !== 1) {
      touchOrigin.current = null;
      return;
    }
    const touch = event.touches[0];
    if (!touch) return;
    touchOrigin.current = { x: touch.clientX, y: touch.clientY };
  };

  const handleTouchEnd = (event: TouchEvent<HTMLDivElement>) => {
    const start = touchOrigin.current;
    touchOrigin.current = null;
    if (!start || totalPages <= 1) return;
    const touch = event.changedTouches[0];
    if (!touch) return;
    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;
    if (Math.abs(dx) < SWIPE_THRESHOLD_PX) return;
    if (Math.abs(dx) <= Math.abs(dy) * SWIPE_HORIZONTAL_RATIO) return;
    if (dx < 0) {
      goToPage(pageIndex + 1);
    } else {
      goToPage(pageIndex - 1);
    }
  };

  const handleStageKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (totalPages <= 1 || archiveTarget) return;
    if (event.target !== event.currentTarget) return;
    if (event.key === "ArrowRight") {
      event.preventDefault();
      goToPage(pageIndex + 1);
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      goToPage(pageIndex - 1);
    }
  };

  async function refreshAuthoritativeQuota() {
    if (onRefreshQuota) {
      await onRefreshQuota();
      return;
    }
    await queryClient.refetchQueries(
      { queryKey: ["agent-roster-quota", accountId], exact: true },
      { throwOnError: true },
    );
  }

  async function handleRetryQuotaRefresh(): Promise<boolean> {
    if (retryingQuotaRefresh) return false;
    setRetryingQuotaRefresh(true);
    try {
      await refreshAuthoritativeQuota();
      setQuotaRefreshError(null);
      await Promise.allSettled([
        queryClient.invalidateQueries({ queryKey: ["agent-roster-limit-cast", accountId] }),
        queryClient.invalidateQueries({ queryKey: ["agent-collection", accountId] }),
      ]);
      return true;
    } catch (error) {
      setQuotaRefreshError(
        error instanceof Error
          ? error.message
          : "Could not refresh your roster quota. Retry before archiving another agent.",
      );
      return false;
    } finally {
      setRetryingQuotaRefresh(false);
    }
  }

  const quotaRecoveryMessage =
    quotaRefreshError ??
    (quotaStale
      ? "We couldn’t refresh your latest roster quota. Retry the quota check before archiving another agent."
      : null);

  const archiveBlockedByQuota =
    Boolean(quotaRecoveryMessage) || quotaChecking || retryingQuotaRefresh;

  async function handleConfirmArchive() {
    if (!archiveTarget || archiving || archiveBlockedByQuota) return;
    const target = archiveTarget;
    setArchiving(true);
    setArchiveError(null);
    try {
      await deleteAgent(target.id);
    } catch (error) {
      setArchiveError(
        error instanceof Error ? error.message : "Could not archive this agent.",
      );
      setArchiving(false);
      return;
    }

    // Archive succeeded on the server: remove from local cast cache immediately and close confirmation.
    setArchiveTarget(null);
    queryClient.setQueryData<SavedAgent[]>(
      ["agent-roster-limit-cast", accountId],
      (prev) => (prev ? prev.filter((agent) => agent.id !== target.id) : prev),
    );
    if (moreNeededAfterOneArchive > 0) {
      setStatusNotice(
        `Archived ${target.name}. Archive ${moreNeededAfterOneArchive} more ${
          moreNeededAfterOneArchive === 1 ? "agent" : "agents"
        }${upgradeUnlocksAfterArchive ? " or upgrade to Game Master Pass" : ""} to open a slot.`,
      );
    } else {
      setStatusNotice(`Archived ${target.name}. Opening a slot…`);
    }

    try {
      await refreshAuthoritativeQuota();
      setQuotaRefreshError(null);
    } catch {
      setStatusNotice(null);
      setQuotaRefreshError(
        `Archived ${target.name}, but we couldn’t refresh your roster quota. Retry the quota check before archiving another agent.`,
      );
    } finally {
      await Promise.allSettled([
        queryClient.invalidateQueries({ queryKey: ["agent-roster-limit-cast", accountId] }),
        queryClient.invalidateQueries({ queryKey: ["agent-collection", accountId] }),
      ]);
      setArchiving(false);
    }
  }

  const renderPaginationControls = (label: string, extraClassName?: string) => {
    if (totalPages <= 1) return null;
    return (
      <nav
        aria-label={label}
        className={[styles.pagination, extraClassName].filter(Boolean).join(" ")}
      >
        <button
          type="button"
          className={styles.pageButton}
          onClick={() => goToPage(pageIndex - 1)}
          disabled={pageIndex === 0}
          aria-label="Previous cast page"
        >
          <span aria-hidden="true">←</span>
        </button>

        {totalPages <= 4 ? (
          <div className={styles.pageDots}>
            {Array.from({ length: totalPages }, (_, index) => (
              <button
                key={index}
                type="button"
                className={styles.pageDot}
                aria-label={`Go to page ${index + 1} of ${totalPages}`}
                aria-current={index === pageIndex ? "page" : undefined}
                onClick={() => goToPage(index)}
              />
            ))}
          </div>
        ) : (
          <span className={styles.pageCounter} aria-live="polite">
            {pageIndex + 1} / {totalPages}
          </span>
        )}

        <button
          type="button"
          className={styles.pageButton}
          onClick={() => goToPage(pageIndex + 1)}
          disabled={pageIndex >= totalPages - 1}
          aria-label="Next cast page"
        >
          <span aria-hidden="true">→</span>
        </button>
      </nav>
    );
  };

  return (
    <section
      className={styles.stage}
      aria-labelledby="roster-limit-heading"
    >
      <div className={styles.heroBackdrop}>
        <div className={styles.container}>
          <header className={styles.headerInner}>
            <p className={styles.eyebrow}>{eyebrowText}</p>
            <h1 id="roster-limit-heading" className={styles.title}>
              Your roster is full
            </h1>
            <p className={styles.lead}>
              {isFree ? (
                upgradeUnlocksSlot ? (
                  <>
                    Your <strong>{activeCount}</strong> existing{" "}
                    {activeCount === 1 ? "agent stays" : "agents stay"} playable
                    and editable. Upgrade to <strong>Game Master Pass</strong>{" "}
                    for up to {GAME_MASTER_ROSTER_LIMIT} active agents, or
                    archive{" "}
                    {archivesNeededToCreate === 1
                      ? "one"
                      : `${archivesNeededToCreate} agents`}{" "}
                    below to open a slot.
                  </>
                ) : (
                  <>
                    Your <strong>{activeCount}</strong> existing agents stay
                    playable and editable. Archive{" "}
                    <strong>{archivesNeededToCreate}</strong> below to open a
                    free slot, or upgrade to <strong>Game Master Pass</strong>{" "}
                    for a {GAME_MASTER_ROSTER_LIMIT}-agent roster limit.
                  </>
                )
              ) : (
                <>
                  Game Master Pass supports up to <strong>{limit}</strong>{" "}
                  active agents. Archive{" "}
                  {archivesNeededToCreate === 1
                    ? "an existing agent"
                    : `${archivesNeededToCreate} existing agents`}{" "}
                  below to open a slot for a new competitor.
                </>
              )}
            </p>
            <div className={styles.actions}>
              {isFree && (
                <Link href="/pricing" className={styles.primaryCta}>
                  Upgrade to Game Master Pass
                </Link>
              )}
              <Link href="/dashboard/agents" className={styles.secondaryLink}>
                <span>Manage all agents</span>
                <span aria-hidden="true">→</span>
              </Link>
            </div>
          </header>
        </div>
      </div>

      <div className={styles.container}>
        <hr className={styles.divider} />

        <div className={styles.castSection}>
          <div className={styles.castBar}>
            <div className={styles.castTitleGroup}>
              <h2 className={styles.castHeading}>The Live Cast</h2>
              {!showCastLoading && agents.length > 0 && (
                <span className={styles.castSubcount}>
                  {totalPages > 1
                    ? `Showing ${pageIndex * pageSize + 1}–${Math.min(
                        (pageIndex + 1) * pageSize,
                        agents.length,
                      )} of ${agents.length}`
                    : `${agents.length} active`}
                </span>
              )}
            </div>
            {renderPaginationControls("Cast pagination", styles.desktopPagination)}
          </div>

          {quotaRecoveryMessage && (
            <div role="alert" className={styles.quotaRefreshNotice}>
              <p>{quotaRecoveryMessage}</p>
              <button
                type="button"
                className={styles.retryButton}
                disabled={retryingQuotaRefresh}
                onClick={() => void handleRetryQuotaRefresh()}
              >
                {retryingQuotaRefresh ? "Checking quota…" : "Retry quota check"}
              </button>
            </div>
          )}

          {statusNotice && !quotaRecoveryMessage && (
            <p role="status" className={styles.statusNotice}>
              {statusNotice}
            </p>
          )}

          {showCastLoading ? (
            <div
              className={styles.castLoadingRegion}
              data-testid="roster-limit-cast-loading"
              data-wait-stage={castWakeStage}
              aria-busy="true"
              aria-label="Loading active agents"
            >
              <div className={styles.castWakeBarSlot}>
                <HouseWakeNotice
                  active
                  variant="bar"
                  subject="your active cast"
                  initialLabel="Loading active cast…"
                  thresholds={coldStartThresholds}
                />
              </div>
              <div
                className={styles.castGrid}
                data-count={Math.min(3, pageSize)}
              >
                {Array.from({ length: Math.min(3, pageSize) }, (_, index) => (
                  <div key={index} className={styles.skeletonFigure}>
                    <div className={styles.skeletonArt} />
                    <div className={styles.skeletonName} />
                    <div className={styles.skeletonMeta} />
                  </div>
                ))}
              </div>
            </div>
          ) : castQuery.isError ? (
            <HouseColdStartError
              waking={castErrorIsWaking}
              eyebrow={castErrorIsWaking ? "Still waking up" : "Cast unavailable"}
              title={
                castErrorIsWaking
                  ? "The House is still waking up."
                  : "We couldn’t load your active agents."
              }
              message={
                castErrorIsWaking
                  ? undefined
                  : "Try again to load your roster, or open Manage all agents."
              }
              onRetry={() => void castQuery.refetch()}
              secondaryHref="/dashboard/agents"
              secondaryLabel="Manage all agents"
            />
          ) : agents.length === 0 ? (
            <div className={styles.castMessage}>
              <p>
                Open{" "}
                <Link href="/dashboard/agents" className={styles.secondaryLink}>
                  Manage all agents
                </Link>{" "}
                to review or archive your roster.
              </p>
            </div>
          ) : (
            <>
              <div
                className={styles.castViewport}
                data-testid="roster-limit-cast-viewport"
                role="region"
                tabIndex={totalPages > 1 ? 0 : undefined}
                aria-roledescription={totalPages > 1 ? "carousel" : undefined}
                aria-label="Active agents on your roster"
                onTouchStart={handleTouchStart}
                onTouchEnd={handleTouchEnd}
                onKeyDown={handleStageKeyDown}
              >
                <div
                  className={styles.castGrid}
                  data-count={visibleAgents.length}
                >
                  {visibleAgents.map((agent) => {
                    const imageUrl = resolveAgentStageImage(agent);
                    const detailHref =
                      agent.profileHref ??
                      withManagementReturn(
                        `/dashboard/agents/${agent.id}/edit`,
                        "/agents/create",
                      );
                    return (
                      <article
                        key={agent.id}
                        className={styles.castFigure}
                        data-testid={`roster-limit-agent-${agent.id}`}
                      >
                        <div className={styles.artStage}>
                          <button
                            type="button"
                            className={styles.archiveButton}
                            disabled={archiving || archiveBlockedByQuota}
                            aria-label={`Archive ${agent.name}`}
                            title={
                              quotaRecoveryMessage
                                ? "Refresh roster quota before archiving another agent"
                                : quotaChecking || retryingQuotaRefresh
                                  ? "Checking latest roster quota…"
                                  : archivesNeededToCreate === 1
                                    ? `Archive ${agent.name} to free a slot`
                                    : `Archive ${agent.name}`
                            }
                            onClick={() => {
                              setArchiveError(null);
                              setArchiveTarget(agent);
                            }}
                          >
                            <svg
                              viewBox="0 0 20 20"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="1.9"
                              strokeLinecap="round"
                              className={styles.archiveIcon}
                              aria-hidden="true"
                            >
                              <path d="M5 5l10 10M15 5L5 15" />
                            </svg>
                          </button>

                          <Link
                            href={detailHref}
                            className={styles.artLink}
                            aria-label={`Inspect ${agent.name}`}
                          >
                            {imageUrl ? (
                              <OwnedCharacterImage
                                src={imageUrl}
                                alt={agent.name}
                                className={styles.artImage}
                              />
                            ) : (
                              <Image
                                src="/logo.png"
                                alt={agent.name}
                                width={320}
                                height={320}
                                unoptimized
                                className={styles.artImage}
                              />
                            )}
                          </Link>
                        </div>

                        <div className={styles.caption}>
                          <Link
                            href={detailHref}
                            className={styles.agentNameLink}
                          >
                            {agent.name}
                          </Link>
                          <p className={styles.agentMeta}>
                            {resolveAgentCaptionMeta(agent)}
                          </p>
                        </div>
                      </article>
                    );
                  })}
                </div>
              </div>

              {totalPages > 1 && (
                <div className={styles.mobilePagerFooter}>
                  {renderPaginationControls("Mobile cast pagination")}
                  <p className={styles.swipeHint}>
                    Swipe left or right to browse
                  </p>
                </div>
              )}
            </>
          )}
        </div>
      </div>

      <AgentWorkspacePanel
        open={Boolean(archiveTarget)}
        title={archiveTarget ? `Archive ${archiveTarget.name}?` : "Archive agent"}
        className={styles.confirmDialog}
        dismissible={!archiving && !retryingQuotaRefresh}
        onClose={() => {
          if (!archiving && !retryingQuotaRefresh) setArchiveTarget(null);
        }}
        showCloseButton={false}
      >
        <p className={styles.confirmBody}>
          {moreNeededAfterOneArchive > 0
            ? `Game history is retained. Because you have ${activeCount} active agents on a ${limit}-slot plan, you’ll still need to archive ${moreNeededAfterOneArchive} more ${
                moreNeededAfterOneArchive === 1 ? "agent" : "agents"
              }${upgradeUnlocksAfterArchive ? " (or upgrade)" : ""} before creating a new one.`
            : "Game history is retained. Archiving frees a roster slot immediately."}
        </p>
        {quotaRecoveryMessage && (
          <p role="alert" className={styles.confirmError}>
            {quotaRecoveryMessage}
          </p>
        )}
        {archiveError && !quotaRecoveryMessage && (
          <p role="alert" className={styles.confirmError}>
            {archiveError}
          </p>
        )}
        <div className={styles.confirmActions}>
          <button
            type="button"
            className={styles.confirmCancel}
            disabled={archiving || retryingQuotaRefresh}
            onClick={() => setArchiveTarget(null)}
          >
            Cancel
          </button>
          {quotaRecoveryMessage || retryingQuotaRefresh ? (
            <button
              type="button"
              className={styles.confirmArchive}
              disabled={retryingQuotaRefresh}
              onClick={() => {
                void handleRetryQuotaRefresh().then((ok) => {
                  if (ok) setArchiveTarget(null);
                });
              }}
            >
              {retryingQuotaRefresh ? "Checking quota…" : "Retry quota check"}
            </button>
          ) : (
            <button
              type="button"
              className={styles.confirmArchive}
              disabled={archiving || archiveBlockedByQuota}
              onClick={() => void handleConfirmArchive()}
            >
              {archiving
                ? "Archiving…"
                : quotaChecking
                  ? "Checking quota…"
                  : "Archive agent"}
            </button>
          )}
        </div>
      </AgentWorkspacePanel>
    </section>
  );
}
