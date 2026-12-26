"use client";

import { signupProofPending, subscribeSignupProof } from "@/lib/signup-verification";
import { useClerk, useSession, useSignIn, useSignUp } from "@clerk/react";
import { isClerkAPIResponseError } from "@clerk/react/errors";
import { executeProtectCheck } from "@clerk/shared/internal/clerk-js/protectCheck";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import Link from "next/link";
import { AccountLegalConsent } from "@/components/account-legal-consent";
import { HouseActionWakeStatus } from "@/components/cold-start/house-cold-start";
import { SignupAvailabilityGate } from "@/components/signup-availability";
import {
  acceptCurrentLegalTermsForSession,
  ApiError,
  createManagedAuthentication,
  exchangeManagedAuthentication,
  linkPrivyAuthentication,
  linkManagedAuthentication,
  type InfluenceSessionResult,
} from "@/lib/api";
import { useAuth } from "@/hooks/use-auth";
import {
  clearIncompleteClerkSignOutIfNoSession,
  getClerkSignOutState,
  IDLE_CLERK_SIGN_OUT_STATE,
  signOutClerkInPlace,
  subscribeClerkSignOutState,
  type ClerkSignOutState,
} from "@/lib/clerk-sign-out";
import type { ProviderAuthenticationAttempt } from "@/lib/auth-session-coordinator";

export type PasswordFlowIntent =
  | "sign_in"
  | "create_account"
  | "link_password"
  | "reset_password";

export type ManagedAuthMode = "existing-only" | "full";

export const AUTHENTICATION_METHOD_MATRIX = {
  sign_in: ["email_password", "privy"],
  create_account: ["email_password", "privy"],
  link_password: ["email_password"],
  reset_password: ["email_password"],
} as const;

type FlowStep =
  | "credentials"
  | "account_creation_offer"
  | "account_exists"
  | "verify_email"
  | "verify_client_trust"
  | "reset_code"
  | "new_password"
  | "protect_check"
  | "link_confirmation"
  | "wallet_reauth"
  | "legal_acceptance_for_link"
  | "invite_required"
  | "setup_incomplete"
  | "support_blocked"
  | "success";

type ClerkOperationResult = {
  error: unknown | null;
};

type ClerkRecoverySession = {
  status: string;
  user: {
    primaryEmailAddress: {
      emailAddress: string;
      verification: { status: string | null } | null;
    } | null;
  };
};

export function verifiedSessionEmail(session: ClerkRecoverySession | null | undefined): string | null {
  const primaryEmail = session?.user.primaryEmailAddress;
  return session?.status === "active" && primaryEmail?.verification?.status === "verified"
    ? primaryEmail.emailAddress
    : null;
}

/** Only resume the submitted identity; the API still verifies the session token. */
export async function resumeMatchingClerkSession({
  session, emailAddress, exchange,
}: {
  session: ClerkRecoverySession | null | undefined;
  emailAddress: string;
  exchange: () => Promise<void>;
}): Promise<boolean> {
  const verifiedEmail = verifiedSessionEmail(session);
  if (!verifiedEmail || verifiedEmail.toLowerCase() !== emailAddress.trim().toLowerCase()) return false;
  await exchange();
  return true;
}

type ClerkExistingSessionResource = {
  existingSession?: { sessionId: string } | null;
};

type ClerkPasswordResource = ClerkExistingSessionResource & {
  password: (params: {
    emailAddress: string;
    password: string;
  }) => Promise<ClerkOperationResult>;
};

type ClerkProtectResource = ClerkExistingSessionResource & {
  status: string;
  submitProtectCheck: (params: {
    proofToken: string;
  }) => Promise<ClerkOperationResult>;
};

type ClerkClientTrustResource = {
  status: string;
  supportedSecondFactors?: readonly { strategy: string }[] | null;
  mfa: {
    sendEmailCode: () => Promise<ClerkOperationResult>;
    verifyEmailCode: (params: { code: string }) => Promise<ClerkOperationResult>;
  };
};

type ProtectCheckResource = Parameters<typeof executeProtectCheck>[0];

function clerkErrorMessage(
  result: ClerkOperationResult,
  fallback: string,
): string | null {
  if (!result.error) return null;
  if (isClerkAPIResponseError(result.error)) {
    const error = result.error.errors[0];
    return error?.longMessage ?? error?.message ?? fallback;
  }
  return result.error instanceof Error ? result.error.message : fallback;
}

function clerkResultHasCode(
  result: ClerkOperationResult,
  code: string,
): boolean {
  return Boolean(result.error)
    && isClerkAPIResponseError(result.error)
    && result.error.errors.some((error) => error.code === code);
}

export async function activateClerkExistingSession<
  T extends ClerkExistingSessionResource,
>({
  signIn,
  setActive,
  exchange,
}: {
  signIn: T;
  setActive: (sessionId: string) => Promise<void>;
  exchange: () => Promise<void>;
}): Promise<boolean> {
  const sessionId = signIn.existingSession?.sessionId;
  if (!sessionId) return false;
  await setActive(sessionId);
  await exchange();
  return true;
}

export async function runClerkPasswordAttempt<T extends ClerkPasswordResource>({
  signIn,
  emailAddress,
  password,
  continueSignIn,
  resumeSessionExists,
}: {
  signIn: T;
  emailAddress: string;
  password: string;
  continueSignIn: (signIn: T) => Promise<void>;
  resumeSessionExists?: () => Promise<boolean>;
}): Promise<"continued" | "account_missing"> {
  const result = await signIn.password({ emailAddress, password });
  if (clerkResultHasCode(result, "form_identifier_not_found")) {
    return "account_missing";
  }
  if (clerkResultHasCode(result, "session_exists")) {
    if (await resumeSessionExists?.()) return "continued";
    throw new Error("An account is already signed in. Reload to choose an account.");
  }
  const submittedAccountAlreadyHasSession =
    clerkResultHasCode(result, "identifier_already_signed_in")
    && Boolean(signIn.existingSession?.sessionId);
  if (result.error && !submittedAccountAlreadyHasSession) {
    if (clerkResultHasCode(result, "identifier_already_signed_in")) {
      throw new Error("Sign-in could not finish. Reload and try again.");
    }
    throw new Error(clerkErrorMessage(result, "Could not sign in. Try again.") ?? "Could not sign in. Try again.");
  }
  await continueSignIn(signIn);
  return "continued";
}

export async function runClerkProtectAttempt<T extends ClerkProtectResource>({
  signIn,
  proofToken,
  retryPassword,
  continueSignIn,
}: {
  signIn: T;
  proofToken: string;
  retryPassword: () => Promise<void>;
  continueSignIn: (signIn: T) => Promise<void>;
}): Promise<void> {
  const result = await signIn.submitProtectCheck({ proofToken });
  const message = clerkErrorMessage(
    result,
    "Could not complete the security check.",
  );
  if (message) throw new Error(message);
  if (
    signIn.status === "needs_identifier"
    || signIn.status === "needs_first_factor"
  ) {
    await retryPassword();
    return;
  }
  await continueSignIn(signIn);
}

function assertClerkClientTrustEmailCodeSupported(
  signIn: ClerkClientTrustResource,
): void {
  const supportsEmailCode = signIn.supportedSecondFactors?.some(
    (factor) => factor.strategy === "email_code",
  );
  if (!supportsEmailCode) {
    throw new Error(
      "This device cannot be verified by email. Try another sign-in method.",
    );
  }
}

export async function sendClerkClientTrustEmailCode<
  T extends ClerkClientTrustResource,
>(signIn: T): Promise<void> {
  assertClerkClientTrustEmailCodeSupported(signIn);

  const result = await signIn.mfa.sendEmailCode();
  const message = clerkErrorMessage(
    result,
    "Could not send a device verification code.",
  );
  if (message) throw new Error(message);
}

