#!/usr/bin/env bun
/**
 * Upload static onboarding reveal media (`packages/web/public/onboarding/*`) to
 * the House public S3 bucket(s) under `onboarding/v1/` with immutable CDN cache
 * headers and verify public delivery over CloudFront.
 *
 * Usage:
 *   bun scripts/upload-onboarding-media.ts --env staging --profile fls-power
 *   bun scripts/upload-onboarding-media.ts --env prod --profile fls-power
 *   bun scripts/upload-onboarding-media.ts --env all --profile fls-power
 */
import { statSync } from "node:fs";
import { resolve } from "node:path";

const ACCOUNT_ID = "978355607658";
const VERSION = "v1";
const MEDIA_DIR = resolve(import.meta.dir, "../packages/web/public/onboarding");

const ASSETS: ReadonlyArray<{ file: string; contentType: string }> = [
  { file: "hall-stage-bg.webp", contentType: "image/webp" },
  { file: "stage1-closed.webp", contentType: "image/webp" },
  { file: "stage2-open.webp", contentType: "image/webp" },
  { file: "stage1.mp4", contentType: "video/mp4" },
  { file: "stage2.mp4", contentType: "video/mp4" },
  { file: "approach-score.mp3", contentType: "audio/mpeg" },
  { file: "reveal-score.mp3", contentType: "audio/mpeg" },
];

const TARGETS = {
  staging: {
    bucket: `falsefloor-house-staging-public-${ACCOUNT_ID}`,
    publicOrigin: "https://assets-staging.thehouse.game",
  },
  prod: {
    bucket: `falsefloor-house-prod-public-${ACCOUNT_ID}`,
    publicOrigin: "https://assets.thehouse.game",
  },
} as const;

function parseArgs(argv: string[]) {
  let env: "staging" | "prod" | "all" = "all";
  let profile = "";
  let skipVerify = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--env" && argv[i + 1]) {
      const val = argv[++i];
      if (val !== "staging" && val !== "prod" && val !== "all") {
        throw new Error(`Invalid --env "${val}". Expected staging, prod, or all.`);
      }
      env = val;
    } else if (arg === "--profile" && argv[i + 1]) {
      profile = argv[++i]!;
    } else if (arg === "--skip-verify") {
      skipVerify = true;
    }
  }
  return { env, profile, skipVerify };
}

async function uploadTarget(
  name: "staging" | "prod",
  profile: string,
  skipVerify: boolean,
) {
  const target = TARGETS[name];
  console.log(`\n==> Uploading onboarding/${VERSION} assets to ${name} (s3://${target.bucket})`);

  for (const asset of ASSETS) {
    const localPath = resolve(MEDIA_DIR, asset.file);
    const size = statSync(localPath).size;
    const s3Uri = `s3://${target.bucket}/onboarding/${VERSION}/${asset.file}`;
    const cmd = [
      "aws",
      ...(profile ? ["--profile", profile] : []),
      "s3",
      "cp",
      localPath,
      s3Uri,
      "--content-type",
      asset.contentType,
      "--cache-control",
      "public, max-age=31536000, immutable",
    ];
    const result = Bun.spawnSync(cmd, { stdout: "inherit", stderr: "inherit" });
    if (result.exitCode !== 0) {
      throw new Error(`Upload failed for ${s3Uri} (exit ${result.exitCode})`);
    }
    console.log(`  uploaded ${asset.file} (${size} bytes)`);
  }

  if (skipVerify) return;

  console.log(`==> Verifying CloudFront delivery at ${target.publicOrigin}/onboarding/${VERSION}/`);
  for (const asset of ASSETS) {
    const localSize = statSync(resolve(MEDIA_DIR, asset.file)).size;
    const url = `${target.publicOrigin}/onboarding/${VERSION}/${asset.file}`;
    const response = await fetch(url, { method: "HEAD" });
    const remoteSize = Number(response.headers.get("content-length") ?? "0");
    if (!response.ok || remoteSize !== localSize) {
      throw new Error(
        `Verification failed for ${url}: HTTP ${response.status}, content-length=${remoteSize} (expected ${localSize})`,
      );
    }
    console.log(`  verified ${url} (HTTP ${response.status}, ${remoteSize} bytes, cache=${response.headers.get("cache-control") ?? "none"})`);
  }
}

const { env, profile, skipVerify } = parseArgs(process.argv.slice(2));
const selected: Array<"staging" | "prod"> = env === "all" ? ["staging", "prod"] : [env];
for (const target of selected) {
  await uploadTarget(target, profile, skipVerify);
}
console.log("\nDone.");
