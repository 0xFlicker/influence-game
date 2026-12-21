"use client";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePermissions } from "@/hooks/use-permissions";
import { HouseCutsPanel, hasProducerRole } from "../production/house-cuts-panel";
import { RetryGameButton } from "../retry-game-button";
import { ResumeGameButton } from "../resume-game-button";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import type { WerewolfView } from "@influence/engine/werewolf/observation";
import { werewolfReportEntry } from "@influence/engine/werewolf/report";
import type { AdminGameCostSummary, AdminGameCostDetail } from "@/lib/api";
import { setWerewolfHidden, stopWerewolf } from "@/lib/werewolf-api";
import "../../games/episodes.css";
import { adminAccessResource, adminReadOptions, useAdminRead, useAdminSession } from "../admin-session";
import { AdminPostgameMediaPanel } from "../admin-postgame-media";
import { CostEvidence } from "../cost-evidence";
import styles from "./workspace.module.css";

type Section = "overview" | "costs" | "activity";
const sections: Section[] = ["overview", "costs", "activity"];
const root = "/api/admin/werewolf";
type StatusTone = "ready" | "active" | "failed" | "muted";
export type WerewolfHouseCutsRow = { ready: number; failed: number; pending: number; missing: number; total: number; audiences: { mystery: string; omniscient: string } };
export type WerewolfTrailerRow = { status: string; hasReady: boolean; renderVersion: number | null; currentReadyRenderVersion: number | null; failureCategory: string | null };
export type WerewolfProductionCostRow = { knownCostMicrousd: number; attemptCount: number; unpricedAttempts: number };
export type Row = {
  id: string;
  slug: string;
  status: string;
  createdAt: string;
  playerCount: number;
  joinedPlayers?: number;
  hidden: boolean;
  viewCount?: number;
  progress: { day: number; phase: string } | null;
  error: string | null;
  cost: AdminGameCostSummary | null;
  productionCost?: WerewolfProductionCostRow | null;
  houseCuts?: WerewolfHouseCutsRow | null;
  trailer?: WerewolfTrailerRow | null;
  visualRecoveryEligible?: boolean;
  production: { active: number; failed: number };
};
export type Detail = { id: string; slug: string; status: string; visualPaused?: boolean; providerSuspended?: boolean; hidden: boolean; createdAt: string; endedAt: string | null; snapshot: Pick<WerewolfView, "rulesVersion" | "day" | "phase" | "cursor" | "players" | "outcome">; capabilities: { stop: boolean; visibility: boolean; production: boolean } };
type Costs = { gameplay: AdminGameCostDetail; production: { knownCostMicrousd: number; unpricedAttempts: number; uncertainAttempts: number; attempts: Array<{ id: string; provider: string; model: string; status: string; costMicrousd: number | null }> } };
const money = (value: number) => `$${(value / 1_000_000).toFixed(4)}`;
const title = (value: string) => value.charAt(0).toUpperCase() + value.slice(1).replaceAll("_", " ");
const href = (id: string, section: Section) => `/admin/werewolf/${id}${section === "overview" ? "" : `/${section}`}`;

