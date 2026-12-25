import { expect, test } from "bun:test";
import postgres from "postgres";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, symlinkSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { applyMigrationsSerialized, MIGRATION_LOCK_ID, MIGRATION_LOCK_NAMESPACE } from "../db/serialized-migrations.js";
import { registerDeferredPostgresCleanup } from "../scripts/postgres-test-cleanup.js";

// Each test owns an empty, uniquely named DB. Never call the shared truncation
// helper or load the application migration set against a developer database.
async function fixture(run: (input: {url:string; folder:string; observer:postgres.Sql; sql:(body:string)=>void}) => Promise<void>) {
  const base = new URL(process.env.TEST_DATABASE_URL ?? "postgresql://influence:influence@127.0.0.1:54320/influence_test");
  base.pathname = "/postgres";
  const admin = postgres(base.toString(),{max:1,onnotice:()=>{}});
  const name = `migration_race_${randomUUID().replaceAll("-","")}`;
  const folder = mkdtempSync(path.join(tmpdir(),"influence-migration-race-"));
  mkdirSync(path.join(folder,"meta"));
  writeFileSync(path.join(folder,"meta/_journal.json"),JSON.stringify({version:"7",dialect:"postgresql",entries:[{idx:0,version:"7",when:1,tag:"0000_probe",breakpoints:true}]}));
  const deferredDrop = registerDeferredPostgresCleanup({ database: name });
  await admin.unsafe(`CREATE DATABASE "${name}" TEMPLATE template0`);
  base.pathname = `/${name}`;
  const observer = postgres(base.toString(),{max:1,onnotice:()=>{}});
  try {await run({url:base.toString(),folder,observer,sql:body=>writeFileSync(path.join(folder,"0000_probe.sql"),body)});}
  finally {
    await observer.end();
    if (!deferredDrop) {
      await admin.unsafe(`DROP DATABASE "${name}" WITH (FORCE)`);
    }
    await admin.end();
    rmSync(folder,{recursive:true,force:true});
  }
}
function child(url: string, folder: string) {
  return Bun.spawn([process.execPath,"--eval",`import {runMigrations} from ${JSON.stringify(new URL("../db/migrate.ts",import.meta.url).pathname)};import {closeDB} from ${JSON.stringify(new URL("../db/index.ts",import.meta.url).pathname)};await runMigrations(process.env.MIGRATION_TEST_URL);await closeDB(process.env.MIGRATION_TEST_URL);`],{
    env:{...process.env,MIGRATION_TEST_URL:url,DRIZZLE_MIGRATIONS_DIR:folder},stdout:"pipe",stderr:"pipe",
  });
}
async function waitFor(check:()=>Promise<boolean>, timeout=10000) {
  const until=Date.now()+timeout;
  while(Date.now()<until){if(await check())return;await Bun.sleep(25);}
  throw new Error("Timed out waiting for disposable migrator");
}
const probe = `CREATE TABLE migration_probe (backend integer, locked boolean);
--> statement-breakpoint
INSERT INTO migration_probe SELECT pg_backend_pid(), EXISTS(SELECT 1 FROM pg_locks WHERE pid=pg_backend_pid() AND locktype='advisory' AND classid=${MIGRATION_LOCK_NAMESPACE} AND objid=${MIGRATION_LOCK_ID} AND granted);`;

test("fresh concurrent process migrations share one lock, backend and journal decision", async()=>fixture(async f=>{
  f.sql(`${probe}\n--> statement-breakpoint\nSELECT pg_sleep(0.5);`);
  const a=child(f.url,f.folder),b=child(f.url,f.folder);
  try {
    const results=await Promise.all([a.exited,b.exited]);
    if(results.some(code=>code!==0)) throw new Error(await new Response(a.stderr).text()+await new Response(b.stderr).text());
    expect(results).toEqual([0,0]);
    const rows=await f.observer`SELECT * FROM migration_probe`;expect(rows).toHaveLength(1);expect(rows[0]!.locked).toBe(true);
    expect(await f.observer`SELECT * FROM drizzle.__drizzle_migrations`).toHaveLength(1);
    await applyMigrationsSerialized(f.url,f.folder);
    expect(await f.observer`SELECT * FROM migration_probe`).toHaveLength(1);
    expect(await f.observer`SELECT * FROM pg_locks WHERE locktype='advisory' AND database=(SELECT oid FROM pg_database WHERE datname=current_database()) AND classid=${MIGRATION_LOCK_NAMESPACE} AND objid=${MIGRATION_LOCK_ID}`).toHaveLength(0);
  } finally {a.kill();b.kill();await Promise.all([a.exited,b.exited]);}
}),30000);

