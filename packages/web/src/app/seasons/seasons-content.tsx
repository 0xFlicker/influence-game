"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import dynamic from "next/dynamic";
import { SeasonOpeningLineup } from "./season-opening-lineup";
import { SeasonWatch } from "./season-watch";
import type { SeasonGame } from "./season-games";
import { AgentVisualUpdateControl } from "./agent-visual-update";
import { SeasonAgentPreview } from "./season-agent-preview";
import { SeasonEnrollmentPanel } from "./season-enrollment";
import { useAuth } from "@/hooks/use-auth";
import {
  apiFetch,
  getFreeQueueStatus,
  getPublicSeasonBundle,
  getSeasonDashboard,
  isDatabaseWakingError,
  joinFreeQueue,
  leaveFreeQueue,
  listAgents,
  listSeasons,
  publicQueueToFreeQueueStatus,
  type FreeQueueStatus,
  type PublicSeasonBundle,
  type SavedAgent,
  type SeasonDashboard,
  type SeasonIdentity,
} from "@/lib/api";
import type { ChampionshipView } from "@/lib/championship";
import { SeasonStandings } from "@/app/games/free/free-game-content";
import { defaultSeason, recommendedSeasonAgent } from "./season-selection";
import { SeasonLoadError, SeasonLoadingState } from "./season-loading-state";
import { HouseWakeNotice } from "@/components/cold-start/house-cold-start";
import styles from "./seasons.module.css";
import { agentNeedsPortraitCrop, agentPreparationHref, hasEntryReadyAgentArt, hasFullBodyAgentArt } from "@/lib/agent-entry";
import { AgentOperationActivity } from "@/app/dashboard/agents/agent-operation-activity";
import { AgentPicker } from "@/components/casting/agent-picker";

const ChampionshipEventView = dynamic(() => import("@/app/events/championship-view").then(module => module.ChampionshipEventView));

export interface SeasonsContentProps {
  /**
   * Optional SSR snapshot bundle from `/api/seasons/bundle`.
   * - Object: instant SSR render with zero client fetches for anonymous visitors.
   * - `null`: snapshot mode enabled after an SSR cache-miss timeout; client loads via `/api/seasons/bundle`.
   * - `undefined`: direct client mount (legacy/test fallback).
   */
  initialBundle?: PublicSeasonBundle | null;
}

function mergePublicQueueWithUserState(
  publicQueue: PublicSeasonBundle["publicQueue"],
  previous: FreeQueueStatus | null,
  preserveUserFields: boolean,
): FreeQueueStatus {
  const base = publicQueueToFreeQueueStatus(publicQueue);
  if (!preserveUserFields || !previous) return base;
  return {
    ...base,
    userEntry: previous.userEntry,
    eligibility: previous.eligibility,
    ineligibilityReason: previous.ineligibilityReason,
    promptEligible: previous.promptEligible,
    relevantGame: previous.relevantGame,
  };
}

