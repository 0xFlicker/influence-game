import postgres from "postgres";
import { accountEmailKeyCheck, hashAccountEmail } from "../lib/verified-email.js";
import { containsEmailLike } from "../lib/display-name.js";
import { readMigrationFiles } from "drizzle-orm/migrator";

export const MIGRATION_LOCK_NAMESPACE = 0x494e464c; // INFL
export const MIGRATION_LOCK_ID = 0x4d494752; // MIGR
const EMAIL_BACKFILL = "-- account-email-hash-backfill-v1";

// Previous Puzzler checkouts used split batches, then consecutive timestamps
// after 0192 or 0193. Both used a separate timestamp for the replay job.
const PUZZLER_PREVIOUS_STARTS = [1795219200007, 1795910400001, 1796256000001, 1796342400001] as const;
const PUZZLER_CONSECUTIVE_STARTS = [1797040000001, 1797050000001] as const;
const PUZZLER_PREVIOUS_REPLAY = 1797062400000;
const PUZZLER_NEW_FIRST = 1797090000001;
const PUZZLER_MIGRATION_COUNT = 15;
const MAIN_VISUAL_GOOGLE = 1796083200000;
const LAST_FORK_STAMP = PUZZLER_NEW_FIRST + PUZZLER_MIGRATION_COUNT - 1;

// Previous monetization_strategy_brainstorm checkouts applied 0221..0225 at
// 1797663000000..1797667000000 before main landed 0220_admin_ops_activity_indexes
// at 1797663000000. Reconcile those receipts by SQL hash so existing branch DBs
// apply 0220_admin_ops_activity_indexes and converge to canonical timestamps.
const MONETIZATION_MAIN_ADMIN_INDEXES = 1797663000000;
const MONETIZATION_BRANCH_NEW_FIRST = 1797664000000;
const MONETIZATION_BRANCH_SHIFT_MS = 1_000_000;
const MONETIZATION_FORK_LAST = 1797668000000;

/**
 * Keep the Drizzle journal contract, but acquire the database-wide lock BEFORE
 * its bootstrap/read. Drizzle's stock migrator reads the journal before opening
 * its transaction; locking only its DDL transaction therefore does not suffice.
 * postgres.begin pins one backend and rejects connection loss rather than
 * transparently continuing unlocked on another pooled connection.
 */