export function werewolfCostSummary(cost: AdminGameCostSummary | null, productionCost?: WerewolfProductionCostRow | null): {
  label: string;
  value: string;
  calls: string;
  detail: string | null;
  tone: StatusTone;
} {
  const actual = cost?.actualCostMicrousd ?? 0;
  const estimated = cost?.estimatedCostMicrousd ?? 0;
  const gameplayTotal = actual + estimated;
  const prodKnown = productionCost?.knownCostMicrousd ?? 0;
  const total = gameplayTotal + prodKnown;
  const callCount = cost?.callCount ?? 0;
  const unpricedCalls = cost?.unpricedCallCount ?? 0;
  const visualAttempts = productionCost?.attemptCount ?? 0;
  const unpricedVisuals = productionCost?.unpricedAttempts ?? 0;
  const unpricedTotal = unpricedCalls + unpricedVisuals;
  const hasEstimated = estimated > 0;
  const hasPricedGameplay = callCount > unpricedCalls;
  const hasPricedVisuals = visualAttempts > unpricedVisuals;
  const hasUnpriced = unpricedTotal > 0;
  const label = visualAttempts > 0 && callCount > 0
    ? (hasUnpriced ? "Known cost" : "Total cost")
    : visualAttempts > 0
      ? (hasUnpriced ? "Known visual cost" : "Visual cost")
      : (hasUnpriced && hasPricedGameplay ? "Known cost" : "Gameplay cost");
  const calls = visualAttempts > 0 ? `${callCount} calls · ${visualAttempts} visual` : `${callCount} recorded calls`;

  const detailParts: string[] = [];
  if (actual > 0 && estimated > 0) detailParts.push(`${money(actual)} actual + ~${money(estimated)} est`);
  else if (estimated > 0 && visualAttempts > 0) detailParts.push(`~${money(estimated)} gameplay`);
  else if (actual > 0 && visualAttempts > 0) detailParts.push(`${money(actual)} gameplay`);
  if (prodKnown > 0) detailParts.push(`${money(prodKnown)} visuals`);
  if (hasUnpriced) detailParts.push(`${unpricedTotal} unpriced`);
  const detail = detailParts.length > 0 ? detailParts.join(" · ") : null;

  if (total > 0) {
    return {
      label,
      value: `${hasEstimated ? "~" : ""}${money(total)}`,
      calls,
      detail,
      tone: hasEstimated || hasUnpriced ? "active" : "ready",
    };
  }
  if (hasPricedGameplay || hasPricedVisuals) {
    return {
      label,
      value: money(0),
      calls,
      detail,
      tone: hasUnpriced ? "active" : "ready",
    };
  }
  if (callCount === 0 && visualAttempts === 0) {
    return { label, value: "No calls", calls: "0 recorded calls", detail: null, tone: "muted" };
  }
  return { label, value: "Unpriced", calls, detail: `${unpricedTotal} unpriced`, tone: "failed" };
}

export function werewolfHouseCutsSummary(cuts: WerewolfHouseCutsRow | null | undefined): {
  label: string;
  detail: string;
  tone: StatusTone;
} | null {
  if (!cuts) return null;
  if (cuts.failed > 0) return { label: "Cuts failed", detail: `${cuts.ready}/${cuts.total} ready · ${cuts.failed} failed`, tone: "failed" };
  if (cuts.pending > 0) return { label: "Cuts running", detail: `${cuts.ready}/${cuts.total} ready · ${cuts.pending} active`, tone: "active" };
  if (cuts.missing > 0) return { label: "Cuts missing", detail: `${cuts.ready}/${cuts.total} ready`, tone: "muted" };
  return { label: "Cuts ready", detail: `${cuts.ready}/${cuts.total}`, tone: "ready" };
}

const ACTIVE_TRAILER_STATUSES = new Set(["queued", "claimed", "rendering", "composing", "uploading"]);