test("failed SQL rolls back bootstrap and DDL and releases the migration lock", async()=>fixture(async f=>{
  f.sql(`${probe}\n--> statement-breakpoint\nSELECT 1/0;`);
  await expect(applyMigrationsSerialized(f.url,f.folder)).rejects.toThrow();
  const [row]=await f.observer`SELECT to_regclass('public.migration_probe') AS probe,to_regclass('drizzle.__drizzle_migrations') AS journal`;
  expect(row).toMatchObject({probe:null,journal:null});
  f.sql(probe);await applyMigrationsSerialized(f.url,f.folder);
  expect(await f.observer`SELECT * FROM migration_probe`).toHaveLength(1);
}),30000);

test("killing a lock-owning migrator rolls back its work and lets a waiting process finish",async()=>fixture(async f=>{
  f.sql(`${probe}\n--> statement-breakpoint\nSELECT pg_sleep(5);`);
  const owner=child(f.url,f.folder);let waiter:ReturnType<typeof child>|undefined;
  try {
    let ownerBackend=0;
    await waitFor(async()=>{const [row]=await f.observer`SELECT pid FROM pg_locks WHERE locktype='advisory' AND database=(SELECT oid FROM pg_database WHERE datname=current_database()) AND classid=${MIGRATION_LOCK_NAMESPACE} AND objid=${MIGRATION_LOCK_ID} AND granted`;ownerBackend=row?.pid ?? 0;return !!ownerBackend;});
    waiter=child(f.url,f.folder);
    await waitFor(async()=>{const rows=await f.observer`SELECT pid FROM pg_locks WHERE locktype='advisory' AND database=(SELECT oid FROM pg_database WHERE datname=current_database()) AND classid=${MIGRATION_LOCK_NAMESPACE} AND objid=${MIGRATION_LOCK_ID} AND NOT granted`;return rows.length===1;});
    owner.kill("SIGKILL");expect(await owner.exited).not.toBe(0);
    expect(await waiter.exited).toBe(0);
    const rows=await f.observer`SELECT * FROM migration_probe`;expect(rows).toHaveLength(1);expect(rows[0]!.backend).not.toBe(ownerBackend);expect(rows[0]!.locked).toBe(true);
    expect(await f.observer`SELECT * FROM drizzle.__drizzle_migrations`).toHaveLength(1);
    expect(await f.observer`SELECT * FROM pg_locks WHERE locktype='advisory' AND database=(SELECT oid FROM pg_database WHERE datname=current_database()) AND classid=${MIGRATION_LOCK_NAMESPACE} AND objid=${MIGRATION_LOCK_ID}`).toHaveLength(0);
  }finally{owner.kill();waiter?.kill();await Promise.all([owner.exited,waiter?.exited]);}
}),30000);

