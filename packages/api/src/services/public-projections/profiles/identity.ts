import { isUuidShapedPublicIdentity } from "../../../lib/public-player-identity.js";
import { parsePublicPlayerIdentifier } from "../../public-player-identity.js";

export function normalizePublicPlayerUuid(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  return isUuidShapedPublicIdentity(trimmed) ? trimmed.toLowerCase() : null;
}

export function normalizePublicPlayerHandleKey(value: string | null | undefined): string | null {
  if (!value) return null;
  const parsed = parsePublicPlayerIdentifier(value);
  return parsed?.kind === "handle" ? parsed.value : null;
}