export async function beginClerkClientTrustEmailCode<
  T extends ClerkClientTrustResource,
>({
  signIn,
  enterVerification,
}: {
  signIn: T;
  enterVerification: () => void;
}): Promise<void> {
  assertClerkClientTrustEmailCodeSupported(signIn);
  enterVerification();
  await sendClerkClientTrustEmailCode(signIn);
}

export async function verifyClerkClientTrustEmailCode<
  T extends ClerkClientTrustResource,
>({
  signIn,
  code,
  continueSignIn,
}: {
  signIn: T;
  code: string;
  continueSignIn: (signIn: T) => Promise<void>;
}): Promise<void> {
  const result = await signIn.mfa.verifyEmailCode({ code });
  const message = clerkErrorMessage(
    result,
    "That device verification code is invalid or expired.",
  );
  if (message) throw new Error(message);
  if (signIn.status === "needs_client_trust") {
    throw new Error(
      "Device verification is incomplete. Request a new code.",
    );
  }
  await continueSignIn(signIn);
}

function ClerkProtectChallenge({
  protectCheck,
  onProof,
  onError,
}: {
  protectCheck: ProtectCheckResource;
  onProof: (proofToken: string) => void;
  onError: () => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const onProofRef = useRef(onProof);
  const onErrorRef = useRef(onError);
  const uiHintsRef = useRef(protectCheck.uiHints);

  useEffect(() => {
    onProofRef.current = onProof;
    onErrorRef.current = onError;
    uiHintsRef.current = protectCheck.uiHints;
  }, [onError, onProof, protectCheck.uiHints]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const controller = new AbortController();
    void executeProtectCheck(
      {
        sdkUrl: protectCheck.sdkUrl,
        token: protectCheck.token,
        uiHints: uiHintsRef.current,
      },
      container,
      { signal: controller.signal },
    )
      .then((proofToken) => {
        if (!controller.signal.aborted) onProofRef.current(proofToken);
      })
      .catch(() => {
        if (!controller.signal.aborted) onErrorRef.current();
      });
    return () => controller.abort();
  }, [protectCheck.sdkUrl, protectCheck.token]);

  return <div ref={containerRef} className="min-h-24" />;
}

function supportReference(): string {
  const value =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `AUTH-${value.replaceAll("-", "").slice(0, 12).toUpperCase()}`;
}

