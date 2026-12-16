"use client";

import { useMemo, useState } from "react";
import { diffLines } from "diff";
import { useMutation, useQuery } from "@tanstack/react-query";
import { accessDenied, useAdminSession, useAdminValue, type Operation } from "@/app/admin/admin-session";
import { HouseSelect, type HouseSelectOption } from "@/components/house-select";
import { apiFetch } from "@/lib/api";
import { buildsPath, checkpointsPath, type BuildCheckpoint, type DraftFiles, type PuzzlerBuild } from "@/lib/puzzler-api";
import { DEFAULT_WORKSPACE_MINUTES, workspaceTimeoutOptions } from "./build-form";
import { OptionalBudget, optionalBudgetUsd } from "./optional-budget";

const textareaClass = "mt-2 block w-full min-w-0 rounded-md border border-white/20 bg-surface-raised px-3 py-2 text-sm text-white focus:outline-cyan-300";
const button = "influence-button-secondary rounded-md px-4 py-2 text-sm";
const denial = <p role="alert">Access to this source has changed. Refresh to check your permissions.</p>;

function checkpointKey(checkpoint: BuildCheckpoint): string {
  return checkpoint.key ?? (checkpoint.kind === "wip" ? "wip" : String(checkpoint.attempt));
}

function checkpointLabel(checkpoint: BuildCheckpoint): string {
  return checkpoint.kind === "wip" ? "WIP Snapshot" : `Submission ${checkpoint.attempt}`;
}

export function BuildCheckpoints({ build, canResume, defaultOpen = false, onAccepted }: {
  build: PuzzlerBuild;
  canResume: boolean;
  defaultOpen?: boolean;
  onAccepted: (build: PuzzlerBuild) => Promise<void>;
}) {
  const session = useAdminSession();
  const path = checkpointsPath(build.id);
  const operationKey = `operation:${path}`;
  const [submission] = useAdminValue<Operation | null>(operationKey, null);
  const unknown = submission?.phase === "unknown";
  const [open, setOpen] = useState(unknown || defaultOpen);
  const [selectedKey, setSelectedKey] = useAdminValue<string | null>(`ui:${path}`, null);
  const list = useQuery({
    queryKey: ["admin", session.scope, path], enabled: open, gcTime: 0, retry: false,
    queryFn: ({ signal }) => session.read<{ checkpoints: BuildCheckpoint[] }>(path, signal),
  });
  const checkpoints = list.data?.checkpoints ?? [];
  const selected = checkpoints.find(draft => checkpointKey(draft) === selectedKey) ?? checkpoints.at(-1);
  const selectedIdx = selected ? checkpoints.findIndex(item => checkpointKey(item) === checkpointKey(selected)) : -1;
  const previous = selectedIdx > 0 ? checkpoints[selectedIdx - 1] : undefined;
  const resume = useMutation({
    mutationFn: async (payload: Record<string, unknown>) => {
      if (!selected && !unknown) throw new Error("Choose a saved checkpoint to resume.");
      const targetKey = selected ? checkpointKey(selected) : "1";
      const result = await session.execute<PuzzlerBuild>(operationKey, `${path}/${encodeURIComponent(targetKey)}/resume`,
        payload, true, { accessResource: buildsPath });
      if (result && session.active) await onAccepted(result);
    },
  });
  if (accessDenied(list.error) || accessDenied(resume.error)) return denial;

  const checkpointOptions: HouseSelectOption[] = checkpoints.map(c => ({
    value: checkpointKey(c),
    label: checkpointLabel(c),
    badge: c.kind === "wip" ? "WIP" : "Submitted",
    badgeTone: c.kind === "wip" ? "amber" : "emerald",
    detail: `${c.files.length} files · ${new Date(c.createdAt).toLocaleString()}`,
  }));

  return <section className="space-y-4 border-t border-white/10 pt-4 text-sm">
    {!defaultOpen && (
      <button type="button" className={button} aria-expanded={open} disabled={resume.isPending || unknown}
        onClick={() => setOpen(!open)}>{open ? "Close saved checkpoints" : "Inspect saved checkpoints & WIP snapshots"}</button>
    )}
    {open && <>
      {list.isPending && <p role="status" className="text-white/70">Loading saved checkpoints…</p>}
      {list.isError && <p role="alert" className="text-red-200">{list.error.message} <button type="button" className="underline" onClick={() => void list.refetch()}>Retry</button></p>}
      {list.isSuccess && !selected && <p className="text-white/65">No submitted draft or WIP snapshot was saved for this build yet.</p>}
      {list.isSuccess && selected && <>
        <div className="max-w-xl">
          <HouseSelect
            label="Saved checkpoint"
            value={checkpointKey(selected)}
            options={checkpointOptions}
            disabled={resume.isPending || unknown}
            onChange={value => setSelectedKey(value)}
          />
        </div>
        <SourceReview key={checkpointKey(selected)} path={path} current={selected} previous={previous} />
        {canResume && !unknown && <ResumeForm
          key={`resume-${checkpointKey(selected)}`}
          checkpoint={selected}
          defaultMinutes={build.maxWorkspaceMinutes ?? DEFAULT_WORKSPACE_MINUTES}
          busy={resume.isPending}
          onSubmit={resume.mutate}
        />}
      </>}
      {unknown && <div role="status" className="space-y-2">
        <p>We couldn’t confirm the new build. Retry the same request to avoid a duplicate charge.</p>
        <button type="button" className={button} disabled={resume.isPending} onClick={() => resume.mutate(submission.body)}>Retry same request</button>
      </div>}
      {resume.error && <p role="alert" className="text-red-200">{resume.error.message}</p>}
    </>}
  </section>;
}

