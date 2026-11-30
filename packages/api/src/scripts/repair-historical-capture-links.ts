import { createDB, closeDB } from "../db/index.js";
import { repairHistoricalCaptureLinks, HistoricalCaptureLinkRepairError } from "../services/historical-capture-link-repair.js";
import { safeEvidenceError } from "../services/evidence-errors.js";

const args = process.argv.slice(2);
const apply = args.includes("--apply");
let openedDatabase = false;
const value = (name: string) => {
  const index = args.indexOf(name);
  const result = index >= 0 ? args[index + 1] : undefined;
  if (!result || result.startsWith("--")) throw new HistoricalCaptureLinkRepairError(`Missing ${name}`);
  return result;
};
try {
  if (!process.env.DATABASE_URL) throw new HistoricalCaptureLinkRepairError("Explicit DATABASE_URL is required");
  const input = { gameId: value("--game"), throughSequence: Number(value("--through-sequence")),
    throughHash: value("--through-hash"), eventSequences: value("--events").split(",").map(Number), apply,
    ...(apply && { expectedPlanHash: value("--plan-hash"), reason: value("--reason") }) };
  const db = createDB();
  openedDatabase = true;
  console.log(JSON.stringify(await repairHistoricalCaptureLinks(db, input), null, 2));
} catch (error) {
  console.error(error instanceof HistoricalCaptureLinkRepairError ? error.message : safeEvidenceError(error));
  process.exitCode = 1;
} finally {
  if (openedDatabase) await closeDB();
}