export function ClerkPasswordFlow({
  intent,
  mode,
  attempt,
  initialEmail = "",
  presentation = "modal",
  hidePrimaryHeading = false,
  onIntentChange,
  onComplete,
  onCancel,
  onContinueWithPrivy,
  reversePrivyToken,
}: {
  intent: PasswordFlowIntent;
  mode: ManagedAuthMode;
  attempt: ProviderAuthenticationAttempt;
  initialEmail?: string;
  presentation?: "modal" | "inline";
  hidePrimaryHeading?: boolean;
  onIntentChange: (intent: PasswordFlowIntent, email?: string) => void;
  onComplete: () => void;
  onCancel: () => void;
  onContinueWithPrivy: (acceptedLegalTerms: boolean) => void;
  reversePrivyToken?: string;
}) {
  const clerk = useClerk();
  const { isLoaded: clerkSessionLoaded, session: clerkSession } = useSession();
  const clerkSignOutState = useSyncExternalStore<ClerkSignOutState>(
    subscribeClerkSignOutState,
    getClerkSignOutState,
    () => IDLE_CLERK_SIGN_OUT_STATE,
  );
  const { signIn, errors: signInErrors, fetchStatus: signInFetchStatus } =
    useSignIn();
  const { signUp, errors: signUpErrors, fetchStatus: signUpFetchStatus } =
    useSignUp();
  const signInRef = useRef(signIn);
  const signUpRef = useRef(signUp);
  signInRef.current = signIn;
  signUpRef.current = signUp;
  const {
    completeAuthenticationAttempt,
    isAuthenticationAttemptCurrent,
    requestPrivyProof,
  } = useAuth();
  const [step, setStep] = useState<FlowStep>("credentials");
  const [email, setEmail] = useState(initialEmail);
  const [password, setPassword] = useState("");
  const [acceptedLegalTerms, setAcceptedLegalTerms] = useState(false);
  const [code, setCode] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [inviteCode, setInviteCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState("");
  const [localBusy, setLocalBusy] = useState(false);
  const [operationStalled, setOperationStalled] = useState(false);
  const [credentialsStarted, setCredentialsStarted] = useState(false);
  const [managedToken, setManagedToken] = useState<string | null>(null);
  const [pendingInfluenceSession, setPendingInfluenceSession] = useState<InfluenceSessionResult | null>(null);
  const [supportId, setSupportId] = useState<string | null>(null);
  const [correlationId] = useState(supportReference);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const errorRef = useRef<HTMLDivElement>(null);
  const [captchaElement, setCaptchaElement] = useState<HTMLDivElement | null>(null);
  const resumedCompletionRef = useRef(false);
  const currentSignupOwnsCompletionRef = useRef(false);
  const busyRef = useRef(false);
  const captchaVisible = useClerkCaptchaVisible(captchaElement);
  const providerBusy =
    signInFetchStatus === "fetching" || signUpFetchStatus === "fetching";
  const busy = localBusy || providerBusy;
  const challengePending = useSyncExternalStore(subscribeSignupProof, signupProofPending, () => false);
  const clerkSignOutPending = clerkSignOutState.status === "signing_out";
  const clerkSignOutTimedOutInFlight =
    clerkSignOutState.status === "incomplete" && clerkSignOutState.inFlight;
  const clerkSignOutIncomplete =
    clerkSignOutState.status === "incomplete" && !clerkSignOutState.inFlight;
  const clerkSignOutBlocksRecovery = clerkSignOutState.status !== "idle";
  const recoveryEmail = clerkSignOutBlocksRecovery ? null : verifiedSessionEmail(clerkSession);
  const activeBusy = busy && !challengePending;
  const isAccountCreationStep =
    intent === "create_account"
    || step === "verify_email"
    || step === "account_creation_offer"
    || step === "setup_incomplete"
    || step === "invite_required";

  // Do not race a second authentication against an unresolved provider operation.
  // Offer a page reload, which discards the old operation before recovery.
  useEffect(() => {
    if (!busy || challengePending || captchaVisible) return;
    const timer = setTimeout(() => setOperationStalled(true), 30_000);
    return () => clearTimeout(timer);
  }, [busy, captchaVisible, challengePending]);
  const getActiveClerkToken = useCallback(async (): Promise<string> => {
    await Promise.resolve();
    if (!isAuthenticationAttemptCurrent(attempt)) throw new Error("Signup verification was cancelled.");
    const token = await clerk.session?.getToken();
    if (!token) {
      throw new Error(
        "Email/password verification finished, but the provider session is not ready. Try again.",
      );
    }
    return token;
  }, [attempt, clerk, isAuthenticationAttemptCurrent]);

  useEffect(() => {
    if (presentation !== "inline" && !operationStalled) return;
    (error ? errorRef.current : headingRef.current)?.focus();
  }, [error, presentation, step, operationStalled]);

  useEffect(() => {
    setEmail(initialEmail);
    setPassword("");
    setAcceptedLegalTerms(false);
    setCode("");
    setNewPassword("");
    setInviteCode("");
    setError(null);
    setStatus("");
    setManagedToken(null);
    setPendingInfluenceSession(null);
    setSupportId(null);
    setStep("credentials");
  }, [initialEmail, intent]);

  useEffect(() => {
    if (!clerkSignOutIncomplete || !clerkSessionLoaded) return;
    if (!clerkSession) {
      clearIncompleteClerkSignOutIfNoSession(clerk);
    }
  }, [clerk, clerkSession, clerkSessionLoaded, clerkSignOutIncomplete]);

  useEffect(() => {
    if (
      resumedCompletionRef.current
      || currentSignupOwnsCompletionRef.current
      || clerkSignOutBlocksRecovery
      || intent !== "link_password"
      || !clerkSession
    ) {
      return;
    }
    resumedCompletionRef.current = true;
    setStep("link_confirmation");
    setStatus("Your verified email/password sign-in is ready to link.");
  }, [clerkSession, clerkSignOutBlocksRecovery, intent]);

  async function finalizeSignIn(): Promise<string> {
    const result = await signInRef.current.finalize();
    const message = clerkErrorMessage(result, "Could not finish sign in.");
    if (message) throw new Error(message);
    return getActiveClerkToken();
  }

  async function finalizeSignUp(): Promise<string> {
    const result = await signUpRef.current.finalize();
    const message = clerkErrorMessage(result, "Could not finish account setup.");
    if (message) throw new Error(message);
    return getActiveClerkToken();
  }

  function showSupportBlock(): void {
    setSupportId(correlationId);
    setError(null);
    setStep("support_blocked");
  }

  async function completeInfluenceSession(
    exchange: () => Promise<InfluenceSessionResult>,
  ): Promise<void> {
    const completed = await completeAuthenticationAttempt(attempt, exchange);
    if (completed) {
      setStep("success");
      setStatus("Signed in.");
      onComplete();
    }
  }

  function handleApiState(apiError: ApiError, token: string): boolean {
    if (
      apiError.code === "ACCOUNT_LINK_CONFIRMATION_REQUIRED"
      || apiError.code === "ACCOUNT_LINK_REQUIRED"
    ) {
      setManagedToken(token);
      setStep("link_confirmation");
      return true;
    }
    if (
      apiError.code === "ACCOUNT_CREATION_REQUIRED"
      || apiError.code === "MANAGED_AUTH_SETUP_INCOMPLETE"
    ) {
      setManagedToken(token);
      setStep("setup_incomplete");
      return true;
    }
    if (apiError.code === "ACCOUNT_ALREADY_EXISTS") {
      setManagedToken(null);
      setAcceptedLegalTerms(false);
      setStep("account_exists");
      return true;
    }
    if (
      apiError.code === "INVITE_REQUIRED"
      || apiError.code === "INVALID_INVITE_CODE"
    ) {
      setManagedToken(token);
      setStep("invite_required");
      if (apiError.code === "INVALID_INVITE_CODE") {
        setError("That invite code is invalid or has already been used.");
      }
      return true;
    }
    if (apiError.code === "WALLET_REAUTH_REQUIRED") {
      setManagedToken(token);
      setStep("wallet_reauth");
      return true;
    }
    if (apiError.code === "ACCOUNT_SUPPORT_REQUIRED") {
      showSupportBlock();
      return true;
    }
    return false;
  }

  async function exchangeAfterVerification(token: string, recoverSession = false): Promise<void> {
    if (!isAuthenticationAttemptCurrent(attempt)) return;
    setManagedToken(token);
    if (intent === "link_password") {
      setStep("link_confirmation");
      return;
    }
    try {
      if (reversePrivyToken) {
        const managedSession = await exchangeManagedAuthentication(
          token,
          correlationId,
        );
        if (!isAuthenticationAttemptCurrent(attempt)) return;
        if (!managedSession.user.legal.accepted) {
          setPendingInfluenceSession(managedSession);
          setAcceptedLegalTerms(false);
          setStep("legal_acceptance_for_link");
          return;
        }
        await completeInfluenceSession(
          () => linkPrivyAuthentication(
            reversePrivyToken,
            managedSession.token,
            correlationId,
          ),
        );
        return;
      }
      if (
        !recoverSession && (
          intent === "create_account"
          || (intent === "sign_in" && currentSignupOwnsCompletionRef.current)
        )
      ) {
        await completeInfluenceSession(
          () => createManagedAuthentication(token, correlationId, undefined, getActiveClerkToken),
        );
      } else {
        await completeInfluenceSession(
          () => exchangeManagedAuthentication(token, correlationId),
        );
      }
    } catch (caught) {
      if (caught instanceof ApiError && handleApiState(caught, token)) return;
      throw caught;
    }
  }

  async function run(action: () => Promise<void>, progress: string): Promise<void> {
    if (localBusy || providerBusy || busyRef.current) return;
    busyRef.current = true;
    setLocalBusy(true);
    setOperationStalled(false);
    setError(null);
    setStatus(progress);
    try {
      await action();
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : "Something went wrong. Try again.",
      );
      setStatus("");
    } finally {
      busyRef.current = false;
      setLocalBusy(false);
    }
  }

  async function resumeExistingClerkSession(
    currentSignIn: typeof signIn,
  ): Promise<boolean> {
    return activateClerkExistingSession({
      signIn: currentSignIn,
      setActive: async (sessionId) => {
        await clerk.setActive({ session: sessionId });
      },
      exchange: async () => {
        await exchangeAfterVerification(await getActiveClerkToken());
      },
    });
  }

  async function continueSignIn(currentSignIn: typeof signIn): Promise<void> {
    if (await resumeExistingClerkSession(currentSignIn)) return;
    if (currentSignIn.status === "needs_protect_check") {
      if (!currentSignIn.protectCheck) {
        throw new Error("The security check is unavailable. Try again.");
      }
      setStep("protect_check");
      setStatus("Complete the security check to continue.");
      return;
    }

    if (currentSignIn.status === "needs_new_password") {
      setStep("new_password");
      return;
    }

    if (currentSignIn.status === "complete") {
      await exchangeAfterVerification(await finalizeSignIn());
      return;
    }

    if (currentSignIn.status === "needs_client_trust") {
      await beginClerkClientTrustEmailCode({
        signIn: currentSignIn,
        enterVerification: () => setStep("verify_client_trust"),
      });
      setStatus("Device verification code sent.");
      return;
    }

    if (currentSignIn.status === "needs_second_factor") {
      throw new Error(
        "This account requires an unsupported additional sign-in step.",
      );
    }

    throw new Error("Sign-in could not continue. Try again.");
  }

  async function attemptPasswordSignIn(): Promise<void> {
    if (
      getClerkSignOutState().status === "idle"
      && await resumeMatchingClerkSession({
        session: clerk.session,
        emailAddress: email,
        exchange: recoverClerkSession,
      })
    ) return;
    const currentSignIn = signInRef.current;
    const outcome = await runClerkPasswordAttempt({
      signIn: currentSignIn,
      emailAddress: email.trim(),
      password,
      continueSignIn,
      resumeSessionExists: () => (
        getClerkSignOutState().status === "idle"
          ? resumeMatchingClerkSession({
            session: clerk.session,
            emailAddress: email,
            exchange: recoverClerkSession,
          })
          : Promise.resolve(false)
      ),
    });
    if (outcome === "account_missing") {
      setAcceptedLegalTerms(false);
      setError(null);
      setStatus("");
      setStep("account_creation_offer");
    }
  }

  async function recoverClerkSession(): Promise<void> {
    if (!verifiedSessionEmail(clerk.session)) {
      throw new Error("Your verified session is no longer available. Reload and sign in again.");
    }
    // Recovery exchanges an existing credential; new House accounts still go
    // through setup_incomplete and explicit current Terms acceptance.
    await exchangeAfterVerification(await getActiveClerkToken(), true);
  }

  async function switchAccount(): Promise<void> {
    await run(async () => {
      const session = clerk.session;
      if (session) {
        await signOutClerkInPlace(clerk, {
          sessionId: session.id,
          trackIncomplete: false,
        });
      }
      for (const resource of [signInRef.current, signUpRef.current]) {
        const result = await resource.reset();
        const message = clerkErrorMessage(result, "Could not switch accounts. Try again.");
        if (message) throw new Error(message);
      }
      setEmail("");
      setPassword("");
      setCode("");
      setManagedToken(null);
      setAcceptedLegalTerms(false);
      currentSignupOwnsCompletionRef.current = false;
      setCredentialsStarted(true);
      setStatus("");
    }, "Switching accounts…");
  }

  async function finishIncompleteSignOut(): Promise<void> {
    await run(async () => {
      await signOutClerkInPlace(clerk, {
        loadTimeoutMs: 5_000,
        totalTimeoutMs: 8_000,
        trackIncomplete: true,
      });
      for (const resource of [signInRef.current, signUpRef.current]) {
        if (typeof resource?.reset !== "function") continue;
        const result = await resource.reset();
        const message = clerkErrorMessage(result, "Could not finish signing out. Try again.");
        if (message) throw new Error(message);
      }
      setEmail("");
      setPassword("");
      setCode("");
      setManagedToken(null);
      setAcceptedLegalTerms(false);
      currentSignupOwnsCompletionRef.current = false;
      setCredentialsStarted(false);
      setStatus("");
    }, "Finishing sign-out…");
  }

  async function beginClerkAccountCreation(): Promise<void> {
    currentSignupOwnsCompletionRef.current = true;
    const result = await signUpRef.current.password({
      emailAddress: email.trim(),
      password,
    });
    if (clerkResultHasCode(result, "form_identifier_exists")) {
      currentSignupOwnsCompletionRef.current = false;
      setAcceptedLegalTerms(false);
      setStatus("");
      setStep("account_exists");
      return;
    }
    const message = clerkErrorMessage(result, "Could not create the account.");
    if (message) throw new Error(message);
    const currentSignUp = signUpRef.current;
    if (currentSignUp.status === "complete") {
      await exchangeAfterVerification(await finalizeSignUp());
      return;
    }
    const sent = await currentSignUp.verifications.sendEmailCode();
    const sendError = clerkErrorMessage(
      sent,
      "Could not send a verification code.",
    );
    if (sendError) throw new Error(sendError);
    setStep("verify_email");
    setStatus("Verification code sent.");
  }

  async function submitCredentials(): Promise<void> {
    setCredentialsStarted(true);
    if (intent === "reset_password") {
      await run(async () => {
        const created = await signIn.create({ identifier: email.trim() });
        const createError = clerkErrorMessage(
          created,
          "Could not start password reset.",
        );
        if (createError) throw new Error(createError);
        const sent = await signIn.resetPasswordEmailCode.sendCode();
        const sendError = clerkErrorMessage(sent, "Could not send reset code.");
        if (sendError) throw new Error(sendError);
        setStep("reset_code");
        setStatus("We sent a reset code if that email can be used here.");
      }, "Sending reset code…");
      return;
    }

    if (intent === "sign_in") {
      await run(async () => {
        await attemptPasswordSignIn();
      }, "Signing in…");
      return;
    }

    if (intent === "create_account" && !acceptedLegalTerms) {
      setError("Agree to the Terms of Use and acknowledge the Privacy Policy to create an account.");
      return;
    }

    await run(async () => {
      await beginClerkAccountCreation();
    }, "Creating your secure sign-in…");
  }

  async function submitProtectProof(proofToken: string): Promise<void> {
    await run(async () => {
      const currentSignIn = signInRef.current;
      await runClerkProtectAttempt({
        signIn: currentSignIn,
        proofToken,
        retryPassword: async () => {
          setStep("credentials");
          await attemptPasswordSignIn();
        },
        continueSignIn,
      });
    }, "Finishing security check…");
  }

  async function verifyEmail(): Promise<void> {
    await run(async () => {
      const currentSignUp = signUpRef.current;
      const result = await currentSignUp.verifications.verifyEmailCode({
        code: code.trim(),
      });
      const message = clerkErrorMessage(
        result,
        "That verification code is invalid or expired.",
      );
      if (message) throw new Error(message);
      if (currentSignUp.status !== "complete") {
        throw new Error("Email verification is incomplete. Request a new code.");
      }
      await exchangeAfterVerification(await finalizeSignUp());
    }, "Verifying email…");
  }

  async function resendVerification(): Promise<void> {
    await run(async () => {
      const result = await signUp.verifications.sendEmailCode();
      const message = clerkErrorMessage(
        result,
        "A new code could not be sent yet. Wait a moment and try again.",
      );
      if (message) throw new Error(message);
      setStatus("A new verification code was sent.");
    }, "Sending another code…");
  }

  async function verifyClientTrust(): Promise<void> {
    await run(async () => {
      await verifyClerkClientTrustEmailCode({
        signIn: signInRef.current,
        code: code.trim(),
        continueSignIn,
      });
    }, "Verifying device…");
  }

  async function resendClientTrustCode(): Promise<void> {
    await run(async () => {
      await sendClerkClientTrustEmailCode(signInRef.current);
      setStatus("A new device verification code was sent.");
    }, "Sending another code…");
  }

  async function returnToCredentials(resetSignIn: boolean): Promise<void> {
    if (!resetSignIn) {
      setCode("");
      setError(null);
      setStatus("");
      setStep("credentials");
      return;
    }

    await run(async () => {
      const result = await signInRef.current.reset();
      const message = clerkErrorMessage(result, "Could not restart sign in.");
      if (message) throw new Error(message);
      setCode("");
      setStatus("");
      setStep("credentials");
    }, "Restarting sign in…");
  }

  async function returnToDifferentEmail(
    provider: "sign_in" | "create_account",
  ): Promise<void> {
    await run(async () => {
      const result = provider === "sign_in"
        ? await signInRef.current.reset()
        : await signUpRef.current.reset()
      const message = clerkErrorMessage(result, "Could not restart account setup.");
      if (message) throw new Error(message);
      currentSignupOwnsCompletionRef.current = false;
      setEmail("");
      setPassword("");
      setAcceptedLegalTerms(false);
      setCode("");
      setInviteCode("");
      setManagedToken(null);
      setStatus("");
      setStep("credentials");
    }, "Restarting…");
  }

  async function resendResetCode(): Promise<void> {
    await run(async () => {
      const result = await signIn.resetPasswordEmailCode.sendCode();
      const message = clerkErrorMessage(
        result,
        "A new code could not be sent yet.",
      );
      if (message) throw new Error(message);
      setStatus("A new reset code was sent.");
    }, "Sending another code…");
  }

  async function verifyResetCode(): Promise<void> {
    await run(async () => {
      const currentSignIn = signInRef.current;
      const result = await currentSignIn.resetPasswordEmailCode.verifyCode({
        code: code.trim(),
      });
      const message = clerkErrorMessage(
        result,
        "That reset code is invalid or expired.",
      );
      if (message) throw new Error(message);
      if (currentSignIn.status !== "needs_new_password") {
        throw new Error("Password reset is not ready. Request a new code.");
      }
      setStep("new_password");
      setStatus("Code verified.");
    }, "Verifying reset code…");
  }

  async function submitNewPassword(): Promise<void> {
    await run(async () => {
      const currentSignIn = signInRef.current;
      const result = await currentSignIn.resetPasswordEmailCode.submitPassword({
        password: newPassword,
      });
      const message = clerkErrorMessage(result, "Could not reset the password.");
      if (message) throw new Error(message);
      if (currentSignIn.status !== "complete") {
        throw new Error("Password reset is incomplete.");
      }
      await exchangeAfterVerification(await finalizeSignIn());
    }, "Saving new password…");
  }

  async function confirmLink(privyToken?: string): Promise<void> {
    await run(async () => {
      const token = managedToken ?? await getActiveClerkToken();
      setManagedToken(token);
      await performLink(token, privyToken);
    }, "Linking sign-in method…");
  }

  async function performLink(token: string, privyToken?: string): Promise<void> {
    try {
      await completeInfluenceSession(
        () => linkManagedAuthentication(token, privyToken, correlationId),
      );
    } catch (caught) {
      if (caught instanceof ApiError && handleApiState(caught, token)) return;
      throw caught;
    }
  }

  async function reauthenticateWallet(): Promise<void> {
    await run(async () => {
      const privyToken = await requestPrivyProof();
      if (!privyToken) {
        setStatus("");
        throw new Error("Wallet verification was cancelled. Your email/password setup is preserved.");
      }
      if (!managedToken) {
        throw new Error("The verified provider session expired. Start again.");
      }
      await performLink(managedToken, privyToken);
    }, "Waiting for wallet verification…");
  }

  async function finishManagedSetup(): Promise<void> {
    if (!managedToken) {
      setError("The verified provider session expired. Start again.");
      return;
    }
    await run(async () => {
      try {
        await completeInfluenceSession(
          () => createManagedAuthentication(managedToken, correlationId, undefined, getActiveClerkToken),
        );
      } catch (caught) {
        if (caught instanceof ApiError && handleApiState(caught, managedToken)) {
          return;
        }
        throw caught;
      }
    }, "Finishing account setup…");
  }

  async function submitManagedInvite(): Promise<void> {
    if (!managedToken || !inviteCode.trim()) return;
    await run(async () => {
      try {
        await completeInfluenceSession(
          () => createManagedAuthentication(
            managedToken,
            correlationId,
            inviteCode.trim(),
            getActiveClerkToken,
          ),
        );
      } catch (caught) {
        if (caught instanceof ApiError && handleApiState(caught, managedToken)) {
          return;
        }
        throw caught;
      }
    }, "Verifying invite code…");
  }

  const emailError = intent === "sign_in" || intent === "reset_password"
    ? signInErrors.fields.identifier?.message
    : signUpErrors.fields.emailAddress?.message;
  const passwordError = intent === "sign_in" || intent === "reset_password"
    ? signInErrors.fields.password?.message
    : signUpErrors.fields.password?.message;
  const codeError =
    signInErrors.fields.code?.message ?? signUpErrors.fields.code?.message;
  const fieldErrorMessages = [emailError, passwordError, codeError].filter(
    (message): message is string => Boolean(message),
  );
  const flowError = error && !fieldErrorMessages.includes(error) ? error : null;

  if (busy && operationStalled) {
    return (
      <FlowPanel heading="Sign-in is taking too long" headingRef={headingRef} captchaRef={setCaptchaElement} withStandaloneCaptcha>
        <p role="alert" className="influence-copy text-sm">
          We couldn’t finish signing you in. Reload to try again.
        </p>
        <button type="button" className="influence-button-primary min-h-11 w-full rounded-lg px-4 py-2 text-sm" onClick={() => window.location.reload()}>
          Reload sign-in
        </button>
      </FlowPanel>
    );
  }

  if (
    mode === "existing-only"
    && (intent === "create_account" || intent === "link_password")
  ) {
    return (
      <FlowPanel heading="Account changes are temporarily unavailable" headingRef={headingRef} captchaRef={setCaptchaElement} withStandaloneCaptcha>
        <p className="influence-copy text-sm">
          Existing email/password and Privy sign-ins still work. Creating or
          linking a new email/password method is temporarily paused.
        </p>
        <button type="button" className="influence-button-secondary rounded-lg px-4 py-2 text-sm" onClick={() => onIntentChange("sign_in")}>
          Back to sign in
        </button>
      </FlowPanel>
    );
  }

  if (step === "support_blocked") {
    return (
      <FlowPanel heading="We need to help with this account" headingRef={headingRef} captchaRef={setCaptchaElement} withStandaloneCaptcha>
        <p className="influence-copy text-sm">
          We could not safely complete this sign-in or link automatically. No
          account was changed.
        </p>
        <p className="influence-copy-muted text-xs">
          Reference: <span className="font-mono">{supportId}</span>
        </p>
        <div className="flex flex-wrap gap-3">
          <Link href="/privacy#contact" className="influence-button-primary rounded-lg px-4 py-2 text-sm">
            Contact support
          </Link>
          <button type="button" className="influence-button-secondary rounded-lg px-4 py-2 text-sm" onClick={() => onIntentChange("sign_in")}>
            Back to sign in
          </button>
        </div>
      </FlowPanel>
    );
  }

  if (step === "account_creation_offer") {
    return (
      <FlowPanel heading="Create your account" headingRef={headingRef}>
        <p className="influence-copy text-sm">
          We couldn&apos;t find an account for {email.trim()}. Create one with
          these details to continue.
        </p>
        {mode === "full" ? (
          <SignupAvailabilityGate>
            <AccountLegalConsent
              checked={acceptedLegalTerms}
              disabled={busy}
              onChange={setAcceptedLegalTerms}
            />
            <button
              type="button"
              disabled={busy || !acceptedLegalTerms}
              className="influence-button-primary min-h-11 w-full rounded-lg px-4 py-2 text-sm"
              onClick={() => void run(
                beginClerkAccountCreation,
                "Creating your secure sign-in…",
              )}
            >
              {busy ? "Creating account…" : "Create account"}
            </button>
          </SignupAvailabilityGate>
        ) : (
          <p role="alert" className="text-sm text-amber-300">
            New account setup is temporarily unavailable. Existing accounts
            can still sign in.
          </p>
        )}
        <button
          type="button"
          disabled={busy}
          className="influence-link text-sm"
          onClick={() => void returnToDifferentEmail("sign_in")}
        >
          Use a different email
        </button>
        <FlowMessages error={flowError} status={status} busy={activeBusy} creating={isAccountCreationStep} errorRef={errorRef} captchaRef={setCaptchaElement} captchaVisible={captchaVisible} />
      </FlowPanel>
    );
  }

  if (step === "account_exists") {
    return (
      <FlowPanel heading="Account already exists" headingRef={headingRef}>
        <p className="influence-copy text-sm">
          An account already exists for {email.trim()}. Sign in instead.
        </p>
        <button
          type="button"
          disabled={busy}
          className="influence-button-primary min-h-11 w-full rounded-lg px-4 py-2 text-sm"
          onClick={() => onIntentChange("sign_in", email.trim())}
        >
          Go to sign in
        </button>
        <button
          type="button"
          disabled={busy}
          className="influence-link text-sm"
          onClick={() => void returnToDifferentEmail("create_account")}
        >
          Use a different email
        </button>
        <FlowMessages error={flowError} status={status} busy={activeBusy} creating={isAccountCreationStep} errorRef={errorRef} captchaRef={setCaptchaElement} captchaVisible={captchaVisible} />
      </FlowPanel>
    );
  }

  if (step === "protect_check") {
    const protectCheck = signIn.protectCheck;
    if (!protectCheck) {
      return (
        <FlowPanel heading="Security check unavailable" headingRef={headingRef} captchaRef={setCaptchaElement} withStandaloneCaptcha>
          <p role="alert" className="text-sm text-red-300">
            The security check could not be loaded. Return to sign in and try
            again.
          </p>
          <button
            type="button"
            className="influence-button-secondary rounded-lg px-4 py-2 text-sm"
            onClick={() => {
              setStep("credentials");
            }}
          >
            Back to sign in
          </button>
        </FlowPanel>
      );
    }
    return (
      <FlowPanel heading="Security check" headingRef={headingRef}>
        <p className="influence-copy text-sm">
          Complete this check to finish signing in.
        </p>
        <ClerkProtectChallenge
          protectCheck={protectCheck}
          onProof={(proofToken) => void submitProtectProof(proofToken)}
          onError={() => {
            setStep("credentials");
            setError("The security check could not be completed. Try again.");
            setStatus("");
          }}
        />
        <FlowMessages error={flowError} status={status} busy={activeBusy} creating={isAccountCreationStep} errorRef={errorRef} captchaRef={setCaptchaElement} captchaVisible={captchaVisible} />
      </FlowPanel>
    );
  }

  if (step === "link_confirmation") {
    return (
      <FlowPanel heading="Link this sign-in to your account?" headingRef={headingRef}>
        <p className="influence-copy text-sm">
          This verified email/password sign-in is ready to be added to your
          current Influence account; no new account was created.
        </p>
        <div className="flex flex-wrap gap-3">
          <button type="button" disabled={busy} className="influence-button-primary rounded-lg px-4 py-2 text-sm" onClick={() => void confirmLink()}>
            {busy ? "Linking…" : "Link email/password"}
          </button>
          <button type="button" disabled={busy} className="influence-button-secondary rounded-lg px-4 py-2 text-sm" onClick={onCancel}>
            Cancel
          </button>
        </div>
        <FlowMessages error={flowError} status={status} busy={activeBusy} creating={isAccountCreationStep} errorRef={errorRef} captchaRef={setCaptchaElement} captchaVisible={captchaVisible} />
      </FlowPanel>
    );
  }

  if (step === "wallet_reauth") {
    return (
      <FlowPanel heading="Verify your wallet account" headingRef={headingRef}>
        <p className="influence-copy text-sm">
          Your email/password setup is complete. Verify the external wallet
          that owns this Influence account to link it safely.
        </p>
        <button type="button" disabled={busy} className="influence-button-primary rounded-lg px-4 py-2 text-sm" onClick={() => void reauthenticateWallet()}>
          {busy ? "Waiting…" : "Continue with Privy"}
        </button>
        <FlowMessages error={flowError} status={status} busy={activeBusy} creating={isAccountCreationStep} errorRef={errorRef} captchaRef={setCaptchaElement} captchaVisible={captchaVisible} />
      </FlowPanel>
    );
  }

  if (step === "setup_incomplete") {
    return (
      <FlowPanel heading="Create your account" headingRef={headingRef}>
        <p className="influence-copy text-sm">
          Your email is verified but is not connected to a House account yet.
          Create one to continue.
        </p>
        <AccountLegalConsent
          checked={acceptedLegalTerms}
          disabled={busy}
          onChange={setAcceptedLegalTerms}
        />
        {mode === "full" ? (
          <button
            type="button"
            disabled={busy || !managedToken || !acceptedLegalTerms}
            className="influence-button-primary rounded-lg px-4 py-2 text-sm"
            onClick={() => void finishManagedSetup()}
          >
            Create account
          </button>
        ) : (
          <p role="alert" className="text-sm text-amber-300">
            New account setup is temporarily unavailable. Existing
            email/password accounts can still sign in.
          </p>
        )}
        <FlowMessages error={flowError} status={status} busy={activeBusy} creating={isAccountCreationStep} errorRef={errorRef} captchaRef={setCaptchaElement} captchaVisible={captchaVisible} />
      </FlowPanel>
    );
  }

  if (step === "invite_required") {
    return (
      <FlowPanel heading="Invite Code Required" headingRef={headingRef}>
        <p className="influence-copy text-sm">
          Enter an invite code to create your account. Your Terms acceptance
          remains attached to this creation attempt.
        </p>
        <label className="block space-y-2">
          <span className="text-sm font-medium">Invite code</span>
          <input
            type="text"
            value={inviteCode}
            onChange={(event) => setInviteCode(event.target.value.toUpperCase())}
            maxLength={12}
            autoComplete="off"
            className="influence-field w-full rounded-lg px-4 py-3 font-mono tracking-widest"
          />
        </label>
        <button
          type="button"
          disabled={busy || !inviteCode.trim()}
          className="influence-button-primary min-h-11 w-full rounded-lg px-4 py-2 text-sm"
          onClick={() => void submitManagedInvite()}
        >
          {busy ? "Verifying…" : "Submit"}
        </button>
        <FlowMessages error={flowError} status={status} busy={activeBusy} creating={isAccountCreationStep} errorRef={errorRef} captchaRef={setCaptchaElement} captchaVisible={captchaVisible} />
      </FlowPanel>
    );
  }

  if (step === "legal_acceptance_for_link") {
    return (
      <FlowPanel heading="Accept the Terms to continue" headingRef={headingRef}>
        <p className="influence-copy text-sm">
          Your email/password sign-in is verified. Accept the current Terms of
          Use before linking this Privy sign-in.
        </p>
        <AccountLegalConsent
          checked={acceptedLegalTerms}
          disabled={busy}
          onChange={setAcceptedLegalTerms}
        />
        <button
          type="button"
          disabled={busy || !acceptedLegalTerms || !pendingInfluenceSession || !reversePrivyToken}
          className="influence-button-primary min-h-11 w-full rounded-lg px-4 py-2 text-sm"
          onClick={() => void run(async () => {
            if (!pendingInfluenceSession || !reversePrivyToken) return;
            const acceptedSession = await acceptCurrentLegalTermsForSession(
              pendingInfluenceSession.token,
            );
            if (!isAuthenticationAttemptCurrent(attempt)) return;
            await completeInfluenceSession(
              () => linkPrivyAuthentication(
                reversePrivyToken,
                acceptedSession.token,
                correlationId,
              ),
            );
          }, "Recording acceptance…")}
        >
          {busy ? "Recording acceptance…" : "Accept and link Privy"}
        </button>
        <FlowMessages error={flowError} status={status} busy={activeBusy} creating={isAccountCreationStep} errorRef={errorRef} captchaRef={setCaptchaElement} captchaVisible={captchaVisible} />
      </FlowPanel>
    );
  }

  if (step === "success") {
    return (
      <FlowPanel heading="Done" headingRef={headingRef} captchaRef={setCaptchaElement} withStandaloneCaptcha>
        <p role="status" className="influence-copy text-sm">{status}</p>
        <button type="button" className="influence-button-primary rounded-lg px-4 py-2 text-sm" onClick={onComplete}>
          Close
        </button>
      </FlowPanel>
    );
  }

  if (
    step === "verify_email"
    || step === "verify_client_trust"
    || step === "reset_code"
  ) {
    const recipient = email || "your verified email address";
    const verificationByStep = {
      verify_email: {
        heading: "Verify your email",
        description: `Enter the one-time code sent to ${recipient}. Invalid or expired codes do not create or link an Influence account.`,
        verify: verifyEmail,
        resend: resendVerification,
        resetSignInOnExit: false,
      },
      verify_client_trust: {
        heading: "Verify this device",
        description: `Enter the one-time code sent to ${recipient}. This confirms that this browser can sign in to your account.`,
        verify: verifyClientTrust,
        resend: resendClientTrustCode,
        resetSignInOnExit: true,
      },
      reset_code: {
        heading: "Enter your reset code",
        description: `Enter the one-time code sent to ${recipient}. Invalid or expired codes do not create or link an Influence account.`,
        verify: verifyResetCode,
        resend: resendResetCode,
        resetSignInOnExit: false,
      },
    };
    const verification = verificationByStep[step];
    return (
      <FlowPanel
        heading={verification.heading}
        headingRef={headingRef}
      >
        <p className="influence-copy text-sm">
          {verification.description}
        </p>
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            void verification.verify();
          }}
          aria-busy={busy}
        >
          <AuthField
            id="authentication-code"
            label="Verification code"
            autoComplete="one-time-code"
            inputMode="numeric"
            value={code}
            disabled={busy}
            error={codeError}
            onChange={setCode}
          />
          <button type="submit" disabled={busy || !code.trim()} className="influence-button-primary min-h-11 w-full rounded-lg px-4 py-2 text-sm">
            {busy ? "Checking…" : "Verify code"}
          </button>
        </form>
        <div className="flex flex-wrap gap-4">
          <button
            type="button"
            disabled={busy}
            className="influence-link text-sm"
            onClick={() => void verification.resend()}
          >
            Send another code
          </button>
          <button
            type="button"
            disabled={busy}
            className="influence-link text-sm"
            onClick={() => void returnToCredentials(
              verification.resetSignInOnExit,
            )}
          >
            Use a different email
          </button>
        </div>
        <FlowMessages error={flowError} status={status} busy={activeBusy} creating={isAccountCreationStep} errorRef={errorRef} captchaRef={setCaptchaElement} captchaVisible={captchaVisible} />
      </FlowPanel>
    );
  }

  if (step === "new_password") {
    return (
      <FlowPanel heading="Choose a new password" headingRef={headingRef}>
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            void submitNewPassword();
          }}
          aria-busy={busy}
        >
          <AuthField
            id="authentication-new-password"
            type="password"
            label="New password"
            autoComplete="new-password"
            value={newPassword}
            disabled={busy}
            error={passwordError}
            onChange={setNewPassword}
          />
          <button type="submit" disabled={busy || !newPassword} className="influence-button-primary min-h-11 w-full rounded-lg px-4 py-2 text-sm">
            {busy ? "Saving…" : "Reset password"}
          </button>
        </form>
        <FlowMessages error={flowError} status={status} busy={activeBusy} creating={isAccountCreationStep} errorRef={errorRef} captchaRef={setCaptchaElement} captchaVisible={captchaVisible} />
      </FlowPanel>
    );
  }

  const isSignIn = intent === "sign_in";
  const isReset = intent === "reset_password";
  const isCreateAccount = intent === "create_account";
  const title = isSignIn
    ? "Sign in"
    : isReset
      ? "Reset password"
      : intent === "link_password"
        ? "Add email/password"
        : "Create account";

  if (clerkSignOutPending) {
    return (
      <FlowPanel heading="Finishing sign-out…" headingRef={headingRef} captchaRef={setCaptchaElement} withStandaloneCaptcha>
        <p role="status" className="influence-copy text-sm">
          Finishing sign-out of your previous account before opening sign-in.
        </p>
      </FlowPanel>
    );
  }

  if (clerkSignOutTimedOutInFlight) {
    return (
      <FlowPanel heading="Sign-out is taking longer than expected" headingRef={headingRef} captchaRef={setCaptchaElement} withStandaloneCaptcha>
        <p role="status" className="influence-copy text-sm">
          Still waiting for your previous email/password sign-out to finish. Wait
          a moment or reload this page to keep your request and finish signing
          out.
        </p>
        <button
          type="button"
          className="influence-button-primary min-h-11 w-full rounded-lg px-4 py-2 text-sm"
          onClick={() => window.location.reload()}
        >
          Reload page
        </button>
      </FlowPanel>
    );
  }

  if (clerkSignOutIncomplete) {
    const loadFailed =
      clerk.status === "error"
      || (!clerk.loaded && clerkSignOutState.reason === "load_error");
    return (
      <FlowPanel heading="Finish signing out" headingRef={headingRef}>
        <p className="influence-copy text-sm">
          {loadFailed
            ? "Your previous email/password sign-in could not be cleared because the sign-in provider did not load. Reload this page to keep your request and finish signing out."
            : "Your previous email/password sign-in could not be cleared automatically. Finish signing out before switching to another account."}
        </p>
        {!loadFailed && (
          <button
            type="button"
            disabled={busy}
            className="influence-button-primary min-h-11 w-full rounded-lg px-4 py-2 text-sm"
            onClick={() => void finishIncompleteSignOut()}
          >
            {busy ? "Finishing sign-out…" : "Finish signing out"}
          </button>
        )}
        <button
          type="button"
          disabled={busy}
          className={loadFailed
            ? "influence-button-primary min-h-11 w-full rounded-lg px-4 py-2 text-sm"
            : "influence-link text-sm"}
          onClick={() => window.location.reload()}
        >
          Reload page
        </button>
        <FlowMessages error={flowError} status={status} busy={activeBusy} creating={false} errorRef={errorRef} captchaRef={setCaptchaElement} captchaVisible={captchaVisible} />
      </FlowPanel>
    );
  }

  if ((isSignIn || isCreateAccount) && recoveryEmail && !reversePrivyToken && !credentialsStarted) {
    return (
      <FlowPanel heading="Continue to The House" headingRef={headingRef}>
        <button type="button" disabled={busy} className="influence-button-primary min-h-11 w-full break-words rounded-lg px-4 py-2 text-sm" onClick={() => void run(recoverClerkSession, "Signing in…")}>
          Continue as {recoveryEmail}
        </button>
        <button type="button" disabled={busy} className="influence-link text-sm" onClick={() => void switchAccount()}>
          Use another account
        </button>
        <FlowMessages error={flowError} status={status} busy={activeBusy} creating={isAccountCreationStep} errorRef={errorRef} captchaRef={setCaptchaElement} captchaVisible={captchaVisible} />
      </FlowPanel>
    );
  }

  return (
    <FlowPanel
      heading={title}
      hideHeading={hidePrimaryHeading && (isSignIn || isCreateAccount)}
      headingRef={headingRef}
    >
      <form
        className="space-y-1"
        onSubmit={(event) => {
          event.preventDefault();
          void submitCredentials();
        }}
        aria-busy={busy}
      >
        <AuthField
          id="authentication-email"
          type="email"
          label="Email"
          autoComplete="email"
          value={email}
          disabled={busy}
          error={emailError}
          onChange={setEmail}
        />
        {!isReset && (
          <AuthField
            id="authentication-password"
            type="password"
            label="Password"
            autoComplete={isSignIn ? "current-password" : "new-password"}
            value={password}
            disabled={busy}
            error={passwordError}
            onChange={setPassword}
            labelAction={isSignIn && !reversePrivyToken ? (
              <button
                type="button"
                disabled={busy}
                className="influence-link text-xs"
                onClick={() => onIntentChange("reset_password")}
              >
                Forgot password?
              </button>
            ) : undefined}
          />
        )}
        {isCreateAccount && (
          <div className="pb-2 pt-0.5">
            <AccountLegalConsent
              checked={acceptedLegalTerms}
              disabled={busy}
              onChange={setAcceptedLegalTerms}
            />
          </div>
        )}
        <button type="submit" disabled={busy || !email.trim() || (!isReset && !password) || (isCreateAccount && !acceptedLegalTerms)} className="influence-button-primary min-h-11 w-full rounded-lg px-4 py-2 text-sm font-medium">
          {busy
            ? isSignIn
              ? "Signing in…"
              : isReset
                ? "Sending reset code…"
                : intent === "link_password"
                  ? "Continuing…"
                  : "Creating account…"
            : isSignIn
              ? "Sign in with email"
              : isReset
                ? "Send reset code"
                : intent === "link_password"
                  ? "Continue"
                  : "Create account"}
        </button>
      </form>

      {(isSignIn || isCreateAccount) && !reversePrivyToken && (
        <>
          <div className="flex items-center gap-3" aria-hidden="true">
            <span className="h-px flex-1 bg-amber-100/15" />
            <span className="influence-copy-muted text-xs uppercase tracking-[0.14em]">or</span>
            <span className="h-px flex-1 bg-amber-100/15" />
          </div>
          <button
            type="button"
            disabled={busy || (isCreateAccount && !acceptedLegalTerms)}
            className="influence-button-secondary min-h-11 w-full rounded-lg px-4 py-2 text-sm font-medium"
            onClick={() => onContinueWithPrivy(acceptedLegalTerms)}
          >
            Continue with Privy
          </button>
        </>
      )}

      {isReset && (
        <button type="button" disabled={busy} className="influence-link text-sm" onClick={() => onIntentChange("sign_in")}>
          Back to sign in
        </button>
      )}

      <FlowMessages error={flowError} status={status} busy={activeBusy} creating={isAccountCreationStep} errorRef={errorRef} captchaRef={setCaptchaElement} captchaVisible={captchaVisible} />
    </FlowPanel>
  );
}

