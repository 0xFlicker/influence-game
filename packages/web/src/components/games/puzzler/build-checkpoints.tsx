"use client";

import { useMemo, useState } from "react";
import { diffLines } from "diff";
import { useMutation, useQuery } from "@tanstack/react-query";
import { accessDenied, useAdminSession, useAdminValue, type Operation } from "@/app/admin/admin-session";
import { apiFetch } from "@/lib/api";
import { buildsPath, checkpointsPath, type BuildCheckpoint, type DraftFiles, type PuzzlerBuild } from "@/lib/puzzler-api";
import { OptionalBudget, optionalBudgetUsd } from "./optional-budget";

const field = "mt-2 block w-full min-w-0 rounded-md border border-white/20 bg-surface-raised px-3 py-2 text-sm text-white focus:outline-cyan-300";
const button = "influence-button-secondary rounded-md px-4 py-2 text-sm";
const denial = <p role="alert">Access to this source has changed. Refresh to check your permissions.</p>;

export function BuildCheckpoints({build, canResume, onAccepted}: {
  build: PuzzlerBuild; canResume: boolean; onAccepted: (build: PuzzlerBuild) => Promise<void>;
}) {
  const session = useAdminSession();
  const path = checkpointsPath(build.id);
  const operationKey = `operation:${path}`;
  const [submission] = useAdminValue<Operation | null>(operationKey, null);
  const unknown = submission?.phase === "unknown";
  const [open, setOpen] = useState(unknown);
  const [attempt, setAttempt] = useAdminValue<number | null>(`ui:${path}`, null);
  const list = useQuery({
    queryKey: ["admin", session.scope, path], enabled: open, gcTime: 0, retry: false,
    queryFn: ({signal}) => session.read<{checkpoints: BuildCheckpoint[]}>(path, signal),
  });
  const checkpoints = list.data?.checkpoints ?? [];
  const selected = checkpoints.find(draft => draft.attempt === attempt) ?? checkpoints.at(-1);
  const previous = checkpoints.findLast(draft => selected && draft.attempt < selected.attempt);
  const resume = useMutation({
    mutationFn: async (payload: Record<string, unknown>) => {
      if (!selected && !unknown) throw new Error("Choose a saved submission to resume.");
      const result = await session.execute<PuzzlerBuild>(operationKey, `${path}/${selected?.attempt}/resume`,
        payload, true, {accessResource: buildsPath});
      if (result && session.active) await onAccepted(result);
    },
  });
  if (accessDenied(list.error) || accessDenied(resume.error)) return denial;
  return <section className="space-y-4 border-t border-white/10 pt-4 text-sm">
    <button className={button} aria-expanded={open} disabled={resume.isPending || unknown}
      onClick={() => setOpen(!open)}>{open ? "Close saved submissions" : "Inspect saved submissions"}</button>
    {open && <>
      {list.isPending && <p role="status">Loading saved submissions…</p>}
      {list.isError && <p role="alert">{list.error.message} <button className="underline" onClick={() => void list.refetch()}>Retry</button></p>}
      {list.isSuccess && !selected && <p>No source was submitted for this build.</p>}
      {list.isSuccess && selected && <>
        <label className="block max-w-xl">Saved submission
          <select className={field} value={selected.attempt} disabled={resume.isPending || unknown} onChange={e => setAttempt(Number(e.target.value))}>
            {checkpoints.map(c => <option key={c.attempt} value={c.attempt}>Submission {c.attempt} · {new Date(c.createdAt).toLocaleString()}</option>)}
          </select>
        </label>
        <SourceReview key={selected.attempt} path={path} current={selected} previous={previous} />
        {canResume && !unknown && <ResumeForm key={`resume-${selected.attempt}`} attempt={selected.attempt} busy={resume.isPending}
          onSubmit={resume.mutate} />}
      </>}
      {unknown && <div role="status" className="space-y-2">
        <p>We couldn’t confirm the new build. Retry the same request to avoid a duplicate charge.</p>
        <button className={button} disabled={resume.isPending} onClick={() => resume.mutate(submission.body)}>Retry same request</button>
      </div>}
      {resume.error && <p role="alert" className="text-red-200">{resume.error.message}</p>}
    </>}
  </section>;
}

function useSource(path: string, attempt?: number) {
  const session = useAdminSession();
  return useQuery({queryKey: ["admin", session.scope, path, attempt], enabled: attempt !== undefined,
    gcTime: 0, retry: false, queryFn: ({signal}) => session.read<DraftFiles>(`${path}/${attempt}`, signal)});
}