export async function applyMigrationsSerialized(connectionString: string, migrationsFolder: string, options: { accountEmailCutover?: boolean; verifyWritersStopped?: boolean } = {}): Promise<void> {
  const migrations = readMigrationFiles({ migrationsFolder });
  const emailMigration = migrations.find(m => m.sql.some(statement => statement.trim() === EMAIL_BACKFILL));
  const client = postgres(connectionString, { max: 1, connection: { application_name: "influence-migrator" } });
  try {
    // A waiter must see the preceding owner's committed journal after waking,
    // even if this database has a different default transaction isolation.
    await client.begin("isolation level read committed", async tx => {
      await tx.unsafe("SELECT pg_advisory_xact_lock($1::integer, $2::integer)", [MIGRATION_LOCK_NAMESPACE, MIGRATION_LOCK_ID]);
      await tx.unsafe("CREATE SCHEMA IF NOT EXISTS drizzle");
      await tx.unsafe("CREATE TABLE IF NOT EXISTS drizzle.__drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)");
      const [last] = await tx.unsafe<{created_at: string}[]>("SELECT created_at FROM drizzle.__drizzle_migrations ORDER BY created_at DESC LIMIT 1");
      // A later local receipt doesn't establish that the intervening main DDL ran.
      const forkReceipts = last && Number(last.created_at) >= PUZZLER_PREVIOUS_STARTS[0]
        ? await tx.unsafe<{id: number; created_at: string; hash: string}[]>(
          "SELECT id, created_at, hash FROM drizzle.__drizzle_migrations WHERE created_at BETWEEN $1 AND $2",
          [PUZZLER_PREVIOUS_STARTS[0], LAST_FORK_STAMP])
        : [];
      type MonetizationReceipt = { id: number; created_at: string; hash: string };
      const monetizationWindowMigrations = migrations.filter(
        m => m.folderMillis >= MONETIZATION_MAIN_ADMIN_INDEXES && m.folderMillis <= MONETIZATION_FORK_LAST,
      );
      const monetizationReceipts = last
        && monetizationWindowMigrations.length > 0
        && Number(last.created_at) >= MONETIZATION_MAIN_ADMIN_INDEXES
        ? await tx.unsafe<MonetizationReceipt[]>(
          "SELECT id, created_at, hash FROM drizzle.__drizzle_migrations WHERE created_at BETWEEN $1 AND $2",
          [MONETIZATION_MAIN_ADMIN_INDEXES, MONETIZATION_FORK_LAST])
        : [];
      let reconcilableMonetizationDuplicate: {
        stamp: number;
        preReceipt: MonetizationReceipt;
        dupReceipt: MonetizationReceipt;
      } | null = null;
      if (monetizationReceipts.length > 0) {
        const validReceiptKeys = new Set<string>();
        const matchingByStamp = new Map<number, MonetizationReceipt[]>();
        for (const m of monetizationWindowMigrations) {
          validReceiptKeys.add(`${m.folderMillis}:${m.hash}`);
          const validStamps = [m.folderMillis];
          if (m.folderMillis >= MONETIZATION_BRANCH_NEW_FIRST) {
            const preStamp = m.folderMillis - MONETIZATION_BRANCH_SHIFT_MS;
            validReceiptKeys.add(`${preStamp}:${m.hash}`);
            validStamps.push(preStamp);
          }
          matchingByStamp.set(
            m.folderMillis,
            monetizationReceipts.filter(
              row => validStamps.includes(Number(row.created_at)) && row.hash === m.hash,
            ),
          );
        }
        for (const row of monetizationReceipts) {
          if (!validReceiptKeys.has(`${Number(row.created_at)}:${row.hash}`)) {
            throw new Error(`Conflicting local monetization migration receipt at ${row.created_at}`);
          }
        }
        const duplicatedMigrations = monetizationWindowMigrations.filter(
          m => (matchingByStamp.get(m.folderMillis)?.length ?? 0) > 1,
        );
        if (duplicatedMigrations.length > 1) {
          throw new Error(`Conflicting local monetization migration receipt at ${duplicatedMigrations[0]!.folderMillis}`);
        }
        if (duplicatedMigrations.length === 1) {
          const dupMigration = duplicatedMigrations[0]!;
          const dupRows = matchingByStamp.get(dupMigration.folderMillis) ?? [];
          const adminRows = matchingByStamp.get(MONETIZATION_MAIN_ADMIN_INDEXES) ?? [];
          const preStamp = dupMigration.folderMillis - MONETIZATION_BRANCH_SHIFT_MS;
          const preReceipt = dupRows.find(row => Number(row.created_at) === preStamp);
          const dupReceipt = dupRows.find(row => Number(row.created_at) === dupMigration.folderMillis);
          const matchesMergeReplayShape =
            dupMigration.folderMillis >= MONETIZATION_BRANCH_NEW_FIRST
            && dupRows.length === 2
            && adminRows.length === 0
            && preReceipt !== undefined
            && dupReceipt !== undefined
            && preReceipt.id < dupReceipt.id
            && monetizationWindowMigrations
              .filter(m => m.folderMillis >= MONETIZATION_BRANCH_NEW_FIRST && m.folderMillis < dupMigration.folderMillis)
              .every(m => {
                const rows = matchingByStamp.get(m.folderMillis) ?? [];
                return rows.length === 1 && Number(rows[0]!.created_at) === m.folderMillis - MONETIZATION_BRANCH_SHIFT_MS;
              })
            && monetizationWindowMigrations
              .filter(m => m.folderMillis > dupMigration.folderMillis)
              .every(m => {
                const rows = matchingByStamp.get(m.folderMillis) ?? [];
                return rows.length === 1 && Number(rows[0]!.created_at) === m.folderMillis;
              });
          if (!matchesMergeReplayShape) {
            throw new Error(`Conflicting local monetization migration receipt at ${dupMigration.folderMillis}`);
          }
          reconcilableMonetizationDuplicate = {
            stamp: dupMigration.folderMillis,
            preReceipt,
            dupReceipt,
          };
        }
      }
      if (options.verifyWritersStopped) {
        const [connection] = await tx.unsafe(`
          SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
          AND backend_type = 'client backend' AND pid <> pg_backend_pid() LIMIT 1`);
        if (connection) throw new Error("Disconnect all account database clients before cutover");
      }
      for (const migration of migrations) {
        const stamp = migration.folderMillis;
        if (stamp >= MAIN_VISUAL_GOOGLE && stamp <= LAST_FORK_STAMP) {
          const stamps = [stamp];
          const offset = stamp - PUZZLER_NEW_FIRST;
          if (offset === 14) {
            stamps.push(PUZZLER_PREVIOUS_REPLAY);
          } else if (offset >= 0) {
            stamps.push(...PUZZLER_CONSECUTIVE_STARTS.map(start => start + offset));
            if (offset < 6) stamps.push(...PUZZLER_PREVIOUS_STARTS.map(start => start + offset));
            else if (offset < 8) stamps.push(1796356800000 + offset - 6);
            else if (offset < 13) stamps.push(1796558400000 + offset - 8);
          }
          const existing = forkReceipts.filter(row => stamps.includes(Number(row.created_at)));
          if (existing.length) {
            const receipt = existing[0]!;
            if (existing.length !== 1 || receipt.hash !== migration.hash) {
              const kind = stamps.length > 1 ? "local Puzzler migration" : "migration";
              throw new Error(`Conflicting ${kind} receipt at ${stamp}`);
            }
            if (Number(receipt.created_at) !== stamp) {
              await tx.unsafe("UPDATE drizzle.__drizzle_migrations SET created_at = $1 WHERE id = $2", [stamp, receipt.id]);
            }
            continue;
          }
        } else if (stamp >= MONETIZATION_MAIN_ADMIN_INDEXES && stamp <= MONETIZATION_FORK_LAST) {
          if (reconcilableMonetizationDuplicate?.stamp === stamp) {
            await tx.unsafe("DELETE FROM drizzle.__drizzle_migrations WHERE id = $1", [
              reconcilableMonetizationDuplicate.dupReceipt.id,
            ]);
            await tx.unsafe("UPDATE drizzle.__drizzle_migrations SET created_at = $1 WHERE id = $2", [
              stamp,
              reconcilableMonetizationDuplicate.preReceipt.id,
            ]);
            continue;
          }
          const stamps = stamp >= MONETIZATION_BRANCH_NEW_FIRST
            ? [stamp, stamp - MONETIZATION_BRANCH_SHIFT_MS]
            : [stamp];
          const existing = monetizationReceipts.filter(
            row => stamps.includes(Number(row.created_at)) && row.hash === migration.hash,
          );
          if (existing.length) {
            if (existing.length !== 1) {
              throw new Error(`Conflicting local monetization migration receipt at ${stamp}`);
            }
            const receipt = existing[0]!;
            if (Number(receipt.created_at) !== stamp) {
              await tx.unsafe("UPDATE drizzle.__drizzle_migrations SET created_at = $1 WHERE id = $2", [stamp, receipt.id]);
            }
            continue;
          }
        } else if (last && Number(last.created_at) >= stamp) continue;
        for (const statement of migration.sql) {
          if (statement.trim() === EMAIL_BACKFILL) {
            if (last && !options.accountEmailCutover) throw new Error("Account email migration requires a stopped-writer cutover");
            await backfillAccountEmails(tx);
          } else {
            await tx.unsafe(statement);
          }
        }
        await tx.unsafe("INSERT INTO drizzle.__drizzle_migrations (hash,created_at) VALUES ($1,$2)", [migration.hash, migration.folderMillis]);
      }
      if (emailMigration) {
        const [record] = await tx.unsafe<{ hash: string }[]>(
          "SELECT hash FROM drizzle.__drizzle_migrations WHERE created_at = $1", [emailMigration.folderMillis]);
        if (record?.hash !== emailMigration.hash) throw new Error("Account email migration journal does not match this release");
        const [check] = await tx.unsafe<{ key_check: string }[]>("SELECT key_check FROM drizzle.account_email_hash_config WHERE id = true");
        if (!check || check.key_check !== accountEmailKeyCheck()) throw new Error("Account email hash key does not match this database");
      }
    });
  } finally {
    // COMMIT/ROLLBACK (or backend death) releases the transaction lock. Close
    // this dedicated migration connection on every path; never return it to an
    // application pool with session-level state attached.
    await client.end({ timeout: 5 });
  }
}