export function SeasonsContent({ initialBundle }: SeasonsContentProps = {}) {
  const useSnapshots = initialBundle !== undefined;
  const hasInitialBundle = Boolean(initialBundle);
  const { authenticated, openSignIn } = useAuth();
  const [seasons, setSeasons] = useState<SeasonIdentity[]>(() => initialBundle?.seasons ?? []);
  const [slug, setSlug] = useState<string | null>(() => initialBundle?.selectedSlug ?? null);
  const [dashboard, setDashboard] = useState<SeasonDashboard | null>(() => initialBundle?.dashboard ?? null);
  const [games, setGames] = useState<SeasonGame[]>(() => initialBundle?.games ?? []);
  const [gamesError, setGamesError] = useState<string | null>(null);
  const [events, setEvents] = useState<ChampionshipView[]>(() => initialBundle?.championships ?? []);
  const [eventChoice, setEventChoice] = useState("");
  const [queue, setQueue] = useState<FreeQueueStatus | null>(() =>
    initialBundle ? publicQueueToFreeQueueStatus(initialBundle.publicQueue) : null,
  );
  const [agents, setAgents] = useState<SavedAgent[]>([]);
  const [choice, setChoice] = useState("");
  const [agentPickerOpen, setAgentPickerOpen] = useState(false);
  const [pickerAgentId, setPickerAgentId] = useState<string | null>(null);
  const [userHydrating, setUserHydrating] = useState(false);
  const [userHydrated, setUserHydrated] = useState(false);
  const [entryActivity, setEntryActivity] = useState<{ stage: string; startedAt: string } | null>(null);
  const busy = Boolean(entryActivity);
  const [error, setError] = useState<string | null>(null);
  const [errorIsWaking, setErrorIsWaking] = useState(false);
  const [loading, setLoading] = useState(() => !hasInitialBundle);
  const generation = useRef(0);
  const seasonsGeneration = useRef(0);
  const userGeneration = useRef(0);
  const submittingEntry = useRef(false);
  const selectedSlug = useRef<string | null>(initialBundle?.selectedSlug ?? null);
  const loadedSlug = useRef<string | null>(initialBundle?.selectedSlug ?? null);
  const seasonsAbort = useRef<AbortController | null>(null);
  const detailAbort = useRef<AbortController | null>(null);
  const userAbort = useRef<AbortController | null>(null);
  const authenticatedRef = useRef(authenticated);
  authenticatedRef.current = authenticated;

  const hydrateUserState = useCallback(async () => {
    const request = ++userGeneration.current;
    userAbort.current?.abort();
    const controller = new AbortController();
    userAbort.current = controller;
    setUserHydrating(true);
    try {
      const [status, owned] = await Promise.all([
        getFreeQueueStatus(controller.signal),
        listAgents(controller.signal),
      ]);
      if (request !== userGeneration.current) return;
      setQueue(status);
      setAgents(owned);
      setUserHydrated(true);
      setError(null);
      setErrorIsWaking(false);
    } catch (err) {
      if (request !== userGeneration.current || controller.signal.aborted) return;
      setErrorIsWaking(isDatabaseWakingError(err));
      setError(err instanceof Error ? err.message : "Could not load your season roster.");
    } finally {
      if (request === userGeneration.current) setUserHydrating(false);
    }
  }, []);

  const loadSnapshotBundle = useCallback(async (
    requestedSlug: string | null,
    { showLoading = false, preserveUser = false }: { showLoading?: boolean; preserveUser?: boolean } = {},
  ) => {
    const request = ++generation.current;
    detailAbort.current?.abort();
    const controller = new AbortController();
    detailAbort.current = controller;
    if (showLoading) {
      setLoading(true);
      setError(null);
      setErrorIsWaking(false);
    }
    try {
      const bundle = await getPublicSeasonBundle(requestedSlug, controller.signal);
      if (request !== generation.current) return;
      selectedSlug.current = bundle.selectedSlug;
      loadedSlug.current = bundle.selectedSlug;
      setSeasons(bundle.seasons);
      setSlug(bundle.selectedSlug);
      setDashboard(bundle.dashboard);
      setGames(bundle.games);
      setGamesError(null);
      setEvents(bundle.championships);
      setQueue((prev) => mergePublicQueueWithUserState(bundle.publicQueue, prev, preserveUser));
      setError(null);
      setErrorIsWaking(false);
    } catch (err) {
      if (request !== generation.current || controller.signal.aborted) return;
      setErrorIsWaking(isDatabaseWakingError(err));
      setError(err instanceof Error ? err.message : "Could not load seasons.");
    } finally {
      if (request === generation.current) setLoading(false);
    }
  }, []);

  const loadSeasons = useCallback(async ({ showLoading = false }: { showLoading?: boolean } = {}) => {
    const request = ++seasonsGeneration.current;
    seasonsAbort.current?.abort();
    const controller = new AbortController();
    seasonsAbort.current = controller;
    if (showLoading) {
      setLoading(true);
      setError(null);
      setErrorIsWaking(false);
    }
    try {
      const items = await listSeasons(controller.signal);
      if (request !== seasonsGeneration.current) return;
      setSeasons(items);
      const requested = new URLSearchParams(window.location.search).get("season");
      const selected = defaultSeason(items, requested);
      setError(null);
      setErrorIsWaking(false);
      setSlug(selected?.slug ?? null);
      if (!selected) setLoading(false);
    } catch (err) {
      if (request !== seasonsGeneration.current || controller.signal.aborted) return;
      setErrorIsWaking(isDatabaseWakingError(err));
      setError(err instanceof Error ? err.message : "Could not load seasons.");
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (useSnapshots) {
      if (!hasInitialBundle) {
        const requested = new URLSearchParams(window.location.search).get("season");
        void loadSnapshotBundle(requested, { showLoading: true, preserveUser: authenticatedRef.current });
      }
      const onPopState = () => {
        const requested = new URLSearchParams(window.location.search).get("season");
        setEventChoice("");
        void loadSnapshotBundle(requested, { showLoading: true, preserveUser: authenticatedRef.current });
      };
      window.addEventListener("popstate", onPopState);
      return () => {
        // Invalidate late snapshot requests on unmount; this counter is not a DOM ref.
        // eslint-disable-next-line react-hooks/exhaustive-deps
        ++generation.current;
        detailAbort.current?.abort();
        window.removeEventListener("popstate", onPopState);
      };
    }

    void loadSeasons();
    const onPopState = () => void loadSeasons();
    window.addEventListener("popstate", onPopState);
    return () => {
      // Invalidate late season-index requests on unmount; this counter is not a DOM ref.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      ++seasonsGeneration.current;
      seasonsAbort.current?.abort();
      window.removeEventListener("popstate", onPopState);
    };
  }, [useSnapshots, hasInitialBundle, loadSnapshotBundle, loadSeasons]);

  // Snapshot mode: hydrate ONLY user-scoped enrollment & agents when authenticated,
  // keeping the SSR/S3 public season page visible immediately with zero DB calls for guests.
  useEffect(() => {
    if (!useSnapshots) return;
    if (!authenticated) {
      ++userGeneration.current;
      userAbort.current?.abort();
      setAgents([]);
      setChoice("");
      setUserHydrating(false);
      setUserHydrated(false);
      setQueue((prev) => prev ? {
        ...prev,
        userEntry: null,
        eligibility: null,
        ineligibilityReason: null,
        promptEligible: false,
        relevantGame: null,
      } : prev);
      return;
    }
    void hydrateUserState();
    return () => {
      // Invalidate late user hydration requests on sign-out/unmount.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      ++userGeneration.current;
      userAbort.current?.abort();
    };
  }, [useSnapshots, authenticated, hydrateUserState]);

  const refresh = useCallback(async (selected: string, { background = false }: { background?: boolean } = {}) => {
    if (selectedSlug.current !== selected) return;
    const request = ++generation.current;
    detailAbort.current?.abort();
    const controller = new AbortController();
    detailAbort.current = controller;
    try {
      const [ledger, status, owned, feed] = await Promise.all([
        getSeasonDashboard(selected, controller.signal),
        getFreeQueueStatus(controller.signal),
        authenticated ? listAgents() : Promise.resolve([]),
        apiFetch<{games:SeasonGame[]}>(`/api/seasons/${encodeURIComponent(selected)}/games`, { signal: controller.signal })
          .then(value => ({games:value.games,error:null as string|null}))
          .catch(() => ({games:[] as SeasonGame[],error:"Season games are temporarily unavailable."})),
      ]);
      // Only published event links come from the public season ledger. Never load producer data here.
      const championships = await Promise.all((ledger.championships ?? []).map(event =>
        apiFetch<ChampionshipView>(`/api/championships/${encodeURIComponent(event.slug)}`, { signal: controller.signal })));
      if (request !== generation.current) return;
      loadedSlug.current = selected;
      setGames(feed.games); setGamesError(feed.error); setDashboard(ledger); setQueue(status); setAgents(owned); setEvents(championships); setError(null); setErrorIsWaking(false);
    } catch (err) {
      if (request !== generation.current || controller.signal.aborted) return;
      if (background && loadedSlug.current === selected) return;
      setErrorIsWaking(isDatabaseWakingError(err));
      setError(err instanceof Error ? err.message : "Could not load this season.");
    }
    finally { if (request === generation.current) setLoading(false); }
  }, [authenticated]);

  useEffect(() => {
    if (useSnapshots) return;
    if (!slug) return;
    const changingSeason = selectedSlug.current !== slug;
    selectedSlug.current = slug;
    if (changingSeason) {
      loadedSlug.current = null;
      setLoading(true); setError(null); setErrorIsWaking(false);
      setGames([]); setGamesError(null); setDashboard(null); setEvents([]); setAgents([]); setQueue(null); setChoice(""); setEventChoice("");
      void refresh(slug, { background: false });
    } else {
      if (!authenticated) {
        setAgents([]);
        setChoice("");
        setEventChoice("");
        setQueue(prev => prev ? {
          ...prev,
          userEntry: null,
          eligibility: null,
          ineligibilityReason: null,
          promptEligible: false,
          relevantGame: null,
        } : prev);
      }
      // Auth state hydration on the same season refreshes in place without resetting the visible page.
      void refresh(slug, { background: loadedSlug.current === slug });
    }
    return () => {
      // Invalidate late requests on selection/unmount; this counter is not a DOM ref.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      ++generation.current;
      detailAbort.current?.abort();
    };
  }, [useSnapshots, slug, refresh, authenticated]);

  function selectSeason(value: string) {
    const url = new URL(window.location.href); url.searchParams.set("season", value);
    window.history.pushState(null, "", url);
    if (useSnapshots) {
      setSlug(value);
      setEventChoice("");
      void loadSnapshotBundle(value, { showLoading: true, preserveUser: authenticated });
      return;
    }
    setSlug(value);
  }

  function handleRetry() {
    if (useSnapshots) {
      if (!dashboard) {
        const requested = slug ?? new URLSearchParams(window.location.search).get("season");
        void loadSnapshotBundle(requested, { showLoading: true, preserveUser: authenticated });
      } else if (authenticated) {
        void hydrateUserState();
      } else {
        void loadSnapshotBundle(slug, { showLoading: true, preserveUser: false });
      }
      return;
    }
    if (slug) {
      setLoading(true);
      setError(null);
      setErrorIsWaking(false);
      void refresh(slug, { background: false });
    } else {
      void loadSeasons({ showLoading: true });
    }
  }

  const season = dashboard?.season;
  const selectedSeasonIdentity = seasons.find(item => item.slug === slug);
  const featuredEvent = events.find(event => event.slug === eventChoice) ?? events.find(event => event.status === "running") ?? events[0];
  const accepting = Boolean(season && season.id === queue?.acceptingSeasonId && season.status === "active");
  const openingQueue = dashboard?.enrollment?.openingQueue;
  const scheduledOpening = season?.status === "active" && Boolean(season.admissionStartsAt && Date.parse(season.admissionStartsAt) > Date.now());
  const entry = accepting ? queue?.userEntry : null;
  const suggested = dashboard ? recommendedSeasonAgent(agents, dashboard.agentStandings) : undefined;
  const agent = agents.find(item => item.id === choice) ?? agents.find(item => item.id === entry?.agentProfileId) ?? suggested;
  const awaitingRoster = useSnapshots && authenticated && userHydrating && !userHydrated;
  async function enroll(leave = false) {
    if (!season || submittingEntry.current) return;
    submittingEntry.current = true;
    setEntryActivity({ stage: leave ? "leave_queue" : entry ? "switch_agent" : "join_queue", startedAt: new Date().toISOString() });
    setError(null);
    setErrorIsWaking(false);
    try {
      if (leave) await leaveFreeQueue(season.id);
      else if (agent) await joinFreeQueue(agent.id, season.id);
      if (useSnapshots) {
        await Promise.all([
          loadSnapshotBundle(season.slug, { showLoading: false, preserveUser: true }),
          hydrateUserState(),
        ]);
      } else {
        await refresh(season.slug);
      }
    } catch (err) {
      setErrorIsWaking(isDatabaseWakingError(err));
      setError(err instanceof Error ? err.message : "Entry could not be updated.");
    }
    finally { submittingEntry.current = false; setEntryActivity(null); }
  }

  return <div className={styles.hub}>
    <header className={styles.navigation}>
      <Link href="/seasons" className={styles.wordmark}>Seasons <span>/ The House</span></Link>
      {seasons.length > 0 ? (
        <label>Choose a season<select aria-label="Choose a season" value={slug ?? ""} onChange={event => selectSeason(event.target.value)} disabled={busy}>{seasons.map(item => <option key={item.id} value={item.slug}>{item.name} · {item.status === "active" ? "Active" : item.status === "closing" ? "Closing" : "Final"}</option>)}</select></label>
      ) : loading ? (
        <div className={styles.navigationSelectPlaceholder} aria-hidden="true">
          <span className={`${styles.skeletonLine} ${styles.skeletonSelectLabel}`} />
          <span className={`${styles.skeletonLine} ${styles.skeletonSelectBox}`} />
        </div>
      ) : null}
    </header>
    {error && season && <p role="alert" className={styles.error}>{error} <button onClick={handleRetry}>Try again</button></p>}
    {loading ? <SeasonLoadingState phase={slug ? "details" : "seasons"} seasonName={selectedSeasonIdentity?.name ?? null} intakeExpected={selectedSeasonIdentity ? selectedSeasonIdentity.status === "active" : true} />
      : !season && error ? <SeasonLoadError message={error} waking={errorIsWaking} onRetry={handleRetry} />
      : !season ? <section className={styles.hero}><h1>The next season awaits.</h1><p>No season has been announced yet.</p></section> : <>
      {events.length > 1 && <label className={styles.eventSelect}>Championship<select value={featuredEvent?.slug ?? ""} onChange={event => setEventChoice(event.target.value)}>{events.map(event => <option key={event.id} value={event.slug}>{event.name}</option>)}</select></label>}
      {featuredEvent && <ChampionshipEventView key={featuredEvent.id} event={featuredEvent} />}
      {(!events.length || accepting) && <section className={styles.seasonMasthead} aria-labelledby="season-title" data-testid="season-entry-hero" data-intake={accepting}>
        <div className={styles.mastheadColumn}>
          <div className={styles.seasonIdentity} data-testid="season-identity">
            <h1 id="season-title">{season.name}</h1>
            {!accepting && <p>{scheduledOpening ? `Entry opens ${new Date(season.admissionStartsAt!).toLocaleString()}.` : season.status === "final" ? "Final standings" : "Entries closed"}</p>}
            {accepting && <div className={styles.directEntry}>
              <p className={styles.entryState} role="status">{awaitingRoster ? "Syncing your roster…" : entry ? "" : "Not yet joined"}</p>
              <h2 className={styles.entryAgentName}>
                {awaitingRoster ? (
                  <>
                    <span className="sr-only">Loading your agent</span>
                    <span className={`${styles.skeletonLine} ${styles.skeletonAgentName}`} aria-hidden="true" />
                  </>
                ) : (agent?.name ?? "Your agent")}
              </h2>
              <div className={styles.entrySelection}>
                {awaitingRoster ? (
                  <HouseWakeNotice active variant="slot" subject="your roster" initialLabel="Syncing your roster…" />
                ) : authenticated && agents.length > 1 ? (
                  <div className={styles.agentPickerField}>
                    <span className={styles.agentPickerLabel}>{entry ? "Change agent" : "Your agent"}</span>
                    <button
                      type="button"
                      className={styles.agentPickerTrigger}
                      aria-label="Your season agent"
                      aria-haspopup="dialog"
                      aria-expanded={agentPickerOpen}
                      disabled={busy}
                      onClick={() => {
                        setPickerAgentId(agent?.id ?? agents[0]?.id ?? null);
                        setAgentPickerOpen(true);
                      }}
                    >
                      <span>{agent?.name ?? "Choose agent"}</span>
                      <svg width="14" height="14" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                        <path d="m5 8 5 5 5-5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                      </svg>
                    </button>
                  </div>
                ) : null}
              </div>
              <div className={styles.entryPrimary}>
                {!authenticated ? <button className={styles.joinAction} onClick={openSignIn}>Sign in to join</button>
                  : awaitingRoster ? <span className={styles.entryConfirmed} role="status">Checking your roster…</span>
                  : useSnapshots && !userHydrated ? <button className={styles.joinAction} onClick={handleRetry}>Load your roster</button>
                  : !agent ? <Link className={styles.joinAction} href={`/agents/create?flow=daily_free&seasonId=${encodeURIComponent(season.id)}&season=${encodeURIComponent(season.slug)}`}>Create agent</Link>
                  : !entry || entry.agentProfileId !== agent.id ? !hasEntryReadyAgentArt(agent)
                    ? <Link className={styles.joinAction} href={agentPreparationHref(agent.id, { flow: "daily_free", seasonId: season.id, season: season.slug })}>{hasFullBodyAgentArt(agent) ? "Confirm headshot & join" : "Complete Agent & join"}</Link>
                    : <button disabled={busy} className={styles.joinAction} onClick={() => void enroll()}>{busy ? "Joining…" : entry ? "Switch agent" : `Join ${season.name}`}</button>
                  : agentNeedsPortraitCrop(agent)
                    ? <Link className={styles.joinAction} href={agentPreparationHref(agent.id, { flow: "daily_free", seasonId: season.id, season: season.slug })}>Confirm headshot</Link>
                    : <span className={styles.entryConfirmed}>✓ Entered</span>}
              </div>
              <div className={styles.entryUtilities}>
                {authenticated && agent && <AgentVisualUpdateControl key={agent.id} agent={agent} onComplete={() => {
                  if (!slug) return;
                  if (useSnapshots) {
                    void Promise.all([
                      loadSnapshotBundle(slug, { showLoading: false, preserveUser: true }),
                      hydrateUserState(),
                    ]);
                  } else {
                    void refresh(slug);
                  }
                }}/>}
                {entry && <button disabled={busy} onClick={() => void enroll(true)}>Leave queue</button>}
              </div>
              <p className={styles.entryNotice} aria-live="polite">{entryActivity
                ? <AgentOperationActivity stage={entryActivity.stage} startedAt={entryActivity.startedAt} />
                : agent && agentNeedsPortraitCrop(agent)
                  ? "Headshot crop needed before games render this agent cleanly."
                  : entry && agent?.id !== entry.agentProfileId ? `Currently entered: ${entry.agentName}`
                    : entry && queue?.eligibility === "temporarily-ineligible"
                      ? queue.ineligibilityReason === "active-game" ? "Playing a game" : "Temporarily unavailable"
                      : ""}</p>
            </div>}
          </div>
          {accepting && dashboard.enrollment && <SeasonEnrollmentPanel enrollment={dashboard.enrollment} className={styles.mastheadEnrollment} />}
        </div>
        {accepting && <div className={styles.mastheadArt}><SeasonAgentPreview key={`${agent?.id}:${agent?.transparentAvatarUrl ?? agent?.avatarUrl}:${agent?.transparentBodyUrl}`} agent={agent} loading={awaitingRoster} /></div>}
      </section>}
      {!events.length && (openingQueue && dashboard.enrollment
        ? <SeasonOpeningLineup key={season.id} queue={openingQueue} enrollment={dashboard.enrollment} />
        : <SeasonWatch key={season.id} games={games} seasonName={season.name} seasonSlug={season.slug} loading={loading} error={gamesError}/>)}
      {agentPickerOpen && season && (() => {
        const picked = agents.find(item => item.id === pickerAgentId) ?? agent ?? agents[0];
        const createSeasonHref = `/agents/create?flow=daily_free&seasonId=${encodeURIComponent(season.id)}&season=${encodeURIComponent(season.slug)}`;
        return (
          <AgentPicker
            agents={agents}
            title={<>Who will you <em>send in?</em></>}
            description={`Choose an agent for ${season.name}.`}
            selectedIds={picked ? [picked.id] : []}
            onChoose={id => setPickerAgentId(id)}
            onClose={() => setAgentPickerOpen(false)}
            onSubmit={event => {
              event.preventDefault();
              if (picked) setChoice(picked.id);
              setAgentPickerOpen(false);
            }}
            record={item => {
              if (!hasFullBodyAgentArt(item)) return "Full-body image needed";
              if (agentNeedsPortraitCrop(item)) return "Headshot crop needed";
              if (entry?.agentProfileId === item.id) return "Currently entered";
              if (!item.gamesPlayed) return "First appearance";
              return `${item.gamesWon} ${item.gamesWon === 1 ? "win" : "wins"} / ${item.gamesPlayed} ${item.gamesPlayed === 1 ? "game" : "games"}`;
            }}
            toolbar={
              <Link href={createSeasonHref} className="agent-selector-create">
                <span aria-hidden="true">＋</span> Create new agent <span aria-hidden="true">↗</span>
              </Link>
            }
            empty={<p className="agent-selector-message" role="status">No saved agents yet.</p>}
          >
            <div className="agent-selector-submit-row">
              <p aria-live="polite">
                {picked && !hasFullBodyAgentArt(picked)
                  ? "Full-body artwork is required to join."
                  : picked && agentNeedsPortraitCrop(picked)
                    ? "Confirm this agent’s headshot crop before joining."
                    : `Choose an agent for ${season.name}.`}
              </p>
              <button type="submit" className="agent-selector-submit" disabled={!picked}>
                {picked ? `Select ${picked.name}` : "Select agent"}
                <span aria-hidden="true">↗</span>
              </button>
            </div>
          </AgentPicker>
        );
      })()}
      <section className={styles.ledger} aria-label="Season standings">
        {events.length > 0 && <div className={styles.ledgerHeading}><h2>The season that brought us here</h2><p>Season points are separate from championship results.</p></div>}
        <SeasonStandings dashboard={{...dashboard, championships: []}} loading={false} seasons={[]} onSelectSeason={selectSeason} />
        <Link className={styles.history} href={`/games/season/${encodeURIComponent(season.slug)}`}>Explore this season’s games →</Link>
      </section>
    </>}
  </div>;
}
