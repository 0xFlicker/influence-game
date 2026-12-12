"use client";

import { useEffect, useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useAdminSession, useAdminValue, type Operation } from "@/app/admin/admin-session";
import { buildPath, buildsPath, canPlayPuzzlerVersion, versionBriefPath, type PuzzlerBuild, type PuzzlerBuildList, type PuzzlerVersion, type PuzzlerVersionBrief } from "@/lib/puzzler-api";
import { buildDraft, BuildForm, buildRequest, Rules, type BuildDraft } from "./build-form";
import { BuildCheckpoints } from "./build-checkpoints";

const stageLabels = {
  designing: "Designing rules", specifying_tests: "Writing independent checks", authoring: "Codex is building the game",
  compiling: "Compiling submission", checking: "Running independent checks", review_ready: "Ready for review",
  needs_revision: "Needs revision", failed: "Build failed", interrupted: "Stopping Codex", cancelled: "Cancelled",
} satisfies Record<PuzzlerBuild["stage"], string>;
const active = (build: PuzzlerBuild) => ["designing", "specifying_tests", "authoring", "compiling", "checking", "interrupted"].includes(build.stage);
const primary = "influence-button-primary rounded-md px-4 py-2 text-sm font-medium";
const secondary = "influence-button-secondary rounded-md px-4 py-2 text-sm";
const submitKey = `operation:${buildsPath}`;
const trackedKey = `ui:${buildsPath}`;
const cost = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 4 });
const versionLabel = (version: PuzzlerVersion) => `${version.title} v${version.version}`;

