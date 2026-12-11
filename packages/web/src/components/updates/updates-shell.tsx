import type { ReactNode } from "react";
import Link from "next/link";
import { Nav } from "@/components/nav";
import type { UpdatePostSummary } from "@/lib/updates-helpers";
import { UpdatesSidebar } from "./updates-sidebar";

type UpdatesShellProps = {
  posts: readonly UpdatePostSummary[];
  /** When set, this is an article page: desktop sidebar + back link. */
  activeSlug?: string;
  children: ReactNode;
};

/**
 * Updates layout:
 * - Index: generous single-column archive with search, tag index, featured post, and grid
 * - Article (desktop): sticky left archive rail with search/tag filter + spacious reading column
 * - Article (mobile): article first, searchable archive below
 */
export function UpdatesShell({
  posts,
  activeSlug,
  children,
}: UpdatesShellProps) {
  const isArticle = Boolean(activeSlug);

  return (
    <div className="influence-page min-h-screen flex flex-col">
      <Nav />

      <div
        className={`flex-1 w-full mx-auto px-5 sm:px-8 lg:px-10 py-10 sm:py-14 ${
          isArticle ? "max-w-7xl" : "max-w-5xl"
        }`}
      >
        {isArticle ? (
          <div className="lg:grid lg:grid-cols-[18.5rem_minmax(0,1fr)] xl:grid-cols-[20rem_minmax(0,1fr)] lg:gap-14 xl:gap-16 lg:items-start">
            <div className="hidden lg:flex lg:flex-col lg:sticky lg:top-24 lg:border-r lg:border-white/[0.07] lg:pr-6">
              <p className="mb-4">
                <Link
                  href="/updates"
                  className="inline-flex items-center gap-1.5 text-sm font-medium text-indigo-300 hover:text-indigo-200 transition-colors"
                >
                  ← All updates
                </Link>
              </p>
              <UpdatesSidebar posts={posts} activeSlug={activeSlug} />
            </div>

            <div className="min-w-0 max-w-3xl">{children}</div>

            <div className="mt-16 border-t border-white/10 pt-10 lg:hidden">
              <UpdatesSidebar posts={posts} activeSlug={activeSlug} />
            </div>
          </div>
        ) : (
          <div className="min-w-0">{children}</div>
        )}
      </div>
    </div>
  );
}