// Upgrade an existing Drizzle journal without rewriting earlier evidence.
test("concurrent upgrades preserve existing rows and append exactly one migration", async () => fixture(async f => {
  f.sql(probe);
  await applyMigrationsSerialized(f.url, f.folder);
  const before = await f.observer`SELECT * FROM drizzle.__drizzle_migrations`;
  const next = "ALTER TABLE migration_probe ADD COLUMN upgraded boolean NOT NULL DEFAULT true;";
  writeFileSync(path.join(f.folder, "0001_upgrade.sql"), next);
  writeFileSync(path.join(f.folder, "meta/_journal.json"), JSON.stringify({version:"7",dialect:"postgresql",entries:[
    {idx:0,version:"7",when:1,tag:"0000_probe",breakpoints:true},
    {idx:1,version:"7",when:2,tag:"0001_upgrade",breakpoints:true},
  ]}));
  const a = child(f.url, f.folder), b = child(f.url, f.folder);
  try {
    expect(await Promise.all([a.exited, b.exited])).toEqual([0, 0]);
    const after = await f.observer`SELECT * FROM drizzle.__drizzle_migrations ORDER BY created_at`;
    expect(after).toHaveLength(2);
    expect(after[0]).toEqual(before[0]);
    expect(after[1]!.hash).toBe(createHash("sha256").update(next).digest("hex"));
    const upgraded = await f.observer`SELECT upgraded FROM migration_probe`;
    expect(upgraded).toHaveLength(1);
    expect(upgraded[0]!.upgraded).toBe(true);
  } finally { a.kill(); b.kill(); await Promise.all([a.exited, b.exited]); }
}), 30000);