function hasVisibleClerkCaptcha(element: HTMLElement | null): boolean {
  if (!element || element.childElementCount === 0) return false;
  if (element.getBoundingClientRect().height >= 24) return true;
  const iframe = element.querySelector("iframe");
  if (iframe) {
    if (iframe.getBoundingClientRect().height >= 24) return true;
    const attrHeight = Number(iframe.getAttribute("height") ?? "0");
    if (Number.isFinite(attrHeight) && attrHeight >= 24) return true;
  }
  return Array.from(element.children).some((child) => {
    if (!(child instanceof HTMLElement)) return false;
    return child.getBoundingClientRect().height >= 24 || child.dataset.captchaVisible === "true";
  });
}

function useClerkCaptchaVisible(
  element: HTMLDivElement | null,
): boolean {
  const [state, setState] = useState<{ element: HTMLDivElement | null; visible: boolean }>({
    element,
    visible: false,
  });

  useEffect(() => {
    if (!element) return;
    const update = () => {
      const next = hasVisibleClerkCaptcha(element);
      setState((previous) => (
        previous.element === element && previous.visible === next
          ? previous
          : { element, visible: next }
      ));
    };
    const frame = window.requestAnimationFrame(update);
    const MutationObserverCtor = typeof window !== "undefined" ? window.MutationObserver : undefined;
    const mutationObserver = MutationObserverCtor
      ? new MutationObserverCtor(update)
      : null;
    mutationObserver?.observe(element, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["style", "class", "height", "hidden", "data-captcha-visible"],
    });
    const ResizeObserverCtor = typeof window !== "undefined" ? window.ResizeObserver : undefined;
    const resizeObserver = ResizeObserverCtor
      ? new ResizeObserverCtor(update)
      : null;
    resizeObserver?.observe(element);
    return () => {
      window.cancelAnimationFrame(frame);
      mutationObserver?.disconnect();
      resizeObserver?.disconnect();
    };
  }, [element]);

  return state.element === element ? state.visible : false;
}

