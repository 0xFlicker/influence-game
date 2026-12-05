#!/usr/bin/env bun
/**
 * Fetch the CloudFront staging gate token from AWS SSM and open staging.thehouse.game
 * in the default browser (setting the 30-day `SameSite=Lax` `house_staging_gate` cookie)
 * without echoing the secret token to terminal output.
 *
 * Usage:
 *   bun staging:open
 *   bun staging:open /games
 *   bun staging:open --profile falsefloor-agents /studio
 */
import { spawnSync } from "node:child_process";

export interface StagingOpenArgs {
  path: string;
  profile: string;
  region: string;
}

export function parseStagingOpenArgs(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
): StagingOpenArgs {
  let profile = env.AWS_PROFILE?.trim() || "falsefloor-agents";
  let region = env.HOUSE_SSM_REGION?.trim() || "us-west-1";
  let targetPath = "/";

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--profile") {
      const next = argv[i + 1]?.trim();
      if (!next) throw new Error("--profile requires an AWS profile name");
      profile = next;
      i += 1;
    } else if (arg.startsWith("--profile=")) {
      profile = arg.slice("--profile=".length).trim();
    } else if (arg === "--region") {
      const next = argv[i + 1]?.trim();
      if (!next) throw new Error("--region requires an AWS region");
      region = next;
      i += 1;
    } else if (arg.startsWith("--region=")) {
      region = arg.slice("--region=".length).trim();
    } else if (arg.startsWith("/")) {
      targetPath = arg;
    } else {
      throw new Error(`Unexpected argument "${arg}". Pass a leading-slash path (e.g. /games) or --profile <name>.`);
    }
  }

  return { path: targetPath, profile, region };
}

export function buildStagingGateBootstrapUrl(targetPath: string, gateToken: string): string {
  const base = new URL(targetPath, "https://staging.thehouse.game");
  if (base.origin !== "https://staging.thehouse.game") {
    throw new Error("Target path must stay on https://staging.thehouse.game");
  }
  base.searchParams.set("staging_gate", gateToken);
  return base.toString();
}

export function resolveBrowserOpenCommand(url: string, platform: NodeJS.Platform = process.platform): [string, string[]] {
  if (platform === "darwin") return ["open", [url]];
  if (platform === "win32") return ["cmd", ["/c", "start", "", url]];
  return ["xdg-open", [url]];
}

function main(): void {
  const { path, profile, region } = parseStagingOpenArgs(process.argv.slice(2));
  const ssm = spawnSync(
    "aws",
    [
      "ssm",
      "get-parameter",
      "--profile",
      profile,
      "--region",
      region,
      "--name",
      "/house/compute/staging/secrets/staging-gate-token",
      "--with-decryption",
      "--query",
      "Parameter.Value",
      "--output",
      "text",
    ],
    { encoding: "utf8" },
  );

  if (ssm.status !== 0) {
    console.error(
      `Failed to read staging gate token from AWS SSM (profile="${profile}", region="${region}").\n`
      + `If your SSO session expired, run: aws sso login --profile ${profile}\n`
      + (ssm.stderr?.trim() ? `\n${ssm.stderr.trim()}` : ""),
    );
    process.exit(ssm.status ?? 1);
  }

  const token = ssm.stdout.trim();
  if (!token) {
    console.error("Staging gate parameter returned an empty token.");
    process.exit(1);
  }

  const gateUrl = buildStagingGateBootstrapUrl(path, token);
  const displayUrl = new URL(path, "https://staging.thehouse.game").toString();
  const [bin, args] = resolveBrowserOpenCommand(gateUrl);
  const opened = spawnSync(bin, args, { stdio: "ignore" });
  if (opened.status !== 0) {
    console.error(`Failed to launch browser via "${bin}" (exit ${opened.status ?? 1}).`);
    process.exit(opened.status ?? 1);
  }

  console.log(`Opened ${displayUrl} (staging gate cookie attached).`);
}

if (import.meta.main) {
  main();
}
