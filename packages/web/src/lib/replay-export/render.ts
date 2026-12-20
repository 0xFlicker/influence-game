import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { writeHouseStylesheet } from "./house-styles";
import { resolve, dirname, join } from "node:path";
import {
  copyFile,
  mkdir,
  readdir,
  readFile,
  stat,
  writeFile,
  mkdtemp,
  rm,
  link,
  rename,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { bundle } from "@remotion/bundler";
import {
  renderMedia,
  renderFrames,
  selectComposition,
  makeCancelSignal,
} from "@remotion/renderer";
import { probe, runProcess, runWithConcurrency, sha256 } from "./assets";
import type { ReplayManifest } from "./manifest";
import { createRenderProgress } from "./progress";
import {fileIdentity,rendererProvenance} from "./provenance";
const webRoot = resolve(import.meta.dir, "../../.."),
  repoRoot = resolve(webRoot, "../..");

const HOUSE_REPLAY_BUNDLE_SCHEMA = "house.replay-base-bundle.v2";

interface BaseBundleMeta {
  schema: typeof HOUSE_REPLAY_BUNDLE_SCHEMA;
  digest: string;
  gitSha?: string;
  dirty?: boolean;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function linkOrCopy(source: string, destination: string): Promise<void> {
  try {
    await link(source, destination);
    return;
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : "";
    if (code === "EEXIST") {
      await rm(destination, { force: true });
      try {
        await link(source, destination);
        return;
      } catch {
        // Fall through to copyFile on cross-device or unsupported hardlink.
      }
    }
  }
  await copyFile(source, destination);
}

/**
 * Collect and link (with copyFile fallback) one or more source->target trees inside a single
 * bounded-concurrency operation so any failure cancels and drains every active worker before
 * returning (preventing scratch-cleanup races).
 */
export async function linkTreesConcurrently(
  jobs: readonly { sourceDir: string; targetDir: string; skipNames?: ReadonlySet<string> }[],
  options: {
    concurrency?: number;
    signal?: AbortSignal;
    linkFile?: (source: string, destination: string, signal: AbortSignal) => Promise<void>;
  } = {},
): Promise<void> {
  options.signal?.throwIfAborted();
  const pairs: Array<{ source: string; destination: string }> = [];
  for (const job of jobs) {
    const walk = async (src: string, dst: string) => {
      options.signal?.throwIfAborted();
      const entries = await readdir(src, { withFileTypes: true });
      for (const entry of entries) {
        if (job.skipNames?.has(entry.name)) continue;
        const nextSrc = join(src, entry.name);
        const nextDst = join(dst, entry.name);
        if (entry.isDirectory()) {
          await walk(nextSrc, nextDst);
        } else if (entry.isFile()) {
          pairs.push({ source: nextSrc, destination: nextDst });
        }
      }
    };
    await walk(job.sourceDir, job.targetDir);
  }
  const dirs = new Set<string>();
  for (const { destination } of pairs) {
    dirs.add(dirname(destination));
  }
  for (const dir of dirs) {
    options.signal?.throwIfAborted();
    await mkdir(dir, { recursive: true });
  }
  const linkFn = options.linkFile ?? (async (source: string, destination: string) => linkOrCopy(source, destination));
  await runWithConcurrency(
    pairs,
    options.concurrency ?? 16,
    async ({ source, destination }, _index, workerSignal) => {
      await linkFn(source, destination, workerSignal);
    },
    options.signal,
  );
}

/** Deterministic content digest of all source/config inputs affecting the Remotion HouseReplay JS/CSS bundle. */
export async function computeHouseReplayBundleDigest(rootDir = webRoot): Promise<string> {
  const hash = createHash("sha256");
  hash.update(HOUSE_REPLAY_BUNDLE_SCHEMA);
  const files: string[] = [];
  const addFileIfPresent = async (path: string) => {
    if (await fileExists(path)) files.push(path);
  };
  const collectTree = async (dir: string) => {
    if (!(await fileExists(dir))) return;
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === "__tests__" || entry.name === "node_modules" || entry.name === ".next") continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await collectTree(full);
      } else if (
        entry.isFile() &&
        /\.(ts|tsx|js|jsx|mjs|cjs|css|json)$/.test(entry.name) &&
        !/\.test\./.test(entry.name)
      ) {
        files.push(full);
      }
    }
  };
  const baseRepoRoot = resolve(rootDir, "../..");
  await addFileIfPresent(join(baseRepoRoot, "bun.lock"));
  await addFileIfPresent(join(baseRepoRoot, "package.json"));
  await addFileIfPresent(join(baseRepoRoot, "tsconfig.json"));
  await addFileIfPresent(join(rootDir, "package.json"));
  await addFileIfPresent(join(rootDir, "tsconfig.json"));
  await addFileIfPresent(join(rootDir, "tailwind.config.ts"));
  await addFileIfPresent(join(rootDir, "postcss.config.mjs"));
  await addFileIfPresent(join(rootDir, "postcss.config.js"));
  await addFileIfPresent(join(rootDir, "postcss.config.cjs"));
  await addFileIfPresent(join(rootDir, "remotion.config.ts"));
  await addFileIfPresent(join(baseRepoRoot, "packages/engine/package.json"));
  await addFileIfPresent(join(baseRepoRoot, "packages/engine/tsconfig.json"));
  await addFileIfPresent(join(baseRepoRoot, "packages/prompt-lab-protocol/package.json"));
  await addFileIfPresent(join(baseRepoRoot, "packages/prompt-lab-protocol/tsconfig.json"));
  await collectTree(join(rootDir, "src"));
  await collectTree(join(baseRepoRoot, "packages/engine/src"));
  await collectTree(join(baseRepoRoot, "packages/prompt-lab-protocol/src"));
  files.sort();
  for (const file of files) {
    hash.update("\0");
    hash.update(file.slice(baseRepoRoot.length));
    hash.update("\0");
    hash.update(await readFile(file));
  }
  return hash.digest("hex");
}

