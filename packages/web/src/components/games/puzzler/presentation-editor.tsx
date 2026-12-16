"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import type { PlayerRef } from "@remotion/player";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { accessDenied, useAdminSession, useAdminValue, type Operation } from "@/app/admin/admin-session";
import { feedbackPath, getPresentationEditions, getPresentationJobs, getPuzzlerLibrary, getPuzzlerRecordings, getPuzzlerSource,
  updatePresentation, type PresentationEdition, type PresentationEditions, type PuzzlerSource } from "@/lib/puzzler-api";
import { presentationEditorPath, type EditorSelection, type PreviewAudience } from "@/lib/puzzler-replay-paths";
import { PuzzlerPlayer } from "./puzzler-player";
import type { ViewedMoment } from "./puzzler-movie";
import { FeedbackForm, FeedbackHistory, feedbackSubmitKey, isBuilding } from "./presentation-feedback";
import { sceneMomentLabel } from "./scene-timing";

const field = "mt-1.5 block w-full min-w-0 rounded-md border border-white/20 bg-surface-raised px-3 py-2.5 text-sm text-white focus:outline-cyan-300";
const secondary = "influence-button-secondary rounded-md px-4 py-2 text-sm";
const primary = "influence-button-primary rounded-md px-4 py-2 text-sm font-medium";

function useEditionSource(gameId: string, audience: PreviewAudience, revision?: string) {
  const session = useAdminSession();
  return useQuery({
    queryKey: ["admin", session.scope, "puzzler-edition", gameId, audience, revision],
    queryFn: ({signal}) => getPuzzlerSource(gameId, audience, signal, revision),
    enabled: !!revision, retry: false, gcTime: 0, refetchOnWindowFocus: false,
  });
}

