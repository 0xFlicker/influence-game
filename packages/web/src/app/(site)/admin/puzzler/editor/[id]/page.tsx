"use client";

import { useEffect, use } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { getPuzzlerLibrary, getPuzzlerSource } from "@/lib/puzzler-api";
import { presentationStudioPath, type PreviewAudience } from "@/lib/puzzler-replay-paths";
import { groupPuzzlerGames } from "@/components/games/puzzler/puzzler-directory";

export default function PuzzlerEditorRedirectPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const router = useRouter();
  const search = useSearchParams();
  const moment = search.get("moment") ?? undefined;
  const revision = search.get("revision") ?? undefined;
  const rawAudience = search.get("audience");
  const audience: PreviewAudience | undefined = rawAudience === "public" || rawAudience === "combined" ? rawAudience : undefined;

  const sourceQuery = useQuery({
    queryKey: ["admin", "puzzler-editor-redirect", id],
    queryFn: ({ signal }) => getPuzzlerSource(id, "combined", signal),
    retry: false,
  });
  const libraryQuery = useQuery({
    queryKey: ["admin", "puzzler-editor-redirect-library"],
    queryFn: ({ signal }) => getPuzzlerLibrary(signal),
    retry: false,
  });

  useEffect(() => {
    if (!sourceQuery.data || !libraryQuery.data) return;
    const games = groupPuzzlerGames(libraryQuery.data.versions);
    const matchGame = games.find(g => g.versions.some(v => v.digest === sourceQuery.data.versionDigest));
    const slug = matchGame?.slug ?? sourceQuery.data.versionDigest;
    router.replace(presentationStudioPath(slug, {
      version: sourceQuery.data.versionDigest,
      match: id,
      moment,
      revision,
      audience,
    }));
  }, [sourceQuery.data, libraryQuery.data, id, moment, revision, audience, router]);

  if (sourceQuery.isError || libraryQuery.isError) {
    return (
      <div className="mx-auto max-w-2xl space-y-3 py-10 text-sm text-white">
        <p role="alert" className="text-red-200">
          Could not locate this match in the Puzzler library.
        </p>
        <button
          type="button"
          onClick={() => router.replace("/admin/puzzler")}
          className="text-cyan-200 underline"
        >
          Back to Puzzler games
        </button>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-2xl py-10 text-sm text-white/65" role="status">
      Opening Presentation Studio…
    </div>
  );
}
