import { expect, test } from "bun:test";
import { analyticsExcludedPath, analyticsOperation, measureProductRequest, recordingAllowedPath } from "../lib/product-analytics";
import { sanitizeAnalyticsProperties } from "../lib/analytics-privacy";

test("URL scrubbing removes credentials from direct and persisted acquisition properties while retaining referrer paths", () => {
  const properties = {
    $current_url: "https://thehouse.game/agents/create?code=secret#token",
    $referrer: "https://reddit.com/r/LocalLLaMA/comments/abc123?secret=value#frag",
    $set_once: { $initial_current_url: "https://thehouse.game/?access_token=secret" },
  };
  sanitizeAnalyticsProperties(properties);
  expect(properties).toEqual({
    $current_url: "https://thehouse.game/agents/create",
    $referrer: "https://reddit.com/r/LocalLLaMA/comments/abc123",
    $set_once: { $initial_current_url: "https://thehouse.game/" },
  });
});

test("only known product operations are instrumented", () => {
  expect(analyticsOperation("/api/games/id/join", "POST")).toBe("influence_join");
  expect(analyticsOperation("/api/werewolf/id/join", "POST")).toBe("werewolf_join");
  expect(analyticsOperation("/api/free-queue/join", "POST")).toBe("daily_entry");
  expect(analyticsOperation("/api/agent-profiles", "GET")).toBeNull();
  expect(analyticsOperation("/api/admin/anything", "POST")).toBeNull();
});

test("validated campaign attribution survives while secrets and invalid values are removed", () => {
  const properties: Record<string, unknown> = { utm_source: "discord", utm_content: "spring-launch-video", utm_term: "strategy-fans", gclid: "tracking-id", fbclid: "fb.123", ttclid: "tt-456", twclid: "x-789",
    landing_variant: "hero-a", onboarding_variant: "guided", starter_prompt: "rival-duo", starter_skill: "bluffing",
    utm_id: "unlisted-field", search_keyword: "not-retained",
    $set_once: { $initial_utm_term: "strategy-fans", $initial_utm_source: "private@example.com", $initial_current_url: "data:text/plain,private", $initial_gclid: "bad click id!", $initial_twclid: "bad click id!" } };
  sanitizeAnalyticsProperties(properties);
  expect(properties).toEqual({
    utm_source: "discord", utm_content: "spring-launch-video", utm_term: "strategy-fans",
    gclid: "tracking-id", fbclid: "fb.123", ttclid: "tt-456", twclid: "x-789",
    landing_variant: "hero-a", onboarding_variant: "guided", starter_prompt: "rival-duo", starter_skill: "bluffing",
    $set_once: { $initial_utm_term: "strategy-fans" },
  });
});

test("measurement preserves API values and errors without retrying mutations", async () => {
  const result = { saved: true };
  expect(await measureProductRequest("agent_save", async () => result)).toBe(result);
  const failure = new Error("private detail");
  let calls = 0;
  await expect(measureProductRequest("agent_save", async () => { calls++; throw failure; })).rejects.toBe(failure);
  expect(calls).toBe(1);
});

test("analytics strips email fields and addresses while retaining campaign metadata", () => {
  const properties: Record<string, unknown> = {
    ownerEmailHash: "ab".repeat(32),
    context: { ownerEmail: "operator@example.test", note: "Contact operator@example.test" },
    current_url: "https://thehouse.game/search/operator%40example.test?email=operator%40example.test",
    utm_campaign: "season-1",
    gclid: "test-click",
  };
  sanitizeAnalyticsProperties(properties);
  expect(properties).toEqual({
    context: { note: "Contact [redacted]" },
    current_url: "https://thehouse.game/search/[redacted]",
    utm_campaign: "season-1",
    gclid: "test-click",
  });
});

test("route exclusions allow auth/embed funnel telemetry while excluding sensitive routes from session replay", () => {
  expect(analyticsExcludedPath("/admin")).toBe(true);
  expect(analyticsExcludedPath("/oauth/mcp/authorize")).toBe(true);
  expect(analyticsExcludedPath("/callback")).toBe(true);
  expect(analyticsExcludedPath("/sign-in")).toBe(false);
  expect(analyticsExcludedPath("/sign-up")).toBe(false);
  expect(analyticsExcludedPath("/embed/games/demo")).toBe(false);

  expect(recordingAllowedPath("/")).toBe(true);
  expect(recordingAllowedPath("/season-1/create")).toBe(true);
  expect(recordingAllowedPath("/games/demo-slug")).toBe(true);
  expect(recordingAllowedPath("/agents/create")).toBe(true);
  expect(recordingAllowedPath("/dashboard")).toBe(true);
  expect(recordingAllowedPath("/rules")).toBe(true);
  expect(recordingAllowedPath("/sign-in")).toBe(false);
  expect(recordingAllowedPath("/sign-up")).toBe(false);
  expect(recordingAllowedPath("/auth/callback")).toBe(false);
  expect(recordingAllowedPath("/privacy")).toBe(false);
  expect(recordingAllowedPath("/dashboard/profile")).toBe(false);
  expect(recordingAllowedPath("/dashboard/agents/abc/edit")).toBe(false);
  expect(recordingAllowedPath("/dashboard/agents/abc/review")).toBe(false);
  expect(recordingAllowedPath("/embed/games/demo")).toBe(false);
});
