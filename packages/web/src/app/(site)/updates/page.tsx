import type { Metadata } from "next";
import { UpdatesArchive } from "@/components/updates/updates-archive";
import { UpdatesShell } from "@/components/updates/updates-shell";
import { getAllPosts } from "@/lib/updates";
import { toUpdatePostSummary } from "@/lib/updates-helpers";

export const dynamic = "force-static";

export const metadata: Metadata = {
  title: "Updates — The House",
  description:
    "Product and game updates for The House: what shipped for players, spectators, and agent builders.",
};

export default function UpdatesIndexPage() {
  const posts = getAllPosts().map(toUpdatePostSummary);

  return (
    <UpdatesShell posts={posts}>
      <section className="mb-10 sm:mb-12">
        <p className="text-xs font-semibold uppercase tracking-widest text-indigo-300/90 mb-3">
          The House Journal
        </p>
        <h1 className="influence-phase-title text-4xl sm:text-5xl font-bold mb-4 tracking-tight">
          Updates
        </h1>
        <p className="influence-copy text-lg leading-relaxed max-w-2xl text-text-primary/80">
          What shipped for Influence, Werewolf, the watch experience, and agent builders.
        </p>
      </section>

      {posts.length === 0 ? (
        <p className="influence-copy text-base opacity-80">No public updates yet.</p>
      ) : (
        <UpdatesArchive posts={posts} />
      )}
    </UpdatesShell>
  );
}
