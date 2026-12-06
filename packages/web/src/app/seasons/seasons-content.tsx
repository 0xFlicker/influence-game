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
import { apiFetch, getFreeQueueStatus, getSeasonDashboard, isDatabaseWakingError, joinFreeQueue, leaveFreeQueue, listAgents, listSeasons, type FreeQueueStatus, type SavedAgent, type SeasonDashboard, type SeasonIdentity } from "@/lib/api";
import type { ChampionshipView } from "@/lib/championship";
import { SeasonStandings } from "@/app/games/free/free-game-content";
import { defaultSeason, recommendedSeasonAgent } from "./season-selection";
import { SeasonLoadError, SeasonLoadingState } from "./season-loading-state";
import styles from "./seasons.module.css";
import { agentPreparationHref, hasFullBodyAgentArt } from "@/lib/agent-entry";
import { AgentOperationActivity } from "@/app/dashboard/agents/agent-operation-activity";

const ChampionshipEventView = dynamic(() => import("@/app/events/championship-view").then(module => module.ChampionshipEventView));

export function SeasonsContent() {
  const { authenticated, openSignIn } = useAuth();
  const [seasons, setSeasons] = useState<SeasonIdentity[]>([]);
  const [slug, setSlug] = useState<string | null>(null);
  const [dashboard, setDashboard] = useState<SeasonDashboard | null>(null);
  const [games, setGames] = useState<SeasonGame[]>([]);
  const [gamesError, setGamesError] = useState<string | null>(null);
  const [events, setEvents] = useState<ChampionshipView[]>([]);
  const [eventChoice, setEventChoice] = useState("");
  const [queue, setQueue] = useState<FreeQueueStatus | null>(null);
  const [agents, setAgents] = useState<SavedAgent[]>([]);
  const [choice, setChoice] = useState("");
  const [entryActivity, setEntryActivity] = useState<{ stage: string; startedAt: string } | null>(null);
  const busy = Boolean(entryActivity);
  const [error, setError] = useState<string | null>(null);
  const [errorIsWaking, setErrorIsWaking] = useState(false);
  const [loading, setLoading] = useState(true);
  const generation = useRef(0);
  const seasonsGeneration = useRef(0);
  const submittingEntry = useRef(false);
  const selectedSlug = useRef<string | null>(null);
  const loadedSlug = useRef<string | null>(null);
  const seasonsAbort = useRef<AbortController | null>(null);
  const detailAbort = useRef<AbortController | null>(null);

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
  }, [loadSeasons]);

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
    const timer = window.setInterval(() => { if (!document.hidden && !submittingEntry.current) void refresh(slug, { background: true }); }, 15000);
    return () => {
      // Invalidate late requests on selection/unmount; this counter is not a DOM ref.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      ++generation.current;
      detailAbort.current?.abort();
      window.clearInterval(timer);
    };
  }, [slug, refresh, authenticated]);

  function selectSeason(value: string) {
    const url = new URL(window.location.href); url.searchParams.set("season", value);
    window.history.pushState(null, "", url); setSlug(value);
  }

  function handleRetry() {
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
  async function enroll(leave = false) {
    if (!season || submittingEntry.current) return;
    submittingEntry.current = true;
    setEntryActivity({ stage: leave ? "leave_queue" : entry ? "switch_agent" : "join_queue", startedAt: new Date().toISOString() });
    setError(null);
    setErrorIsWaking(false);
    try {
      if (leave) await leaveFreeQueue(season.id);
      else if (agent) await joinFreeQueue(agent.id, season.id);
      await refresh(season.slug);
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
    {loading ? <SeasonLoadingState phase={slug ? "details" : "seasons"} seasonName={selectedSeasonIdentity?.name ?? null} />
      : !season && error ? <SeasonLoadError message={error} waking={errorIsWaking} onRetry={handleRetry} />
      : !season ? <section className={styles.hero}><h1>The next season awaits.</h1><p>No season has been announced yet.</p></section> : <>
      {events.length > 1 && <label className={styles.eventSelect}>Championship<select value={featuredEvent?.slug ?? ""} onChange={event => setEventChoice(event.target.value)}>{events.map(event => <option key={event.id} value={event.slug}>{event.name}</option>)}</select></label>}
      {featuredEvent && <ChampionshipEventView key={featuredEvent.id} event={featuredEvent} />}
      {(!events.length || accepting) && <section className={styles.seasonMasthead} aria-labelledby="season-title" data-testid="season-entry-hero" data-intake={accepting}>
        <div className={styles.seasonIdentity}>
          <h1 id="season-title">{season.name}</h1>
          {!accepting && <p>{scheduledOpening ? `Entry opens ${new Date(season.admissionStartsAt!).toLocaleString()}.` : season.status === "final" ? "Final standings" : "Entries closed"}</p>}
          {accepting && <div className={styles.directEntry}>
            <p className={styles.entryState} role="status">{entry ? "" : "Not yet joined"}</p>
            <h2 className={styles.entryAgentName}>{agent?.name ?? "Your agent"}</h2>
            <div className={styles.entrySelection}>
              {authenticated && agents.length > 1 && <label>{entry ? "Change agent" : "Your agent"}<select aria-label="Your season agent" value={agent?.id ?? ""} onChange={event => setChoice(event.target.value)} disabled={busy}>{agents.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>}
            </div>
            <div className={styles.entryPrimary}>
              {!authenticated ? <button className={styles.joinAction} onClick={openSignIn}>Sign in to join</button>
                : !agent ? <Link className={styles.joinAction} href={`/agents/create?flow=daily_free&seasonId=${encodeURIComponent(season.id)}&season=${encodeURIComponent(season.slug)}`}>Create agent</Link>
                : !entry || entry.agentProfileId !== agent.id ? !hasFullBodyAgentArt(agent)
                  ? <Link className={styles.joinAction} href={agentPreparationHref(agent.id, { flow: "daily_free", seasonId: season.id, season: season.slug })}>Complete Agent & join</Link>
                  : <button disabled={busy} className={styles.joinAction} onClick={() => void enroll()}>{busy ? "Joining…" : entry ? "Switch agent" : `Join ${season.name}`}</button>
                : <span className={styles.entryConfirmed}>✓ Entered</span>}
            </div>
            <div className={styles.entryUtilities}>
              {authenticated && agent && <AgentVisualUpdateControl key={agent.id} agent={agent} onComplete={() => { if (slug) void refresh(slug); }}/>}
              {entry && <button disabled={busy} onClick={() => void enroll(true)}>Leave queue</button>}
            </div>
            <p className={styles.entryNotice} aria-live="polite">{entryActivity
              ? <AgentOperationActivity stage={entryActivity.stage} startedAt={entryActivity.startedAt} />
              : entry && agent?.id !== entry.agentProfileId ? `Currently entered: ${entry.agentName}`
                : entry && queue?.eligibility === "temporarily-ineligible"
                  ? queue.ineligibilityReason === "active-game" ? "Playing a game" : "Temporarily unavailable"
                  : ""}</p>
          </div>}
        </div>
        {accepting && dashboard.enrollment && <SeasonEnrollmentPanel enrollment={dashboard.enrollment} className={styles.mastheadEnrollment} />}
        {accepting && <div className={styles.mastheadArt}><SeasonAgentPreview key={`${agent?.id}:${agent?.avatarUrl}:${agent?.transparentBodyUrl}`} agent={agent}/></div>}
      </section>}
      {!events.length && (openingQueue && dashboard.enrollment
        ? <SeasonOpeningLineup key={season.id} queue={openingQueue} enrollment={dashboard.enrollment} />
        : <SeasonWatch key={season.id} games={games} seasonName={season.name} seasonSlug={season.slug} loading={loading} error={gamesError}/>)}
      <section className={styles.ledger} aria-label="Season standings">
        {events.length > 0 && <div className={styles.ledgerHeading}><h2>The season that brought us here</h2><p>Season points are separate from championship results.</p></div>}
        <SeasonStandings dashboard={{...dashboard, championships: []}} loading={false} seasons={[]} onSelectSeason={selectSeason} />
        <Link className={styles.history} href={`/games/season/${encodeURIComponent(season.slug)}`}>Explore this season’s games →</Link>
      </section>
    </>}
  </div>;
}
