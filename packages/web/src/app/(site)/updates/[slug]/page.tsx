import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { formatUpdateDate } from "@/components/updates/format-update-date";
import { UpdateMarkdown } from "@/components/updates/update-markdown";
import { UpdatesShell } from "@/components/updates/updates-shell";
import { getAllPosts, getAllPostSlugs, getPostBySlug } from "@/lib/updates";
import {
  estimateReadingMinutes,
  resolveUpdateOgImage,
  toUpdatePostSummary,
} from "@/lib/updates-helpers";
import { buildSitePageMetadata } from "@/lib/site-metadata";

export const dynamic = "force-static";
export const dynamicParams = false;

interface Props {
  params: Promise<{ slug: string }>;
}

export function generateStaticParams(): Array<{ slug: string }> {
  return getAllPostSlugs().map((slug) => ({ slug }));
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  const post = getPostBySlug(slug);
  if (!post) {
    return {
      title: "Update — The House",
      robots: { index: false, follow: false },
    };
  }
  return buildSitePageMetadata({
    title: `${post.title} — The House`,
    description: post.summary,
    path: `/updates/${encodeURIComponent(post.slug)}`,
    type: "article",
    publishedTime: `${post.date}T00:00:00.000Z`,
    tags: post.tags,
    image: resolveUpdateOgImage(post),
  });
}

export default async function UpdatePostPage({ params }: Props) {
  const { slug } = await params;
  const post = getPostBySlug(slug);
  if (!post) {
    notFound();
  }

  const allPosts = getAllPosts();
  const postSummaries = allPosts.map(toUpdatePostSummary);
  const currentIndex = postSummaries.findIndex((p) => p.slug === slug);
  const newerPost = currentIndex > 0 ? postSummaries[currentIndex - 1] : undefined;
  const olderPost =
    currentIndex >= 0 && currentIndex < postSummaries.length - 1
      ? postSummaries[currentIndex + 1]
      : undefined;
  const readingMinutes = estimateReadingMinutes(post.body);

  return (
    <UpdatesShell posts={postSummaries} activeSlug={slug}>
      <p className="mb-6 lg:hidden">
        <Link href="/updates" className="text-sm font-medium text-indigo-300 hover:text-indigo-200">
          ← All updates
        </Link>
      </p>

      <header className="mb-10 pb-8 border-b border-white/[0.08]">
        <div className="flex flex-wrap items-center gap-2.5 text-xs uppercase tracking-wider text-text-secondary mb-3.5">
          <span>{formatUpdateDate(post.date)}</span>
          <span aria-hidden="true">·</span>
          <span>{readingMinutes} min read</span>
        </div>
        <h1 className="influence-phase-title text-3xl sm:text-4xl lg:text-[2.5rem] font-bold leading-[1.14] mb-4 tracking-tight text-white">
          {post.title}
        </h1>
        <p className="text-lg leading-relaxed text-text-primary/80 mb-5">
          {post.summary}
        </p>
        {post.tags.length > 0 ? (
          <ul className="flex flex-wrap gap-2 list-none p-0 m-0" aria-label="Post topics">
            {post.tags.map((tag) => (
              <li key={tag}>
                <Link
                  href={`/updates?tag=${encodeURIComponent(tag.toLowerCase())}`}
                  className="inline-flex items-center rounded-full border border-white/15 bg-white/[0.03] px-3 py-1 text-xs font-medium text-text-secondary hover:border-indigo-400/50 hover:bg-indigo-500/15 hover:text-indigo-100 transition-colors"
                >
                  {tag}
                </Link>
              </li>
            ))}
          </ul>
        ) : null}
      </header>

      <article className="influence-copy updates-markdown space-y-5 text-[16.5px] leading-[1.78] text-text-primary/88 [&_h2]:text-2xl [&_h2]:font-semibold [&_h2]:text-white [&_h2]:mt-12 [&_h2]:mb-4 [&_h2]:tracking-tight [&_h3]:text-lg [&_h3]:font-semibold [&_h3]:text-white/95 [&_h3]:mt-7 [&_h3]:mb-2.5 [&_ul]:list-disc [&_ul]:pl-6 [&_ul]:space-y-2 [&_ol]:list-decimal [&_ol]:pl-6 [&_ol]:space-y-2 [&_strong]:text-white [&_a]:text-indigo-300 [&_a]:underline [&_a]:decoration-indigo-400/40 [&_a]:underline-offset-4 hover:[&_a]:text-indigo-200 [&_blockquote]:my-6 [&_blockquote]:rounded-r-xl [&_blockquote]:border-l-2 [&_blockquote]:border-indigo-300/50 [&_blockquote]:bg-indigo-400/[0.06] [&_blockquote]:px-5 [&_blockquote]:py-3.5 [&_blockquote_p]:m-0 [&_img]:my-7 [&_img]:h-auto [&_img]:w-full [&_img]:rounded-xl [&_img]:border [&_img]:border-white/10 [&_img]:bg-black/30 [&_img]:shadow-panel [&_em]:text-white/70 [&_code]:text-[0.875em] [&_code]:px-1.5 [&_code]:py-0.5 [&_code]:rounded-md [&_code]:bg-white/10 [&_pre]:p-4 [&_pre]:rounded-xl [&_pre]:border [&_pre]:border-white/10 [&_pre]:overflow-x-auto [&_pre]:bg-white/[0.04]">
        <UpdateMarkdown body={post.body} />
      </article>

      {(newerPost || olderPost) ? (
        <nav
          aria-label="Adjacent updates"
          className="mt-14 pt-8 border-t border-white/[0.08] grid grid-cols-1 sm:grid-cols-2 gap-4"
        >
          {newerPost ? (
            <Link
              href={`/updates/${newerPost.slug}`}
              className="group rounded-xl border border-white/[0.08] bg-white/[0.02] p-4 hover:border-indigo-400/40 hover:bg-white/[0.04] transition-colors"
            >
              <span className="block text-[11px] uppercase tracking-wider text-text-secondary mb-1">
                ← Newer update
              </span>
              <span className="block text-sm font-medium text-text-primary group-hover:text-indigo-200 transition-colors">
                {newerPost.title}
              </span>
            </Link>
          ) : (
            <div />
          )}
          {olderPost ? (
            <Link
              href={`/updates/${olderPost.slug}`}
              className="group rounded-xl border border-white/[0.08] bg-white/[0.02] p-4 sm:text-right hover:border-indigo-400/40 hover:bg-white/[0.04] transition-colors"
            >
              <span className="block text-[11px] uppercase tracking-wider text-text-secondary mb-1">
                Older update →
              </span>
              <span className="block text-sm font-medium text-text-primary group-hover:text-indigo-200 transition-colors">
                {olderPost.title}
              </span>
            </Link>
          ) : null}
        </nav>
      ) : null}
    </UpdatesShell>
  );
}
