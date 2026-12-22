import { readFileSync } from "node:fs";
import { describe, expect, it } from "bun:test";
import { FALSE_FLOOR, HOUSE_DISCORD_URL } from "../lib/product-identity";
import {
  EXTERNAL_FOOTER_LINK_PROPS,
  SITE_FOOTER_SECTIONS,
  shouldShowSiteFooter,
} from "../components/site-footer";

const layoutSource = readFileSync(
  new URL("../app/(site)/layout.tsx", import.meta.url),
  "utf8",
);
const navSource = readFileSync(
  new URL("../components/nav.tsx", import.meta.url),
  "utf8",
);

describe("site footer", () => {
  it("is rendered by the site layout", () => {
    expect(layoutSource).toContain('import { SiteFooter } from "@/components/site-footer"');
    expect(layoutSource).toContain("<SiteFooter />");
  });

  it("keeps About and legal pages in the footer, not the header", () => {
    expect(navSource).not.toContain('href="/about"');
    expect(navSource).not.toContain('href="/privacy"');
    expect(navSource).not.toContain('href="/terms"');
  });

  it("appears on standard site and account routes", () => {
    expect(shouldShowSiteFooter("/")).toBe(true);
    expect(shouldShowSiteFooter("/games")).toBe(true);
    expect(shouldShowSiteFooter("/games/free")).toBe(true);
    expect(shouldShowSiteFooter("/rules")).toBe(true);
    expect(shouldShowSiteFooter("/about")).toBe(true);
    expect(shouldShowSiteFooter("/privacy")).toBe(true);
    expect(shouldShowSiteFooter("/terms")).toBe(true);
    expect(shouldShowSiteFooter("/updates")).toBe(true);
    expect(shouldShowSiteFooter("/pricing")).toBe(true);
    expect(shouldShowSiteFooter("/billing")).toBe(true);
    expect(shouldShowSiteFooter("/dashboard")).toBe(true);
  });

  it("stays out of direct game-watch and replay routes", () => {
    expect(shouldShowSiteFooter("/games/cold-navy-horn")).toBe(false);
    expect(shouldShowSiteFooter("/games/cold-navy-horn/replay")).toBe(false);
    expect(shouldShowSiteFooter("/games/cold-navy-horn/replay/42")).toBe(false);
  });

  it("keeps non-immersive game subpages covered", () => {
    expect(shouldShowSiteFooter("/games/cold-navy-horn/results")).toBe(true);
    expect(shouldShowSiteFooter("/games/cold-navy-horn/highlights")).toBe(true);
  });

  it("keeps the account linker and OAuth consent focused without affecting other account pages", () => {
    expect(shouldShowSiteFooter("/discord/verify")).toBe(false);
    expect(shouldShowSiteFooter("/discord/verify/")).toBe(false);
    expect(shouldShowSiteFooter("/oauth/mcp/authorize")).toBe(false);
    expect(shouldShowSiteFooter("/oauth/mcp/authorize/")).toBe(false);
    expect(shouldShowSiteFooter("/dashboard")).toBe(true);
  });

  it("publishes the approved House destinations", () => {
    const links = SITE_FOOTER_SECTIONS.flatMap((section) => section.links);

    expect(links).toEqual([
      { label: "Games", href: "/games" },
      { label: "Seasons", href: "/seasons" },
      { label: "Pricing", href: "/pricing" },
      { label: "Rules", href: "/rules" },
      { label: "About", href: "/about" },
      { label: "Updates", href: "/updates" },
      { label: "False Floor", href: FALSE_FLOOR.websiteUrl, external: true },
      { label: "Discord", href: HOUSE_DISCORD_URL, external: true },
      {
        label: "GitHub",
        href: "https://github.com/0xFlicker/influence-game",
        external: true,
      },
      { label: "Terms", href: "/terms" },
      { label: "Privacy", href: "/privacy" },
      { label: "Tracking preferences", href: "/privacy#analytics" },
    ]);
  });

  it("opens external community links safely in a new tab", () => {
    expect(EXTERNAL_FOOTER_LINK_PROPS).toEqual({
      target: "_blank",
      rel: "noopener noreferrer",
    });
  });
});
