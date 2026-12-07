import { appendFileSync, readFileSync } from "node:fs";

export const DEFERRED_POSTGRES_CLEANUP_ENV = "INFLUENCE_TEST_DEFERRED_CLEANUP_FILE";

export type DeferredPostgresCleanupEntry = {
  database: string;
  role?: string;
};

const ALLOWED_DATABASE_PATTERN =
  /^(?:migration_race_[a-f0-9]+|email_cutover_[a-f0-9]+|influence_render_proof_[a-z0-9_]+)$/;
const ALLOWED_ROLE_PATTERN = /^influence_render_proof_[a-z0-9_]+_api$/;

export function isAllowedDeferredCleanupEntry(
  entry: unknown,
): entry is DeferredPostgresCleanupEntry {
  if (!entry || typeof entry !== "object") return false;
  const candidate = entry as Record<string, unknown>;
  if (typeof candidate.database !== "string" || !ALLOWED_DATABASE_PATTERN.test(candidate.database)) {
    return false;
  }
  if (
    candidate.role !== undefined
    && (typeof candidate.role !== "string" || !ALLOWED_ROLE_PATTERN.test(candidate.role))
  ) {
    return false;
  }
  return true;
}

/**
 * When running under `run-postgres-tests.ts`, register a disposable test database
 * (and optional test role) to be dropped after all shards finish. Dropping a
 * database mid-run forces an immediate cluster-wide PostgreSQL checkpoint, which
 * can stall behind concurrent shards' dirty-buffer and relfilenode fsync queues.
 *
 * Returns `true` when deferred to the runner, or `false` during standalone runs
 * where the caller must drop the resource immediately.
 */
export function registerDeferredPostgresCleanup(entry: DeferredPostgresCleanupEntry): boolean {
  const filePath = process.env[DEFERRED_POSTGRES_CLEANUP_ENV];
  if (!filePath) return false;
  if (!isAllowedDeferredCleanupEntry(entry)) {
    throw new Error(`Refusing to defer cleanup for unexpected PostgreSQL resource: ${JSON.stringify(entry)}`);
  }
  appendFileSync(filePath, `${JSON.stringify(entry)}\n`, "utf8");
  return true;
}

export function readDeferredPostgresCleanupEntries(filePath: string): DeferredPostgresCleanupEntry[] {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    throw error;
  }

  const seen = new Set<string>();
  const entries: DeferredPostgresCleanupEntry[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parsed: unknown = JSON.parse(trimmed);
    if (!isAllowedDeferredCleanupEntry(parsed)) {
      throw new Error(`Invalid deferred PostgreSQL cleanup entry: ${trimmed}`);
    }
    const key = `${parsed.database}\0${parsed.role ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push(parsed);
  }
  return entries;
}
