import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getAllPosts,
  getPostBySlug,
  loadPostsFromDir,
} from "../lib/updates";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "influence-updates-"));
  tempDirs.push(dir);
  return dir;
}

function writePost(
  dir: string,
  fileName: string,
  frontmatter: string,
  body = "Body text.\n",
): void {
  writeFileSync(join(dir, fileName), `---\n${frontmatter}\n---\n\n${body}`, "utf8");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("updates loader", () => {
  it("parses a valid post with required fields", () => {
    const dir = makeTempDir();
    writePost(
      dir,
      "2026-07-25-sample.md",
      [
        'title: "Sample Update"',
        "date: 2026-07-25",
        'summary: "A short summary."',
        "tags:",
        "  - watch",
        "  - mcp",
      ].join("\n"),
    );

    const posts = loadPostsFromDir(dir);
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({
      slug: "2026-07-25-sample",
      title: "Sample Update",
      date: "2026-07-25",
      summary: "A short summary.",
      tags: ["watch", "mcp"],
      draft: false,
    });
    expect(posts[0]?.body).toContain("Body text.");
  });

  it("sorts public posts newest first", () => {
    const dir = makeTempDir();
    writePost(
      dir,
      "2026-07-01-old.md",
      'title: "Old"\ndate: 2026-07-01\nsummary: "Older"\ntags: [watch]',
    );
    writePost(
      dir,
      "2026-07-20-new.md",
      'title: "New"\ndate: 2026-07-20\nsummary: "Newer"\ntags: [play]',
    );

    const posts = getAllPosts(dir);
    expect(posts.map((p) => p.slug)).toEqual([
      "2026-07-20-new",
      "2026-07-01-old",
    ]);
  });

  it("throws when title is missing", () => {
    const dir = makeTempDir();
    writePost(
      dir,
      "bad.md",
      "date: 2026-07-25\nsummary: s\ntags: [watch]",
    );
    expect(() => loadPostsFromDir(dir)).toThrow(/missing title/i);
  });

  it("throws when date is not ISO YYYY-MM-DD", () => {
    const dir = makeTempDir();
    writePost(
      dir,
      "bad-date.md",
      'title: "T"\ndate: 07/25/2026\nsummary: s\ntags: [watch]',
    );
    expect(() => loadPostsFromDir(dir)).toThrow(/invalid ISO date/i);
  });

  it("throws when tags are missing", () => {
    const dir = makeTempDir();
    writePost(
      dir,
      "no-tags.md",
      'title: "T"\ndate: 2026-07-25\nsummary: s',
    );
    expect(() => loadPostsFromDir(dir)).toThrow(/tags/i);
  });

  it("excludes draft posts from getAllPosts and getPostBySlug", () => {
    const dir = makeTempDir();
    writePost(
      dir,
      "2026-07-25-draft.md",
      'title: "Draft"\ndate: 2026-07-25\nsummary: s\ntags: [watch]\ndraft: true',
    );
    writePost(
      dir,
      "2026-07-25-live.md",
      'title: "Live"\ndate: 2026-07-25\nsummary: s\ntags: [play]',
    );

    expect(getAllPosts(dir).map((p) => p.slug)).toEqual(["2026-07-25-live"]);
    expect(getPostBySlug("2026-07-25-draft", dir)).toBeNull();
    expect(getPostBySlug("2026-07-25-live", dir)?.title).toBe("Live");
  });

  it("uses the full filename stem as the public slug", () => {
    const dir = makeTempDir();
    writePost(
      dir,
      "2026-07-25-sample-slug.md",
      'title: "Format"\ndate: 2026-07-25\nsummary: s\ntags: [rules]',
    );
    expect(loadPostsFromDir(dir)[0]?.slug).toBe("2026-07-25-sample-slug");
  });

  it("ignores non-post guide files like AGENTS.md and README.md", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "AGENTS.md"), "# Updates Style Guide\n", "utf8");
    writeFileSync(join(dir, "README.md"), "# Updates README\n", "utf8");
    writePost(
      dir,
      "2026-07-25-live.md",
      'title: "Live"\ndate: 2026-07-25\nsummary: s\ntags: [play]',
    );

    expect(loadPostsFromDir(dir).map((p) => p.slug)).toEqual(["2026-07-25-live"]);
    expect(getAllPosts(dir).map((p) => p.slug)).toEqual(["2026-07-25-live"]);
    expect(getPostBySlug("AGENTS", dir)).toBeNull();
    expect(getPostBySlug("README", dir)).toBeNull();
  });

  it("loads the repository updates directory without publishing AGENTS.md", () => {
    const slugs = getAllPosts().map((p) => p.slug);
    expect(slugs.length).toBeGreaterThan(0);
    expect(slugs).not.toContain("AGENTS");
    expect(getPostBySlug("AGENTS")).toBeNull();
  });

  it("parses optional image and imageAlt frontmatter and rejects invalid image paths", () => {
    const dir = makeTempDir();
    writePost(
      dir,
      "2026-12-10-with-image.md",
      [
        'title: "With Image"',
        "date: 2026-12-10",
        'summary: "Has explicit OG image."',
        "tags: [watch]",
        'image: "/updates/sample/hero.webp"',
        'imageAlt: "Custom share card alt text"',
      ].join("\n"),
    );

    const post = getPostBySlug("2026-12-10-with-image", dir);
    expect(post?.image).toBe("/updates/sample/hero.webp");
    expect(post?.imageAlt).toBe("Custom share card alt text");

    const badSvgDir = makeTempDir();
    writePost(
      badSvgDir,
      "2026-12-10-svg.md",
      'title: "Bad SVG"\ndate: 2026-12-10\nsummary: s\ntags: [watch]\nimage: "/updates/a/diagram.svg"',
    );
    expect(() => loadPostsFromDir(badSvgDir)).toThrow(/invalid image path/i);

    const badExternalDir = makeTempDir();
    writePost(
      badExternalDir,
      "2026-12-10-ext.md",
      'title: "Bad External"\ndate: 2026-12-10\nsummary: s\ntags: [watch]\nimage: "https://example.com/hero.png"',
    );
    expect(() => loadPostsFromDir(badExternalDir)).toThrow(/invalid image path/i);

    const badTraversalDir = makeTempDir();
    writePost(
      badTraversalDir,
      "2026-12-10-trav.md",
      'title: "Bad Path"\ndate: 2026-12-10\nsummary: s\ntags: [watch]\nimage: "/updates/../secret.png"',
    );
    expect(() => loadPostsFromDir(badTraversalDir)).toThrow(/invalid image path/i);
  });
});