function SourceReview({path, current, previous}: {path: string; current: BuildCheckpoint; previous?: BuildCheckpoint}) {
  const session = useAdminSession();
  const saved = useSource(path, current.attempt);
  const [compare, setCompare] = useState(!!previous);
  const earlier = useSource(path, compare ? previous?.attempt : undefined);
  const {added, changed, removed} = current.changes;
  const names = [...current.files, ...(compare ? removed : [])];
  const [file, setFile] = useState(changed[0] ?? added[0] ?? names[0]);
  const selected = names.find(name => name === file) ?? names[0];
  const before = compare ? earlier.data?.files.find(item => item.path === selected)?.content : undefined;
  const after = saved.data?.files.find(item => item.path === selected)?.content;
  const diff = useMemo(() => compare ? diffLines(before ?? "", after ?? "", {timeout: 100}) : null, [compare, before, after]);
  const download = useMutation({mutationFn: async () => {
    const url = `${path}/${current.attempt}/download`;
    const blob = await session.read(url, undefined, () => apiFetch<Blob>(url, {cache: "no-store"}, response => response.blob()));
    if (!session.active) return;
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = `submission-${current.attempt}.draft.zip`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }});
  if ([saved.error, earlier.error, download.error].some(accessDenied)) return denial;
  return <div className="space-y-3">
    <div className="flex flex-wrap items-end gap-3">
      <label className="block min-w-0 basis-full sm:flex-1">Source file
        <select className={field} value={selected} onChange={e => setFile(e.target.value)}>
          {names.map(name => <option key={name} value={name}>{name}{compare &&
            (added.includes(name) ? " · Added" : changed.includes(name) ? " · Changed" : removed.includes(name) ? " · Removed" : "")}</option>)}
        </select>
      </label>
      <button className={button} disabled={download.isPending} onClick={() => download.mutate()}>Download draft ZIP</button>
    </div>
    <p className="text-white/65">Draft source can include hidden rules. Use Export plugin ZIP on a checked version to transfer an installable game.</p>
    {download.error && <p role="alert" className="text-red-200">{download.error.message}</p>}
    {previous && <label className="flex items-center gap-2">
      <input type="checkbox" checked={compare} onChange={e => setCompare(e.target.checked)} /> Compare with submission {previous.attempt}
    </label>}
    {saved.error || compare && earlier.error ?
      <p role="alert">Couldn’t load the saved files. <button className="underline" onClick={() => {
        void saved.refetch(); if (compare) void earlier.refetch();
      }}>Retry</button></p> :
      saved.isPending || compare && earlier.isPending ? <p role="status">Reading files…</p> :
      <pre aria-label="Submission source" className="max-h-96 overflow-auto rounded-md border border-white/15 bg-black/60 p-3 text-xs leading-relaxed">
        {!compare ? after : diff ? diff.map((hunk, index) =>
          <span key={index} className={hunk.added ? "bg-emerald-950 text-emerald-100" : hunk.removed ? "bg-red-950 text-red-100" : "text-white/75"}>
            {hunk.value.replace(/^./gm, char => (hunk.added ? "+ " : hunk.removed ? "− " : "  ") + char)}
          </span>) : "This comparison is too large to display. Turn off comparison to inspect the file."}
      </pre>}
  </div>;
}

function ResumeForm({attempt, busy, onSubmit}: {attempt: number; busy: boolean; onSubmit: (payload: Record<string, unknown>) => void}) {
  const [feedback, setFeedback] = useState(""), [budget, setBudget] = useState(""), [attempts, setAttempts] = useState(2);
  const [error, setError] = useState("");
  return <form aria-label="Resume from submission" onSubmit={e => {
    e.preventDefault();
    try {
      setError("");
      onSubmit({requestId: crypto.randomUUID(), feedback: feedback.trim() || undefined,
        maxBuildAttempts: attempts, maxBuildCostUsd: optionalBudgetUsd(budget, "build")});
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Check the build settings."); }
  }}>
    <fieldset disabled={busy} className="min-w-0 space-y-3">
      <label className="block">Repair instructions (optional)
        <textarea rows={3} className={field} maxLength={8000} value={feedback} onInput={e => setFeedback(e.currentTarget.value)} />
      </label>
      <div className="grid gap-3 sm:grid-cols-2">
        <label>Max submissions
          <select className={field} value={attempts} onChange={e => setAttempts(Number(e.target.value))}>
            {[1, 2, 3].map(n => <option key={n}>{n}</option>)}
          </select>
        </label>
        <OptionalBudget label="Build budget · USD" value={budget} onChange={setBudget} />
      </div>
      <p className="text-white/70">Start a new paid Codex build with the same rules and independent checks. The last call can exceed the token budget. Sandbox fees are separate.</p>
      {error && <p role="alert" className="text-red-200">{error}</p>}
      <button className="influence-button-primary rounded-md px-4 py-2 font-medium">{busy ? "Submitting…" : `Resume from submission ${attempt}`}</button>
    </fieldset>
  </form>;
}
