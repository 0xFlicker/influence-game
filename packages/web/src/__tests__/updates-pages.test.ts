import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { centeredScrollLeft } from "../components/updates/update-diagram-lightbox";
import { UpdateMarkdown } from "../components/updates/update-markdown";
import { getPostBySlug } from "../lib/updates";
import {
  collectUpdateTags,
  estimateReadingMinutes,
  filterUpdatePosts,
} from "../lib/updates-helpers";
import { UpdateMarkdownAnchor } from "../components/updates/update-markdown-anchor";

const indexSource = readFileSync(
  join(import.meta.dir, "../app/(site)/updates/page.tsx"),
  "utf8",
);
const archiveSource = readFileSync(
  join(import.meta.dir, "../components/updates/updates-archive.tsx"),
  "utf8",
);
const postSource = readFileSync(
  join(import.meta.dir, "../app/(site)/updates/[slug]/page.tsx"),
  "utf8",
);
const shellSource = readFileSync(
  join(import.meta.dir, "../components/updates/updates-shell.tsx"),
  "utf8",
);
const sidebarSource = readFileSync(
  join(import.meta.dir, "../components/updates/updates-sidebar.tsx"),
  "utf8",
);

describe("updates pages", () => {
  it("publishes a static Updates index with searchable archive and tag index", () => {
    expect(indexSource).toContain('export const dynamic = "force-static"');
    expect(indexSource).toContain("getAllPosts");
    expect(indexSource).toContain("Updates");
    expect(indexSource).toContain("UpdatesShell");
    expect(indexSource).toContain("UpdatesArchive");
    expect(archiveSource).toContain("post.summary");
    expect(archiveSource).toContain("post.tags");
    expect(archiveSource).toContain('href={`/updates/${post.slug}`}');
    expect(archiveSource).toContain('aria-label="Search updates"');
    expect(archiveSource).toContain('aria-label="Filter by tag"');
    // Both featured and archive cards are full-card clickable with elevated tag buttons
    expect(archiveSource.match(/after:inset-0/g)).toHaveLength(2);
    expect(archiveSource.match(/relative z-10/g)).toHaveLength(2);
  });

  it("collects tag counts, estimates reading time, and filters posts by tag and query", () => {
    const sample = [
      {
        title: "MCP Apps Visual Experience",
        date: "2026-12-10",
        summary: "Full-body standees inside Claude and ChatGPT.",
        tags: ["mcp", "design", "replays"],
      },
      {
        title: "Season 0 Championship",
        date: "2026-11-28",
        summary: "Sixteen nights of Werewolf and one Influence finale.",
        tags: ["seasons", "replays", "werewolf"],
      },
    ];
    const tags = collectUpdateTags(sample);
    expect(tags[0]).toEqual({ tag: "replays", count: 2 });
    expect(filterUpdatePosts(sample, { tag: "mcp" })).toHaveLength(1);
    expect(filterUpdatePosts(sample, { query: "werewolf finale" })).toHaveLength(1);
    expect(filterUpdatePosts(sample, { tag: "replays", query: "standees" })).toHaveLength(1);
    expect(filterUpdatePosts(sample, { tag: "werewolf", query: "standees" })).toHaveLength(0);
    expect(estimateReadingMinutes("word ".repeat(440))).toBe(2);
    expect(estimateReadingMinutes("short")).toBe(1);
  });

  it("publishes static post pages with Next 16 async params", () => {
    expect(postSource).toContain('export const dynamic = "force-static"');
    expect(postSource).toContain("export const dynamicParams = false");
    expect(postSource).toContain("generateStaticParams");
    expect(postSource).toContain("params: Promise<{ slug: string }>");
    expect(postSource).toContain("await params");
    expect(postSource).toContain("<UpdateMarkdown body={post.body}");
    expect(postSource).toContain("getPostBySlug");
    expect(postSource).toContain("UpdatesShell");
    expect(postSource).toContain("activeSlug");
  });

  it("keeps championship results and omniscient links inside a closed disclosure", () => {
    const post = getPostBySlug("2026-11-28-season-0-championship");
    expect(post).not.toBeNull();
    const html = renderToStaticMarkup(
      createElement(UpdateMarkdown, { body: post!.body }),
    );
    const [intro, rest] = html.split("<details");
    const [disclosure, closing] = rest.split("</details>");
    expect(disclosure.split(">")[0]).not.toContain(" open");
    expect(intro).toContain("championship-schedule");
    expect(disclosure).toContain("Reveal results and Werewolf spoilers");
    expect(disclosure).toContain("won the Werewolf series");
    expect(disclosure).toContain("4–1 over Nova III");
    expect(disclosure.match(/audience=omniscient/g)).toHaveLength(3);
    for (const outside of [intro, closing, post!.summary, post!.title]) {
      expect(outside).not.toContain("won the Werewolf series");
      expect(outside).not.toContain("4–1 over Nova III");
      expect(outside).not.toContain("audience=omniscient");
    }
    expect(closing).toContain('href="/season-1/create"');
    expect(closing).toContain('href="/seasons"');
  });

  it("renders older Markdown normally and fails closed on an unmatched marker", () => {
    const article = createElement(UpdateMarkdown, {
      body: "## An ordinary update\n\n[All updates](/updates)",
    });
    expect(renderToStaticMarkup(article)).toBe(
      '<h2>An ordinary update</h2>\n<p><a href="/updates">All updates</a></p>',
    );
    expect(() =>
      renderToStaticMarkup(createElement(UpdateMarkdown, {
        body: "Intro\n<!-- spoilers:start -->\nDo not show this",
      })),
    ).toThrow("paired start/end block");
  });

  for (const [slug, count] of [
    ["2026-12-03-gemini-models-and-nano-banana", 1],
    ["2026-12-06-scale-to-zero-serverless-architecture", 5],
  ] as const) {
    it(`keeps diagram dialogs outside paragraphs in ${slug}`, () => {
      const html = renderToStaticMarkup(
        createElement(UpdateMarkdown, { body: getPostBySlug(slug)!.body }),
      );
      expect(html.match(/<dialog\b/g)).toHaveLength(count);
      expect(html).not.toMatch(/<p\b(?:(?!<\/p>)[\s\S])*?<dialog\b/);
      expect(html).toContain("<p>");
    });
  }

  it("renders a fit-width diagram preview with a full-size lightbox", () => {
    const html = renderToStaticMarkup(
      createElement(
        UpdateMarkdownAnchor,
        {
          href: "/updates/diagrams/architecture.svg",
          title: "Open the architecture diagram",
          className: "diagram-link",
          "aria-label": "Open the full-size architecture diagram",
        },
        createElement("img", {
          src: "/updates/diagrams/architecture.svg",
          alt: "Influence architecture",
        }),
      ),
    );

    expect(html).toContain('href="/updates/diagrams/architecture.svg"');
    expect(html).toContain(
      'class="diagram-link group relative block max-w-full rounded-xl border border-white/10 bg-black/30 p-2 pt-12 shadow-panel"',
    );
    expect(html).toContain(
      'aria-label="Open the full-size architecture diagram"',
    );
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).toContain("<dialog");
    expect(html).toContain("Full-size diagram");
    expect(html).toContain('aria-label="Close full-size diagram"');
    expect(html).toContain("min-w-[64rem]");
    expect(html).not.toContain("<details");
    expect(html).toContain('src="/updates/diagrams/architecture.svg"');
    expect(html).toContain('alt="Influence architecture"');
  });

  it("leaves plain-text root-relative SVG links ordinary", () => {
    const html = renderToStaticMarkup(
      createElement(
        UpdateMarkdownAnchor,
        { href: "/updates/diagrams/architecture.svg" },
        "Open the architecture diagram",
      ),
    );

    expect(html).toContain('href="/updates/diagrams/architecture.svg"');
    expect(html).toContain("Open the architecture diagram");
    expect(html).not.toContain("<dialog");
    expect(html).not.toContain("aria-haspopup");
  });

  it("centers a full-size diagram when its mobile scroller opens", () => {
    expect(centeredScrollLeft(1024, 316)).toBe(354);
    expect(centeredScrollLeft(280, 316)).toBe(0);
  });

  it("leaves normal links ordinary", () => {
    const html = renderToStaticMarkup(
      createElement(
        UpdateMarkdownAnchor,
        { href: "/updates", target: "_blank", rel: "noreferrer" },
        "All updates",
      ),
    );

    expect(html).toBe(
      '<a target="_blank" rel="noreferrer" href="/updates">All updates</a>',
    );
  });

  it("uses a searchable, custom-scrolled desktop sidebar on article pages and links tags to the index", () => {
    expect(shellSource).toContain("isArticle");
    expect(shellSource).toContain("UpdatesSidebar");
    expect(shellSource).toContain("lg:sticky");
    expect(shellSource).toContain('href="/updates"');
    expect(shellSource).toContain("← All updates");
    expect(sidebarSource).toContain("All updates");
    expect(sidebarSource).toContain("house-scrollbar");
    expect(sidebarSource).toContain("post.summary");
    expect(sidebarSource).toContain('href={`/updates/${post.slug}`}');
    expect(sidebarSource).toContain("aria-current");
    expect(sidebarSource).toContain('aria-label="Filter updates"');
    expect(postSource).toContain("/updates?tag=");
    expect(postSource).toContain("Adjacent updates");
    // Index renders the searchable archive rather than a mobile-only teaser
    expect(indexSource).not.toContain("Read full update");
    expect(indexSource).not.toContain("lg:hidden");
  });
});