export function GameBuilder({ version, versions, onSetup }: {
  version?: PuzzlerVersion; versions: PuzzlerVersion[]; onSetup: (digest: string) => Promise<void>;
}) {
  const session = useAdminSession(), client = useQueryClient();
  const [draft, setDraft] = useAdminValue<BuildDraft | null>(`draft:${buildsPath}`, null);
  const [submission] = useAdminValue<Operation | null>(submitKey, null);
  const [tracked, setTracked] = useAdminValue<string>(trackedKey, "");
  const [denied] = useAdminValue(`access-denied:${buildsPath}`, false);
  const key = ["admin", session.scope, buildsPath];
  const history = useQuery({
    queryKey: key, enabled: !denied, retry: false,
    queryFn: async ({signal}) => {
      // Each history entry loads the saved prompt, rules and checkpoint from object storage.
      // While work is running, only request the jobs that can still change.
      const previous = client.getQueryData<PuzzlerBuildList>(key);
      if (previous?.builds.some(active)) {
        const builds = await Promise.all(previous.builds.map(build =>
          active(build) ? session.read<PuzzlerBuild>(buildPath(build.id), signal) : build));
        return { ...previous, builds };
      }
      const list = await session.read<PuzzlerBuildList>(buildsPath, signal);
      const pinned = session.get<string>(trackedKey);
      if (!pinned || list.builds.some(build => build.id === pinned)) return list;
      const selected = await session.read<PuzzlerBuild>(buildPath(pinned), signal);
      return { ...list, builds: [selected, ...list.builds] };
    },
    refetchInterval: query => !query.state.error && query.state.data?.builds.some(active) ? 3000 : false,
  });
  const list = history.isError || denied ? undefined : history.data;
  const builds = list?.builds ?? [];
  const current = builds.find(build => build.id === tracked) ?? builds.find(active);
  const observed = useRef(new Map<string, string>());
  useEffect(() => {
    if (current && !tracked) setTracked(current.id);
    for (const build of history.data?.builds ?? []) {
      const previous = observed.current.get(build.id);
      observed.current.set(build.id, build.stage);
      if (build.stage === "review_ready" && previous !== "review_ready" && (previous || build.id === tracked)) {
        void client.invalidateQueries({ queryKey: ["admin", session.scope, "puzzler-library"] });
      }
    }
  }, [history.data, client, session.scope, tracked, current, setTracked]);
  const work = useMutation({ mutationFn: (run: () => Promise<void>) => run() });
  const busy = work.isPending || submission?.phase === "submitting";
  const unknown = submission?.phase === "unknown";

  async function track(build: PuzzlerBuild) {
    await client.cancelQueries({ queryKey: key });
    if (!session.active || !list) return;
    client.setQueryData<PuzzlerBuildList>(key, previous => ({
      ...(previous ?? list), builds: [build, ...(previous?.builds ?? builds).filter(item => item.id !== build.id)],
    }));
    setTracked(build.id);
    if (active(build)) void history.refetch();
  }
  function edit(digest?: string, retry?: PuzzlerBuild) {
    work.mutate(async () => {
      const original = versions.find(item => item.digest === digest);
      const base = digest ? {
        digest, name: original ? versionLabel(original) : "saved game",
        source: await session.read<PuzzlerVersionBrief>(versionBriefPath(digest)),
      } : undefined;
      setDraft(buildDraft(base, retry));
    });
  }
  function submit() {
    if (!draft || busy) return;
    work.mutate(async () => {
      // On an ambiguous response AdminSession replays the exact request, including its paid-work ID.
      const result = await session.execute<PuzzlerBuild>(submitKey, buildsPath, { ...buildRequest(draft) });
      if (result) { await track(result); setDraft(null); }
    });
  }
  function cancel(build: PuzzlerBuild) {
    work.mutate(async () => {
      const url = `${buildPath(build.id)}/cancel`;
      const result = await session.execute<PuzzlerBuild>(`operation:${url}`, url, {}, true, { accessResource: buildsPath });
      if (result) await track(result);
    });
  }
  if (denied) return <p role="alert">Access to game builds has changed. Refresh to check your permissions.</p>;
  if (history.error) return <div className="flex flex-wrap items-center gap-3">
    <p role="alert" className="text-red-200">{history.error.message}</p>
    <button className={secondary} onClick={() => {
      setTracked("");
      void client.resetQueries({ queryKey: key, exact: true });
    }}>Reload builds</button>
  </div>;
  if (!list) return <p className="text-sm text-white/65" role="status">Loading builds…</p>;

  return <section aria-label="Game creation" className="space-y-4">
    {!!list.unreadable && <p role="status" className="text-sm text-amber-100">
      {list.unreadable === 1 ? "One failed build could not load its saved inputs." : `${list.unreadable} failed builds could not load their saved inputs.`}
    </p>}
    {!list.available && <p className="text-sm text-white/70">The game builder is unavailable here. You can still import a plugin ZIP.</p>}
    {list.available && draft && <BuildForm draft={draft} examples={versions.filter(v => v.status === "qualified")}
      model={list.model} onChange={setDraft} onSubmit={submit}
      submitting={busy} unknown={unknown} onDiscard={() => { work.reset(); setDraft(null); }} />}
    {!draft && <div className="flex flex-wrap items-center gap-3">
      {list.available && <>
        <button className={primary} disabled={busy} onClick={() => edit()}>Create game</button>
        {version && <button className={`${secondary} max-w-full break-words`} disabled={busy} onClick={() => edit(version.digest)}>
          Revise rules · {versionLabel(version)}
        </button>}
      </>}
      {!!builds.length && <label className="flex min-w-0 max-w-full flex-wrap items-center gap-2 text-sm text-white/75 md:ml-auto">
        My builds
        <select aria-label="My builds" disabled={busy} className="min-w-0 max-w-full truncate rounded-md border border-white/20 bg-surface-raised px-3 py-2 text-white sm:max-w-80"
          value={current?.id ?? ""} onChange={event => { work.reset(); setTracked(event.target.value); }}>
          <option value="">Recent builds ({builds.length})</option>
          {builds.map(build => <option key={build.id} value={build.id}>
            {build.title || build.brief.slice(0, 45)} · {stageLabels[build.stage]} · {new Date(build.createdAt).toLocaleString()}
          </option>)}
        </select>
      </label>}
    </div>}
    {unknown && <p role="status" className="text-amber-100">We couldn’t confirm this build. Retry the same request to avoid a duplicate charge.</p>}
    {work.error && <p role="alert" className="break-words text-red-200">{work.error.message}</p>}
    {current && !draft && <BuildReview key={current.id} build={current} version={versions.find(item => item.digest === current.versionDigest)}
      available={list.available} busy={busy}
      onEdit={() => edit(current.baseVersionDigest, current)} onCancel={() => cancel(current)} onAccepted={track}
      onSetup={digest => work.mutate(() => onSetup(digest))} />}
  </section>;
}

