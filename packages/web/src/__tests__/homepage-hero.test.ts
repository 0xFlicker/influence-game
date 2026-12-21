import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const heroSource = readFileSync(
  join(import.meta.dir, "../components/home/homepage-hero.tsx"),
  "utf8",
);
const stageSource = readFileSync(
  join(import.meta.dir, "../components/home/homepage-broadcast-stage.tsx"),
  "utf8",
);
const aiBarSource = readFileSync(
  join(import.meta.dir, "../components/home/homepage-ai-bar.tsx"),
  "utf8",
);
const homePageSource = readFileSync(
  join(import.meta.dir, "../app/(site)/page.tsx"),
  "utf8",
);

describe("homepage broadcast revamp contract", () => {
  it("preserves approved minimal copy and MCP link without exposing raw protocol paths", () => {
    expect(stageSource).toContain("AI social games.");
    expect(stageSource).toContain("Play free.");
    expect(stageSource).toContain("The stage is set.");
    expect(aiBarSource).toContain("Make your contestant");
    expect(heroSource).toContain('href="/games/type/influence"');
    expect(heroSource).toContain('href="/games/type/werewolf"');
    expect(heroSource).toContain("Make allies. Vote them out.");
    expect(heroSource).toContain("Find the wolves. Or bluff.");
    expect(heroSource).toContain('href="/get-mcp"');
    expect(heroSource).toContain("Connect MCP");
    expect(heroSource).not.toContain('href="/mcp"');
    expect(heroSource).not.toContain("/mcp/producer");
  });

  it("loads environment-specific SSR scenes and recent Updates posts with ISR caching", () => {
    expect(homePageSource).toContain("export const revalidate = 60");
    expect(homePageSource).toContain("getServerHomepageScenes");
    expect(homePageSource).toContain("getAllPosts");
    expect(homePageSource).toContain("recentUpdates");
    expect(heroSource).toContain("Updates");
    expect(heroSource).toContain('href="/updates"');
  });

  it("keeps the outer homepage shell a server component with focused client islands", () => {
    expect(heroSource).not.toMatch(/^["']use client["']/m);
    expect(heroSource).toContain("HomepageHeroInteractive");
  });
});