export function PresentationEditor({ gameId }: {gameId: string}) {
  const session = useAdminSession(), router = useRouter(), params = useSearchParams(), client = useQueryClient();
  const editionsKey = ["admin", session.scope, "puzzler-revisions", gameId];
  const index = useQuery({
    queryKey: editionsKey, queryFn: ({signal}) => getPresentationEditions(gameId, signal), retry: false, gcTime: 0,
  });
  const editions = index.isSuccess ? index.data : undefined;
  const digest = editions?.versionDigest;
  const library = useQuery({
    queryKey: ["admin", session.scope, "puzzler-library"], queryFn: ({signal}) => getPuzzlerLibrary(signal), retry: false,
  });
  const version = library.data?.versions.find(v => v.digest === digest);
  const recordings = useQuery({
    queryKey: ["admin", session.scope, "puzzler-packages", digest, "recordings"], enabled: !!digest,
    queryFn: ({signal}) => getPuzzlerRecordings(digest!, signal), retry: false,
  });
  const jobsKey = ["admin", session.scope, "puzzler-feedback", digest];
  const jobs = useQuery({
    queryKey: jobsKey, enabled: !!digest, queryFn: ({signal}) => getPresentationJobs(digest!, signal),
    refetchInterval: q => !q.state.error && q.state.data?.jobs.some(isBuilding) ? 2000 : false, retry: false, gcTime: 0,
  });
  // Newly completed proposals may have come from the current editor or another client.
  const ready = jobs.data?.jobs.filter(job => job.revisionId).map(job => job.id).join(",");
  const observed = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (ready && ready !== observed.current) {
      observed.current = ready;
      void client.invalidateQueries({queryKey: ["admin", session.scope, "puzzler-revisions"]});
    }
  }, [client, session.scope, ready]);

  const audience = params.get("audience") ?? "combined";
  const scope: PreviewAudience = audience === "public" ? "public" : "combined";
  const choice = params.get("revision") ?? editions?.active;
  const published = useEditionSource(gameId, scope, editions?.active);
  const proposal = useEditionSource(gameId, scope, editions && choice);
  const shown = proposal.isSuccess ? proposal.data : undefined;
  const current = published.isSuccess ? published.data : undefined;
  const selected = editions?.revisions.find(r => r.id === choice) ??
    editions?.revisions.find(r => r.id === editions.active && r.sourceDigest === choice) ??
    editions?.revisions.find(r => r.sourceDigest === choice);
  // Retain the generation through an asynchronous source swap. A newer
  // publication must never silently become the base of an open review.
  const [review, setReview] = useState<{revision: string; generation: number}>();
  if (editions && selected && review?.revision !== selected.id) {
    setReview({revision: selected.id, generation: editions.generation});
  }
  const title = version ? `${version.title} v${version.version}` : "Presentation";
  const [notice, setNotice] = useState("");
  const [pending] = useAdminValue<Operation | null>(feedbackSubmitKey(gameId), null);
  const [denied] = useAdminValue(`access-denied:${feedbackPath}`, false);
  const busy = pending?.phase === "submitting";
  function select(target: EditorSelection, match = gameId) {
    setNotice("");
    const href = presentationEditorPath(match, target);
    if (match === gameId) router.replace(href, {scroll: false});
    else router.push(href);
  }
  const change = useMutation({
    mutationFn: async (action: "publish" | "discard") => {
      if (!selected || !shown || !editions || !current || scope !== "combined" || review?.revision !== selected.id ||
          review.generation !== editions.generation) throw new Error("Refresh the selected presentation.");
      const data = await updatePresentation(gameId, action, {
        revisionId: selected.id, expectedGeneration: review.generation,
        expectedVersionDigest: editions.versionDigest, sourceDigest: shown.sourceDigest,
      });
      if (!session.active) return;
      await client.cancelQueries({queryKey: editionsKey});
      if (!session.active) return;
      client.setQueryData(editionsKey, data);
      void client.invalidateQueries({queryKey: ["admin", session.scope, "puzzler-revisions"]});
      void client.invalidateQueries({queryKey: ["puzzler-source"]});
      select({moment: params.get("moment") ?? undefined, revision: data.active});
      setNotice(action === "discard" ? "Proposal discarded." : `Published for every recording of ${title}.`);
    },
    onError: () => { void index.refetch(); },
  });
  const errors = [index.error, library.error, recordings.error, jobs.error, published.error, proposal.error, change.error];
  if (denied || errors.some(accessDenied)) return <p role="alert">Access to this presentation has changed. Refresh to check your permissions.</p>;
  if (scope !== audience) return <p role="alert">Unsupported preview audience. <Link href={presentationEditorPath(gameId)} className="underline">Open the current presentation</Link></p>;
  const locked = busy || change.isPending;
  const sourceMismatch = shown && current && (shown.versionDigest !== digest || current.versionDigest !== digest ||
    shown.gameId !== gameId || current.gameId !== gameId || shown.audience.kind !== scope || current.audience.kind !== scope ||
    (choice?.startsWith("sha256:") && choice !== shown.sourceDigest));
  const available = recordings.data?.matches.filter(match => match.status === "completed") ?? [];
  return <div className="mx-auto max-w-7xl space-y-5 py-3 text-white">
    <header>
      <nav className="mb-4 flex flex-wrap gap-x-5 gap-y-2 text-sm text-white/70">
        <Link href="/admin/puzzler">← Puzzler library</Link>
        <Link href={`/games/${encodeURIComponent(gameId)}`}>Watch match ↗</Link>
      </nav>
      <p className="text-xs uppercase tracking-[.2em] text-cyan-100/70">Presentation editor</p>
      <h1 className="mt-2 break-words text-3xl font-semibold">{title}</h1>
    </header>
    {errors.some(Boolean) && <div role="alert" className="space-y-2 text-sm text-red-100">
      {[...new Set(errors.map(error => error?.message))].map(message => message && <p key={message}>{message}</p>)}
      <button className={secondary} onClick={() => {
        change.reset();
        void index.refetch();
        for (const query of [library, recordings, jobs, published, proposal]) if (query.error) void query.refetch();
      }}>Refresh editor</button>
    </div>}
    {notice && <p role="status" className="text-sm text-cyan-100">{notice}</p>}
    {editions && <fieldset disabled={locked} className="grid min-w-0 gap-3 border-y border-white/10 py-4 text-sm text-white/75 md:grid-cols-3">
      <label className="min-w-0">Example recording
        <select className={field} value={gameId} onChange={e => select({revision: selected?.id, audience: scope}, e.target.value)}>
          {!available.some(match => match.gameId === gameId) && <option value={gameId}>Selected recording</option>}
          {available.map(match => <option key={match.gameId} value={match.gameId}>{match.name || "Match"} · {new Date(match.createdAt).toLocaleString()}</option>)}
        </select>
      </label>
      <label className="min-w-0">Presentation
        <select className={field} value={selected?.id ?? choice} onChange={e => select({revision: e.target.value, moment: params.get("moment") ?? undefined, audience: scope})}>
          {!selected && <option value={choice}>Pinned presentation</option>}
          {editions.revisions.map(r => <option key={r.id} value={r.id}>{r.label}{r.id === editions.active ? " · Published" : r.everPublished ? " · Previous" : ""}</option>)}
        </select>
      </label>
      <label className="min-w-0">Preview audience
        <select className={field} disabled={!selected} value={scope} onChange={e => select({
          revision: selected?.id, moment: params.get("moment") ?? undefined,
          audience: e.target.value === "public" ? "public" : "combined",
        })}>
          <option value="combined">All agent perspectives</option>
          <option value="public">Shared information only</option>
        </select>
      </label>
    </fieldset>}
    {sourceMismatch ? <p role="alert">This preview no longer matches the selected game, audience or source. Reopen the recording from the library.</p>
      : editions && library.isSuccess && !version ? <p role="alert">The game version for this recording is unavailable. Reopen the Puzzler library to check its status.</p>
      : editions && current && shown && version ?
        <Review key={`${choice}-${scope}`} title={title} selected={selected} editions={editions} published={current} proposed={shown}
          audience={scope} momentId={params.get("moment") ?? shown.moments[0]?.id} locked={locked} refreshing={index.isFetching}
          stale={review?.generation !== editions.generation} acknowledge={() => {
            if (selected) setReview({revision: selected.id, generation: editions.generation});
            change.reset();
          }}
          select={moment => select({revision: selected?.id ?? choice, moment, audience: scope})}
          update={action => { change.reset(); change.mutate(action); }} />
      : !errors.some(Boolean) && <p role="status">Preparing the recorded moments…</p>}
    {editions && jobs.isSuccess && <FeedbackHistory jobs={jobs.data.jobs} unreadable={jobs.data.unreadable}
      editions={editions} refresh={() => { void jobs.refetch(); void index.refetch(); }} />}
  </div>;
}