function BuildReview({ build, version, available, busy, onEdit, onCancel, onSetup, onAccepted }: {
  build: PuzzlerBuild; version?: PuzzlerVersion; available: boolean; busy: boolean; onEdit: () => void; onCancel: () => void; onSetup: (digest: string) => void;
  onAccepted: (build: PuzzlerBuild) => Promise<void>;
}) {
  const ready = build.stage === "review_ready" && build.versionDigest;
  const playable = canPlayPuzzlerVersion(version);
  const { outcome } = build;
  return <article className="influence-panel space-y-3 break-words rounded-xl p-4 sm:p-6">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="text-xl font-medium">{version ? versionLabel(version) : build.title || (build.baseVersionDigest ? "Rules revision" : "New game")}</h2>
      <p className="text-sm text-cyan-100" role="status">{stageLabels[build.stage]}</p>
    </div>
    {build.stage === "authoring" && <p className="text-sm text-white/75">
      {build.attempt > 0
        ? "Codex can use the check results to repair the game in the same workspace."
        : "Codex can edit the source, run scenarios and inspect previews in its sandbox."}
      {" "}Allow up to 30 minutes for the full Codex session.
    </p>}
    <p className="text-sm text-white/70">
      {build.seatCount} players · {outcome.kind === "ranking" ? "Full ranking" : `${outcome.direction === "top" ? "Top" : "Bottom"} ${outcome.count}`}
      {(build.stage === "authoring" || build.attempt > 0) && ` · Submissions ${build.attempt}/${build.maxBuildAttempts}`}
      {" · "}{cost.format(build.estimatedCostUsd)} estimated token cost{build.maxBuildCostUsd !== undefined && ` · ${cost.format(build.maxBuildCostUsd)} soft limit`}
      {build.unpricedAttempts > 0 && <span className="text-amber-100"> · {build.unpricedAttempts} unpriced {build.unpricedAttempts === 1 ? "call" : "calls"}</span>}
      {" · "}Sandbox fee excluded
    </p>
    <details className="text-sm text-white/75"><summary className="cursor-pointer">{build.baseVersionDigest ? "Revision feedback" : "Submitted prompt"}</summary>
      <p className="mt-2 whitespace-pre-wrap">{build.brief}</p>
    </details>
    {build.resume && <details className="text-sm text-white/75">
      <summary className="cursor-pointer">Resumed from submission {build.resume.attempt}</summary>
      <p className="mt-2">The rules and independent checks are unchanged.</p>
      {build.resume.feedback && <p className="mt-2 whitespace-pre-wrap">{build.resume.feedback}</p>}
    </details>}
    {build.diagnostic && <p className="whitespace-pre-wrap text-sm text-amber-100">{build.diagnostic}</p>}
    {build.changes && <BuildChanges changes={build.changes} />}
    {build.rules?.length ? <div><h3 className="font-medium">Rules</h3><Rules rules={build.rules} /></div> : null}
    {!!build.checks?.length && <details className="text-sm text-white/80">
      <summary className="cursor-pointer text-cyan-100">Independent checks · {build.checks.length}</summary>
      <ul className="mt-2 divide-y divide-white/10">
        {build.checks.map(check => <li key={check.id} className="space-y-1.5 py-3">
          <h4 className="font-medium text-white">{check.id}</h4>
          {check.rules.map((rule, i) => <p key={i}>{rule}</p>)}
          <p className="text-white/65">{check.steps.join(" → ")}</p>
        </li>)}
      </ul>
    </details>}
    {!active(build) && build.attempt > 0 &&
      <BuildCheckpoints build={build} canResume={available && ["needs_revision", "failed", "cancelled"].includes(build.stage)} onAccepted={onAccepted} />}
    {build.stage === "interrupted" ? null : active(build) ? <button className={secondary} disabled={busy} onClick={onCancel}>Cancel build</button>
      : ready ? <div className="flex flex-wrap items-center gap-3">
        <button className={primary} disabled={busy} onClick={() => onSetup(ready)}>
          {!playable ? "Review rule checks" : version?.status === "qualified" ? "Set up match" : "Set up playtest"}
        </button>
        <p className="text-sm text-white/70">{playable
          ? "Independent checks passed. Choose the cast and models before starting play."
          : "This version needs a current rules check before play."}</p>
      </div> : available && <button className={secondary} disabled={busy} onClick={onEdit}>Edit and retry</button>}
  </article>;
}

function BuildChanges({ changes }: { changes: NonNullable<PuzzlerBuild["changes"]> }) {
  const { rules, checks } = changes;
  const total = checks.added.length + checks.changed.length + checks.removed.length;
  return <details className="border-y border-white/10 py-3 text-sm text-white/80">
    <summary className="cursor-pointer text-cyan-100">
      Compare with original · {rules.length} {rules.length === 1 ? "rule" : "rules"} · {total} {total === 1 ? "test" : "tests"}
    </summary>
    <ol className="divide-y divide-white/10">
      {rules.map(({ before, after }, index) => <li key={index} className="space-y-2 py-3">
        {before !== undefined && <p><strong className="mr-2 text-amber-100">{after === undefined ? "Removed rule" : "Before"}</strong>{before}</p>}
        {after !== undefined && <p><strong className="mr-2 text-emerald-100">{before === undefined ? "New rule" : "After"}</strong>{after}</p>}
      </li>)}
    </ol>
    {!rules.length && <p className="mt-2">Rule text is unchanged.</p>}
    {total ? <dl className="mt-2 space-y-2">
      {(["added", "changed", "removed"] as const).map(kind => checks[kind].length > 0 && <div key={kind} className="flex flex-wrap items-center gap-2">
        <dt>Tests {kind}</dt>
        {checks[kind].map(id => <dd key={id} className="max-w-full rounded bg-white/10 px-2 py-0.5 font-mono text-xs">{id}</dd>)}
      </div>)}
    </dl> : <p className="mt-2">Independent tests are unchanged.</p>}
  </details>;
}