async function readValidBaseBundleMeta(dir: string): Promise<BaseBundleMeta | null> {
  const metaPath = join(dir, ".bundle-meta.json");
  const indexPath = join(dir, "index.html");
  if (!(await fileExists(metaPath)) || !(await fileExists(indexPath))) return null;
  try {
    const parsed = JSON.parse(await readFile(metaPath, "utf8")) as Partial<BaseBundleMeta>;
    if (
      parsed.schema === HOUSE_REPLAY_BUNDLE_SCHEMA &&
      typeof parsed.digest === "string" &&
      /^[a-f0-9]{64}$/.test(parsed.digest)
    ) {
      return parsed as BaseBundleMeta;
    }
  } catch {
    return null;
  }
  return null;
}

const inProcessBundleCache = new Map<string, Promise<{ bundleDir: string; digest: string; source: "prebundled" | "cached" | "built" }>>();

/**
 * Resolve or build the reusable asset-free Remotion `HouseReplay` JS/CSS bundle.
 * - In packaged containers: reuses the image-baked `HOUSE_REPLAY_PREBUNDLED_DIR` in ~0ms.
 * - Locally / unbaked: reuses a digest-keyed tmpdir cache (`house-replay-bundle-cache/<digest>`)
 *   so webpack + Tailwind only run once per renderer source digest.
 */