for (const history of [
  { name: "fresh", mainThrough: 180, puzzlerCount: 0, oldFirst: null },
  { name: "main through 0184", mainThrough: 184, puzzlerCount: 0, oldFirst: null },
  { name: "main through 0185", mainThrough: 185, puzzlerCount: 0, oldFirst: null },
  { name: "main through 0192", mainThrough: 192, puzzlerCount: 0, oldFirst: null },
  { name: "main through 0193", mainThrough: 193, puzzlerCount: 0, oldFirst: null },
  { name: "main through 0196", mainThrough: 196, puzzlerCount: 0, oldFirst: null },
  { name: "Puzzler through original 0208", mainThrough: 193, puzzlerCount: 15, oldFirst: 1797050000001 },
  { name: "Puzzler through original 0207", mainThrough: 192, puzzlerCount: 15, oldFirst: 1797040000001 },
  { name: "Puzzler through original 0198", mainThrough: 185, puzzlerCount: 13, oldFirst: 1796342400001 },
  { name: "pre-season Puzzler", mainThrough: 180, puzzlerCount: 6, oldFirst: 1795219200007 },
  { name: "Puzzler with presentation revisions", mainThrough: 181, puzzlerCount: 8, oldFirst: 1795910400001 },
  { name: "Puzzler through original 0197", mainThrough: 184, puzzlerCount: 13, oldFirst: 1796256000001 },
] as const) {
  test(`Puzzler and main migration histories converge from ${history.name}`, async () => fixture(async f => {
    process.env.ACCOUNT_EMAIL_HMAC_KEY ??= Buffer.alloc(32, 7).toString("base64");
    const full = path.resolve(import.meta.dir, "../../drizzle");
    const journal = JSON.parse(readFileSync(path.join(full, "meta/_journal.json"), "utf8")) as {
      entries: { idx: number; version: string; when: number; tag: string; breakpoints: boolean }[];
    };
    const prefix = journal.entries.filter(entry => entry.idx <= 180);
    const { mainThrough, puzzlerCount, oldFirst } = history;
    if (history.name !== "fresh") {
      const main = journal.entries.slice(181, mainThrough + 1);
      const first = journal.entries.findIndex(entry => entry.tag.endsWith("_puzzler_competitions"));
      expect(first).toBeGreaterThan(mainThrough);
      const puzzler = oldFirst === null ? [] : journal.entries.slice(first, first + puzzlerCount).map((entry, i) => {
        if (oldFirst === 1797040000001 || oldFirst === 1797050000001) {
          return { ...entry, when: i === 14 ? 1797062400000 : oldFirst + i };
        }
        return { ...entry, when: i < 6 ? oldFirst + i : i < 8 ? 1796356800000 + i - 6 : 1796558400000 + i - 8 };
      });
      const entries = [...prefix, ...main, ...puzzler].map((entry, idx) => ({ ...entry, idx }));
      writeFileSync(path.join(f.folder, "meta/_journal.json"), JSON.stringify({ ...journal, entries }));
      for (const { tag } of entries) symlinkSync(path.join(full, tag + ".sql"), path.join(f.folder, tag + ".sql"));
      await applyMigrationsSerialized(f.url, f.folder);
    }
    const oldReceipts = history.name === "fresh" ? [] : await f.observer<{ id: number; hash: string }[]>`
      SELECT id,hash FROM drizzle.__drizzle_migrations WHERE created_at > ${prefix.at(-1)!.when} ORDER BY id`;
    if (history.name === "Puzzler through original 0197") {
      expect(await f.observer`SELECT to_regclass('public.competition_portable_source_lookup')::text AS source,
        to_regclass('public.game_publications_mutation_xid_idx')::text AS polling`)
        .toMatchObject([{ source: "competition_portable_source_lookup", polling: null }]);
    }
    if (oldFirst !== null) {
      await f.observer`INSERT INTO users (id) VALUES ('local-operator')`;
      await f.observer`INSERT INTO competition_package_operations (id,actor_id,fingerprint,stage)
        VALUES ('existing-build','local-operator','fixture','building')`;
      const [original] = await f.observer`SELECT hash FROM drizzle.__drizzle_migrations WHERE created_at = ${oldFirst + 5}`;
      await f.observer`UPDATE drizzle.__drizzle_migrations SET hash='unrecognized' WHERE created_at = ${oldFirst + 5}`;
      await expect(applyMigrationsSerialized(f.url, full)).rejects.toThrow("Conflicting local Puzzler migration receipt");
      if (mainThrough < 185) {
        expect(await f.observer`SELECT to_regclass('public.game_publications_mutation_xid_idx') AS polling`).toMatchObject([{ polling: null }]);
      }
      if (mainThrough < 183) {
        expect(await f.observer`SELECT to_regclass('public.game_memory_index') AS memory`).toMatchObject([{ memory: null }]);
      }
      await f.observer`UPDATE drizzle.__drizzle_migrations SET hash=${original!.hash} WHERE created_at = ${oldFirst + 5}`;
    }
    await applyMigrationsSerialized(f.url, full);
    await applyMigrationsSerialized(f.url, full);
    const expected = journal.entries.slice(prefix.length).map(entry => ({
      stamp: String(entry.when), hash: createHash("sha256").update(readFileSync(path.join(full, entry.tag + ".sql"))).digest("hex"),
    }));
    const applied = await f.observer<{ id: number; stamp: string; hash: string }[]>`SELECT id,created_at::text AS stamp,hash FROM drizzle.__drizzle_migrations
      WHERE created_at > ${prefix.at(-1)!.when}
      ORDER BY created_at`;
    expect(applied.map(({ stamp, hash }) => ({ stamp, hash }))).toEqual(expected);
    expect(await f.observer`SELECT 1 FROM information_schema.columns WHERE table_name='seasons' AND column_name='model_manifest'`).toHaveLength(1);
    expect(await f.observer`SELECT 1 FROM information_schema.columns WHERE table_name='werewolf_turns' AND column_name='recalled_event_sequences'`).toHaveLength(1);
    expect(await f.observer`SELECT 1 FROM information_schema.columns WHERE table_name='game_memory_index' AND column_name='embedding'`).toHaveLength(1);
    expect(await f.observer`SELECT to_regclass('public.game_publications_mutation_xid_idx')::text AS polling`)
      .toMatchObject([{ polling: "game_publications_mutation_xid_idx" }]);
    expect(await f.observer`SELECT to_regclass('public.agent_learning_prompt_dismissals')::text AS table_name`)
      .toMatchObject([{ table_name: "agent_learning_prompt_dismissals" }]);
    expect(await f.observer`SELECT
      to_regclass('public.user_notification_preferences')::text AS notifications,
      to_regclass('public.address_roles')::text AS legacy_roles,
      to_regclass('public.game_decision_repairs')::text AS repairs,
      to_regclass('public.puzzler_replay_jobs')::text AS replay`).toMatchObject([{
        notifications: "user_notification_preferences", legacy_roles: null,
        repairs: "game_decision_repairs", replay: "puzzler_replay_jobs",
      }]);
    expect(await f.observer`SELECT 1 FROM information_schema.columns WHERE table_name='puzzler_presentation_sources' AND column_name='source_digest'`).toHaveLength(1);
    expect(await f.observer`SELECT to_regclass('public.puzzler_version_presenters')::text AS table_name`).toMatchObject([{ table_name: "puzzler_version_presenters" }]);
    for (const receipt of oldReceipts) expect(applied.find(row => row.id === receipt.id)?.hash).toBe(receipt.hash);
    if (oldFirst !== null) expect(await f.observer`SELECT id FROM competition_package_operations WHERE id='existing-build'`).toHaveLength(1);
  }), 60_000);
}