export function werewolfTrailerSummary(trailer: WerewolfTrailerRow | null | undefined): {
  label: string;
  detail: string;
  tone: StatusTone;
} | null {
  if (!trailer) return null;
  if (trailer.status === "ready") {
    return { label: "Trailer ready", detail: `v${trailer.currentReadyRenderVersion ?? trailer.renderVersion ?? 1}`, tone: "ready" };
  }
  if (trailer.status === "failed") {
    const detail = trailer.hasReady
      ? `v${trailer.currentReadyRenderVersion} live · retry failed`
      : trailer.failureCategory
        ? title(trailer.failureCategory)
        : "Needs retry";
    return { label: "Trailer failed", detail, tone: "failed" };
  }
  if (ACTIVE_TRAILER_STATUSES.has(trailer.status)) {
    return {
      label: `Trailer ${trailer.status.replaceAll("_", " ")}`,
      detail: trailer.hasReady ? `v${trailer.currentReadyRenderVersion} live` : `v${trailer.renderVersion ?? 1}`,
      tone: "active",
    };
  }
  if (trailer.status === "waiting_music" || trailer.status === "waiting_inputs") {
    return {
      label: trailer.status === "waiting_music" ? "Trailer waiting music" : "Trailer waiting inputs",
      detail: trailer.hasReady ? `v${trailer.currentReadyRenderVersion} live` : "Waiting",
      tone: "active",
    };
  }
  return { label: "Trailer not requested", detail: "Backfill available", tone: "muted" };
}
function Notice({ children }: { children: React.ReactNode }) { return <div role="alert" className={styles.notice}>{children}</div>; }
export function GameList() {
  const router = useRouter(), params = useSearchParams();
  const { hasPermission, roles } = usePermissions();
  const canManageHouseCuts = hasProducerRole(roles);
  const canReadTrailer = hasPermission("view_admin") || hasPermission("manage_roles");
  const canOpenVisualRecovery = roles.includes("producer");
  const query = params.get("q") ?? "", filter = params.get("status") ?? "all", visibility = params.get("visibility") ?? "visible", sort = params.get("sort") === "most_watched" ? "most_watched" : "recent";
  const apiParams = new URLSearchParams();
  if (sort === "most_watched") apiParams.set("sort", "most_watched");
  if (filter !== "all") apiParams.set("status", filter);
  if (visibility !== "all") apiParams.set("visibility", visibility);
  const trimmedQuery = query.trim();
  if (trimmedQuery) apiParams.set("q", trimmedQuery);
  const listUrl = apiParams.size > 0 ? `${root}?${apiParams}` : root;
  const { data, error, refresh } = useAdminRead<Row[]>(
    listUrl,
    (games) => games?.some(g => g.status === "waiting" || g.status === "in_progress" || g.production.active > 0) ? 10_000 : false,
  );
  function change(key: string, value: string) { const next = new URLSearchParams(params); next.set(key, value); router.replace(`/admin/werewolf?${next}`, { scroll: false }); }
  const rows = data;
  return <div className={styles.main}>
    <Link href="/admin/games" className={styles.back}>← Administration</Link>
    <header className={styles.heading}><div><p className={styles.eyebrow}>Game operations & production</p><h1>Werewolf</h1><p>Follow the game. Inspect the spend. Prepare the scene.</p></div><button onClick={() => void refresh()}>Refresh</button></header>
    <div className={styles.filters}><label>Find a game<input value={query} onChange={e => change("q", e.target.value)} placeholder="Search by game name" /></label>
      <label>Status<select value={filter} onChange={e => change("status", e.target.value)}>{["all", "waiting", "in_progress", "completed", "suspended", "cancelled"].map(v => <option key={v} value={v}>{title(v)}</option>)}</select></label>
      <label>Visibility<select value={visibility} onChange={e => change("visibility", e.target.value)}>{["visible", "hidden", "all"].map(v => <option key={v} value={v}>{title(v)}</option>)}</select></label>
      <label>Sort<select value={sort} onChange={e => change("sort", e.target.value)}><option value="recent">Newest first</option><option value="most_watched">Most watched</option></select></label></div>
    {error && <Notice>{error}</Notice>}
    {!data && !error && <p role="status" className={styles.empty}>Loading Werewolf games…</p>}
    {rows?.length === 0 && <p className={styles.empty}>No games match these filters. <Link href="/games/type/werewolf">Browse Werewolf games</Link></p>}
    <div className={styles.list}>{rows?.map(game => {
      const costSummary = werewolfCostSummary(game.cost, game.productionCost);
      const cutsSummary = werewolfHouseCutsSummary(game.houseCuts);
      const trailerSummary = werewolfTrailerSummary(game.trailer);
      const qs = params.toString();
      const costsHref = `${href(game.id, "costs")}${qs ? `?${qs}` : ""}`;
      const costCardBody = <>
        <span className={styles.small}>{costSummary.label}</span>
        <strong className={styles.number}>{costSummary.value}</strong>
        <span className={styles.small}>{costSummary.calls}</span>
        {costSummary.detail && <span className={styles.small}>{costSummary.detail}</span>}
      </>;
      return <article key={game.id} className={styles.row}>
        <div><p className={styles.eyebrow}>{title(game.status)}{game.hidden ? " · Hidden" : ""}</p><h2>{game.slug}</h2><p>{game.playerCount} players · {(game.viewCount ?? 0).toLocaleString()} {game.viewCount === 1 ? "view" : "views"} · {game.status === "waiting" ? ((game.joinedPlayers ?? 0) >= game.playerCount ? "Cast complete" : "Casting open") : game.progress ? `Day ${game.progress.day} · ${title(game.progress.phase)}` : "State unavailable"}</p>{game.error && <p className={styles.warning}>{game.error}</p>}</div>
        <div>
          {game.status === "waiting" ? (
            <div className={styles.costCard} data-tone={costSummary.tone}>{costCardBody}</div>
          ) : (
            <Link className={styles.costCard} data-tone={costSummary.tone} href={costsHref} aria-label={`Inspect costs for ${game.slug}`}>{costCardBody}</Link>
          )}
        </div>
        <div className={styles.mediaColumn}>
          <span className={styles.small}>Production &amp; media</span>
          <div className={styles.statusLinks}>
            {cutsSummary && (
              canManageHouseCuts ? (
                <Link className={styles.statusLink} data-tone={cutsSummary.tone} href={`/admin/werewolf/${game.id}#house-cuts`} aria-label={`Inspect House Cuts for ${game.slug}`}>
                  <strong>{cutsSummary.label}</strong>
                  <span>{cutsSummary.detail}</span>
                </Link>
              ) : (
                <div className={styles.statusLink} data-tone={cutsSummary.tone} data-static="true">
                  <strong>{cutsSummary.label}</strong>
                  <span>{cutsSummary.detail}</span>
                </div>
              )
            )}
            {trailerSummary && (
              canReadTrailer ? (
                <Link className={styles.statusLink} data-tone={trailerSummary.tone} href={`/admin/werewolf/${game.id}#trailer`} aria-label={`Inspect trailer status for ${game.slug}`}>
                  <strong>{trailerSummary.label}</strong>
                  <span>{trailerSummary.detail}</span>
                </Link>
              ) : (
                <div className={styles.statusLink} data-tone={trailerSummary.tone} data-static="true">
                  <strong>{trailerSummary.label}</strong>
                  <span>{trailerSummary.detail}</span>
                </div>
              )
            )}
            {game.production.failed > 0 ? (
              canOpenVisualRecovery && game.visualRecoveryEligible ? (
                <Link className={styles.statusLink} data-tone="failed" href={`/admin/production/games/${game.id}?panel=recovery`}>
                  <strong>Visual jobs</strong>
                  <span>{game.production.failed} need attention</span>
                </Link>
              ) : (
                <div className={styles.statusLink} data-tone="failed" data-static="true">
                  <strong>Visual jobs</strong>
                  <span>{game.production.failed} need attention</span>
                </div>
              )
            ) : game.production.active > 0 ? (
              canOpenVisualRecovery && game.visualRecoveryEligible ? (
                <Link className={styles.statusLink} data-tone="active" href={`/admin/production/games/${game.id}?panel=recovery`}>
                  <strong>Visual jobs</strong>
                  <span>{game.production.active} active</span>
                </Link>
              ) : (
                <div className={styles.statusLink} data-tone="active" data-static="true">
                  <strong>Visual jobs</strong>
                  <span>{game.production.active} active</span>
                </div>
              )
            ) : !cutsSummary && !trailerSummary ? (
              <span className={styles.small}>Ready to inspect</span>
            ) : null}
          </div>
        </div>
        <Link className={styles.open} href={game.status === "waiting" ? `/games/${game.slug}` : `${href(game.id, "overview")}?${params}`}>Open <span aria-hidden>↗</span></Link>
      </article>;
    })}</div>
    <p className={styles.footnote}>{sort === "most_watched" ? "Top 100 by views" : "Latest 100 games"} · Totals combine provider-reported actuals and rate-card estimates (~ indicates estimated spend).</p>
  </div>;
}