function FlowPanel({
  heading,
  hideHeading = false,
  headingRef,
  captchaRef,
  withStandaloneCaptcha = false,
  children,
}: {
  heading: string;
  hideHeading?: boolean;
  headingRef: React.RefObject<HTMLHeadingElement | null>;
  captchaRef?: React.Ref<HTMLDivElement>;
  withStandaloneCaptcha?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className="space-y-3">
      <h2
        ref={headingRef}
        tabIndex={-1}
        className={hideHeading
          ? "sr-only"
          : "influence-section-title text-lg font-semibold tracking-tight text-amber-50 outline-none"}
      >
        {heading}
      </h2>
      {children}
      {withStandaloneCaptcha && <div id="clerk-captcha" ref={captchaRef} />}
    </div>
  );
}

function FlowMessages({
  error,
  status,
  busy = false,
  creating = false,
  errorRef,
  captchaRef,
  captchaVisible = false,
}: {
  error: string | null;
  status: string;
  busy?: boolean;
  creating?: boolean;
  errorRef: React.RefObject<HTMLDivElement | null>;
  captchaRef: React.Ref<HTMLDivElement>;
  captchaVisible?: boolean;
}) {
  const steps: readonly [string, string, string] = creating
    ? ["Verifying credentials", "Waking The House", "Creating account"]
    : ["Verifying credentials", "Waking The House", "Opening account"];
  const showActivity = busy && !captchaVisible;
  const showIdleErrorAlongsideCaptcha = Boolean(error) && !busy && captchaVisible;
  const hideStatusForCaptcha = captchaVisible && !showIdleErrorAlongsideCaptcha;

  return (
    <div
      data-testid="auth-status-dock"
      data-captcha-visible={captchaVisible ? "true" : "false"}
      className={showIdleErrorAlongsideCaptcha
        ? "flex min-h-[4.25rem] flex-col justify-center gap-2"
        : "grid min-h-[4.25rem] items-center"}
    >
      <div
        id="clerk-captcha"
        ref={captchaRef}
        className={showIdleErrorAlongsideCaptcha
          ? "flex min-w-0 justify-center"
          : `col-start-1 row-start-1 flex min-w-0 justify-center ${captchaVisible ? "z-10" : "pointer-events-none"}`}
      />
      <div
        className={showIdleErrorAlongsideCaptcha
          ? "order-first min-w-0"
          : `col-start-1 row-start-1 min-w-0 ${hideStatusForCaptcha ? "invisible pointer-events-none" : ""}`}
        aria-hidden={hideStatusForCaptcha || undefined}
      >
        <HouseActionWakeStatus
          active={showActivity}
          compact
          reserveSpace
          steps={steps}
          initialTitle={status || (creating ? "Creating your account…" : "Signing in…")}
          initialDetail={creating ? "Opening your seat at The House." : "Preparing your House session."}
          wakingTitle="Waking The House…"
          wakingDetail={
            creating
              ? "Waking the archive to create your account (~15s)."
              : "Waking the archive for your session (~15s)."
          }
          extendedTitle="Almost ready…"
          extendedDetail="Still opening the doors after quiet hours. Finishing automatically."
          idleContent={(
            <div className="space-y-1">
              {error && (
                <div ref={errorRef} tabIndex={-1} role="alert" className="rounded-lg border border-red-400/30 bg-red-950/35 px-3 py-2 text-xs leading-5 text-red-200 outline-none">
                  {error}
                </div>
              )}
              <p aria-live="polite" role="status" className="influence-copy-muted min-h-4 text-xs">
                {status}
              </p>
            </div>
          )}
        />
      </div>
    </div>
  );
}