export async function ensureHouseReplayBaseBundle(options: {
  rootDir?: string;
  outDir?: string;
  prebundledDir?: string;
  cacheRoot?: string;
  signal?: AbortSignal;
  forceRebuild?: boolean;
  buildBundle?: (params: { rootDir: string; outDir: string; signal?: AbortSignal }) => Promise<void>;
  renameDir?: (from: string, to: string) => Promise<void>;
} = {}): Promise<{ bundleDir: string; digest: string; source: "prebundled" | "cached" | "built" }> {
  const rootDir = options.rootDir ?? webRoot;
  const prebundledDir = options.prebundledDir ?? (process.env.HOUSE_REPLAY_PREBUNDLED_DIR?.trim() || join(rootDir, ".house-replay-bundle"));
  const packagedCleanSha =
    process.env.INFLUENCE_RENDER_CONFIG_PACKAGED === "1" &&
    process.env.SOURCE_DIRTY !== "1" &&
    Boolean(process.env.GIT_SHA && /^[a-f0-9]{7,40}$/.test(process.env.GIT_SHA));

  // Fast path in clean packaged containers: trust the immutable image's matching GIT_SHA prebundle,
  // and refuse digest-only fallback if a packaged prebundle carries a mismatched/dirty Git SHA.
  let allowPrebundledDigestFallback = true;
  if (!options.forceRebuild && !options.outDir && packagedCleanSha) {
    const preMeta = await readValidBaseBundleMeta(prebundledDir);
    if (preMeta) {
      if (preMeta.gitSha === process.env.GIT_SHA && preMeta.dirty === false) {
        return { bundleDir: prebundledDir, digest: preMeta.digest, source: "prebundled" };
      }
      allowPrebundledDigestFallback = false;
    }
  }

  const digest = await computeHouseReplayBundleDigest(rootDir);
  if (!options.forceRebuild && !options.outDir && allowPrebundledDigestFallback) {
    const preMeta = await readValidBaseBundleMeta(prebundledDir);
    if (preMeta && preMeta.digest === digest) {
      return { bundleDir: prebundledDir, digest, source: "prebundled" };
    }
  }

  const cacheRoot = options.cacheRoot ?? join(tmpdir(), "house-replay-bundle-cache");
  const targetDir = options.outDir ?? join(cacheRoot, digest);
  if (!options.forceRebuild) {
    const cachedMeta = await readValidBaseBundleMeta(targetDir);
    if (cachedMeta && cachedMeta.digest === digest) {
      return { bundleDir: targetDir, digest, source: "cached" };
    }
  }

  const cacheKey = `${rootDir}:${targetDir}:${digest}`;
  if (!options.forceRebuild) {
    const existing = inProcessBundleCache.get(cacheKey);
    if (existing) return existing;
  }

  const buildPromise = (async (): Promise<{ bundleDir: string; digest: string; source: "prebundled" | "cached" | "built" }> => {
    const buildScratch = await mkdtemp(join(tmpdir(), "house-replay-prebundle-"));
    try {
      options.signal?.throwIfAborted();
      const stagedOutDir = join(buildScratch, "bundle");
      if (options.buildBundle) {
        await mkdir(stagedOutDir, { recursive: true });
        await options.buildBundle({ rootDir, outDir: stagedOutDir, signal: options.signal });
      } else {
        const emptyPublicDir = join(buildScratch, "empty-public");
        await mkdir(emptyPublicDir, { recursive: true });
        const stylesheet = await writeHouseStylesheet(buildScratch, rootDir);
        const entry = join(buildScratch, "entry.tsx");
        await writeFile(
          entry,
          `import ${JSON.stringify(stylesheet)};\nimport ${JSON.stringify(join(rootDir, "src/remotion/house-replay/index.tsx"))};\n`,
        );
        await bundle({
          entryPoint: entry,
          ignoreRegisterRootWarning: true,
          rootDir,
          publicDir: emptyPublicDir,
          outDir: stagedOutDir,
          webpackOverride: (config) => {
            for (const rule of config.module?.rules ?? [])
              if (rule && typeof rule === "object" && Array.isArray(rule.use))
                for (const loader of rule.use)
                  if (
                    loader &&
                    typeof loader === "object" &&
                    loader.loader?.includes("css-loader")
                  )
                    loader.options = {
                      ...(typeof loader.options === "object" ? loader.options : {}),
                      url: false,
                    };
            return {
              ...config,
              resolve: {
                ...config.resolve,
                alias: { ...config.resolve?.alias, "@": join(rootDir, "src") },
              },
            };
          },
        });
      }
      options.signal?.throwIfAborted();
      const meta: BaseBundleMeta = {
        schema: HOUSE_REPLAY_BUNDLE_SCHEMA,
        digest,
        ...(process.env.GIT_SHA ? { gitSha: process.env.GIT_SHA } : {}),
        dirty: process.env.SOURCE_DIRTY === "1",
      };
      await writeFile(join(stagedOutDir, ".bundle-meta.json"), JSON.stringify(meta));
      await mkdir(dirname(targetDir), { recursive: true });
      if (options.forceRebuild) {
        await rm(targetDir, { recursive: true, force: true });
      } else if (await fileExists(targetDir)) {
        const existingMeta = await readValidBaseBundleMeta(targetDir);
        if (existingMeta && existingMeta.digest === digest) {
          return { bundleDir: targetDir, digest, source: "cached" };
        }
        await rm(targetDir, { recursive: true, force: true });
      }
      const moveDir = options.renameDir ?? rename;
      try {
        await moveDir(stagedOutDir, targetDir);
      } catch (error) {
        const code = error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : "";
        if (code === "EXDEV") {
          // Cross-device fallback: stage inside the destination parent directory first, then
          // atomically rename into `targetDir` so concurrent readers never see partial files.
          const exdevStaging = await mkdtemp(join(dirname(targetDir), ".house-replay-stage-"));
          try {
            await linkTreesConcurrently([{ sourceDir: stagedOutDir, targetDir: exdevStaging }], { signal: options.signal });
            try {
              await moveDir(exdevStaging, targetDir);
            } catch (exdevRenameError) {
              const exdevCode = exdevRenameError && typeof exdevRenameError === "object" && "code" in exdevRenameError
                ? String((exdevRenameError as { code?: unknown }).code)
                : "";
              const raceMeta = await readValidBaseBundleMeta(targetDir);
              if (raceMeta && raceMeta.digest === digest) {
                return { bundleDir: targetDir, digest, source: "cached" };
              }
              if (exdevCode === "EEXIST" || exdevCode === "ENOTEMPTY" || exdevCode === "EISDIR" || exdevCode === "EPERM") {
                await rm(targetDir, { recursive: true, force: true });
                await moveDir(exdevStaging, targetDir);
              } else {
                throw exdevRenameError;
              }
            }
          } finally {
            await rm(exdevStaging, { recursive: true, force: true });
          }
        } else {
          // Concurrent process may have populated the identical digest directory first.
          const raceMeta = await readValidBaseBundleMeta(targetDir);
          if (raceMeta && raceMeta.digest === digest) {
            return { bundleDir: targetDir, digest, source: "cached" };
          }
          if (code === "EEXIST" || code === "ENOTEMPTY" || code === "EISDIR" || code === "EPERM") {
            await rm(targetDir, { recursive: true, force: true });
            try {
              await moveDir(stagedOutDir, targetDir);
              return { bundleDir: targetDir, digest, source: "built" };
            } catch (retryError) {
              const postRetryMeta = await readValidBaseBundleMeta(targetDir);
              if (postRetryMeta && postRetryMeta.digest === digest) {
                return { bundleDir: targetDir, digest, source: "cached" };
              }
              throw retryError;
            }
          }
          throw error;
        }
      }
      return { bundleDir: targetDir, digest, source: "built" };
    } finally {
      await rm(buildScratch, { recursive: true, force: true });
    }
  })();

  if (!options.forceRebuild) {
    inProcessBundleCache.set(cacheKey, buildPromise);
    const evict = () => {
      if (inProcessBundleCache.get(cacheKey) === buildPromise) {
        inProcessBundleCache.delete(cacheKey);
      }
    };
    void buildPromise.then(evict, evict);
  }
  return buildPromise;
}