export function GameWorkspace({ gameId, children }: { gameId: string; children: React.ReactNode }) {
  const path = usePathname(), params = useSearchParams();
  const { hasPermission, roles } = usePermissions();
  const canManageHouseCuts = hasProducerRole(roles);
  const canReadTrailer = hasPermission("view_admin") || hasPermission("manage_roles");
  const canManageTrailer = hasPermission("manage_postgame_media") || hasPermission("manage_roles");
  const [replacementId, setReplacementId] = useState<string | null>(null);
  const suffix = path.slice(`/admin/werewolf/${gameId}`.length).replace(/^\//, "");
  const valid = suffix === "" || sections.includes(suffix as Section);
  const route = (suffix || "overview") as Section;
  const session = useAdminSession(), client = useQueryClient();
  const { data, error, denied, refresh } = useAdminRead<Detail>(
    `${root}/${gameId}`,
    (detail) => detail && (detail.status === "waiting" || detail.status === "in_progress") ? 10_000 : false,
  );
  const [displayed, setDisplayed] = useState<Section>(route);
  const [pending, setPending] = useState<Section | null>(null), [navigationError, setNavigationError] = useState<string | null>(null);
  const [failedTarget, setFailedTarget] = useState<Section | null>(null);
  const [busy, setBusy] = useState(false), [confirm, setConfirm] = useState(false), [actionError, setActionError] = useState<string | null>(null);
  const intent = useRef(0), pane = useRef<HTMLDivElement>(null);
  const previous = useRef<Section>(route), committedClick = useRef<Section | null>(null);
  const canonicalId = useRef(gameId);
  if (data) canonicalId.current = data.id;
  useEffect(() => {
    if (!denied && data?.capabilities.production !== false) return;
    const family = `/api/admin/production/games/${canonicalId.current}`;
    session.set(`access-version:${family}`, (session.get<number>(`access-version:${family}`) ?? 0) + 1);
    session.set(`access-denied:${family}`, true);
    session.clearMatching(key => (key.startsWith("operation:") || key.startsWith("draft:") || key.startsWith("ui:")) && key.includes(family));
    const filter = { predicate: (query: {queryKey: readonly unknown[]}) => query.queryKey[0] === "admin" && query.queryKey[1] === session.scope && String(query.queryKey[2]).startsWith(`${family}/`) };
    void client.cancelQueries(filter); client.removeQueries(filter);
  }, [denied, data?.capabilities.production, session, client]);
  async function prepare(next: Section) {
    // UUID routes can load costs/activity alongside summary; a slug must resolve first.
    const uuid = /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(gameId);
    const summary = data ?? (!uuid ? await client.fetchQuery(adminReadOptions<Detail>(session, `${root}/${gameId}`)) : undefined);
    const id = summary?.id ?? gameId;
    if (next === "costs") await client.fetchQuery(adminReadOptions<Costs>(session, `${root}/${id}/costs`));
    if (next === "activity") await client.fetchQuery(adminReadOptions<WerewolfView>(session, `${root}/${id}/activity`));
  }
  useEffect(() => {
    if (/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(gameId) && (route === "costs" || route === "activity")) {
      void client.prefetchQuery(adminReadOptions(session, `${root}/${gameId}/${route}`));
    }
  }, [gameId, route, client, session]);
  function prefetch(next: Section) {
    if (!data) return;
    if (next === "costs") void client.prefetchQuery(adminReadOptions(session, `${root}/${data.id}/${next}`));
  }
  async function navigate(next: Section, push = true) {
    const ticket = ++intent.current;
    setPending(next); setNavigationError(null); setFailedTarget(null);
    try {
      await prepare(next);
      if (ticket !== intent.current || !session.active) return;
      setDisplayed(next); setPending(null);
      // These leaf pages have no server data. Next integrates native history with
      // usePathname; avoid an unnecessary RSC navigation racing the prepared pane.
      if (push) { committedClick.current = next; window.history.pushState(null, "", `${href(gameId, next)}?${params}`); }
    } catch (cause) {
      if (ticket !== intent.current || !session.active) return;
      setPending(null); setFailedTarget(next); setNavigationError(cause instanceof Error ? cause.message : "Section unavailable");
      // A history navigation already changed URL: show that destination's local error.
      if (!push) setDisplayed(next);
    }
  }
  const navigateRef = useRef(navigate); navigateRef.current = navigate;
  useEffect(() => {
    if (!valid) { intent.current++; return; }
    if (committedClick.current === route) { committedClick.current = null; return; }
    if (route === previous.current) { intent.current++; setPending(null); return; }
    void navigateRef.current(route, false);
  }, [route, valid]);
  useLayoutEffect(() => {
    if (previous.current === displayed) return;
    previous.current = displayed;
    pane.current?.querySelector<HTMLElement>("h2")?.focus({ preventScroll: true });
  }, [displayed]);
  useEffect(() => () => { intent.current++; }, []);
  const invalidateWerewolfLists = () =>
    client.invalidateQueries({
      predicate: (query) =>
        query.queryKey[0] === "admin"
        && query.queryKey[1] === session.scope
        && adminAccessResource(String(query.queryKey[2])) === root,
    });
  useEffect(() => {
    if (!data || displayed !== "overview" || typeof window === "undefined") return;
    const targetId = window.location.hash.replace(/^#/, "");
    if (!targetId) return;
    document.getElementById(targetId)?.scrollIntoView({ behavior: "auto", block: "start" });
  }, [data, displayed]);
  async function action(kind: "visibility" | "stop") {
    if (!data) return;
    setBusy(true); setActionError(null);
    try {
      await (kind === "stop" ? stopWerewolf(data.id) : setWerewolfHidden(data.id, !data.hidden));
      if (!session.active) return;
      setConfirm(false); await invalidateWerewolfLists(); await refresh();
    } catch (cause) { setActionError(cause instanceof Error ? cause.message : "Action failed"); } finally { setBusy(false); }
  }
  if (!valid) return <>{children}</>;
  return <div className={styles.main}>
    <a href={`/admin/games/${gameId}/models`}>Models and cast</a>
    <Link href={`/admin/werewolf?${params}`} className={styles.back}>← Werewolf games</Link>
    {error && <Notice>{error} <button onClick={() => void refresh()}>Retry</button></Notice>}
    {!data ? !error && <p role="status" className={styles.empty}>Loading game workspace…</p> : <>
      <header className={styles.heading} data-game-header><div><p className={styles.eyebrow}>{title(data.status)} · Rules v{data.snapshot.rulesVersion}{data.hidden ? " · Hidden" : ""}</p><h1>{data.slug}</h1><p>Current status · Day {data.snapshot.day} · {title(data.snapshot.phase)} · {data.snapshot.players.filter(p => p.alive).length} of {data.snapshot.players.length} alive</p></div><div className={styles.headingActions}>{(data.status === "completed" || data.visualPaused) && <Link className={styles.open} href={`/admin/production/games/${data.id}`}>Production Studio ↗</Link>}<button onClick={() => void refresh()}>Refresh</button></div></header>
      <label className={styles.mobileNav}>Workspace section<select value={pending ?? displayed} onChange={event => void navigate(event.target.value as Section)}>{sections.map(section => <option key={section} value={section}>{title(section)}</option>)}</select></label>
      <nav aria-label="Game workspace" className={styles.side}>{sections.map(section => <Link key={section} href={`${href(gameId, section)}?${params}`} aria-current={route === section ? "page" : undefined} onMouseEnter={() => prefetch(section)} onFocus={() => prefetch(section)} onClick={event => { if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return; event.preventDefault(); void navigate(section); }}>{title(section)}{pending === section ? " …" : ""}</Link>)}</nav>
      <div className={styles.navigationStatus} aria-live="polite">{pending ? `Opening ${title(pending)} · showing ${title(displayed)}` : title(displayed)}{pending && <button onClick={() => { intent.current++; setPending(null); if (route !== displayed) window.history.replaceState(null, "", `${href(gameId, displayed)}?${params}`); }}>Cancel</button>}</div>
      {navigationError && <Notice>{navigationError} <button onClick={() => { if (failedTarget) void navigate(failedTarget, route !== failedTarget); }}>Retry</button><button onClick={() => { setNavigationError(null); setFailedTarget(null); }}>Dismiss</button></Notice>}
      <div className={styles.stage}>
        <div ref={pane} className={styles.content} data-workspace-section={displayed} inert={pending !== null}>
          {actionError && <Notice>{actionError}</Notice>}
          {displayed === "overview" && <>
          <section className={styles.surface}><h2 tabIndex={-1}>Game overview</h2><p>{data.snapshot.outcome ? `${title(data.snapshot.outcome.faction ?? "Draw")} · ${title(data.snapshot.outcome.reason)}` : "The game has not reached a result."}</p><p className={styles.small}>Created {new Date(data.createdAt).toLocaleString()}</p>
          {replacementId && <p role="status">Replacement started. <Link href={href(replacementId, "overview")}>View replacement</Link></p>}
          <div className={styles.actions}>{data.providerSuspended && !data.snapshot.outcome && hasPermission("start_game") && hasPermission("stop_game") && <ResumeGameButton gameId={data.id} disabled={busy} onResumed={async () => { await invalidateWerewolfLists(); await refresh(); }} />}{["suspended", "cancelled"].includes(data.status) && !data.snapshot.outcome && hasPermission("start_game") && hasPermission("stop_game") && hasPermission("hide_game") && <RetryGameButton gameId={data.id} disabled={busy} onRetried={async id => { setReplacementId(id); await invalidateWerewolfLists(); await refresh(); }} />}{!data.hidden && <Link href={`/games/${data.slug}`}>Open spectator view ↗</Link>}{data.capabilities.visibility && <button disabled={busy} onClick={() => void action("visibility")}>{data.hidden ? "Restore listing" : "Hide game"}</button>}{data.capabilities.stop && <button disabled={busy} onClick={() => setConfirm(true)}>Stop game</button>}</div>
          {confirm && <div className={styles.notice}><p>Stop this game? Accepted history is retained. A stopped game cannot resume.</p><button disabled={busy} onClick={() => void action("stop")}>Confirm stop</button><button onClick={() => setConfirm(false)}>Keep running</button></div>}
          <p className={styles.footnote}>Hiding removes public discovery and direct viewing. Admin records remain available.</p></section>
          <section className={styles.surface}><h2>Cast</h2><p className={styles.small}>Omniscient operations view · original roles</p><div className={styles.cast}>{data.snapshot.players.map(p => <div key={p.id}><strong>{p.name}</strong><span>{title(p.role ?? "unknown")} · {p.alive ? "Alive" : "Eliminated"}</span></div>)}</div></section>
          {data.status === "completed" && !data.hidden && canManageHouseCuts && <section id="house-cuts" className={styles.surface}><h2>House Cuts</h2><HouseCutsPanel gameId={data.id} slug={data.slug} /></section>}
          {data.status === "completed" && canReadTrailer && <section id="trailer" className={styles.surface}><h2>Trailer &amp; poster</h2><AdminPostgameMediaPanel game={{ id: data.id, slug: data.slug }} canManage={canManageTrailer} /></section>}

          </>}
          {displayed === "activity" && <Activity gameId={data.id} currentCursor={data.snapshot.cursor} />}
          {displayed === "costs" && <GameCosts gameId={data.id} />}
        </div>
      </div>
    </>}{children}
  </div>;
}
function Activity({ gameId, currentCursor }: { gameId: string; currentCursor: number }) {
  const { data, error, refresh } = useAdminRead<WerewolfView>(`${root}/${gameId}/activity`);
  return <section className={styles.surface}><h2 tabIndex={-1}>Game activity</h2><p className={styles.small}>Original contributions and resolved decisions. Includes private pack activity; no private model reasoning.</p>
    {error && <Notice>{error}</Notice>}
    {!data ? !error && <p role="status">Loading activity…</p> : <><p className={styles.small}>Snapshot · Day {data.day} · {data.phase} · {data.cursor === currentCursor ? "Current" : "Earlier than current status"} <button onClick={() => void refresh()}>Refresh activity</button></p><div className={styles.activity}>{data.entries.map((entry, index) => <article key={index} className={entry.kind === "phase" ? styles.phase : undefined}><p>{werewolfReportEntry(entry, data, true)}</p></article>)}</div></>}
  </section>;
}
function GameCosts({ gameId }: { gameId: string }) {
  const { data, error, refresh } = useAdminRead<Costs>(`${root}/${gameId}/costs`);
  return <>{error && <Notice>{error} <button onClick={() => void refresh()}>Retry costs</button></Notice>}{!data ? !error && <p role="status">Loading cost records…</p> : <>
    <section className={styles.surface}><h2 tabIndex={-1}>Gameplay spending</h2><CostEvidence detail={data.gameplay} /></section>
    <section className={styles.surface}><h2>Production spending</h2><dl className={styles.metrics}><div><dt>Known charges</dt><dd>{data.production.attempts.some(attempt => attempt.costMicrousd !== null) ? money(data.production.knownCostMicrousd) : "Not reported"}</dd></div><div><dt>Unpriced attempts</dt><dd>{data.production.unpricedAttempts}</dd></div><div><dt>Uncertain charges</dt><dd>{data.production.uncertainAttempts}</dd></div></dl>{data.production.attempts.map(attempt => <div className={styles.receipt} key={attempt.id}><strong>{attempt.provider} · {attempt.model}</strong><span>{title(attempt.status)} · {attempt.costMicrousd === null ? "Not reported" : money(attempt.costMicrousd)}</span></div>)}{!data.production.attempts.length && <p>No image-generation attempts recorded.</p>}</section>
  </>}</>;
}
