import type { schema } from "../../db";

type EventRow = Pick<typeof schema.puzzlerEvents.$inferSelect, "gameId" | "sequence" | "priorHash" | "eventHash">;

/** Verify only the suffix being consumed, anchored to the retained cache and frozen match head. */
export function assertPresentationSuffix(rows: EventRow[], gameId: string, anchor: { sequence: number; hash: string }, head: { sequence: number; hash: string }): void {
  let sequence = anchor.sequence, hash = anchor.hash;
  for (const event of rows) {
    if (event.gameId !== gameId || event.sequence !== sequence + 1 || event.priorHash !== hash) throw new Error("Presentation event suffix is not contiguous with its accepted prefix");
    sequence = event.sequence; hash = event.eventHash;
  }
  if (sequence !== head.sequence || hash !== head.hash) throw new Error("Presentation event suffix does not reach the accepted match head");
}