test("migrations 0217-0219 converge cleanly when replayed over pre-renumbered local dev history", async () => fixture(async f => {
  process.env.ACCOUNT_EMAIL_HMAC_KEY ??= Buffer.alloc(32, 7).toString("base64");
  const full = path.resolve(import.meta.dir, "../../drizzle");
  const journal = JSON.parse(readFileSync(path.join(full, "meta/_journal.json"), "utf8")) as {
    entries: { idx: number; version: string; when: number; tag: string; breakpoints: boolean }[];
  };
  const through213 = journal.entries.filter(entry => entry.idx <= 213);
  const main214to216 = journal.entries.filter(entry => entry.idx >= 214 && entry.idx <= 216);
  const branch217to219 = journal.entries.filter(entry => entry.idx >= 217 && entry.idx <= 219);
  expect(branch217to219.map(entry => entry.tag)).toEqual([
    "0217_puzzler_build_runtime",
    "0218_render_jobs_preparing",
    "0219_studio_metering_and_media",
  ]);

  // Simulate a local dev DB that applied the three branch migrations at pre-renumber
  // timestamps before main landed 0214-0216, then applied 0214-0216.
  const preRenumbered = branch217to219.map((entry, offset) => ({
    ...entry,
    when: 1797460000000 + offset * 10_000_000,
  }));
  const priorEntries = [...through213, ...preRenumbered, ...main214to216].map((entry, idx) => ({ ...entry, idx }));
  writeFileSync(path.join(f.folder, "meta/_journal.json"), JSON.stringify({ ...journal, entries: priorEntries }));
  for (const { tag } of priorEntries) {
    symlinkSync(path.join(full, `${tag}.sql`), path.join(f.folder, `${tag}.sql`));
  }

  await applyMigrationsSerialized(f.url, f.folder);
  await f.observer`
    INSERT INTO credit_ledger_entries (user_id, operation_kind, target_id, entry_type, billed_millicredits, pricing_source)
    VALUES ('dev-user', 'visual_scene', 'scene-1', 'grant', 1000, 'dev-seed')
  `;

  // Now upgrade using the real renumbered drizzle folder (which replays 0217-0219).
  await applyMigrationsSerialized(f.url, full);
  const receiptsAfterFirst = await f.observer<{ created_at: string; hash: string }[]>`
    SELECT created_at::text, hash FROM drizzle.__drizzle_migrations ORDER BY id
  `;
  const replayedReceipts = receiptsAfterFirst.slice(
    priorEntries.length,
    priorEntries.length + branch217to219.length,
  );
  expect(replayedReceipts.map(row => Number(row.created_at))).toEqual(branch217to219.map(entry => entry.when));

  await applyMigrationsSerialized(f.url, full);
  const receiptsAfterSecond = await f.observer<{ created_at: string; hash: string }[]>`
    SELECT created_at::text, hash FROM drizzle.__drizzle_migrations ORDER BY id
  `;
  expect([...receiptsAfterSecond]).toEqual([...receiptsAfterFirst]);

  const ledgerRows = await f.observer<{ user_id: string; target_id: string }[]>`SELECT user_id, target_id FROM credit_ledger_entries`;
  expect([...ledgerRows]).toEqual([{ user_id: "dev-user", target_id: "scene-1" }]);
  let updateError: unknown;
  try {
    await f.observer`UPDATE credit_ledger_entries SET billed_millicredits = 2000 WHERE user_id = 'dev-user'`;
  } catch (error) {
    updateError = error;
  }
  expect(updateError).toBeInstanceOf(Error);
  expect(String(updateError)).toContain("credit_ledger_entries is append-only");
  expect(
    await f.observer`
      SELECT conname FROM pg_constraint
      WHERE conname IN (
        'render_jobs_prepare_input_reference',
        'render_jobs_input_state_check',
        'payload_05d771d05ffb_check',
        'audio_tracks_coverage_check'
      )
      ORDER BY conname
    `,
  ).toHaveLength(4);
}), 60_000);

