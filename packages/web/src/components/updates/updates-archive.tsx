"use client";

import { useMemo, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import {
  collectUpdateTags,
  filterUpdatePosts,
  type UpdatePostSummary,
} from "@/lib/updates-helpers";
import { formatUpdateDate } from "./format-update-date";

type UpdatesArchiveProps = {
  posts: readonly UpdatePostSummary[];
};

const SEARCH_CHANGE_EVENT = "house-updates-search-change";

function subscribeLocationSearch(callback: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  window.addEventListener("popstate", callback);
  window.addEventListener(SEARCH_CHANGE_EVENT, callback);
  return () => {
    window.removeEventListener("popstate", callback);
    window.removeEventListener(SEARCH_CHANGE_EVENT, callback);
  };
}

function getLocationSearch(): string {
  return typeof window === "undefined" ? "" : window.location.search;
}

function getServerLocationSearch(): string {
  return "";
}

function writeFilterParams(nextTag: string | null, nextQuery: string) {
  if (typeof window === "undefined") return;
  const url = new URL(window.location.href);
  if (nextTag) url.searchParams.set("tag", nextTag);
  else url.searchParams.delete("tag");
  if (nextQuery.trim()) url.searchParams.set("q", nextQuery.trim());
  else url.searchParams.delete("q");
  window.history.replaceState(null, "", `${url.pathname}${url.search}`);
  window.dispatchEvent(new Event(SEARCH_CHANGE_EVENT));
}

export function UpdatesArchive({ posts }: UpdatesArchiveProps) {
  const locationSearch = useSyncExternalStore(
    subscribeLocationSearch,
    getLocationSearch,
    getServerLocationSearch,
  );
  const urlParams = useMemo(() => new URLSearchParams(locationSearch), [locationSearch]);
  const selectedTag = urlParams.get("tag")?.trim().toLowerCase() || null;
  const [draftQuery, setDraftQuery] = useState<string | null>(null);
  const query = draftQuery ?? (urlParams.get("q") ?? "");
  const [showAllTags, setShowAllTags] = useState(false);

  const tagCounts = useMemo(() => collectUpdateTags(posts), [posts]);
  const visibleTags = showAllTags ? tagCounts : tagCounts.slice(0, 10);
  const hiddenTagCount = Math.max(0, tagCounts.length - visibleTags.length);

  const filtered = useMemo(
    () => filterUpdatePosts(posts, { tag: selectedTag, query }),
    [posts, selectedTag, query],
  );

  const isFiltered = Boolean(selectedTag || query.trim());
  const featured = !isFiltered ? filtered[0] : undefined;
  const remaining = !isFiltered ? filtered.slice(1) : filtered;

  const handleToggleTag = (tag: string | null) => {
    const next = tag && tag === selectedTag ? null : tag;
    writeFilterParams(next, query);
  };

  const handleQueryChange = (nextQuery: string) => {
    setDraftQuery(nextQuery);
    writeFilterParams(selectedTag, nextQuery);
  };

  const handleClearFilters = () => {
    setDraftQuery("");
    writeFilterParams(null, "");
  };

  return (
    <div className="space-y-10">
      {/* Search + Tag Index Bar */}
      <section
        aria-label="Filter updates"
        className="rounded-2xl border border-white/[0.08] bg-white/[0.025] p-5 sm:p-6 space-y-5 shadow-ambient"
      >
        <div className="flex flex-col sm:flex-row sm:items-center gap-3">
          <div className="relative flex-1">
            <svg
              aria-hidden="true"
              viewBox="0 0 20 20"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.75"
              className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-text-secondary"
            >
              <circle cx="9" cy="9" r="5.5" />
              <path d="m13.5 13.5 3.5 3.5" strokeLinecap="round" />
            </svg>
            <input
              type="search"
              value={query}
              onChange={(e) => handleQueryChange(e.target.value)}
              placeholder="Search updates by title, feature, or tag..."
              aria-label="Search updates"
              className="w-full rounded-xl border border-white/10 bg-black/35 py-2.5 pl-10 pr-10 text-sm text-text-primary placeholder:text-text-secondary/75 focus:border-indigo-400/60 focus:outline-none focus:ring-2 focus:ring-indigo-500/25 transition-colors"
            />
            {query ? (
              <button
                type="button"
                onClick={() => handleQueryChange("")}
                aria-label="Clear search"
                className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-md px-1.5 py-0.5 text-xs text-text-secondary hover:text-text-primary"
              >
                Clear
              </button>
            ) : null}
          </div>

          <div className="flex items-center justify-between sm:justify-end gap-3 text-xs text-text-secondary tabular-nums">
            <span>
              {isFiltered
                ? `${filtered.length} of ${posts.length} updates`
                : `${posts.length} updates`}
            </span>
            {isFiltered ? (
              <button
                type="button"
                onClick={handleClearFilters}
                className="rounded-lg border border-white/15 bg-white/[0.04] px-2.5 py-1.5 text-xs font-medium text-text-primary hover:border-indigo-400/50 hover:bg-indigo-500/15 transition-colors"
              >
                Reset filters
              </button>
            ) : null}
          </div>
        </div>

        {tagCounts.length > 0 ? (
          <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Filter by tag">
            <button
              type="button"
              aria-pressed={selectedTag === null}
              onClick={() => handleToggleTag(null)}
              className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                selectedTag === null
                  ? "border-indigo-400/60 bg-indigo-500/20 text-indigo-100"
                  : "border-white/10 bg-white/[0.03] text-text-secondary hover:border-white/25 hover:text-text-primary"
              }`}
            >
              <span>All topics</span>
              <span className="opacity-65 tabular-nums">{posts.length}</span>
            </button>

            {visibleTags.map(({ tag, count }) => {
              const active = selectedTag === tag;
              return (
                <button
                  key={tag}
                  type="button"
                  aria-pressed={active}
                  onClick={() => handleToggleTag(tag)}
                  className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                    active
                      ? "border-indigo-400/60 bg-indigo-500/20 text-indigo-100"
                      : "border-white/10 bg-white/[0.03] text-text-secondary hover:border-white/25 hover:text-text-primary"
                  }`}
                >
                  <span>{tag}</span>
                  <span className="opacity-60 tabular-nums">{count}</span>
                </button>
              );
            })}

            {hiddenTagCount > 0 ? (
              <button
                type="button"
                onClick={() => setShowAllTags(true)}
                className="rounded-full border border-dashed border-white/15 px-3 py-1 text-xs text-text-secondary hover:border-white/30 hover:text-text-primary transition-colors"
              >
                +{hiddenTagCount} more
              </button>
            ) : showAllTags && tagCounts.length > 10 ? (
              <button
                type="button"
                onClick={() => setShowAllTags(false)}
                className="rounded-full border border-dashed border-white/15 px-3 py-1 text-xs text-text-secondary hover:border-white/30 hover:text-text-primary transition-colors"
              >
                Show fewer
              </button>
            ) : null}
          </div>
        ) : null}
      </section>

      {filtered.length === 0 ? (
        <div className="rounded-2xl border border-white/10 bg-white/[0.02] px-6 py-12 text-center space-y-3">
          <p className="text-base font-medium text-text-primary">
            No updates match your current filter.
          </p>
          <p className="text-sm text-text-secondary">
            Try clearing your search or selecting a different topic tag.
          </p>
          <div className="pt-1">
            <button
              type="button"
              onClick={handleClearFilters}
              className="rounded-lg border border-indigo-400/50 bg-indigo-500/15 px-4 py-2 text-sm font-medium text-indigo-100 hover:bg-indigo-500/25 transition-colors"
            >
              Show all updates
            </button>
          </div>
        </div>
      ) : (
        <div className="space-y-8">
          {/* Featured latest update when viewing unfiltered index */}
          {featured ? (
            <article className="group relative cursor-pointer rounded-2xl border border-indigo-400/25 bg-gradient-to-br from-indigo-500/[0.08] via-white/[0.025] to-transparent p-6 sm:p-8 transition-colors hover:border-indigo-400/45 shadow-panel">
              <div className="flex flex-wrap items-center gap-2.5 text-xs uppercase tracking-wider text-text-secondary mb-3">
                <span className="rounded-full border border-indigo-400/40 bg-indigo-500/20 px-2.5 py-0.5 text-[11px] font-semibold tracking-wide text-indigo-200">
                  Latest
                </span>
                <span>{formatUpdateDate(featured.date)}</span>
                <span aria-hidden="true">·</span>
                <span>{featured.readingMinutes} min read</span>
              </div>
              <h2 className="text-2xl sm:text-3xl font-bold tracking-tight text-text-primary mb-3">
                <Link
                  href={`/updates/${featured.slug}`}
                  className="group-hover:text-indigo-200 transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-indigo-300 rounded after:absolute after:inset-0 after:content-['']"
                >
                  {featured.title}
                </Link>
              </h2>
              <p className="text-base sm:text-lg leading-relaxed text-text-primary/80 mb-5 max-w-3xl">
                {featured.summary}
              </p>
              <div className="flex flex-wrap items-center justify-between gap-4">
                {featured.tags.length > 0 ? (
                  <div className="relative z-10 flex flex-wrap gap-2">
                    {featured.tags.map((tag) => (
                      <button
                        key={tag}
                        type="button"
                        onClick={() => handleToggleTag(tag.toLowerCase())}
                        className="cursor-pointer rounded-full border border-white/15 bg-black/30 px-2.5 py-0.5 text-xs text-text-secondary hover:border-indigo-400/50 hover:text-indigo-100 transition-colors"
                      >
                        {tag}
                      </button>
                    ))}
                  </div>
                ) : null}
                <span
                  aria-hidden="true"
                  className="text-sm font-medium text-indigo-300 group-hover:text-indigo-200 transition-colors"
                >
                  Read update →
                </span>
              </div>
            </article>
          ) : null}

          {/* Archive list */}
          {remaining.length > 0 ? (
            <ul className="grid grid-cols-1 md:grid-cols-2 gap-5 list-none p-0 m-0">
              {remaining.map((post) => (
                <li key={post.slug} className="flex">
                  <article className="group relative cursor-pointer flex flex-col justify-between w-full rounded-2xl border border-white/[0.08] bg-white/[0.02] p-6 transition-colors hover:border-white/20 hover:bg-white/[0.035]">
                    <div>
                      <div className="flex items-center gap-2 text-xs uppercase tracking-wide text-text-secondary mb-2.5">
                        <span>{formatUpdateDate(post.date)}</span>
                        <span aria-hidden="true">·</span>
                        <span>{post.readingMinutes} min read</span>
                      </div>
                      <h2 className="text-xl font-semibold tracking-tight text-text-primary leading-snug mb-2.5">
                        <Link
                          href={`/updates/${post.slug}`}
                          className="group-hover:text-indigo-200 transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-indigo-300 rounded after:absolute after:inset-0 after:content-['']"
                        >
                          {post.title}
                        </Link>
                      </h2>
                      <p className="text-sm leading-relaxed text-text-primary/75 mb-5">
                        {post.summary}
                      </p>
                    </div>

                    {post.tags.length > 0 ? (
                      <div className="relative z-10 flex flex-wrap gap-1.5 pt-2 border-t border-white/[0.06]">
                        {post.tags.map((tag) => {
                          const normalized = tag.toLowerCase();
                          const active = selectedTag === normalized;
                          return (
                            <button
                              key={tag}
                              type="button"
                              onClick={() => handleToggleTag(normalized)}
                              className={`cursor-pointer rounded-full border px-2.5 py-0.5 text-xs transition-colors ${
                                active
                                  ? "border-indigo-400/60 bg-indigo-500/20 text-indigo-100"
                                  : "border-white/10 bg-white/[0.02] text-text-secondary hover:border-indigo-400/40 hover:text-text-primary"
                              }`}
                            >
                              {tag}
                            </button>
                          );
                        })}
                      </div>
                    ) : null}
                  </article>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      )}
    </div>
  );
}
