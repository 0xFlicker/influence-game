import type { UpdatePost } from "./updates";

export type UpdatePostSummary = {
  slug: string;
  title: string;
  date: string;
  summary: string;
  tags: string[];
  readingMinutes: number;
};

export type UpdateTagCount = {
  tag: string;
  count: number;
};

/** Estimate reading time in minutes (minimum 1 min) from markdown body text. */
export function estimateReadingMinutes(body: string): number {
  const plain = body
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[#>*_`~|-]/g, " ");
  const words = plain.trim().split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.round(words / 220));
}

export function toUpdatePostSummary(post: UpdatePost): UpdatePostSummary {
  return {
    slug: post.slug,
    title: post.title,
    date: post.date,
    summary: post.summary,
    tags: post.tags,
    readingMinutes: estimateReadingMinutes(post.body),
  };
}

/** Aggregate unique tags sorted by frequency descending, then alphabetically. */
export function collectUpdateTags(
  posts: readonly Pick<UpdatePostSummary, "tags">[],
): UpdateTagCount[] {
  const counts = new Map<string, number>();
  for (const post of posts) {
    for (const raw of post.tags) {
      const tag = raw.trim().toLowerCase();
      if (!tag) continue;
      counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}

/** Filter update summaries by optional tag and free-text query across title, summary, tags, and date. */
export function filterUpdatePosts<T extends Pick<UpdatePostSummary, "title" | "summary" | "tags" | "date">>(
  posts: readonly T[],
  options: { tag?: string | null; query?: string | null },
): T[] {
  const activeTag = options.tag?.trim().toLowerCase() || "";
  const queryTerms = (options.query ?? "")
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);

  return posts.filter((post) => {
    if (activeTag) {
      const hasTag = post.tags.some((t) => t.trim().toLowerCase() === activeTag);
      if (!hasTag) return false;
    }
    if (queryTerms.length > 0) {
      const haystack = `${post.title} ${post.summary} ${post.tags.join(" ")} ${post.date}`.toLowerCase();
      for (const term of queryTerms) {
        if (!haystack.includes(term)) return false;
      }
    }
    return true;
  });
}
