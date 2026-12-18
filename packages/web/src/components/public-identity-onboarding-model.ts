import type {
  AuthenticatedPublicIdentity,
  PublicIdentityOnboardingState,
} from "@/lib/api";

export type IdentityFormStatus = "idle" | "saving" | "error";

export interface PublicIdentityFormState {
  persistedDisplayName: string;
  persistedHandle: string | null;
  displayName: string;
  handle: string;
  handleDirty: boolean;
  status: IdentityFormStatus;
  error: string | null;
  collisionSuggestion: string | null;
}

export const DEFAULT_GUEST_DISPLAY_NAME = "House Guest";

export function defaultGuestHandleForPublicId(publicId: string, attempt = 0): string {
  const compact = publicId.replace(/-/g, "").toLowerCase();
  const base = `guest-${compact.slice(0, 8)}`;
  return attempt === 0 ? base : `${base}-${attempt + 1}`;
}

export function isDefaultGuestHandle(
  publicId: string,
  handle: string | null | undefined,
): boolean {
  if (!handle) return false;
  const normalized = handle.trim().toLowerCase();
  const base = defaultGuestHandleForPublicId(publicId);
  return normalized === base
    || (normalized.startsWith(`${base}-`) && /^guest-[0-9a-f]{8}-[2-9]\d*$/.test(normalized));
}

export function isDefaultGuestIdentity(identity: {
  publicId?: string | null;
  displayName: string | null | undefined;
  handle: string | null | undefined;
}): boolean {
  if (!identity.publicId) return false;
  const trimmedName = identity.displayName?.trim().toLowerCase() ?? "";
  return trimmedName === DEFAULT_GUEST_DISPLAY_NAME.toLowerCase()
    && isDefaultGuestHandle(identity.publicId, identity.handle);
}

export function createIdentityFormState(identity: {
  publicId?: string | null;
  displayName: string;
  handle: string | null;
}): PublicIdentityFormState {
  const defaultGuest = isDefaultGuestIdentity(identity);
  const initialDisplayName =
    defaultGuest || identity.displayName === "Anonymous"
      ? ""
      : identity.displayName.trim();
  return {
    persistedDisplayName: identity.displayName,
    persistedHandle: identity.handle,
    displayName: initialDisplayName,
    handle: defaultGuest
      ? ""
      : identity.handle ??
        (initialDisplayName ? derivePublicHandle(initialDisplayName) : ""),
    handleDirty: !defaultGuest && identity.handle !== null,
    status: "idle",
    error: null,
    collisionSuggestion: null,
  };
}

export function changeIdentityDisplayName(
  state: PublicIdentityFormState,
  displayName: string,
): PublicIdentityFormState {
  if (state.status === "saving") return state;
  return {
    ...state,
    displayName,
    handle: state.handleDirty
      ? state.handle
      : displayName.trim()
        ? derivePublicHandle(displayName)
        : "",
    status: "idle",
    error: null,
    collisionSuggestion: null,
  };
}

export function changeIdentityHandle(
  state: PublicIdentityFormState,
  handle: string,
): PublicIdentityFormState {
  if (state.status === "saving") return state;
  return {
    ...state,
    handle,
    handleDirty: true,
    status: "idle",
    error: null,
    collisionSuggestion: null,
  };
}

export function markIdentitySaving(state: PublicIdentityFormState): PublicIdentityFormState {
  return {
    ...state,
    status: "saving",
    error: null,
    collisionSuggestion: null,
  };
}

export function markIdentitySaveFailed(
  state: PublicIdentityFormState,
  error: string,
): PublicIdentityFormState {
  return {
    ...state,
    status: "error",
    error,
  };
}

export function applyIdentityCollision(
  state: PublicIdentityFormState,
  suggestion: string | null,
): PublicIdentityFormState {
  return {
    ...state,
    handle: !state.handleDirty && suggestion ? suggestion : state.handle,
    collisionSuggestion: state.handleDirty ? suggestion : null,
    status: "error",
    error: suggestion
      ? state.handleDirty
        ? `That handle is taken. Try ${suggestion}.`
        : "That handle was taken, so we found another available option."
      : "That handle is taken. Choose a different handle.",
  };
}

export function applyAvailableIdentitySuggestion(
  state: PublicIdentityFormState,
  requestedDisplayName: string,
  suggestion: string,
): PublicIdentityFormState {
  if (
    state.status === "saving"
    || state.handleDirty
    || state.displayName !== requestedDisplayName
  ) {
    return state;
  }
  return {
    ...state,
    handle: suggestion,
    collisionSuggestion: null,
  };
}

