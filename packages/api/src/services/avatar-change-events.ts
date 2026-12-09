import { randomUUID } from "node:crypto";
import { schema, type DrizzleDB } from "../db/index.js";
import type { AvatarChangeSource } from "../db/schema.js";

export async function recordAvatarChange(
  db: Pick<DrizzleDB, "insert">,
  input: {
    userId: string;
    agentProfileId: string;
    source: AvatarChangeSource;
    status: "completed" | "skipped" | "failed";
    actorUserId?: string | null;
    generationRequestId?: string | null;
    previousAvatarUrl?: string | null;
    newAvatarUrl?: string | null;
    safeMetadata?: Record<string, unknown>;
  },
  options: { now?: () => Date } = {},
): Promise<void> {
  await db.insert(schema.avatarChangeEvents).values({
    id: randomUUID(),
    userId: input.userId,
    agentProfileId: input.agentProfileId,
    generationRequestId: input.generationRequestId ?? null,
    source: input.source,
    status: input.status,
    actorUserId: input.actorUserId ?? input.userId,
    previousAvatarUrl: input.previousAvatarUrl ?? null,
    newAvatarUrl: input.newAvatarUrl ?? null,
    safeMetadata: input.safeMetadata,
    createdAt: (options.now?.() ?? new Date()).toISOString(),
  });
}
