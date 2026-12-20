import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeHouseReplayBundleDigest, ensureHouseReplayBaseBundle } from "./render";

const savedEnv = {
  INFLUENCE_RENDER_CONFIG_PACKAGED: process.env.INFLUENCE_RENDER_CONFIG_PACKAGED,
  SOURCE_DIRTY: process.env.SOURCE_DIRTY,
  GIT_SHA: process.env.GIT_SHA,
  HOUSE_REPLAY_PREBUNDLED_DIR: process.env.HOUSE_REPLAY_PREBUNDLED_DIR,
};

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test("computeHouseReplayBundleDigest invalidates on bun.lock, tsconfig, postcss, and workspace protocol changes", async () => {
  const repo = await mkdtemp(join(tmpdir(), "replay-bundle-digest-"));
  const webRoot = join(repo, "packages/web");
  try {
    await mkdir(join(webRoot, "src"), { recursive: true });
    await mkdir(join(repo, "packages/engine/src"), { recursive: true });
    await mkdir(join(repo, "packages/prompt-lab-protocol/src"), { recursive: true });

    await writeFile(join(repo, "bun.lock"), "{ \"lockfileVersion\": 1, \"a\": 1 }\n");
    await writeFile(join(repo, "package.json"), "{ \"name\": \"root\" }\n");
    await writeFile(join(repo, "tsconfig.json"), "{ \"compilerOptions\": { \"strict\": true } }\n");
    await writeFile(join(webRoot, "package.json"), "{ \"name\": \"web\" }\n");
    await writeFile(join(webRoot, "tsconfig.json"), "{ \"extends\": \"../../tsconfig.json\" }\n");
    await writeFile(join(webRoot, "tailwind.config.ts"), "export default {};\n");
    await writeFile(join(webRoot, "postcss.config.mjs"), "export default { plugins: {} };\n");
    await writeFile(join(webRoot, "src/index.ts"), "export const a = 1;\n");
    await writeFile(join(repo, "packages/engine/package.json"), "{ \"name\": \"engine\" }\n");
    await writeFile(join(repo, "packages/engine/tsconfig.json"), "{}\n");
    await writeFile(join(repo, "packages/engine/src/index.ts"), "export const e = 1;\n");
    await writeFile(join(repo, "packages/prompt-lab-protocol/package.json"), "{ \"name\": \"proto\" }\n");
    await writeFile(join(repo, "packages/prompt-lab-protocol/tsconfig.json"), "{}\n");
    await writeFile(join(repo, "packages/prompt-lab-protocol/src/index.ts"), "export const p = 1;\n");

    const baseDigest = await computeHouseReplayBundleDigest(webRoot);
    expect(baseDigest).toMatch(/^[a-f0-9]{64}$/);

    // Lockfile-only change must invalidate digest.
    await writeFile(join(repo, "bun.lock"), "{ \"lockfileVersion\": 1, \"a\": 2 }\n");
    const afterLock = await computeHouseReplayBundleDigest(webRoot);
    expect(afterLock).not.toBe(baseDigest);

    // Compiler config (tsconfig) change must invalidate digest.
    await writeFile(join(webRoot, "tsconfig.json"), "{ \"extends\": \"../../tsconfig.json\", \"compilerOptions\": { \"jsx\": \"react-jsx\" } }\n");
    const afterTsconfig = await computeHouseReplayBundleDigest(webRoot);
    expect(afterTsconfig).not.toBe(afterLock);

    // PostCSS config change must invalidate digest.
    await writeFile(join(webRoot, "postcss.config.mjs"), "export default { plugins: { autoprefixer: {} } };\n");
    const afterPostcss = await computeHouseReplayBundleDigest(webRoot);
    expect(afterPostcss).not.toBe(afterTsconfig);

    // Workspace dependency (prompt-lab-protocol) source change must invalidate digest.
    await writeFile(join(repo, "packages/prompt-lab-protocol/src/index.ts"), "export const p = 2;\n");
    const afterProtocol = await computeHouseReplayBundleDigest(webRoot);
    expect(afterProtocol).not.toBe(afterPostcss);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("ensureHouseReplayBaseBundle refuses mismatched packaged GIT_SHA prebundles even when digest matches", async () => {
  const dir = await mkdtemp(join(tmpdir(), "replay-bundle-packaged-"));
  const repo = join(dir, "repo");
  const webRoot = join(repo, "packages/web");
  const prebundledDir = join(dir, "prebundled");
  const cacheRoot = join(dir, "cache");
  try {
    await mkdir(join(webRoot, "src"), { recursive: true });
    await writeFile(join(webRoot, "src/index.ts"), "export const x = 1;\n");
    const digest = await computeHouseReplayBundleDigest(webRoot);

    // Stage a prebundled directory whose digest matches, but whose gitSha belongs to an OLD commit.
    await mkdir(prebundledDir, { recursive: true });
    await writeFile(join(prebundledDir, "index.html"), "<html>stale-prebundle</html>");
    await writeFile(
      join(prebundledDir, ".bundle-meta.json"),
      JSON.stringify({
        schema: "house.replay-base-bundle.v2",
        digest,
        gitSha: "1111111111111111111111111111111111111111",
        dirty: false,
      }),
    );

    // Stage a matching cached build in cacheRoot so we can observe prebundled rejection without invoking webpack.
    const cachedDir = join(cacheRoot, digest);
    await mkdir(cachedDir, { recursive: true });
    await writeFile(join(cachedDir, "index.html"), "<html>fresh-cache</html>");
    await writeFile(
      join(cachedDir, ".bundle-meta.json"),
      JSON.stringify({
        schema: "house.replay-base-bundle.v2",
        digest,
        gitSha: "2222222222222222222222222222222222222222",
        dirty: false,
      }),
    );

    process.env.INFLUENCE_RENDER_CONFIG_PACKAGED = "1";
    process.env.SOURCE_DIRTY = "0";
    process.env.GIT_SHA = "2222222222222222222222222222222222222222";

    // Mismatched packaged GIT_SHA MUST NOT fall back to prebundledDir via digest match.
    const mismatchResult = await ensureHouseReplayBaseBundle({ rootDir: webRoot, prebundledDir, cacheRoot });
    expect(mismatchResult.source).toBe("cached");
    expect(mismatchResult.bundleDir).toBe(cachedDir);

    // Matching packaged GIT_SHA reuses prebundledDir immediately.
    process.env.GIT_SHA = "1111111111111111111111111111111111111111";
    const matchResult = await ensureHouseReplayBaseBundle({ rootDir: webRoot, prebundledDir, cacheRoot });
    expect(matchResult.source).toBe("prebundled");
    expect(matchResult.bundleDir).toBe(prebundledDir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