function useSource(path: string, key?: string) {
  const session = useAdminSession();
  return useQuery({
    queryKey: ["admin", session.scope, path, key],
    enabled: key !== undefined,
    gcTime: 0,
    retry: false,
    queryFn: ({ signal }) => session.read<DraftFiles>(`${path}/${encodeURIComponent(key!)}`, signal),
  });
}

function SourceReview({ path, current, previous }: { path: string; current: BuildCheckpoint; previous?: BuildCheckpoint }) {
  const session = useAdminSession();
  const currentKey = checkpointKey(current);
  const saved = useSource(path, currentKey);
  const [compare, setCompare] = useState(!!previous);
  const earlier = useSource(path, compare && previous ? checkpointKey(previous) : undefined);
  const { added, changed, removed } = current.changes;
  const names = [...current.files, ...(compare ? removed : [])];
  const [file, setFile] = useState(changed[0] ?? added[0] ?? names[0]);
  const selected = names.find(name => name === file) ?? names[0] ?? "";
  const before = compare ? earlier.data?.files.find(item => item.path === selected)?.content : undefined;
  const after = saved.data?.files.find(item => item.path === selected)?.content;
  const diff = useMemo(() => compare ? diffLines(before ?? "", after ?? "", { timeout: 100 }) : null, [compare, before, after]);
  const download = useMutation({
    mutationFn: async () => {
      const url = `${path}/${encodeURIComponent(currentKey)}/download`;
      const blob = await session.read(url, undefined, () => apiFetch<Blob>(url, { cache: "no-store" }, response => response.blob()));
      if (!session.active) return;
      const link = document.createElement("a");
      link.href = URL.createObjectURL(blob);
      link.download = `checkpoint-${currentKey}.draft.zip`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    },
  });
  if ([saved.error, earlier.error, download.error].some(accessDenied)) return denial;

  const fileOptions: HouseSelectOption[] = names.map(name => ({
    value: name,
    label: name,
    ...(compare && added.includes(name) ? { badge: "Added", badgeTone: "emerald" as const } : {}),
    ...(compare && changed.includes(name) ? { badge: "Changed", badgeTone: "amber" as const } : {}),
    ...(compare && removed.includes(name) ? { badge: "Removed", badgeTone: "red" as const } : {}),
  }));

  return <div className="space-y-3">
    <div className="flex flex-wrap items-end gap-3">
      <div className="min-w-0 basis-full sm:flex-1">
        <HouseSelect
          label="Source file"
          value={selected}
          options={fileOptions}
          onChange={value => setFile(value)}
        />
      </div>
      <button type="button" className={button} disabled={download.isPending} onClick={() => download.mutate()}>Download draft ZIP</button>
    </div>
    <p className="text-xs text-white/65">Draft source can include hidden rules. Use Export plugin ZIP on a checked version to transfer an installable game.</p>
    {download.error && <p role="alert" className="text-red-200">{download.error.message}</p>}
    {previous && <label className="flex items-center gap-2 text-xs text-white/80">
      <input type="checkbox" checked={compare} onChange={e => setCompare(e.target.checked)} /> Compare with {checkpointLabel(previous)}
    </label>}
    {saved.error || (compare && earlier.error) ?
      <p role="alert" className="text-red-200">Couldn’t load the saved files. <button type="button" className="underline" onClick={() => {
        void saved.refetch(); if (compare) void earlier.refetch();
      }}>Retry</button></p> :
      saved.isPending || (compare && earlier.isPending) ? <p role="status" className="text-white/70">Reading files…</p> :
      <pre aria-label="Submission source" className="max-h-96 overflow-auto rounded-md border border-white/15 bg-black/60 p-3 font-mono text-xs leading-relaxed">
        {!compare ? after : diff ? diff.map((hunk, index) =>
          <span key={index} className={hunk.added ? "bg-emerald-950 text-emerald-100" : hunk.removed ? "bg-red-950 text-red-100" : "text-white/75"}>
            {hunk.value.replace(/^./gm, char => (hunk.added ? "+ " : hunk.removed ? "− " : "  ") + char)}
          </span>) : "This comparison is too large to display. Turn off comparison to inspect the file."}
      </pre>}
  </div>;
}

