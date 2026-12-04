import { describe, expect, test } from "bun:test";
import {
  buildStagingGateBootstrapUrl,
  parseStagingOpenArgs,
  resolveBrowserOpenCommand,
} from "./open-staging";

describe("open-staging CLI helper", () => {
  test("parses default profile/path and explicit overrides", () => {
    expect(parseStagingOpenArgs([], {})).toEqual({
      path: "/",
      profile: "falsefloor-agents",
      region: "us-west-1",
    });

    expect(
      parseStagingOpenArgs(["--profile", "custom-prof", "/games"], { AWS_PROFILE: "ignored" }),
    ).toEqual({
      path: "/games",
      profile: "custom-prof",
      region: "us-west-1",
    });
  });

  test("builds same-origin staging gate bootstrap URLs and rejects open redirects", () => {
    const url = buildStagingGateBootstrapUrl("/games?tab=live", "tok_secret_123");
    expect(url).toBe("https://staging.thehouse.game/games?tab=live&staging_gate=tok_secret_123");
    expect(() => buildStagingGateBootstrapUrl("//evil.example/phish", "tok")).toThrow();
  });

  test("selects platform browser launcher", () => {
    expect(resolveBrowserOpenCommand("https://staging.thehouse.game", "darwin")).toEqual([
      "open",
      ["https://staging.thehouse.game"],
    ]);
    expect(resolveBrowserOpenCommand("https://staging.thehouse.game", "linux")).toEqual([
      "xdg-open",
      ["https://staging.thehouse.game"],
    ]);
  });
});
