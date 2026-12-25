"use client";
import Link from "next/link";
import type { HouseParticipation, ParticipationFilter } from "@influence/engine/house-participation";
import { participationFilters } from "@/components/participation-history";
import { isMediaUpgradeable } from "@/lib/production-upgrade-api";
import styles from "./dashboard.module.css";

export function DashboardHistory({
  entries,
  loading,
  error,
  kind,
  page,
  hasNext,
  canUpgrade = false,
  onUpgradeGame,
  onKindChange,
  onPrevious,
  onNext,
  onRetry,
}: {
  entries: HouseParticipation[];
  loading: boolean;
  error: string | null;
  kind: ParticipationFilter;
  page: number;
  hasNext: boolean;
  canUpgrade?: boolean;
  onUpgradeGame?: (entry: HouseParticipation) => void;
  onKindChange: (kind: ParticipationFilter) => void;
  onPrevious: () => void;
  onNext: () => void;
  onRetry: () => void;
}) {
  return <section aria-labelledby="dashboard-history-title">
    <div className={styles.sectionHead}><div><h2 id="dashboard-history-title">Your game history</h2><p>Completed games</p></div></div>
    <div className={styles.historyFilters} aria-label="History game type">{participationFilters.map(filter => <button type="button" key={filter.kind} aria-pressed={kind === filter.kind} onClick={() => onKindChange(filter.kind)}>{filter.label}</button>)}</div>
    {loading ? (
      <div role="status" aria-label="Loading history">
        <span className="sr-only">Loading history…</span>
        <ol className={styles.historyList} aria-hidden="true">
          {[0, 1, 2].map((index) => (
            <li key={index} className={styles.historyItem}>
              <span className={styles.skeletonKind} />
              <span className={styles.skeletonHistoryTitle} />
              <span className={styles.skeletonMeta} />
            </li>
          ))}
        </ol>
      </div>
    ) : error ? <p className={styles.message} role="alert">{error} <button type="button" className={styles.link} onClick={onRetry}>Try again</button></p> : entries.length ? <ol className={styles.historyList}>{entries.map(entry => <li className={styles.historyItem} key={`${entry.gameId}:${entry.playerId}`}>
      <p className={styles.historyKind}>{entry.gameKind === "werewolf" ? "Werewolf" : "Influence"} · {new Date(entry.completedAt).toLocaleDateString("en-US", { timeZone: "UTC" })}</p>
      <Link className={styles.historyTitle} href={`/games/${entry.gameSlug}`}>{entry.gameTitle}</Link>
      <p className={styles.historyDetail}>
        {entry.agentName} <span aria-hidden="true">·</span>{" "}
        <Link className={styles.link} href={`/games/${entry.gameSlug}/results`}>View results · Spoilers</Link>
        {canUpgrade && onUpgradeGame && isMediaUpgradeable(entry.mediaProduction) && (
          <>
            {" "}
            <span aria-hidden="true">·</span>{" "}
            <button
              type="button"
              className={styles.link}
              data-testid="dashboard-history-upgrade"
              onClick={() => onUpgradeGame(entry)}
            >
              {entry.mediaProduction?.active ? "✨ Producing…" : "✨ Upgrade"}
            </button>
          </>
        )}
      </p>
    </li>)}</ol> : <p className={styles.message}>No completed games in this history yet.</p>}
    {!loading && !error && (page > 0 || hasNext) && <nav className={styles.historyPagination} aria-label="Game history pages">
      <button type="button" onClick={onPrevious} disabled={page === 0}>Previous</button>
      <span aria-live="polite">Page {page + 1}</span>
      <button type="button" onClick={onNext} disabled={!hasNext}>Next</button>
    </nav>}
  </section>;
}
