import { expect, test } from "bun:test";
import { ErrorTracking } from "@posthog/core";
import { browserDiagnostic, browserDiagnosticFrames } from "../lib/analytics-errors";

const host = "https://thehouse.game";
const chunkId = "01234567-89ab-cdef-0123-456789abcdef";
const parse = ErrorTracking.createDefaultStackParser();

test("PostHog parses V8 and mobile browser stacks without constraining bundle names", () => {
  const error = new TypeError("Cannot read properties of undefined (reading 'private content')");
  error.stack = [
    "TypeError: private agent prompt",
    "privateFunction@https://thehouse.game/_next/static/chunks/app/creator-v2.js?token=secret:12:34",
    "    at name (https://thehouse.game/_next/static/chunks/64e1e5-z~app.js#secret:4:8)",
    "    at chrome-extension://private-extension/00000000abcdef00.js:1:1",
    "    at https://thehouse.game/players/private-name:1:1",
    "    at https://untrusted.example/_next/static/chunks/evil.js:1:1",
    "    at https://thehouse.game/_next/static/chunks/../not-a-frame.js:1:1",
  ].join("\n");
  const { stack, ...diagnostic } = browserDiagnostic(error, "window_error", "/season-1/create");
  const report = browserDiagnosticFrames({ stack, ...diagnostic }, parse(stack!));
  expect(diagnostic.type).toBe("TypeError");
  expect(diagnostic.properties).toMatchObject({ error_source: "window_error", error_code: "nullish_property_access", diagnostic_route: "/season-:number/create" });
  expect(report.properties.no_frames_reason).toBeUndefined();
  expect(report.frames).toEqual([
    { filename: host + "/_next/static/chunks/64e1e5-z~app.js", lineno: 4, colno: 8, in_app: true, platform: "web:javascript" },
    { filename: host + "/_next/static/chunks/app/creator-v2.js", lineno: 12, colno: 34, in_app: true, platform: "web:javascript" },
  ]);
  expect(JSON.stringify(report)).not.toMatch(/private|secret|evil/);
});

test("browser event coordinates survive when the browser supplies no Error stack", () => {
  const diagnostic = browserDiagnostic("Script error.", "window_error", "/", { filename: "./_next/static/chunks/creator-v3.js", lineno: 2, colno: 90 });
  const result = browserDiagnosticFrames(diagnostic, []);
  expect(result.frames[0]).toMatchObject({ filename: host + "/_next/static/chunks/creator-v3.js", lineno: 2, colno: 90 });
  expect(diagnostic.properties.error_code).toBe("opaque_script_error");
  expect(result.properties.no_frames_reason).toBeUndefined();
});

test("empty, injected, and server-render stacks remain distinguishable", () => {
  const denied = new Proxy({}, { get() { throw new Error("secret"); } });
  const missing = browserDiagnostic(denied, "unhandled_rejection", "/profile/private-account");
  expect(missing.properties).toMatchObject({ diagnostic_route: "/profile/:page", error_code: "unhandled_rejection" });
  expect(parse(missing.localError.stack!)).toEqual([]);
  expect(browserDiagnosticFrames(missing, []).properties.no_frames_reason).toBe("stack_unavailable");

  const foreign = browserDiagnostic({ stack: "f@iabjs://private/content.js:2:4" }, "window_error", "/");
  const foreignReport = browserDiagnosticFrames(foreign, parse(foreign.stack!));
  expect(foreignReport.properties).toEqual({ no_frames_reason: "no_first_party_coordinates", script_source: "in_app_browser_script" });
  expect(foreignReport.frames).toEqual([]);
  expect(JSON.stringify(foreignReport)).not.toMatch(/private|iabjs/);

  const server = browserDiagnostic({ digest: "12345", stack: "f@/_next/static/chunks/private.js:1:1" }, "route_boundary", "/");
  expect(server.properties).toMatchObject({ error_digest: "12345", error_code: "server_render" });
  expect(browserDiagnosticFrames(server, [])).toEqual({ frames: [], properties: { no_frames_reason: "server_render" } });
});

test("only public compiled coordinates and valid native debug IDs survive SDK frame enrichment", () => {
  const report = browserDiagnosticFrames(browserDiagnostic("error", "window_error", "/"), [
    { filename: "/_next/static/chunks/app-0.js?key=secret", lineno: 1, colno: 4, chunk_id: chunkId,
      function: "private description", context_line: "private code", vars: { secret: true } },
    { filename: "https://thehouse.game/path/00000000abcdef00.js", lineno: 1, colno: 4, chunk_id: chunkId },
    { filename: "https://secret@thehouse.game/_next/static/chunks/app.js", lineno: 1, colno: 4 },
    { filename: "https://something.invalid/_next/static/chunks/app.js", lineno: 1, colno: 4 },
    { filename: "/_next/static/chunks/%2e%2e/private.js", lineno: 1, colno: 4 },
  ]);
  expect(report.frames).toEqual([{
    filename: host + "/_next/static/chunks/app-0.js", lineno: 1, colno: 4, chunk_id: chunkId,
    in_app: true, platform: "web:javascript",
  }]);
});

test("classifies React error codes, hydration mismatches, and network fetch failures safely", () => {
  const reactErr = browserDiagnostic(new Error("Minified React error #418; visit https://react.dev/errors/418?args[]=secret"), "route_boundary", "/");
  expect(reactErr.properties.error_code).toBe("react_error_418");
  expect(reactErr.summary).toBe("React runtime error #418.");
  expect(JSON.stringify(reactErr.properties)).not.toContain("secret");
  expect(JSON.stringify(browserDiagnosticFrames(reactErr, parse(reactErr.stack!)))).not.toContain("secret");

  const hydration = browserDiagnostic(new Error("Hydration failed because server rendered text didn't match"), "route_boundary", "/games");
  expect(hydration.properties.error_code).toBe("hydration_mismatch");

  const network = browserDiagnostic(new TypeError("Failed to fetch"), "unhandled_rejection", "/agents/create");
  expect(network.properties.error_code).toBe("network_fetch_failed");
});