function Review({title, selected, editions, published, proposed, audience, momentId, locked, refreshing, stale, acknowledge, select, update}: {
  title: string; selected?: PresentationEdition; editions: PresentationEditions;
  published: PuzzlerSource; proposed: PuzzlerSource; audience: PreviewAudience; momentId?: string;
  locked: boolean; refreshing: boolean; stale: boolean; acknowledge: () => void;
  select: (moment: string) => void; update: (action: "publish" | "discard") => void;
}) {
  const [comparison, setComparison] = useState<"published" | "proposed">("proposed");
  const [previewScope, setPreviewScope] = useState<"moment" | "full">("moment");
  const [confirm, setConfirm] = useState<"publish" | "discard" | null>(null);
  const [start, setStart] = useState<{id: string; frame: number}>();
  const [visible, setVisible] = useState<ViewedMoment | null>(null);
  const player = useRef<PlayerRef>(null);
  const current = comparison === "published";
  const changed = selected?.id !== editions.active;
  const source = current ? published : proposed;
  const base = current ? editions.active : selected?.id;
  const selectedMoment = source.moments.find(m => m.id === momentId);
  const visibleMoment = previewScope === "full"
    ? Boolean(visible && visible.sourceDigest === source.sourceDigest)
    : Boolean(selectedMoment && visible?.momentId === selectedMoment.id && visible.sourceDigest === source.sourceDigest);
  const differences = useMemo(() => {
    if (proposed.sourceDigest === published.sourceDigest) return new Set<string>();
    const previous = new Map(published.moments.map(m => [m.id, m.scene]));
    return new Set(proposed.moments.filter(m =>
      JSON.stringify(previous.get(m.id)) !== JSON.stringify(m.scene)).map(m => m.id));
  }, [proposed, published]);
  const restore = selected?.everPublished || selected?.id === "original";
  const active = editions.revisions.find(r => r.id === editions.active);
  const readOnly = audience !== "combined";
  function toggle(next: typeof comparison) {
    const scopeKey = previewScope === "full" ? "__full__" : momentId;
    if (scopeKey) setStart({id: scopeKey, frame: player.current?.getCurrentFrame() ?? 0});
    if (current && visibleMoment && stale) acknowledge();
    setComparison(next);
    setConfirm(null);
  }
  function choose(id: string) {
    setStart(undefined);
    setConfirm(null);
    setPreviewScope("moment");
    select(id);
  }
  function changePreviewScope(next: "moment" | "full") {
    if (next === previewScope) return;
    setStart(undefined);
    setPreviewScope(next);
  }
  const activeFeedbackMomentId = previewScope === "full"
    ? (visible?.momentId ?? selectedMoment?.id)
    : selectedMoment?.id;
  return <section aria-label="Presentation review" className="grid min-w-0 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_19rem]">
    <div className="min-w-0 space-y-3">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div role="group" aria-label="Preview scope" className="flex flex-wrap items-center gap-2">
          <button type="button" className={previewScope === "moment" ? primary : secondary} aria-pressed={previewScope === "moment"} disabled={locked} onClick={() => changePreviewScope("moment")}>
            Single moment
          </button>
          <button type="button" className={previewScope === "full" ? primary : secondary} aria-pressed={previewScope === "full"} disabled={locked} onClick={() => changePreviewScope("full")}>
            Full match ({source.moments.length})
          </button>
        </div>
        {changed && <div role="group" aria-label="Compare editions" className="flex flex-wrap items-center gap-2">
          <button type="button" className={current ? primary : secondary} aria-pressed={current} disabled={locked} onClick={() => !current && toggle("published")}>Published</button>
          <button type="button" className={current ? secondary : primary} aria-pressed={!current} disabled={locked} onClick={() => current && toggle("proposed")}>Proposed</button>
          <span className="text-sm text-white/65">{differences.size} changed {differences.size === 1 ? "moment" : "moments"}</span>
        </div>}
      </div>
      {previewScope === "moment" && (
        <label className="block text-sm text-white/75">Accepted moment
          <select disabled={locked} className={field} value={momentId ?? ""} onChange={e => choose(e.target.value)}>
            {!selectedMoment && <option value={momentId ?? ""}>Unavailable moment</option>}
            {source.moments.map(m => <option key={m.id} value={m.id}>{m.ordinal} · {sceneMomentLabel(m, source)}{differences.has(m.id) ? " · Changed" : ""}</option>)}
          </select>
        </label>
      )}
      {previewScope === "full" ? (
        <div className="rounded-xl border border-white/10 bg-black">
          <PuzzlerPlayer source={source} playerRef={player}
            initialFrame={start?.id === "__full__" ? start.frame : 0} onMoment={setVisible} />
        </div>
      ) : selectedMoment ?
        <div className="rounded-xl border border-white/10 bg-black">
          <PuzzlerPlayer source={source} selectedIds={[selectedMoment.id]} playerRef={player}
            initialFrame={start?.id === momentId ? start?.frame : 0} onMoment={setVisible} />
        </div> :
        <p role="alert">The requested moment is absent from this view. Choose an available moment above.</p>}
      {changed && !!differences.size && <details className="text-sm">
        <summary className="cursor-pointer py-2 text-white/80">Review changes</summary>
        <ul className="divide-y divide-white/10">{proposed.moments.filter(m => differences.has(m.id)).map(m =>
          <li key={m.id}><button className="py-2 text-left text-cyan-100 hover:underline" disabled={locked} onClick={() => choose(m.id)}>
            {m.ordinal} · {sceneMomentLabel(m, proposed)}
          </button></li>)}</ul>
      </details>}
    </div>
    <div className="min-w-0 space-y-5 text-sm">
      <section className="space-y-2">
        <p className="text-xs uppercase tracking-[.16em] text-white/65">{current || !changed ? "Published" : "Proposed"}</p>
        <h2 className="break-words text-xl font-medium">{(current ? active : selected)?.label ?? "Pinned edition"}</h2>
        <p className="text-white/65">This recording is an example. Publishing updates past and future matches of {title}. Rules, results and saved cuts stay fixed.</p>
      </section>
      {readOnly ? <p className="text-amber-100">Switch to All agent perspectives to edit or publish.</p>
        : !selected ? <p role="alert">This saved picture is read-only. Choose an available presentation to make changes.</p>
        : <>
          {changed && <section className="space-y-3 border-y border-white/15 py-4">
            {stale ? <p role="alert" className="text-amber-100">Another operator changed the publication. Review the current publication and switch back to Proposed before continuing.</p>
             : current ? <p className="text-white/70">Switch to Proposed to publish or restore this edition.</p>
             : confirm ?
              <div className="space-y-3">
                <p>{confirm === "discard" ? "Discard this unpublished proposal?" : `Replace “${active?.label}” with “${selected.label}” across ${title}?`}</p>
                <div className="flex flex-wrap items-center gap-3">
                  <button className={confirm === "discard" ? "influence-button-danger rounded-md px-4 py-2" : primary}
                    disabled={locked || refreshing || !visibleMoment} onClick={() => {setConfirm(null); update(confirm);}}>
                    {confirm === "discard" ? "Confirm discard" : restore ? "Confirm restore" : "Confirm publication"}
                  </button>
                  <button className="underline" onClick={() => setConfirm(null)}>Cancel</button>
                </div>
              </div>
              : <div className="flex flex-wrap items-center gap-3">
                <button className={primary} disabled={locked || refreshing || !visibleMoment} onClick={() => setConfirm("publish")}>
                  {restore ? "Restore presentation" : "Publish presentation"} for {title}
                </button>
                {!restore && <button className="py-2 text-red-200 underline" disabled={locked || refreshing || !visibleMoment} onClick={() => setConfirm("discard")}>Discard proposal</button>}
              </div>}
          </section>}
          {base && activeFeedbackMomentId &&
            <FeedbackForm key={base + "/" + activeFeedbackMomentId} source={source} momentId={activeFeedbackMomentId} baseRevision={base} ready={!locked && !!visibleMoment} />}
        </>}
    </div>
  </section>;
}
