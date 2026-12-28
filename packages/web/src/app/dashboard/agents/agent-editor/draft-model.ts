import type { CharacterImageDraft } from "@/lib/api";
import { validHeadRectangle } from "@influence/engine/character-portrait";
import { CHARACTER_FIELDS, isCreationStage } from "@influence/engine/agent-creation-assistant";
import type { CharacterConversation } from "../agent-creation-chat";
import { AGENT_EDITOR_DRAFT_VERSION, isAgentEditorDraft } from "../agent-editor-storage";
import {
  imageFields,
  profileFields,
  type DraftConflict,
  type EditorSnapshot,
} from "./profile-model";

/** Browser deadlines govern observation only. The server controls job admission and retries. */
export const editorTiming = {
  autosaveMs: 500,
  readDraftMs: 45_000,
  assistantMs: 60_000,
  generationMs: 5 * 60_000,
  referenceReadMs: 5_000,
  referenceCommandMs: 10_000,
} as const;

export interface ReferenceRequest {
  agentId?: string;
  draftScope: string;
  operation: "create" | "edit";
  requestId: string;
  name: string;
  personaKey: string;
  avatarUrl: string | null;
  fullBodyReferenceUrl: string | null;
  performanceInstructions: string;
  visualDesign: string;
}

export interface StoredEditorDraft {
  guided?: boolean;
  conversation?: CharacterConversation;
  version: typeof AGENT_EDITOR_DRAFT_VERSION;
  baseContentRevisionId?: string | null;
  candidateImage?: CharacterImageDraft | null;
  referenceRequest?: ReferenceRequest | null;
  generationDeadline?: number | null;
  uploadPending?: boolean;
  unfinishedReplacement?: boolean;
  submission?: { id: string; fingerprint: string };
  savedAt: string;
  base: EditorSnapshot;
  current: EditorSnapshot;
  creationRequestId: string;
}

/** Merge independent text edits and keep every coordinate tied to its source artwork. */
export function mergeAgentDraft(
  base: EditorSnapshot,
  local: EditorSnapshot,
  remote: EditorSnapshot,
) {
  const merged = { ...remote },
    conflicts: DraftConflict[] = [];
  const equal = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  for (const key of profileFields) {
    if (!Object.hasOwn(local, key)) continue;
    if (equal(local[key], base[key])) continue;
    Object.assign(merged, { [key]: local[key] });
    if (!equal(remote[key], base[key]) && !equal(remote[key], local[key])) conflicts.push(key);
  }
  const images = (snapshot: EditorSnapshot) => imageFields.map((key) => snapshot[key] ?? null);
  if (!equal(images(local), images(base))) {
    for (const key of imageFields) Object.assign(merged, { [key]: local[key] });
    if (!equal(images(remote), images(base)) && !equal(images(remote), images(local)))
      conflicts.push("images");
  }
  return { merged, conflicts };
}

export function canonicalDraft(draft: StoredEditorDraft): string {
  return JSON.stringify({ ...draft, savedAt: "" }, (_key, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value).sort(([left], [right]) => left.localeCompare(right)),
        )
      : value,
  );
}