const ADMIN_ACTIVITY_INDEXES = [
  "users_created_at_idx",
  "agent_profiles_created_at_idx",
  "agent_profiles_updated_at_idx",
  "account_text_operations_created_at_idx",
  "account_text_operations_user_created_idx",
  "anonymous_text_operations_created_at_idx",
] as const;

for (const startHistory of ["pre-renumbered-branch", "main-through-0220"] as const) {
  test(`migrations 0220-0225 converge cleanly from ${startHistory}`, async () => fixture(async f => {
    process.env.ACCOUNT_EMAIL_HMAC_KEY ??= Buffer.alloc(32, 7).toString("base64");
    const full = path.resolve(import.meta.dir, "../../drizzle");
    const journal = JSON.parse(readFileSync(path.join(full, "meta/_journal.json"), "utf8")) as {
      entries: { idx: number; version: string; when: number; tag: string; breakpoints: boolean }[];
    };
    const through219 = journal.entries.filter(entry => entry.idx <= 219);
    const admin220 = journal.entries.find(entry => entry.idx === 220);
    const branch221to225 = journal.entries.filter(entry => entry.idx >= 221 && entry.idx <= 225);
    expect(admin220?.tag).toBe("0220_admin_ops_activity_indexes");
    expect(branch221to225.map(entry => entry.tag)).toEqual([
      "0221_stripe_billing_and_credits",
      "0222_agent_memory_notebooks",
      "0223_agent_memory_v2_and_public_quotes",
      "0224_agent_memory_public_quote_opponents",
      "0225_agent_memory_v2_writer_fence",
    ]);

    const priorEntries = startHistory === "pre-renumbered-branch"
      ? [
          ...through219,
          ...branch221to225.map((entry, offset) => ({
            ...entry,
            idx: 220 + offset,
            when: entry.when - 1_000_000,
          })),
        ]
      : [...through219, admin220!];

    writeFileSync(path.join(f.folder, "meta/_journal.json"), JSON.stringify({ ...journal, entries: priorEntries }));
    for (const { tag } of priorEntries) {
      symlinkSync(path.join(full, `${tag}.sql`), path.join(f.folder, `${tag}.sql`));
    }

    await applyMigrationsSerialized(f.url, f.folder);
    const priorWindowReceipts = await f.observer<{ id: number; created_at: string; hash: string }[]>`
      SELECT id, created_at::text, hash
      FROM drizzle.__drizzle_migrations
      WHERE created_at >= 1797663000000
      ORDER BY id
    `;

    if (startHistory === "pre-renumbered-branch") {
      // Confirm none of the six admin activity indexes exist before upgrading.
      const beforeIndexes = await f.observer<{ indexname: string }[]>`
        SELECT indexname FROM pg_indexes
        WHERE schemaname = 'public' AND indexname = ANY(${ADMIN_ACTIVITY_INDEXES})
      `;
      expect(beforeIndexes).toHaveLength(0);

      // Fail closed on tampered receipt hash in the reconciliation window.
      const tamperedTarget = priorWindowReceipts[0]!;
      await f.observer`
        UPDATE drizzle.__drizzle_migrations SET hash = 'unrecognized' WHERE id = ${tamperedTarget.id}
      `;
      await expect(applyMigrationsSerialized(f.url, full)).rejects.toThrow(
        "Conflicting local monetization migration receipt",
      );
      const afterFailedIndexes = await f.observer<{ indexname: string }[]>`
        SELECT indexname FROM pg_indexes
        WHERE schemaname = 'public' AND indexname = ANY(${ADMIN_ACTIVITY_INDEXES})
      `;
      expect(afterFailedIndexes).toHaveLength(0);
      await f.observer`
        UPDATE drizzle.__drizzle_migrations SET hash = ${tamperedTarget.hash} WHERE id = ${tamperedTarget.id}
      `;
    }

    await applyMigrationsSerialized(f.url, full);
    const receiptsAfterFirst = await f.observer<{ id: number; created_at: string; hash: string }[]>`
      SELECT id, created_at::text, hash
      FROM drizzle.__drizzle_migrations
      ORDER BY created_at, id
    `;

    await applyMigrationsSerialized(f.url, full);
    const receiptsAfterSecond = await f.observer<{ id: number; created_at: string; hash: string }[]>`
      SELECT id, created_at::text, hash
      FROM drizzle.__drizzle_migrations
      ORDER BY created_at, id
    `;
    expect([...receiptsAfterSecond]).toEqual([...receiptsAfterFirst]);

    // All six admin activity indexes must exist.
    const installedIndexes = await f.observer<{ indexname: string }[]>`
      SELECT indexname FROM pg_indexes
      WHERE schemaname = 'public' AND indexname = ANY(${ADMIN_ACTIVITY_INDEXES})
      ORDER BY indexname
    `;
    expect(installedIndexes.map(row => row.indexname)).toEqual([...ADMIN_ACTIVITY_INDEXES].sort());

    // Canonical receipts for 0220-0225 must match the merged journal exactly.
    const expectedWindow = journal.entries
      .filter(entry => entry.idx >= 220 && entry.idx <= 225)
      .map(entry => ({
        created_at: String(entry.when),
        hash: createHash("sha256").update(readFileSync(path.join(full, `${entry.tag}.sql`))).digest("hex"),
      }));
    const actualWindow = receiptsAfterFirst
      .filter(row => Number(row.created_at) >= 1797663000000 && Number(row.created_at) <= 1797668000000)
      .map(({ created_at, hash }) => ({ created_at, hash }));
    expect(actualWindow).toEqual(expectedWindow);

    // Original receipt row IDs in the window must be preserved in-place (no duplicate rows).
    for (const prior of priorWindowReceipts) {
      expect(receiptsAfterFirst.find(row => row.id === prior.id)?.hash).toBe(prior.hash);
    }
  }), 60_000);
}

