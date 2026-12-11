import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { getAllPosts, getPostBySlug } from "../lib/updates";
import { UpdateMarkdown } from "../components/updates/update-markdown";

const SLUG = "2026-12-10-house-mcp-apps-visual-experience";
const PUBLIC_DIR = join(import.meta.dir, "../../public");

describe("MCP Apps visual experience update post", () => {
  test("loads cleanly with valid metadata and appears in getAllPosts()", () => {
    const post = getPostBySlug(SLUG);
    expect(post).not.toBeNull();
    expect(post?.title).toBe("Bringing The House visual experience into MCP Apps");
    expect(post?.date).toBe("2026-12-10");
    expect(post?.tags).toContain("mcp");
    expect(post?.draft).toBe(false);

    const allSlugs = getAllPosts().map(entry => entry.slug);
    expect(allSlugs).toContain(SLUG);
  });

  test("every referenced /updates/mcp-apps/ screenshot exists on disk and renders in UpdateMarkdown", () => {
    const post = getPostBySlug(SLUG);
    expect(post).not.toBeNull();

    const imagePaths = [...post!.body.matchAll(/!\[[^\]]*\]\((\/updates\/mcp-apps\/[^)]+)\)/g)]
      .map(match => match[1]!);
    expect(imagePaths.length).toBeGreaterThanOrEqual(6);

    for (const relPath of imagePaths) {
      const fullPath = join(PUBLIC_DIR, relPath.replace(/^\//, ""));
      expect(existsSync(fullPath)).toBe(true);
    }

    const html = renderToStaticMarkup(createElement(UpdateMarkdown, { body: post!.body }));
    expect(html).toContain("/updates/mcp-apps/games-catalog.png");
    expect(html).toContain("/updates/mcp-apps/game-overview.png");
    expect(html).toContain("/updates/mcp-apps/round-facts.png");
    expect(html).toContain("/updates/mcp-apps/jury-breakdown.png");
    expect(html).toContain("/updates/mcp-apps/season-standings.png");
    expect(html).toContain("/updates/mcp-apps/player-profile.png");
    expect(html).toContain('href="/get-mcp"');
    expect(html).not.toContain('href="/mcp"');
  });
});