function ResumeForm({ checkpoint, defaultMinutes, busy, onSubmit }: {
  checkpoint: BuildCheckpoint;
  defaultMinutes: number;
  busy: boolean;
  onSubmit: (payload: Record<string, unknown>) => void;
}) {
  const [feedback, setFeedback] = useState("");
  const [budget, setBudget] = useState("");
  const [attempts, setAttempts] = useState(2);
  const [workspaceMinutes, setWorkspaceMinutes] = useState(defaultMinutes);
  const [error, setError] = useState("");

  const attemptOptions: HouseSelectOption[] = [1, 2, 3].map(n => ({ value: String(n), label: `${n} ${n === 1 ? "submission" : "submissions"}` }));

  return <form aria-label="Resume from checkpoint" className="rounded-lg border border-white/10 bg-white/[0.02] p-4" onSubmit={e => {
    e.preventDefault();
    try {
      setError("");
      onSubmit({
        requestId: crypto.randomUUID(),
        feedback: feedback.trim() || undefined,
        maxBuildAttempts: attempts,
        maxWorkspaceMinutes: workspaceMinutes,
        maxBuildCostUsd: optionalBudgetUsd(budget, "build"),
      });
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Check the build settings."); }
  }}>
    <fieldset disabled={busy} className="min-w-0 space-y-3">
      <label className="block text-xs font-medium text-white/80">Repair instructions (optional)
        <textarea rows={3} className={textareaClass} maxLength={8000} value={feedback} onInput={e => setFeedback(e.currentTarget.value)}
          placeholder="Describe what to fix or continue from this saved checkpoint." />
      </label>
      <div className="grid gap-3 sm:grid-cols-3">
        <HouseSelect
          label="Max submissions"
          value={String(attempts)}
          options={attemptOptions}
          disabled={busy}
          onChange={value => setAttempts(Number(value))}
        />
        <HouseSelect
          label="Workspace window"
          value={String(workspaceMinutes)}
          options={workspaceTimeoutOptions}
          disabled={busy}
          onChange={value => setWorkspaceMinutes(Number(value))}
        />
        <OptionalBudget label="Build budget · USD" value={budget} onChange={setBudget} />
      </div>
      <p className="text-xs text-white/65">Starts a fresh Codex build seeded with this checkpoint’s files while preserving frozen rules, checks, and generated custom rooms.</p>
      {error && <p role="alert" className="text-red-200">{error}</p>}
      <button type="submit" className="influence-button-primary rounded-md px-4 py-2 text-sm font-medium">
        {busy ? "Submitting…" : `Fork fresh build from ${checkpointLabel(checkpoint)}`}
      </button>
    </fieldset>
  </form>;
}
