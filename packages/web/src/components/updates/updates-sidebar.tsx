"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import {
  collectUpdateTags,
  filterUpdatePosts,
  type UpdatePostSummary,
} from "@/lib/updates-helpers";
import { formatUpdateDate } from "./format-update-date";

type UpdatesSidebarProps = {
  posts: readonly UpdatePostSummary[];
  activeSlug?: string;
  /** Mobile places the list after the article; desktop always shows it. */
  className?: string;
};

export function UpdatesSidebar({
  posts,
  activeSlug,
  className = "",
}: UpdatesSidebarProps) {
  const [query, setQuery] = useState("");
  const [selectedTag, setSelectedTag] = useState<string | null>(null);

  const topTags = useMemo(() => collectUpdateTags(posts).slice(0, 6), [posts]);
  const filtered = useMemo(
    () => filterUpdatePosts(posts, { tag: selectedTag, query }),
    [posts, selectedTag, query],
  );
  const isFiltered = Boolean(selectedTag || query.trim());

  return (
    <aside className={`flex flex-col min-h-0 ${className}`.trim()} aria-label="All updates">
      <div className="space-y-3 pb-4 border-b border-white/[0.08]">
        <div className="flex items-center justify-between gap-2">
          <p className="influence-table-header text-[11px] uppercase tracking-wider font-semibold text-text-secondary">
            All updates
          </p>
          <span className="text-[11px] text-text-secondary/80 tabular-nums">
            {isFiltered ? `${filtered.length}/${posts.length}` : posts.length}
          </span>
        </div>

        <div className="relative">
          <svg
            aria-hidden="true"
            viewBox="0 0 20 20"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.75"
            className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-text-secondary"
          >
            <circle cx="9" cy="9" r="5.5" />
            <path d="m13.5 13.5 3.5 3.5" strokeLinecap="round" />
          </svg>
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter updates..."
            aria-label="Filter updates"
            className="w-full rounded-lg border border-white/10 bg-white/[0.03] py-1.5 pl-8 pr-7 text-xs text-text-primary placeholder:text-text-secondary/70 focus:border-indigo-400/55 focus:bg-white/[0.05] focus:outline-none transition-colors"
          />
          {query ? (
            <button
              type="button"
              onClick={() => setQuery("")}
              aria-label="Clear filter"
              className="absolute right-2 top-1/2 -translate-y-1/2 text-[11px] text-text-secondary hover:text-text-primary"
            >
              ×
            </button>
          ) : null}
        </div>

        {topTags.length > 0 ? (
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="Filter updates by topic">
            {topTags.map(({ tag }) => {
              const active = selectedTag === tag;
              return (
                <button
                  key={tag}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setSelectedTag(active ? null : tag)}
                  className={`rounded-full border px-2 py-0.5 text-[11px] transition-colors ${
                    active
                      ? "border-indigo-400/60 bg-indigo-500/20 text-indigo-100"
                      : "border-white/10 bg-white/[0.02] text-text-secondary hover:border-white/25 hover:text-text-primary"
                  }`}
                >
                  {tag}
                </button>
              );
            })}
          </div>
        ) : null}
      </div>

      {filtered.length === 0 ? (
        <div className="py-6 text-center space-y-2">
          <p className="text-xs text-text-secondary">No matching updates.</p>
          {isFiltered ? (
            <button
              type="button"
              onClick={() => {
                setQuery("");
                setSelectedTag(null);
              }}
              className="text-xs text-indigo-300 hover:underline"
            >
              Reset filter
            </button>
          ) : null}
        </div>
      ) : (
        <ul className="house-scrollbar list-none p-0 m-0 pt-3 pr-2 space-y-1.5 overflow-y-auto max-h-[calc(100vh-18rem)]">
          {filtered.map((post) => {
            const active = post.slug === activeSlug;
            return (
              <li key={post.slug}>
                <Link
                  href={`/updates/${post.slug}`}
                  className={`block rounded-xl border px-3.5 py-3 transition-colors ${
                    active
                      ? "border-indigo-400/45 bg-indigo-500/[0.09] shadow-sm"
                      : "border-transparent hover:border-white/10 hover:bg-white/[0.03]"
                  }`}
                  aria-current={active ? "page" : undefined}
                >
                  <p className="text-[10.5px] uppercase tracking-wider text-text-secondary/80 mb-1">
                    {formatUpdateDate(post.date, "short")}
                  </p>
                  <p
                    className={`text-[13.5px] font-medium leading-snug mb-1 ${
                      active ? "text-white" : "text-text-primary/90"
                    }`}
                  >
                    {post.title}
                  </p>
                  <p className="text-xs leading-relaxed line-clamp-2 text-text-secondary">
                    {post.summary}
                  </p>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </aside>
  );
}
