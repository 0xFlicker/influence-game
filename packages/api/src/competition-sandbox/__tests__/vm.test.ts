import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CompetitionManifest } from "@influence/engine/competitions/manifest";
import { byteDigest, packageDigest } from "@influence/engine/competitions/package-integrity";
import { operations, roleForOperation, type BundleRole } from "@influence/engine/competitions/protocol";
import { canonicalDigest } from "@influence/engine/competitions/schemas";
import { prepareCompetitionImages } from "../../services/competitions/package-build";
import { runCompetitionOperation } from "../../services/competitions/sandbox";
import { compilePlugin } from "../compiler";
import { evaluatePlugin, SandboxPackageError } from "../vm";

test("guest has no host bindings, clocks or retained state across operations", async () => {
  const result = await evaluatePlugin("globalThis.last = 3;", `
    return [typeof process, typeof Bun, typeof fetch, typeof require, typeof crypto, typeof Date,
      typeof performance, typeof Math.random, typeof SharedArrayBuffer, typeof setTimeout];
  `);
  expect(JSON.parse(result)).toEqual(Array(10).fill("undefined"));
  expect(await evaluatePlugin("", "return typeof last")).toBe('"undefined"');
});

test("guest time, heap and pending work are bounded and exceptions stay in the VM", async () => {
  for (const script of [
    "while (true) {}",
    "return new ArrayBuffer(64 * 1024 * 1024)",
    "return new Promise(() => {})",
    "const spin = () => Promise.resolve().then(spin); return spin();",
    "throw Error('hidden guest text')",
  ]) {
    await expect(evaluatePlugin("", script, null, 20)).rejects.toThrow(SandboxPackageError);
  }
  await expect(evaluatePlugin("", "throw Error('hidden guest text')")).rejects.not.toThrow("hidden guest text");
  const guestFailure = await evaluatePlugin("", "throw Error('hidden guest text')").catch(error => error);
  expect(guestFailure).toBeInstanceOf(SandboxPackageError);
  expect((guestFailure as SandboxPackageError).privateDiagnostics).toMatchObject({
    kind: "promise_rejected",
    phase: "promise_state",
    guestError: expect.stringContaining("hidden guest text"),
  });
  const topLevelTimeout = await evaluatePlugin("function spinTop() { while (true) {} } spinTop();", "return 1", null, 20).catch(error => error);
  expect(topLevelTimeout).toBeInstanceOf(SandboxPackageError);
  expect((topLevelTimeout as SandboxPackageError).message).toBe("Competition exceeded the execution time limit");
  expect((topLevelTimeout as SandboxPackageError).privateDiagnostics).toMatchObject({
    kind: "timeout",
    phase: "eval_code",
    timeoutMs: 20,
    guestError: expect.stringContaining("spinTop"),
  });
  const getterStart = performance.now();
  const hostileGetter = await evaluatePlugin("", "throw { get message() { while (true) {} } }", null, 50).catch(error => error);
  expect(hostileGetter).toBeInstanceOf(SandboxPackageError);
  expect(performance.now() - getterStart).toBeLessThan(1_000);
  expect(await evaluatePlugin("", "return 'next'")).toBe('"next"');
});

const roles = ["rules", "context", "presentation"] as const;
const entries = { rules: "rules.ts", context: "context.ts", presentation: "presentation.ts" };

test("only imports in the snapshot or the bundled SDK are allowed", async () => {
  for (const content of [
    'import "node:path";',
    'import "../outside";',
    'import "./competitions/references/exchange";',
    'import("./rules");',
    'export default process.env;',
  ]) {
    await expect(compilePlugin([{ path: "rules.ts", content }], entries)).rejects.toMatchObject({ code: "source_policy" });
  }
});

function entry(role: BundleRole) {
  const names = operations.filter(op => roleForOperation(op) === role);
  return { path: entries[role], content: `
    import { canonicalDigest } from "./competitions/schemas";
    import { CompetitionRuntimeError } from "./competitions/protocol";
    import { label } from "./helpers.js";
    const schema = {type: "string"};
    const op = { inputSchema: schema, outputSchema: schema, async run(input: string) {
      if (input === "invalid") throw new CompetitionRuntimeError("invalid_action", "confidential");
      if (input === "broken") return 5;
      return canonicalDigest({ input, label });
    }};
    export default { role: "${role}", operations: Object.fromEntries(${JSON.stringify(names)}.map(k => [k, op])) };
  ` };
}

test("build and execute SDK 3 modules without a daemon, validating contracts and package identity", async () => {
  const source = [...roles.map(entry), { path: "helpers.ts", content: 'export const label = "Café 🟢";' }];
  const { bundles, contracts } = await compilePlugin(source, entries);
  expect((await compilePlugin(source.reverse(), entries)).bundles).toEqual(bundles);
  const directory = await mkdtemp(join(tmpdir(), "house-guest-"));
  try {
    const asset = { path: "assets/room.png", sha256: byteDigest("a"), byteLength: 1 };
    const manifest: CompetitionManifest = {
      protocolVersion: 1, sdkVersion: "3", packageId: "fixture", title: "Fixture", version: "1",
      handoffDigest: byteDigest("handoff"), rendererDigest: byteDigest("renderer"),
      ...await prepareCompetitionImages(""), contracts, entries: { rules: "rules.js", context: "context.js", presentation: "presentation.js" },
      files: [...roles.map(role => ({ path: role + ".js", role, sha256: byteDigest(bundles[role]), byteLength: Buffer.byteLength(bundles[role]) })),
        { ...asset, role: "asset" }],
      presentation: { version: 3, viewContract: "scene.v1", backgroundAssetId: "room", assets: [
        { ...asset, id: "room", role: "background", mimeType: "image/png", width: 1, height: 1, audience: "all", provenance: { kind: "library", libraryId: "room" } },
      ] },
      game: { seatCount: 3, config: {}, criteriaId: "points", tiePolicyId: "draw", communication: [] },
    };
    for (const role of roles) await writeFile(join(directory, manifest.entries[role]), bundles[role]);
    const artifact = { directory, manifest, packageDigest: packageDigest(manifest) };
    const run = (body: unknown) => runCompetitionOperation({ package: artifact, operation: "initialize", body });
    const input = "Quoted \" and emoji 🗝";
    const result = await run(input);
    expect(result.output).toEqual(canonicalDigest({ input, label: "Café 🟢" }));
    expect(result.response.requestId).toEqual(result.request.requestId);
    await expect(run(1)).rejects.toThrow("Invalid runtime request");
    await expect(run("invalid")).rejects.toMatchObject({ code: "invalid_action", message: "Action is not legal in this decision" });
    await expect(run("broken")).rejects.toThrow(SandboxPackageError);
    const broken = await run("broken").catch(error => error);
    expect(broken).toBeInstanceOf(SandboxPackageError);
    expect((broken as SandboxPackageError).privateDiagnostics).toMatchObject({
      operation: "initialize",
      role: "rules",
      contractError: expect.any(String),
    });
    await writeFile(join(directory, manifest.entries.rules), "changed");
    await expect(run(input)).rejects.toThrow("integrity failure");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
