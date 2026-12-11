import { closeDB, createDB, resolveDatabaseUrl, waitForDatabaseReady } from "../db/index.js";
import { loadSsmEnvironmentIfConfigured } from "../lib/ssm-env-bootstrap.js";
import { prepareVoiceSamples } from "../services/voice-samples.js";
import type { VoiceProvider } from "@influence/engine/voice-catalog";

if (!Bun.argv.includes("--apply")) {
  throw new Error(
    "Pass --apply to generate missing stock voice samples (optionally --provider=google or --provider=xai).",
  );
}

const providerArg = Bun.argv.find((arg) => arg.startsWith("--provider="));
const providerValue = providerArg?.slice("--provider=".length);
if (providerValue !== undefined && providerValue !== "google" && providerValue !== "xai") {
  throw new Error(`Invalid --provider=${providerValue}. Expected "google" or "xai".`);
}

await loadSsmEnvironmentIfConfigured();
const db = createDB(resolveDatabaseUrl());
try {
  await waitForDatabaseReady(db);
  await prepareVoiceSamples(db, {
    provider: providerValue as VoiceProvider | undefined,
  });
} finally {
  await closeDB();
}