export function createRequestId(): string {
  const browserCrypto =
    typeof globalThis.crypto === "undefined"
      ? undefined
      : (globalThis.crypto as unknown as {
          randomUUID?: () => string;
          getRandomValues?: (values: Uint8Array) => Uint8Array;
        });
  if (browserCrypto?.randomUUID) return browserCrypto.randomUUID();
  const bytes = new Uint8Array(16);
  if (browserCrypto?.getRandomValues) browserCrypto.getRandomValues(bytes);
  else
    bytes.forEach((_, index) => {
      bytes[index] = Math.floor(Math.random() * 256);
    });
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Reject malformed artwork before opening the portrait editor or comparing a suggested crop. */
function hasReadableArtwork(value: unknown): boolean {
  if (!isRecord(value)) return false;
  for (const key of ["visualDesign", "explicitAvatarUrl", "avatarUrl"]) {
    if (value[key] != null && typeof value[key] !== "string") return false;
  }
  for (const head of [value.headSuggestion, value.headPosition]) {
    if (head == null) continue;
    if (!isRecord(head) || typeof head.sourceUrl !== "string" || !validHeadRectangle(head.rect))
      return false;
  }
  const crop = value.portraitCrop;
  if (crop == null) return true;
  return (
    isRecord(crop) &&
    typeof crop.sourceUrl === "string" &&
    [crop.x, crop.y, crop.width, crop.height].every(Number.isFinite) &&
    typeof crop.width === "number" &&
    crop.width > 0 &&
    typeof crop.height === "number" &&
    crop.height > 0
  );
}

/** Keep invalid continuations out of chat and out of the paid image request path. */
export function isStoredDraft(
  value: unknown,
  scope: string,
  agentId?: string,
): value is StoredEditorDraft {
  if (!isAgentEditorDraft(value) || !isRecord(value)) return false;
  if (!hasReadableArtwork(value.base) || !hasReadableArtwork(value.current)) return false;
  const { conversation, referenceRequest, candidateImage, submission } = value;
  if (referenceRequest != null && !isReferenceRequest(referenceRequest, scope, agentId))
    return false;
  if (
    candidateImage != null &&
    (!isRecord(candidateImage) ||
      !hasReadableArtwork(candidateImage) ||
      typeof candidateImage.requestId !== "string" ||
      !candidateImage.requestId.trim() ||
      typeof candidateImage.fullBodyReferenceUrl !== "string" ||
      !candidateImage.fullBodyReferenceUrl.trim())
  )
    return false;
  if (
    submission != null &&
    (!isRecord(submission) ||
      typeof submission.id !== "string" ||
      typeof submission.fingerprint !== "string")
  )
    return false;
  if (conversation == null) return true;
  return (
    isRecord(conversation) &&
    (conversation.stage === null || isCreationStage(conversation.stage)) &&
    typeof conversation.input === "string" &&
    (conversation.continuationToken == null ||
      typeof conversation.continuationToken === "string") &&
    typeof conversation.ended === "boolean" &&
    Array.isArray(conversation.sections) &&
    conversation.sections.every((section) => CHARACTER_FIELDS.includes(section)) &&
    Array.isArray(conversation.messages) &&
    conversation.messages.every(
      (message) =>
        isRecord(message) &&
        (message.role === "assistant" || message.role === "user") &&
        typeof message.text === "string" &&
        (message.tags == null ||
          (Array.isArray(message.tags) && message.tags.every((tag) => typeof tag === "string"))),
    )
  );
}

export function parseStoredDraft(
  value: string | null,
  scope: string,
  agentId?: string,
): StoredEditorDraft | null {
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return isStoredDraft(parsed, scope, agentId) ? parsed : null;
  } catch {
    return null;
  }
}

/** Recovered references must belong to this editor before any lookup or retry. */
function isReferenceRequest(
  fields: unknown,
  scope: string,
  agentId?: string,
): fields is ReferenceRequest {
  return (
    isRecord(fields) &&
    fields.draftScope === scope &&
    fields.agentId === agentId &&
    (fields.operation === "create" || fields.operation === "edit") &&
    typeof fields.requestId === "string" &&
    Boolean(fields.requestId.trim()) &&
    ["name", "personaKey", "performanceInstructions", "visualDesign"].every(
      (key) => typeof fields[key] === "string",
    ) &&
    ["avatarUrl", "fullBodyReferenceUrl"].every(
      (key) => fields[key] === null || typeof fields[key] === "string",
    )
  );
}

export function parseReferenceRequest(
  value: string,
  scope: string,
  agentId?: string,
): ReferenceRequest | null {
  try {
    const request: unknown = JSON.parse(value);
    return isReferenceRequest(request, scope, agentId) ? request : null;
  } catch {
    return null;
  }
}