export function cancelIdentityChanges(state: PublicIdentityFormState): PublicIdentityFormState {
  return createIdentityFormState({
    displayName: state.persistedDisplayName,
    handle: state.persistedHandle,
  });
}

export function completeIdentitySave(
  identity: { displayName: string; handle: string },
): PublicIdentityFormState {
  return createIdentityFormState(identity);
}

export type IdentityPromptDecision =
  | "none"
  | "invite"
  | "identity-required"
  | "identity-deferrable";

export function identityPromptDecision(input: {
  signedIn: boolean;
  needsInvite: boolean;
  identityState: PublicIdentityOnboardingState | null;
  dismissed: boolean;
}): IdentityPromptDecision {
  if (!input.signedIn) return "none";
  if (input.needsInvite) return "invite";
  if (input.identityState === "required") return "identity-required";
  if (input.identityState === "deferrable" && !input.dismissed) {
    return "identity-deferrable";
  }
  return "none";
}

export function currentIdentitySavePublicId(input: {
  signedIn: boolean;
  currentPublicId: string | null;
  savedPublicId: string;
}): string | null {
  return input.signedIn && input.currentPublicId === input.savedPublicId
    ? input.savedPublicId
    : null;
}

export function containedFocusTargetIndex(itemCount: number, activeIndex: number, shiftKey: boolean): number | null {
  if (itemCount === 0) return null;
  if (activeIndex < 0) return shiftKey ? itemCount - 1 : 0;
  if (shiftKey && activeIndex === 0) return itemCount - 1;
  if (!shiftKey && activeIndex === itemCount - 1) return 0;
  return null;
}

export function normalizeAuthenticatedPublicIdentity(
  value: unknown,
): AuthenticatedPublicIdentity | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Record<string, unknown>;
  const onboarding = candidate.publicIdentityOnboarding;
  if (!onboarding || typeof onboarding !== "object") return null;
  const onboardingRecord = onboarding as Record<string, unknown>;
  const state = onboardingRecord.state;
  if (
    typeof candidate.publicId !== "string"
    || (candidate.handle !== null && typeof candidate.handle !== "string")
    || typeof candidate.displayName !== "string"
    || (state !== "complete" && state !== "required" && state !== "deferrable")
  ) {
    return null;
  }

  const diagnosticCode = onboardingRecord.diagnosticCode;
  return {
    publicId: candidate.publicId,
    handle: candidate.handle,
    displayName: candidate.displayName,
    publicIdentityOnboarding: {
      state,
      diagnosticCode:
        diagnosticCode === "created_at_missing"
        || diagnosticCode === "created_at_invalid"
        || diagnosticCode === "created_at_timezone_required"
          ? diagnosticCode
          : null,
    },
  };
}

export type AuthenticatedIdentityPayload =
  | {
      kind: "current";
      identity: AuthenticatedPublicIdentity;
    }
  | {
      kind: "legacy";
    }
  | {
      kind: "invalid";
    };

export function classifyAuthenticatedIdentityPayload(
  value: unknown,
): AuthenticatedIdentityPayload {
  const identity = normalizeAuthenticatedPublicIdentity(value);
  if (identity) return { kind: "current", identity };
  if (value === undefined) return { kind: "legacy" };
  if (
    value
    && typeof value === "object"
    && !("publicIdentityOnboarding" in value)
    && !("publicId" in value)
    && !("handle" in value)
    && typeof (value as Record<string, unknown>).id === "string"
  ) {
    return { kind: "legacy" };
  }
  return { kind: "invalid" };
}

export function identityDismissalKey(publicId: string): string {
  return `influence:public-identity:dismissed:${publicId}`;
}

export function derivePublicHandle(displayName: string): string {
  let handle = displayName
    .normalize("NFKD")
    .replace(/\p{Mark}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-+/g, "-")
    .slice(0, 30)
    .replace(/-+$/g, "");
  if (!handle) return "player";
  if (handle.length < 3) handle = `${handle}-player`.slice(0, 30);
  if ([
    "about",
    "admin",
    "anonymous",
    "api",
    "dashboard",
    "games",
    "get-mcp",
    "health",
    "house",
    "internal",
    "oauth",
    "privacy",
    "profile",
    "rules",
    "runtime-config",
    "system",
  ].includes(handle)) {
    return `${handle}-player`.slice(0, 30);
  }
  return handle;
}
