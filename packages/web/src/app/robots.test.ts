import { describe, expect, test } from "bun:test";
import robots from "./robots";

describe("robots", () => {
  test("allows public browsing, links sitemap, and disallows auth/admin/api/wizard routes", () => {
    const config = robots();
    expect(config.sitemap).toBe("https://thehouse.game/sitemap.xml");
    const rules = Array.isArray(config.rules) ? config.rules : [config.rules];
    expect(rules.length).toBeGreaterThan(0);
    const wildcard = rules.find((rule) => rule.userAgent === "*");
    expect(wildcard).toBeDefined();
    expect(wildcard?.allow).toBe("/");
    const disallow = Array.isArray(wildcard?.disallow)
      ? wildcard.disallow
      : wildcard?.disallow
        ? [wildcard.disallow]
        : [];
    for (const path of ["/admin", "/dashboard", "/sign-in", "/sign-up", "/agents/create", "/api/"]) {
      expect(disallow).toContain(path);
    }
    // Share links must remain unfurlable by social preview bots.
    expect(disallow).not.toContain("/s/");
  });
});