function AuthField({
  id,
  label,
  error,
  value,
  onChange,
  type = "text",
  autoComplete,
  inputMode,
  disabled,
  labelAction,
}: {
  id: string;
  label: string;
  error?: string | null;
  value: string;
  onChange: (value: string) => void;
  type?: string;
  autoComplete: string;
  inputMode?: React.HTMLAttributes<HTMLInputElement>["inputMode"];
  disabled: boolean;
  labelAction?: React.ReactNode;
}) {
  const errorId = `${id}-error`;
  return (
    <div>
      <div className="mb-1 flex items-center justify-between gap-2">
        <label htmlFor={id} className="influence-copy-strong block text-xs font-medium tracking-wide text-amber-50/85">
          {label}
        </label>
        {labelAction}
      </div>
      <input
        id={id}
        name={id}
        type={type}
        inputMode={inputMode}
        autoComplete={autoComplete}
        value={value}
        disabled={disabled}
        aria-invalid={Boolean(error)}
        aria-describedby={error ? errorId : undefined}
        onChange={(event) => onChange(event.target.value)}
        className="influence-field min-h-11 w-full rounded-lg px-3.5 py-2.5 text-sm"
      />
      <p
        id={errorId}
        aria-live="polite"
        className="mt-1 min-h-4 text-xs text-red-300"
      >
        {error}
      </p>
    </div>
  );
}
