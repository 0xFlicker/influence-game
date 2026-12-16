"use client";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useAdminSession } from "@/app/admin/admin-session";
import { gameHref, gameResultsHref } from "@/lib/game-links";
import { presentationEditorPath } from "@/lib/puzzler-replay-paths";
import { downloadPuzzlerPackage, getPuzzlerPackageJobs, getPuzzlerRecordings, importPuzzlerPackage, runPuzzler,
  qualifyPuzzlerPackage, releasePuzzlerPackage, type PuzzlerVersion, type PuzzlerPackageJob } from "@/lib/puzzler-api";
import { PuzzlerMatchDiagnosticsPanel } from "./match-diagnostics";

const button = "influence-button-secondary rounded-md px-4 py-2 text-sm";
export function PackageLibrary({ version, onInstalled, canProduce }: { version?: PuzzlerVersion; onInstalled: (digest: string) => void; canProduce: boolean }) {
  const session = useAdminSession(), client = useQueryClient();
  const key = ["admin", session.scope, "puzzler-packages"];
  const [tracked, setTracked] = useState<string>();
  const [openDiagnostics, setOpenDiagnostics] = useState<Record<string, boolean>>({});
  const jobs = useQuery({ queryKey: [...key, "jobs", tracked], queryFn: ({signal}) => getPuzzlerPackageJobs(signal, tracked),
    refetchInterval: query => query.state.data?.jobs.some(job => ["queued", "running"].includes(job.stage)) ? 2000 : false });
  const upload = useRef<HTMLInputElement>(null);
  const pendingUpload = useRef<AbortController | null>(null);
  const [uploading, setUploading] = useState(false);
  useEffect(() => () => pendingUpload.current?.abort(), []);
  const recent = jobs.isError ? [] : jobs.data?.jobs ?? [];
  const recordingsKey = [...key, version?.digest, "recordings"];
  const recordings = useQuery({ queryKey: recordingsKey, enabled: Boolean(version), queryFn: ({signal}) => getPuzzlerRecordings(version!.digest, signal),
    refetchInterval: query => query.state.data?.matches.some(match => match.status === "running") ? 5000 : false });
  const perform = useMutation({ mutationFn: (work: () => Promise<void>) => work(), onSuccess: () => { if (session.active) void jobs.refetch(); } });
  const active = recent.find(job => job.id === tracked);
  const observed = useRef(new Map<string, string>());
  function track(job: PuzzlerPackageJob) {
    if (!session.active) return;
    // Retrying a check after a harness change can reuse a previously completed job ID.
    observed.current.delete(job.id);
    client.setQueryData<{ jobs: PuzzlerPackageJob[] }>([...key, "jobs", job.id], old => ({
      jobs: [job, ...(old?.jobs ?? []).filter(item => item.id !== job.id)],
    }));
    setTracked(job.id);
  }
  useEffect(() => {
    for (const job of jobs.data?.jobs ?? []) {
      const before = observed.current.get(job.id);
      observed.current.set(job.id, job.stage);
      if (job.stage !== "ready" || (before === undefined && job.id !== tracked) || before === "ready") continue;
      void client.invalidateQueries({ queryKey: ["admin", session.scope, "puzzler-library"] });
      void client.invalidateQueries({ queryKey: ["admin", session.scope, "puzzler-packages", job.versionDigest, "recordings"] });
      if (job.kind === "install" && job.id === tracked && job.versionDigest) onInstalled(job.versionDigest);
    }
  }, [jobs.data, client, session.scope, tracked, onInstalled]);
  const checking = recent.some(job => job.kind === "qualify" && job.versionDigest === version?.digest && ["queued", "running"].includes(job.stage));
  const busy = perform.isPending;
  const releasable = recordings.data?.matches.some(match => match.status === "completed" && match.canRelease);
  return <section className="space-y-5" aria-label="Plugin library">
    <div className="flex flex-wrap items-center gap-3">
      {version && <>
        {version.status === "candidate" && !(version.checked && version.checkedOutcome) &&
          <button id={`rules-${version.digest}`} className="influence-button-primary scroll-mt-24 rounded-md px-4 py-2 text-sm" disabled={busy || checking}
            onClick={() => perform.mutate(async () => track(await qualifyPuzzlerPackage(version.digest)))}>
            {checking ? "Checking rules…" : "Check rules"}
          </button>}
        <button className={button} disabled={busy} onClick={() => perform.mutate(async () => {
          const downloaded = await downloadPuzzlerPackage(version.digest);
          if (!session.active) return;
          const link = document.createElement("a");
          if (downloaded.kind === "url") {
            link.href = downloaded.downloadUrl;
            link.rel = "noopener noreferrer";
            link.referrerPolicy = "no-referrer";
            link.download = downloaded.filename || `${version.title} v${version.version}.puzzler.zip`;
            link.click();
            return;
          }
          const url = URL.createObjectURL(downloaded.blob);
          link.href = url;
          link.download = `${version.title} v${version.version}.puzzler.zip`;
          link.click();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        })}>Export plugin ZIP</button>
      </>}
      <input tabIndex={-1} disabled={busy} ref={upload} type="file" accept=".zip,application/zip" aria-label="Plugin ZIP file" className="sr-only" onChange={event => {
        const file = event.target.files?.[0]; event.target.value = "";
        if (file) perform.mutate(async () => {
          const controller = new AbortController();
          pendingUpload.current = controller;
          setTracked(undefined);
          setUploading(true);
          try {
            const job = await importPuzzlerPackage(file, controller.signal);
            if (!controller.signal.aborted) track(job);
          } finally {
            pendingUpload.current = null;
            setUploading(false);
          }
        });
      }} />
      <button className={version ? button : "influence-button-primary rounded-md px-4 py-2 text-sm"}
        disabled={busy} onClick={() => upload.current?.click()}>Import plugin ZIP</button>
      {uploading ? <span role="status" className="text-sm text-white/75">Uploading ZIP…</span> : active?.kind === "install" && <span role="status" className="text-sm text-white/75">
        {active.stage === "ready" ? "Import complete" : active.stage === "failed" ? "Import failed" : "Importing plugin…"}
      </span>}
    </div>
    <p className="max-w-3xl text-sm leading-relaxed text-white/65">
      Plugin ZIPs (up to 32 MiB) include editable source, the brief, hidden rules, checks and the published presentation.
      Review the contents before sharing. Imported presentation changes arrive as drafts.
      Open Edit presentation on a completed match to review them.
    </p>
    {version && <div className="space-y-3">
      {version.status === "candidate" && <p className="text-sm text-white/70" role="status">
        {version.checked && version.checkedOutcome
          ? releasable
            ? "Rules passed. Review the first successful playtest below to release this version."
            : "Rules passed. The first successful playtest can qualify this version for release."
          : "Check the rules before starting a playtest. Checks spend no model credits and create no match."}
      </p>}
      <div className="flex items-center gap-4 text-sm">
        <h3 className="font-medium">Recorded matches</h3>
        <button className="text-white/70 underline" disabled={recordings.isFetching} onClick={() => void recordings.refetch()}>Refresh matches</button>
      </div>
      {recordings.isPending && <p role="status" className="text-sm text-white/65">Loading matches…</p>}
      {recordings.isSuccess && !recordings.data.matches.length && <p className="text-sm text-white/65">No recorded matches yet.</p>}
      {!recordings.isError && recordings.data?.matches.map(match => {
        const diagnosticsOpen = Boolean(openDiagnostics[match.gameId]);
        const hasDiagnostics = match.status === "interrupted" || Boolean(match.failure) || (match.failureCount ?? 0) > 0;
        return <div key={match.gameId} className="flex flex-wrap items-center gap-x-5 gap-y-2 text-sm">
          <span className="break-all">
            {match.name || match.gameId} · {match.status}
            {typeof match.head === "number" ? ` · ${match.head} ${match.head === 1 ? "event" : "events"}` : ""}
          </span>
          {match.failure && <p className="basis-full text-amber-100" role="status">{match.failure}</p>}
          {(match.status === "ready" || match.status === "interrupted") &&
            <button className={button} disabled={busy} onClick={() => perform.mutate(async () => {
              await runPuzzler(match.gameId);
              await client.invalidateQueries({ queryKey: recordingsKey });
            })}>{match.status === "ready" ? "Start saved match" : "Resume match"}</button>}
          {(match.status === "ready" || match.status === "interrupted") && <span className="text-white/65">Paid models. Any budget applies to the whole match.</span>}
          {match.status !== "ready" && <Link className="underline" href={gameHref(match.gameId)}>Watch</Link>}
          {match.status === "completed" && <Link className="underline" href={gameResultsHref(match.gameId)}>Results</Link>}
          {match.status === "completed" && <Link className="font-medium text-cyan-100 underline" href={presentationEditorPath(match.gameId)}>Edit presentation</Link>}
          {match.status === "completed" && canProduce && <Link className="underline" href={`/admin/puzzler/${encodeURIComponent(match.gameId)}`}>Open Studio</Link>}
          <button
            type="button"
            className={hasDiagnostics ? "font-medium text-amber-100 underline" : "text-white/70 underline"}
            aria-expanded={diagnosticsOpen}
            onClick={() => setOpenDiagnostics(current => ({ ...current, [match.gameId]: !current[match.gameId] }))}
          >
            {diagnosticsOpen
              ? "Hide diagnostics"
              : (match.failureCount ?? 0) > 0
                ? `View diagnostics (${match.failureCount})`
                : "Diagnostics"}
          </button>
          {version.status === "candidate" && version.checked && match.status === "completed" && match.canRelease &&
            <button className={button} disabled={busy} onClick={() => perform.mutate(async () => {
              await releasePuzzlerPackage(version.digest, match.gameId);
              await client.invalidateQueries({ queryKey: ["admin", session.scope, "puzzler-library"] });
            })}>Release game version</button>}
          {diagnosticsOpen && <div className="basis-full pt-2"><PuzzlerMatchDiagnosticsPanel gameId={match.gameId} /></div>}
        </div>;
      })}
    </div>}
    {recent.length > 0 && <details open={Boolean(active && active.stage !== "ready")}><summary className="cursor-pointer text-sm">Package activity</summary>
      <ul className="mt-2 space-y-1 text-sm">{recent.slice(0, 12).map(job => <li key={job.id}>{job.kind === "qualify" ? "Rules check" : "Installation"} · {job.stage}{job.error && ` · ${job.error}`}</li>)}</ul></details>}
    {[jobs.error, recordings.error, perform.error].filter(Boolean).map((error, index) => <p role="alert" key={index} className="text-red-200">{error?.message}</p>)}
  </section>;
}
