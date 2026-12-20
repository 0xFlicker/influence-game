import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { houseStylesheetContentGlobs, writeHouseStylesheet } from "./house-styles";
import {
  computeHouseReplayBundleDigest,
  ensureHouseReplayBaseBundle,
  linkTreesConcurrently,
} from "./render";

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

test("F-017: writeHouseStylesheet and computeHouseReplayBundleDigest exclude the exact same test sources", async () => {
  const repo = await mkdtemp(join(tmpdir(), "replay-bundle-tailwind-parity-"));
  const webRoot = join(repo, "packages/web");
  const outA = join(repo, "out-a");
  const outB = join(repo, "out-b");
  const outC = join(repo, "out-c");
  try {
    await mkdir(join(webRoot, "src/app"), { recursive: true });
    await mkdir(join(webRoot, "src/__tests__"), { recursive: true });
    await mkdir(outA, { recursive: true });
    await mkdir(outB, { recursive: true });
    await mkdir(outC, { recursive: true });

    await writeFile(join(webRoot, "src/app/globals.css"), "@tailwind utilities;\n");
    await writeFile(join(webRoot, "src/component.tsx"), `export const A = () => <div className="bg-[#112233]" />;\n`);

    const globs = houseStylesheetContentGlobs(webRoot);
    expect(globs.some(g => g.startsWith("!") && g.includes("__tests__"))).toBe(true);
    expect(globs.some(g => g.startsWith("!") && g.includes(".test."))).toBe(true);

    const digestBefore = await computeHouseReplayBundleDigest(webRoot);
    const cssBefore = await readFile(await writeHouseStylesheet(outA, webRoot), "utf8");
    expect(cssBefore).toContain("#112233");

    // Adding arbitrary utility classes inside excluded __tests__ and *.test.tsx MUST NOT change
    // EITHER the bundle digest OR the generated Tailwind stylesheet!
    await writeFile(
      join(webRoot, "src/__tests__/ignored.tsx"),
      `export const IgnoredDir = () => <div className="bg-[#dead01]" />;\n`,
    );
    await writeFile(
      join(webRoot, "src/component.test.tsx"),
      `export const IgnoredFile = () => <div className="bg-[#dead02]" />;\n`,
    );
    const digestAfterTests = await computeHouseReplayBundleDigest(webRoot);
    const cssAfterTests = await readFile(await writeHouseStylesheet(outB, webRoot), "utf8");
    expect(digestAfterTests).toBe(digestBefore);
    expect(cssAfterTests).toBe(cssBefore);
    expect(cssAfterTests).not.toContain("#dead01");
    expect(cssAfterTests).not.toContain("#dead02");

    // Adding a utility class in a real non-test source file MUST change BOTH the digest and stylesheet.
    await writeFile(join(webRoot, "src/component.tsx"), `export const A = () => <div className="bg-[#112233] bg-[#445566]" />;\n`);
    const digestAfterProd = await computeHouseReplayBundleDigest(webRoot);
    const cssAfterProd = await readFile(await writeHouseStylesheet(outC, webRoot), "utf8");
    expect(digestAfterProd).not.toBe(digestBefore);
    expect(cssAfterProd).toContain("#445566");
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("F-018: linkTreesConcurrently drains delayed sibling workers before rejecting so scratch cleanup never races", async () => {
  const dir = await mkdtemp(join(tmpdir(), "replay-link-trees-drain-"));
  const srcA = join(dir, "src-a");
  const srcB = join(dir, "src-b");
  const dstA = join(dir, "dst-a");
  const dstB = join(dir, "dst-b");
  try {
    await mkdir(srcA, { recursive: true });
    await mkdir(srcB, { recursive: true });
    await writeFile(join(srcA, "fail.bin"), "boom");
    await writeFile(join(srcB, "slow.bin"), "slow");
    await writeFile(join(srcB, "never.bin"), "never");

    let slowSiblingAborted = false;
    let slowSiblingSettled = false;
    let startedNever = false;

    await expect(
      linkTreesConcurrently(
        [
          { sourceDir: srcA, targetDir: dstA },
          { sourceDir: srcB, targetDir: dstB },
        ],
        {
          concurrency: 2,
          linkFile: async (source, _destination, workerSignal) => {
            if (source.endsWith("fail.bin")) {
              await new Promise((resolve) => setTimeout(resolve, 10));
              throw new Error("injected-link-failure");
            }
            if (source.endsWith("never.bin")) {
              startedNever = true;
              return;
            }
            await new Promise<void>((resolve) => {
              const fallbackTimer = setTimeout(() => {
                slowSiblingSettled = true;
                resolve();
              }, 200);
              workerSignal.addEventListener(
                "abort",
                () => {
                  slowSiblingAborted = true;
                  setTimeout(() => {
                    clearTimeout(fallbackTimer);
                    slowSiblingSettled = true;
                    resolve();
                  }, 30);
                },
                { once: true },
              );
            });
          },
        },
      ),
    ).rejects.toThrow("injected-link-failure");

    // Delayed sibling MUST have observed abort and completely settled BEFORE linkTreesConcurrently rejected.
    expect(slowSiblingAborted).toBe(true);
    expect(slowSiblingSettled).toBe(true);
    expect(startedNever).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("F-019: ensureHouseReplayBaseBundle evicts settled promises so deleted or corrupt disk caches rebuild in the same process", async () => {
  const dir = await mkdtemp(join(tmpdir(), "replay-bundle-rebuild-"));
  const repo = join(dir, "repo");
  const webRoot = join(repo, "packages/web");
  const prebundledDir = join(dir, "missing-prebundled");
  const cacheRoot = join(dir, "cache");
  try {
    await mkdir(join(webRoot, "src"), { recursive: true });
    await writeFile(join(webRoot, "src/index.ts"), "export const v = 1;\n");

    let buildCount = 0;
    const fakeBuild = async ({ outDir }: { outDir: string }) => {
      buildCount++;
      await new Promise((resolve) => setTimeout(resolve, 20));
      await writeFile(join(outDir, "index.html"), `<html>build-${buildCount}</html>`);
    };

    // 1. Concurrent first calls deduplicate into a single in-flight build.
    const [firstA, firstB] = await Promise.all([
      ensureHouseReplayBaseBundle({ rootDir: webRoot, prebundledDir, cacheRoot, buildBundle: fakeBuild }),
      ensureHouseReplayBaseBundle({ rootDir: webRoot, prebundledDir, cacheRoot, buildBundle: fakeBuild }),
    ]);
    expect(buildCount).toBe(1);
    expect(firstA.source).toBe("built");
    expect(firstB.bundleDir).toBe(firstA.bundleDir);
    expect(await readFile(join(firstA.bundleDir, "index.html"), "utf8")).toBe("<html>build-1</html>");

    // 2. Subsequent call reuses the validated on-disk cache.
    const warm = await ensureHouseReplayBaseBundle({ rootDir: webRoot, prebundledDir, cacheRoot, buildBundle: fakeBuild });
    expect(buildCount).toBe(1);
    expect(warm.source).toBe("cached");

    // 3. Deleting the disk cache directory in the same process MUST trigger a fresh rebuild.
    await rm(firstA.bundleDir, { recursive: true, force: true });
    const rebuiltAfterDelete = await ensureHouseReplayBaseBundle({
      rootDir: webRoot,
      prebundledDir,
      cacheRoot,
      buildBundle: fakeBuild,
    });
    expect(buildCount).toBe(2);
    expect(rebuiltAfterDelete.source).toBe("built");
    expect(await readFile(join(rebuiltAfterDelete.bundleDir, "index.html"), "utf8")).toBe("<html>build-2</html>");

    // 4. Corrupting .bundle-meta.json on disk in the same process MUST safely replace the directory and rebuild.
    await writeFile(join(rebuiltAfterDelete.bundleDir, ".bundle-meta.json"), "{corrupt-json");
    const rebuiltAfterCorrupt = await ensureHouseReplayBaseBundle({
      rootDir: webRoot,
      prebundledDir,
      cacheRoot,
      buildBundle: fakeBuild,
    });
    expect(buildCount).toBe(3);
    expect(rebuiltAfterCorrupt.source).toBe("built");
    expect(await readFile(join(rebuiltAfterCorrupt.bundleDir, "index.html"), "utf8")).toBe("<html>build-3</html>");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("F-023: cross-device EXDEV bundle publication stages into destination parent before atomic rename and cleans up staging dirs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "replay-bundle-exdev-"));
  const repo = join(dir, "repo");
  const webRoot = join(repo, "packages/web");
  const prebundledDir = join(dir, "missing-prebundled");
  const cacheRoot = join(dir, "cache");
  try {
    await mkdir(join(webRoot, "src"), { recursive: true });
    await writeFile(join(webRoot, "src/index.ts"), "export const exdev = 1;\n");

    const observedRenames: Array<{ from: string; to: string; stagedEntries?: string[] }> = [];
    let firstAttempt = true;
    const result = await ensureHouseReplayBaseBundle({
      rootDir: webRoot,
      prebundledDir,
      cacheRoot,
      buildBundle: async ({ outDir }) => {
        await writeFile(join(outDir, "index.html"), "<html>exdev-ok</html>");
        await writeFile(join(outDir, "chunk-0.js"), "console.log('chunk');");
      },
      renameDir: async (from, to) => {
        if (firstAttempt) {
          firstAttempt = false;
          observedRenames.push({ from, to });
          const exdevErr = Object.assign(new Error("cross-device link not permitted"), { code: "EXDEV" });
          throw exdevErr;
        }
        // On the atomic publish rename, ALL files (including chunks and metadata) must already exist
        // inside the sibling staging directory under `cacheRoot`, while `targetDir` does not yet exist!
        const stagedEntries = (await readdir(from)).sort();
        observedRenames.push({ from, to, stagedEntries });
        await rename(from, to);
      },
    });

    expect(result.source).toBe("built");
    expect(observedRenames).toHaveLength(2);
    expect(observedRenames[1]!.from.startsWith(join(cacheRoot, ".house-replay-stage-"))).toBe(true);
    expect(observedRenames[1]!.stagedEntries).toEqual([".bundle-meta.json", "chunk-0.js", "index.html"]);
    expect(await readFile(join(result.bundleDir, "chunk-0.js"), "utf8")).toBe("console.log('chunk');");
    // No leftover `.house-replay-stage-*` staging directories in cacheRoot.
    const cacheEntries = await readdir(cacheRoot);
    expect(cacheEntries.some((name) => name.startsWith(".house-replay-stage-"))).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