/** Own the temporary browser bundle and layout prepass for encoding or frame verification. */
export async function withPreparedReplay<T>(
  manifest: ReplayManifest,
  bundleDir: string,
  signal: AbortSignal,
  run: (
    serveUrl: string,
    manifest: ReplayManifest,
    cancelSignal: ReturnType<typeof makeCancelSignal>["cancelSignal"],
  ) => Promise<T>,
  browserExecutable = process.env.REPLAY_BROWSER_EXECUTABLE,
): Promise<T> {
  const scratch = await mkdtemp(join(tmpdir(), "house-replay-"));
  // Remotion's Chromium runner exits synchronously on SIGINT. Own files still need cleanup.
  const cleanupOnExit = () => rmSync(scratch, { recursive: true, force: true });
  process.once("exit", cleanupOnExit);
  const { cancel, cancelSignal } = makeCancelSignal();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const baseBundle = await ensureHouseReplayBaseBundle({ signal });
    console.log(
      baseBundle.source === "built"
        ? "Bundled shared replay stages…"
        : `Reusing ${baseBundle.source} HouseReplay bundle (${baseBundle.digest.slice(0, 12)})…`,
    );
    const serveUrl = join(scratch, "serve");
    const servePublic = join(serveUrl, "public");
    await mkdir(servePublic, { recursive: true });
    // Remotion's `staticFile()` resolves under `<serveUrl>/public/...` while root-relative
    // paths resolve under `<serveUrl>/...`; link base bundle, static art, and frozen assets
    // in one drained bounded-concurrency operation so cleanup never races a live sibling worker.
    const staticDir = join(bundleDir, "static");
    const assetsDir = join(bundleDir, "assets");
    await mkdir(assetsDir, { recursive: true });
    const treeJobs: Array<{ sourceDir: string; targetDir: string; skipNames?: ReadonlySet<string> }> = [
      { sourceDir: baseBundle.bundleDir, targetDir: serveUrl, skipNames: new Set([".bundle-meta.json"]) },
      { sourceDir: assetsDir, targetDir: join(serveUrl, "assets") },
      { sourceDir: assetsDir, targetDir: join(servePublic, "assets") },
    ];
    if (await fileExists(staticDir)) {
      treeJobs.push(
        { sourceDir: staticDir, targetDir: serveUrl },
        { sourceDir: staticDir, targetDir: servePublic },
      );
    }
    await linkTreesConcurrently(treeJobs, { signal });
    signal.throwIfAborted();
    if (!manifest.layouts || !manifest.pages) {
      console.log("Measuring and freezing speech/thinking layout…");
      const layouts = { ...manifest.layouts },
        pages = { ...manifest.pages };
      const preparation = { manifest, prepare: true };
      const measured = await selectComposition({
        browserExecutable,
        serveUrl,
        id: "HouseReplay",
        inputProps: preparation,
        timeoutInMilliseconds: 60000,
      });
      await renderFrames({
        browserExecutable,
        composition: measured,
        serveUrl,
        inputProps: preparation,
        outputDir: join(scratch, "layout"),
        onStart: () => console.log("Layout prepass started"),
        onFrameUpdate: () => undefined,
        // Freeze every measured layout artifact without capturing unused pixels.
        imageFormat: "none",
        concurrency: 1,
        cancelSignal,
        timeoutInMilliseconds: 60000,
        onArtifact: (artifact) => {
          const measured = JSON.parse(
            typeof artifact.content === "string"
              ? artifact.content
              : new TextDecoder().decode(artifact.content),
          );
          Object.assign(layouts, measured.layouts);
          Object.assign(pages, measured.pages);
        },
      });
      manifest = { ...manifest, layouts, pages };
      await writeFile(
        join(bundleDir, "manifest.json"),
        JSON.stringify(manifest, null, 2),
      );
    }
    signal.throwIfAborted();
    return await run(serveUrl, manifest, cancelSignal);
  } finally {
    signal.removeEventListener("abort", cancel);
    await rm(scratch, { recursive: true, force: true });
    process.removeListener("exit", cleanupOnExit);
  }
}

