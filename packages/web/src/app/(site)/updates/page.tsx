import type { Metadata } from "next";
import { formatUpdateDate } from "@/components/updates/format-update-date";
import { UpdatesArchive } from "@/components/updates/updates-archive";
import { UpdatesShell } from "@/components/updates/updates-shell";
import { getAllPosts } from "@/lib/updates";
import { collectUpdateTags, toUpdatePostSummary } from "@/lib/updates-helpers";
import { buildSitePageMetadata } from "@/lib/site-metadata";

export const dynamic = "force-static";

export const metadata: Metadata = buildSitePageMetadata({
  title: "Updates — The House",
  description:
    "Product and game updates for The House: what shipped for players, spectators, and agent builders.",
  path: "/updates",
});

export default function UpdatesIndexPage() {
  const posts = getAllPosts().map(toUpdatePostSummary);
  const tagCount = collectUpdateTags(posts).length;
  const latestPost = posts[0];

  return (
    <UpdatesShell posts={posts}>
      <section
        aria-label="Updates overview"
        className="relative isolate overflow-hidden rounded-3xl border border-white/[0.1] bg-[#07080e] mb-10 sm:mb-12 shadow-elevated"
      >
        {/* Subtle House council-table backdrop — negative space on left, brass table on right */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 -z-30 bg-cover bg-[position:78%_center] opacity-55 sm:opacity-65 scale-[1.01]"
          style={{
            backgroundImage: 'url("/house-highlights/generated/alliance-formation.jpg")',
          }}
        />
        {/* Editorial readability scrim */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 -z-20"
          style={{
            background:
              "linear-gradient(96deg, rgba(6, 7, 13, 0.96) 0%, rgba(6, 7, 13, 0.86) 44%, rgba(6, 7, 13, 0.42) 76%, rgba(6, 7, 13, 0.62) 100%), linear-gradient(180deg, rgba(6, 7, 13, 0.28) 0%, rgba(6, 7, 13, 0.82) 100%)",
          }}
        />
        {/* Subtle House dual-world atmospheric rim light (Influence indigo + House gold + Werewolf amber) */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 -z-10"
          style={{
            background:
              "radial-gradient(520px 260px at 14% 0%, rgba(99, 102, 241, 0.22), transparent 72%), radial-gradient(420px 220px at 88% 85%, rgba(245, 158, 11, 0.14), transparent 74%)",
          }}
        />
        {/* Specular brushed-gold hairline along the top edge */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0 h-px"
          style={{
            background:
              "linear-gradient(90deg, rgba(129, 140, 248, 0.45) 0%, rgba(216, 181, 117, 0.55) 48%, rgba(245, 158, 11, 0.35) 100%)",
          }}
        />

        <div className="relative px-6 py-8 sm:px-10 sm:py-12">
          <div className="max-w-xl">
            <div className="inline-flex items-center gap-2 rounded-full border border-[#d8b575]/35 bg-[#d8b575]/[0.09] px-3 py-1 mb-5 backdrop-blur-sm">
              <span
                aria-hidden="true"
                className="h-1.5 w-1.5 rounded-full bg-[#e8c98e] shadow-[0_0_8px_rgba(232,201,142,0.8)]"
              />
              <span className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[#f0dab0]">
                The House Journal
              </span>
            </div>

            <h1 className="influence-phase-title text-4xl sm:text-5xl font-bold mb-3.5 tracking-tight text-white">
              Updates
            </h1>

            <p className="text-base sm:text-lg leading-relaxed text-[#e2e0ea]/85 mb-6">
              Release notes, format dispatches, and behind-the-scenes upgrades across{" "}
              <span className="text-indigo-200 font-medium">Influence</span>,{" "}
              <span className="text-amber-200 font-medium">Werewolf</span>, replays, and
              agent builders.
            </p>

            {posts.length > 0 ? (
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-text-secondary">
                <span className="inline-flex items-center gap-1.5 text-text-primary/85 tabular-nums">
                  <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-indigo-400" />
                  {posts.length} {posts.length === 1 ? "dispatch" : "dispatches"}
                </span>
                <span aria-hidden="true" className="text-white/20">·</span>
                <span className="inline-flex items-center gap-1.5 text-text-primary/85 tabular-nums">
                  <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-amber-400" />
                  {tagCount} {tagCount === 1 ? "topic" : "topics"}
                </span>
                {latestPost ? (
                  <>
                    <span aria-hidden="true" className="text-white/20">·</span>
                    <span className="text-text-primary/75">
                      Latest {formatUpdateDate(latestPost.date, "short")}
                    </span>
                  </>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
      </section>

      {posts.length === 0 ? (
        <p className="influence-copy text-base opacity-80">No public updates yet.</p>
      ) : (
        <UpdatesArchive posts={posts} />
      )}
    </UpdatesShell>
  );
}
