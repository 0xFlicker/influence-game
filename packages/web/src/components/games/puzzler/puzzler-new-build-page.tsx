"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { accessDenied, useAdminSession } from "@/app/admin/admin-session";
import { apiFetch } from "@/lib/api";
import {
  buildsPath,
  getPuzzlerLibrary,
  versionBriefPath,
  type PuzzlerBuild,
  type PuzzlerBuildList,
  type PuzzlerBuildRequest,
  type PuzzlerVersionBrief,
} from "@/lib/puzzler-api";
import { BuildForm, buildDraft, buildRequest, type BuildDraft } from "./build-form";

export function PuzzlerNewBuildPage() {
  const session = useAdminSession();
  const client = useQueryClient();
  const router = useRouter();
  const params = useSearchParams();
  const baseDigest = params.get("base") ?? undefined;

  const library = useQuery({
    queryKey: ["admin", session.scope, "puzzler-library"],
    queryFn: ({ signal }) => getPuzzlerLibrary(signal),
    retry: false,
  });

  const buildsList = useQuery({
    queryKey: ["admin", session.scope, "puzzler-builds"],
    queryFn: ({ signal }) => apiFetch<PuzzlerBuildList>(buildsPath, { signal, cache: "no-store" }),
    retry: false,
  });

  const baseBrief = useQuery({
    queryKey: ["admin", session.scope, "puzzler-version-brief", baseDigest],
    enabled: Boolean(baseDigest),
    queryFn: ({ signal }) => apiFetch<PuzzlerVersionBrief>(versionBriefPath(baseDigest!), { signal }),
    retry: false,
  });

  const [draftOverride, setDraftOverride] = useState<BuildDraft | null>(null);
  const [error, setError] = useState<string | null>(null);

  const versions = useMemo(() => library.data?.versions ?? [], [library.data?.versions]);
  const baseVersion = baseDigest ? versions.find(v => v.digest === baseDigest) : undefined;

  const defaultDraft = useMemo(() => {
    if (!buildsList.data) return null;
    if (baseDigest && !baseBrief.data) return null;
    const base = baseDigest && baseBrief.data
      ? {
          digest: baseDigest,
          name: baseVersion ? `${baseVersion.title} v${baseVersion.version}` : baseDigest.slice(7, 15),
          source: baseBrief.data,
        }
      : undefined;
    return buildDraft(base, undefined, buildsList.data.defaultModels, buildsList.data.defaultReasoning);
  }, [buildsList.data, baseDigest, baseBrief.data, baseVersion]);

  const draft = draftOverride ?? defaultDraft;
  const setDraft = setDraftOverride;

  const submitMutation = useMutation({
    mutationFn: async (request: PuzzlerBuildRequest) => {
      return await apiFetch<PuzzlerBuild>(buildsPath, {
        method: "POST",
        body: JSON.stringify(request),
      });
    },
    onSuccess: created => {
      void client.invalidateQueries({ queryKey: ["admin", session.scope, "puzzler-builds"] });
      router.push(`/admin/puzzler/builds/${encodeURIComponent(created.id)}`);
    },
    onError: err => {
      setError(err instanceof Error ? err.message : "Could not start build session.");
    },
  });

  const failed = [library, buildsList, baseBrief].filter(q => q.isError);
  if (failed.some(q => accessDenied(q.error))) {
    return (
      <div className="mx-auto max-w-5xl py-6 text-white">
        <p role="alert" className="rounded-lg border border-red-400/30 bg-red-500/10 p-4 text-sm text-red-100">
          Puzzler access changed. Refresh to check your permissions.
        </p>
      </div>
    );
  }

  function handleSubmit() {
    if (!draft) return;
    setError(null);
    try {
      const req = buildRequest(draft);
      submitMutation.mutate(req);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Invalid build settings.");
    }
  }

  return (
    <div className="mx-auto max-w-5xl space-y-5 py-4 text-white">
      <div className="flex items-center gap-3 text-xs text-white/60">
        <Link href="/admin/puzzler" className="hover:text-white">← Puzzler</Link>
        {baseVersion?.slug && (
          <>
            <span>/</span>
            <Link href={`/admin/puzzler/games/${encodeURIComponent(baseVersion.slug)}`} className="hover:text-white">
              {baseVersion.title}
            </Link>
          </>
        )}
      </div>

      {error && (
        <p role="alert" className="rounded-lg border border-red-400/30 bg-red-500/10 px-4 py-3 text-sm text-red-100">
          {error}
        </p>
      )}

      {buildsList.data && !buildsList.data.available && (
        <p className="rounded-lg border border-white/10 bg-white/[0.02] p-6 text-sm text-white/70">
          The Codex game builder is unavailable in this environment. You can still import plugin ZIPs from{" "}
          <Link href="/admin/puzzler" className="text-cyan-100 underline">Puzzler games</Link>.
        </p>
      )}

      {(!draft || (baseDigest && baseBrief.isPending)) && buildsList.data?.available !== false && (
        <p role="status" className="py-8 text-sm text-white/60">Preparing game builder…</p>
      )}

      {draft && buildsList.data?.available && (
        <BuildForm
          draft={draft}
          examples={versions.filter(v => v.status === "qualified")}
          model={buildsList.data.model}
          eligibleModels={buildsList.data.eligibleModels}
          defaultModels={buildsList.data.defaultModels}
          onChange={setDraft}
          onSubmit={handleSubmit}
          submitting={submitMutation.isPending}
          unknown={false}
          onDiscard={() => router.push(baseVersion?.slug ? `/admin/puzzler/games/${encodeURIComponent(baseVersion.slug)}` : "/admin/puzzler")}
        />
      )}
    </div>
  );
}