export async function renderReplay(
  manifest: ReplayManifest,
  bundleDir: string,
  output: string,
  overwrite: boolean,
  signal: AbortSignal,
  options: {onProgress?:(progress:number)=>void;browserExecutable?:string} = {},
) {
  const browserExecutable = options.browserExecutable ?? process.env.REPLAY_BROWSER_EXECUTABLE;
  const concurrency = Number(process.env.REPLAY_RENDER_CONCURRENCY ?? 1);
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8) throw new Error("REPLAY_RENDER_CONCURRENCY must be an integer from 1 to 8");
  await mkdir(dirname(output), { recursive: true });
  const partial = join(dirname(output), `.${crypto.randomUUID()}.mp4`);
  const cleanupOnExit = () => rmSync(partial, { force: true });
  process.once("exit", cleanupOnExit);
  const started = Date.now();
  try {
    await withPreparedReplay(
      manifest,
      bundleDir,
      signal,
      async (serveUrl, manifest, cancelSignal) => {
        const inputProps = { manifest };
        const composition = await selectComposition({
          browserExecutable,
          serveUrl,
          id: "HouseReplay",
          inputProps,
          timeoutInMilliseconds: 60000,
        });
        const scheduledAudio = manifest.audio.clips.some(clip => clip.endMs > manifest.range.fromFrame*1000/manifest.fps && clip.startMs < manifest.range.untilFrame*1000/manifest.fps);
        const progress = createRenderProgress();
        let rendered = false;
        try {
          await renderMedia({
            browserExecutable,
            composition,
            serveUrl,
            inputProps,
            codec: "h264",
            audioCodec: "aac",
            // Layout Artifacts are not audio. Remotion can otherwise synthesize a silent AAC track.
            muted:!scheduledAudio,
            outputLocation: partial,
            concurrency,
            cancelSignal,
            timeoutInMilliseconds: 60000,
            onProgress: value=> {progress.update(value);options.onProgress?.(value.progress);},
          });
          rendered = true;
        } finally {
          progress.finish(rendered);
        }
        console.log("Checking encoded video and saving receipt…");
        const metadata = await probe(partial, signal),
          video = metadata.streams.find(
            (stream) => stream.codec_type === "video",
          );
        const expected =
          (manifest.range.untilFrame - manifest.range.fromFrame) / manifest.fps;
        if (
          video?.codec_name !== "h264" ||
          video.width !== manifest.width ||
          video.height !== manifest.height ||
          !Number.isFinite(Number(video.duration)) ||
          Math.abs(Number(video.duration) - expected) > 1 / manifest.fps + .01
        )
          throw new Error("Encoded video failed output validation");
        if (
          scheduledAudio &&
          !metadata.streams.some(
            (stream) =>
              stream.codec_type === "audio" && stream.codec_name === "aac",
          )
        )
          throw new Error("Encoded replay is missing audio");
        const identity = await fileIdentity(partial),
          receipt = {
            schema: "house.replay-export-receipt",
            manifestHash: sha256(JSON.stringify(manifest)),
            preparedRevision: manifest.revision,
            preparedDirty: manifest.dirty,
            ...await rendererProvenance(repoRoot),
            range: manifest.range,
            outputHash: identity.sha256,
            bytes: identity.byteLength,
            durationSeconds: expected,
            width: manifest.width,
            height: manifest.height,
            fps: manifest.fps,
            elapsedSeconds: (Date.now() - started) / 1000,
            bun: Bun.version,
            ffmpeg: (await runProcess("ffmpeg", ["-version"], signal)).split(
              "\n",
            )[0],
          };
        if (overwrite) await rename(partial, output);
        else {
          await link(partial, output);
          await rm(partial);
        }
        await writeFile(
          `${output}.receipt.json`,
          JSON.stringify(receipt, null, 2),
        );
        console.log(
          `Saved ${output} (${receipt.elapsedSeconds.toFixed(1)}s rendering, ${(identity.byteLength / 1024 / 1024).toFixed(1)} MiB)`,
        );
      },
      browserExecutable,
    );
  } finally {
    await rm(partial, { force: true });
    process.removeListener("exit", cleanupOnExit);
  }
}