for (const scenario of [
  { name: "full-branch-after-merge-replay", priorBranchCount: 5 },
  { name: "partial-branch-through-0222-after-merge-replay", priorBranchCount: 3 },
  { name: "partial-branch-through-0221-direct", priorBranchCount: 2, simulateMergeReplay: false },
] as const) {
  test(`migrations 0220-0225 reconcile ${scenario.name}`, async () => fixture(async f => {
    process.env.ACCOUNT_EMAIL_HMAC_KEY ??= Buffer.alloc(32, 7).toString("base64");
    const full = path.resolve(import.meta.dir, "../../drizzle");
    const journal = JSON.parse(readFileSync(path.join(full, "meta/_journal.json"), "utf8")) as {
      entries: { idx: number; version: string; when: number; tag: string; breakpoints: boolean }[];
    };
    const through219 = journal.entries.filter(entry => entry.idx <= 219);
    const branch221to225 = journal.entries.filter(entry => entry.idx >= 221 && entry.idx <= 225);
    const priorBranch = branch221to225.slice(0, scenario.priorBranchCount).map((entry, offset) => ({
      ...entry,
      idx: 220 + offset,
      when: entry.when - 1_000_000,
    }));
    const priorEntries = [...through219, ...priorBranch];
    writeFileSync(path.join(f.folder, "meta/_journal.json"), JSON.stringify({ ...journal, entries: priorEntries }));
    for (const { tag } of priorEntries) {
      symlinkSync(path.join(full, `${tag}.sql`), path.join(f.folder, `${tag}.sql`));
    }

    await applyMigrationsSerialized(f.url, f.folder);
    const originalBranchReceipts = await f.observer<{ id: number; created_at: string; hash: string }[]>`
      SELECT id, created_at::text, hash
      FROM drizzle.__drizzle_migrations
      WHERE created_at >= 1797663000000
      ORDER BY id
    `;
    expect(originalBranchReceipts).toHaveLength(scenario.priorBranchCount);

    if (!("simulateMergeReplay" in scenario && scenario.simulateMergeReplay === false)) {
      // Simulate the intermediate merge commit (cddc8b46c) running stock timestamp filtering:
      // it skips every entry <= last pre-renumber timestamp (including 0220_admin_ops_activity_indexes),
      // replays the boundary branch migration at its new timestamp, and applies any remaining branch migrations.
      const lastPreStamp = priorBranch.at(-1)!.when;
      const replayedByMerge = branch221to225.filter(entry => entry.when > lastPreStamp);
      for (const entry of replayedByMerge) {
        const sqlText = readFileSync(path.join(full, `${entry.tag}.sql`), "utf8");
        const hash = createHash("sha256").update(sqlText).digest("hex");
        for (const stmt of sqlText.split("--> statement-breakpoint")) {
          if (stmt.trim()) await f.observer.unsafe(stmt);
        }
        await f.observer`
          INSERT INTO drizzle.__drizzle_migrations (hash, created_at)
          VALUES (${hash}, ${entry.when})
        `;
      }

      // Ambiguous duplicate at the same timestamp must still fail closed and roll back.
      const lastDup = replayedByMerge.at(-1)!;
      const lastDupHash = createHash("sha256").update(readFileSync(path.join(full, `${lastDup.tag}.sql`), "utf8")).digest("hex");
      const [ambiguous] = await f.observer<{ id: number }[]>`
        INSERT INTO drizzle.__drizzle_migrations (hash, created_at)
        VALUES (${lastDupHash}, ${lastDup.when})
        RETURNING id
      `;
      await expect(applyMigrationsSerialized(f.url, full)).rejects.toThrow(
        "Conflicting local monetization migration receipt",
      );
      expect(
        await f.observer`
          SELECT indexname FROM pg_indexes
          WHERE schemaname = 'public' AND indexname = ANY(${ADMIN_ACTIVITY_INDEXES})
        `,
      ).toHaveLength(0);
      await f.observer`DELETE FROM drizzle.__drizzle_migrations WHERE id = ${ambiguous!.id}`;
    }

    await applyMigrationsSerialized(f.url, full);
    const receiptsAfterFirst = await f.observer<{ id: number; created_at: string; hash: string }[]>`
      SELECT id, created_at::text, hash
      FROM drizzle.__drizzle_migrations
      ORDER BY created_at, id
    `;

    await applyMigrationsSerialized(f.url, full);
    const receiptsAfterSecond = await f.observer<{ id: number; created_at: string; hash: string }[]>`
      SELECT id, created_at::text, hash
      FROM drizzle.__drizzle_migrations
      ORDER BY created_at, id
    `;
    expect([...receiptsAfterSecond]).toEqual([...receiptsAfterFirst]);

    const installedIndexes = await f.observer<{ indexname: string }[]>`
      SELECT indexname FROM pg_indexes
      WHERE schemaname = 'public' AND indexname = ANY(${ADMIN_ACTIVITY_INDEXES})
      ORDER BY indexname
    `;
    expect(installedIndexes.map(row => row.indexname)).toEqual([...ADMIN_ACTIVITY_INDEXES].sort());

    const expectedWindow = journal.entries
      .filter(entry => entry.idx >= 220 && entry.idx <= 225)
      .map(entry => ({
        created_at: String(entry.when),
        hash: createHash("sha256").update(readFileSync(path.join(full, `${entry.tag}.sql`))).digest("hex"),
      }));
    const actualWindow = receiptsAfterFirst
      .filter(row => Number(row.created_at) >= 1797663000000 && Number(row.created_at) <= 1797668000000)
      .map(({ created_at, hash }) => ({ created_at, hash }));
    expect(actualWindow).toEqual(expectedWindow);

    for (const prior of originalBranchReceipts) {
      expect(receiptsAfterFirst.find(row => row.id === prior.id)?.hash).toBe(prior.hash);
    }
  }), 60_000);
}