async function backfillAccountEmails(tx: postgres.TransactionSql) {
  const keyCheck = accountEmailKeyCheck();
  let after = "(0,0)";
  for (;;) {
    const users: { locator: string; email: string | null; display_name: string | null }[] = await tx.unsafe(
      `SELECT ctid::text AS locator, email, display_name FROM users
      WHERE ctid > $1::tid AND legacy_email_hash IS NULL AND (email IS NOT NULL OR display_name IS NOT NULL)
      ORDER BY ctid LIMIT 250`, [after]);
    if (!users.length) break;
    for (const user of users) {
      const hash = user.email?.trim() ? hashAccountEmail(user.email) : null;
      const name = containsEmailLike(user.display_name) ? null : user.display_name;
      if (hash === null && name === user.display_name) continue;
      await tx.unsafe("UPDATE users SET legacy_email_hash = $1, display_name = $2 WHERE ctid = $3::tid",
        [hash, name, user.locator]);
    }
    after = users.at(-1)!.locator;
  }
  after = "(0,0)";
  for (;;) {
    const claims: { locator: string; normalized_email: string }[] = await tx.unsafe(
      `SELECT ctid::text AS locator, normalized_email FROM verified_email_claims
      WHERE ctid > $1::tid AND email_hash IS NULL ORDER BY ctid LIMIT 250`, [after]);
    if (!claims.length) break;
    for (const claim of claims) {
      const hash = hashAccountEmail(claim.normalized_email);
      await tx.unsafe("UPDATE verified_email_claims SET email_hash = $1 WHERE ctid = $2::tid", [hash, claim.locator]);
    }
    after = claims.at(-1)!.locator;
  }
  const [coverage] = await tx.unsafe<{ missing: string }[]>(`
    SELECT (SELECT count(*) FROM users WHERE email ~ '[^[:space:]]' AND legacy_email_hash IS NULL)
      + (SELECT count(*) FROM verified_email_claims WHERE email_hash IS NULL) AS missing`);
  if (Number(coverage?.missing) !== 0) throw new Error("Account email hash coverage is incomplete");
  const [collision] = await tx.unsafe("SELECT 1 FROM verified_email_claims GROUP BY email_hash HAVING count(*) > 1 LIMIT 1");
  if (collision) throw new Error("Existing email claims conflict after normalization");
  await tx.unsafe("INSERT INTO drizzle.account_email_hash_config (id, key_check) VALUES (true, $1)", [keyCheck]);
}
