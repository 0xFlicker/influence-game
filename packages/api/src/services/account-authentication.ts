import { hashAccountEmail } from "../lib/verified-email.js";
import { isIdentityBanned, lockAuthenticationIdentity } from "./account-bans.js";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { DrizzleDB } from "../db/index.js";
import { schema } from "../db/index.js";
import { getPostgresConstraintName } from "../lib/postgres-errors.js";
import {
  DEFAULT_GUEST_DISPLAY_NAME,
  defaultGuestHandleForPublicId,
} from "../lib/public-player-identity.js";
import type {
  AuthenticationProviderName,
  VerifiedProviderEvidence,
} from "./authentication-providers.js";
import { verifiedWalletAddresses } from "./authentication-providers.js";
import {
  generateUserProviderSafetyId,
  isValidUserProviderSafetyId,
} from "./provider-safety-id.js";

type AuthenticationTransaction =
  Parameters<Parameters<DrizzleDB["transaction"]>[0]>[0];

export interface AuthenticatedAccount {
  id: string;
  walletAddress: string | null;
  displayName: string | null;
  publicId: string;
  handle: string | null;
  createdAt: string;
}

export type AccountAuthenticationOutcome =
  | { status: "authenticated"; user: AuthenticatedAccount; created: boolean }
  | { status: "profile_unavailable" }
  | { status: "setup_incomplete" }
  | { status: "reauth_required" }
  | { status: "support_blocked" }
  | { status: "link_required" }
  | { status: "invite_required" }
  | { status: "invalid_invite" };

export interface ResolveAccountAuthenticationInput {
  provider: AuthenticationProviderName;
  subject: string;
  /** Null only when token verification passed but the provider profile was unavailable. */
  evidence: VerifiedProviderEvidence | null;
  compatibilityBridgeEnabled?: boolean;
  allowAccountCreation?: boolean;
  checkInviteRequired?: (
    tx: AuthenticationTransaction,
  ) => Promise<boolean>;
  redeemInvite?: (
    tx: AuthenticationTransaction,
    userId: string,
  ) => Promise<boolean>;
  beforeCommit?: (
    tx: AuthenticationTransaction,
    userId: string,
  ) => Promise<void>;
  /** Optional pre-signup safety ID carried from the signed anonymous preview cookie. */
  preferredProviderSafetyId?: string;
}

const RETRYABLE_AUTH_CONSTRAINTS = new Set([
  "authentication_credentials_provider_subject_unique",
  "verified_email_claims_pkey",
  "verified_email_claims_active_user_id_unique",
  "users_pkey",
  "users_public_id_unique",
  "users_handle_lower_unique",
  "users_wallet_address_unique",
  "users_provider_safety_id_unique",
]);

class InvalidInviteError extends Error {}

export interface ManagedAccountLinkInput {
  userId?: string;
  evidence: VerifiedProviderEvidence;
  /** Current Privy owner proof, required when adding Clerk to a wallet owner. */
  privyOwnerEvidence?: VerifiedProviderEvidence;
}

export interface PrivyAccountLinkInput {
  userId: string;
  evidence: VerifiedProviderEvidence;
}

/**
 * Resolve verified provider evidence to one durable Influence account.
 *
 * Every identity write happens in one transaction. A named unique constraint
 * race gets one fresh transaction retry, which converges on the winner.
 */
export async function resolveAccountAuthentication(
  db: DrizzleDB,
  input: ResolveAccountAuthenticationInput,
): Promise<AccountAuthenticationOutcome> {
  try {
    return await runAuthenticationTransaction(
      db,
      (tx) => resolveInTransaction(tx, input),
    );
  } catch (error) {
    if (error instanceof InvalidInviteError) {
      return { status: "invalid_invite" };
    }
    throw error;
  }
}

/**
 * Exchange an already-linked credential. Unlike the direct Privy resolver,
 * this never creates or links an account from new managed-provider evidence.
 */
export async function exchangeExistingAccountAuthentication(
  db: DrizzleDB,
  evidence: VerifiedProviderEvidence,
): Promise<AccountAuthenticationOutcome> {
  return runAuthenticationTransaction(db, async (tx) => {
    const emailHash = evidence.owner.kind === "email" ? hashAccountEmail(evidence.owner.normalizedEmail) : null;
    await lockAuthenticationIdentity(tx, { provider: evidence.provider, subject: evidence.subject, emailHash });
    if (await isIdentityBanned(tx, {
      provider: evidence.provider,
      subject: evidence.subject,
      emailHash,
    })) {
      return { status: "support_blocked" };
    }
    const credential = await findCredential(tx, evidence.provider, evidence.subject);
    if (credential) {
      return authenticateKnownCredential(tx, credential, evidence);
    }
    if (evidence.owner.kind !== "email") return { status: "support_blocked" };
    const claim = await findEmailClaim(tx, evidence.owner.normalizedEmail);
    if (!claim) return { status: "setup_incomplete" };
    return claim.state === "active"
      ? { status: "link_required" }
      : { status: "support_blocked" };
  });
}

/**
 * Explicitly complete creation after provider signup. A claimed email still
 * returns link_required; creation is never an implicit merge operation.
 */
export async function createManagedAccountAuthentication(
  db: DrizzleDB,
  evidence: VerifiedProviderEvidence,
  creation: Pick<
    ResolveAccountAuthenticationInput,
    "checkInviteRequired" | "redeemInvite" | "beforeCommit" | "preferredProviderSafetyId"
  > = {},
): Promise<AccountAuthenticationOutcome> {
  if (evidence.provider !== "clerk" || evidence.owner.kind !== "email") {
    return { status: "support_blocked" };
  }
  return resolveAccountAuthentication(db, {
    provider: evidence.provider,
    subject: evidence.subject,
    evidence,
    compatibilityBridgeEnabled: false,
    ...creation,
  });
}

/**
 * Attach a verified provider credential to the authenticated Influence account.
 * Email-owned Privy accounts are authorized by the agreeing active email claim.
 * Wallet-owned accounts additionally need a current, matching external-wallet
 * Privy proof. Embedded Privy product wallets are never ownership proof.
 */
export async function linkManagedAuthenticationCredential(
  db: DrizzleDB,
  input: ManagedAccountLinkInput,
): Promise<AccountAuthenticationOutcome> {
  if (input.evidence.provider !== "clerk" || input.evidence.owner.kind !== "email") {
    return { status: "support_blocked" };
  }
  const normalizedEmail = input.evidence.owner.normalizedEmail;
  return runAuthenticationTransaction(db, async (tx) => {
    const emailHash = hashAccountEmail(normalizedEmail);
    await lockAuthenticationIdentity(tx, { provider: input.evidence.provider, subject: input.evidence.subject, emailHash });
    if (await isIdentityBanned(tx, {
      provider: input.evidence.provider,
      subject: input.evidence.subject,
      emailHash,
    })) {
      return { status: "support_blocked" };
    }
    const credential = await findCredential(
      tx,
      input.evidence.provider,
      input.evidence.subject,
    );
    if (credential) {
      if (input.userId && credential.userId !== input.userId) {
        return { status: "support_blocked" };
      }
      return authenticateKnownCredential(tx, credential, input.evidence);
    }

    const claim = await findEmailClaim(
      tx,
      normalizedEmail,
    );
    if (claim?.state === "conflict") return { status: "support_blocked" };
    if (
      claim?.state === "active"
      && input.userId
      && claim.userId !== input.userId
    ) {
      return { status: "support_blocked" };
    }
    const targetUserId = input.userId
      ?? (claim?.state === "active" ? claim.userId : null);
    if (!targetUserId) return { status: "reauth_required" };
    const user = await loadUser(tx, targetUserId);
    if (!user) return { status: "support_blocked" };

    const claimAttachment = await validateClaimAttachment(
      tx,
      user.id,
      input.evidence,
    );
    if (claimAttachment !== "ok") return { status: claimAttachment };

    if (!claim) {
      const ownerProof = input.privyOwnerEvidence;
      if (!ownerProof) return { status: "reauth_required" };
      if (
        ownerProof.provider !== "privy"
        || ownerProof.owner.kind !== "external_wallet"
      ) {
        return { status: "support_blocked" };
      }
      if (!user.walletAddress) return { status: "support_blocked" };
      const privyCredential = await findCredential(
        tx,
        "privy",
        ownerProof.subject,
      );
      if (
        !privyCredential
        || privyCredential.retiredAt
        || privyCredential.userId !== user.id
        || !await knownEvidenceIsConsistent(tx, user, ownerProof)
      ) {
        return { status: "support_blocked" };
      }
    }

    await insertCredentialAndClaim(tx, user.id, input.evidence);
    return { status: "authenticated", user, created: false };
  });
}

/**
 * Explicit reverse-link after direct Privy login encounters a password-owned
 * email claim. The current Influence session names the target account.
 */
export async function linkPrivyAuthenticationCredential(
  db: DrizzleDB,
  input: PrivyAccountLinkInput,
): Promise<AccountAuthenticationOutcome> {
  if (
    input.evidence.provider !== "privy"
    || input.evidence.owner.kind !== "email"
  ) {
    return { status: "support_blocked" };
  }
  return runAuthenticationTransaction(db, async (tx) => {
    const emailHash = input.evidence.owner.kind === "email" ? hashAccountEmail(input.evidence.owner.normalizedEmail) : null;
    await lockAuthenticationIdentity(tx, { provider: "privy", subject: input.evidence.subject, emailHash });
    if (
      emailHash
      && await isIdentityBanned(tx, {
        provider: "privy",
        subject: input.evidence.subject,
        emailHash,
      })
    ) {
      return { status: "support_blocked" };
    }
    const credential = await findCredential(tx, "privy", input.evidence.subject);
    if (credential) {
      if (credential.userId !== input.userId) return { status: "support_blocked" };
      return authenticateKnownCredential(tx, credential, input.evidence);
    }

    const user = await loadUser(tx, input.userId);
    if (!user) return { status: "support_blocked" };

    const activeClerkCredential = (await tx
      .select({ id: schema.authenticationCredentials.id })
      .from(schema.authenticationCredentials)
      .where(and(
        eq(schema.authenticationCredentials.userId, user.id),
        eq(schema.authenticationCredentials.provider, "clerk"),
        isNull(schema.authenticationCredentials.retiredAt),
      ))
      .limit(1))[0];
    if (!activeClerkCredential) return { status: "support_blocked" };

    if (!await knownEvidenceIsConsistent(tx, user, input.evidence)) {
      return { status: "support_blocked" };
    }

    const projectedWallet = getProjectedWalletAddress(input.evidence);
    let linkedUser = user;

    await insertCredentialAndClaim(tx, user.id, input.evidence);
    if (!user.walletAddress && projectedWallet) {
      const [updated] = await tx
        .update(schema.users)
        .set({ walletAddress: projectedWallet })
        .where(eq(schema.users.id, user.id))
        .returning();
      if (!updated) return { status: "support_blocked" };
      linkedUser = updated;
    }
    return { status: "authenticated", user: linkedUser, created: false };
  });
}

async function runAuthenticationTransaction(
  db: DrizzleDB,
  operation: (
    tx: AuthenticationTransaction,
  ) => Promise<AccountAuthenticationOutcome>,
): Promise<AccountAuthenticationOutcome> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await db.transaction(operation);
    } catch (error) {
      const constraint = getPostgresConstraintName(error);
      if (attempt === 0 && constraint && RETRYABLE_AUTH_CONSTRAINTS.has(constraint)) {
        continue;
      }
      throw error;
    }
  }
  return { status: "support_blocked" };
}

async function resolveInTransaction(
  tx: AuthenticationTransaction,
  input: ResolveAccountAuthenticationInput,
): Promise<AccountAuthenticationOutcome> {
  const emailHash = input.evidence?.owner.kind === "email"
    ? hashAccountEmail(input.evidence.owner.normalizedEmail)
    : null;
  await lockAuthenticationIdentity(tx, { provider: input.provider, subject: input.subject, emailHash });
  if (await isIdentityBanned(tx, {
    provider: input.provider,
    subject: input.subject,
    emailHash,
  })) {
    return { status: "support_blocked" };
  }
  const [deletion] = input.provider === "farcaster" ? [] : await tx.select({ id: schema.accountDeletionTasks.id }).from(schema.accountDeletionTasks)
    .where(and(eq(schema.accountDeletionTasks.provider, input.provider),
      eq(schema.accountDeletionTasks.target, input.subject), isNull(schema.accountDeletionTasks.completedAt)));
  if (deletion) return { status: "support_blocked" };
  const credential = await findCredential(tx, input.provider, input.subject);

  if (credential) {
    if (credential.retiredAt) return { status: "support_blocked" };
    const user = await loadUser(tx, credential.userId);
    if (!user) return { status: "support_blocked" };
    if (!input.evidence) {
      return { status: "authenticated", user, created: false };
    }
    if (!evidenceMatchesBinding(input.evidence, input.provider, input.subject)) {
      return { status: "support_blocked" };
    }
    if (!await knownEvidenceIsConsistent(tx, user, input.evidence)) {
      return { status: "support_blocked" };
    }
    if (input.allowAccountCreation !== true) {
      await syncCredentialLoginWallet(tx, credential, input.evidence);
    }
    return { status: "authenticated", user, created: false };
  }

  if (!input.evidence) return { status: "profile_unavailable" };
  if (!evidenceMatchesBinding(input.evidence, input.provider, input.subject)) {
    return { status: "support_blocked" };
  }
  if (input.evidence.owner.kind === "unclassified") {
    return { status: "support_blocked" };
  }

  // Even after adoption is disabled, inspect exact legacy subject/wallet facts
  // so an unbound legacy row cannot be mistaken for a brand-new account.
  // Farcaster always allows wallet-based attach so a shared EOA with a Privy
  // career resolves to one Influence account (no separate merge product).
  const legacyUser = await resolveLegacyUser(tx, input.evidence);

  if (legacyUser.status === "conflict") return { status: "support_blocked" };
  if (legacyUser.status === "found") {
    if (input.allowAccountCreation === true) {
      return { status: "authenticated", user: legacyUser.user, created: false };
    }
    const allowWalletAttach = input.provider === "farcaster"
      || input.compatibilityBridgeEnabled !== false;
    if (!allowWalletAttach) {
      return { status: "support_blocked" };
    }
    const claimOutcome = await validateClaimAttachment(tx, legacyUser.user.id, input.evidence);
    if (claimOutcome !== "ok") return { status: claimOutcome };

    await insertCredentialAndClaim(tx, legacyUser.user.id, input.evidence);
    return { status: "authenticated", user: legacyUser.user, created: false };
  }

  const preflight = await validateNewAccount(tx, input.evidence);
  if (preflight !== "ok") {
    // Under READ COMMITTED, a same-subject transaction can commit between our
    // initial credential lookup and email-claim preflight. Re-read the
    // credential after seeing that claim so both completions converge.
    if (preflight === "link_required") {
      const concurrentCredential = await findCredential(
        tx,
        input.provider,
        input.subject,
      );
      if (concurrentCredential && !concurrentCredential.retiredAt) {
        const concurrentUser = await loadUser(tx, concurrentCredential.userId);
        if (
          concurrentUser
          && await knownEvidenceIsConsistent(tx, concurrentUser, input.evidence)
        ) {
          return {
            status: "authenticated",
            user: concurrentUser,
            created: false,
          };
        }
      }
    }
    return { status: preflight };
  }
  if (input.allowAccountCreation === false) {
    return { status: "setup_incomplete" };
  }
  const inviteRequired = await input.checkInviteRequired?.(tx) ?? false;
  if (inviteRequired && !input.redeemInvite) {
    return { status: "invite_required" };
  }

  const userId = randomUUID();
  const projectedWalletAddress = getProjectedWalletAddress(input.evidence);
  // Concurrent create can commit a wallet owner between legacy lookup and insert.
  // Attach to that row instead of inventing a second career or fail-closing.
  if (projectedWalletAddress) {
    const walletOwner = (await tx
      .select()
      .from(schema.users)
      .where(eq(schema.users.walletAddress, projectedWalletAddress)))[0];
    if (walletOwner) {
      const claimOutcome = await validateClaimAttachment(
        tx,
        walletOwner.id,
        input.evidence,
      );
      if (claimOutcome !== "ok") return { status: claimOutcome };
      await insertCredentialAndClaim(tx, walletOwner.id, input.evidence);
      return { status: "authenticated", user: walletOwner, created: false };
    }
  }
  let providerSafetyId = generateUserProviderSafetyId();
  if (isValidUserProviderSafetyId(input.preferredProviderSafetyId)) {
    const existingHolder = (await tx
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.providerSafetyId, input.preferredProviderSafetyId))
      .limit(1))[0];
    if (!existingHolder) {
      providerSafetyId = input.preferredProviderSafetyId;
    }
  }
  let publicId = randomUUID();
  while (publicId === userId) {
    publicId = randomUUID();
  }
  const defaultHandle = await allocateDefaultGuestHandle(tx, publicId);
  const [createdUser] = await tx.insert(schema.users).values({
    id: userId,
    publicId,
    providerSafetyId,
    walletAddress: projectedWalletAddress,
    displayName: DEFAULT_GUEST_DISPLAY_NAME,
    handle: defaultHandle,
  }).returning();

  if (!createdUser) return { status: "support_blocked" };
  await insertCredentialAndClaim(tx, userId, input.evidence);

  if (inviteRequired && input.redeemInvite && !await input.redeemInvite(tx, userId)) {
    throw new InvalidInviteError();
  }
  await input.beforeCommit?.(tx, userId);

  return { status: "authenticated", user: createdUser, created: true };
}

function evidenceMatchesBinding(
  evidence: VerifiedProviderEvidence,
  provider: AuthenticationProviderName,
  subject: string,
): boolean {
  return evidence.provider === provider && evidence.subject === subject;
}

async function allocateDefaultGuestHandle(
  tx: AuthenticationTransaction,
  publicId: string,
): Promise<string> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const candidate = defaultGuestHandleForPublicId(publicId, attempt);
    const existing = (await tx
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(sql`lower(${schema.users.handle}) = ${candidate}`)
      .limit(1))[0];
    if (!existing) return candidate;
  }
  throw new Error("Could not allocate default guest handle");
}

async function findCredential(
  tx: AuthenticationTransaction,
  provider: AuthenticationProviderName,
  subject: string,
) {
  return (await tx
    .select()
    .from(schema.authenticationCredentials)
    .where(and(
      eq(schema.authenticationCredentials.provider, provider),
      eq(schema.authenticationCredentials.providerSubject, subject),
    )))[0];
}

async function findEmailClaim(
  tx: AuthenticationTransaction,
  normalizedEmail: string,
) {
  return (await tx
    .select()
    .from(schema.verifiedEmailClaims)
    .where(eq(schema.verifiedEmailClaims.emailHash, hashAccountEmail(normalizedEmail))))[0];
}

async function authenticateKnownCredential(
  tx: AuthenticationTransaction,
  credential: typeof schema.authenticationCredentials.$inferSelect,
  evidence: VerifiedProviderEvidence,
): Promise<AccountAuthenticationOutcome> {
  if (credential.retiredAt) return { status: "support_blocked" };
  const user = await loadUser(tx, credential.userId);
  if (
    !user
    || !evidenceMatchesBinding(evidence, credential.provider, credential.providerSubject)
    || !await knownEvidenceIsConsistent(tx, user, evidence)
  ) {
    return { status: "support_blocked" };
  }
  await syncCredentialLoginWallet(tx, credential, evidence);
  return { status: "authenticated", user, created: false };
}

async function loadUser(
  tx: AuthenticationTransaction,
  userId: string,
): Promise<AuthenticatedAccount | null> {
  return (await tx
    .select()
    .from(schema.users)
    .where(and(
      eq(schema.users.id, userId),
      isNull(schema.users.deletedAt),
      isNull(schema.users.bannedAt),
    )).for("no key update"))[0] ?? null;
}

async function knownEvidenceIsConsistent(
  tx: AuthenticationTransaction,
  user: AuthenticatedAccount,
  evidence: VerifiedProviderEvidence,
): Promise<boolean> {
  if (evidence.owner.kind === "unclassified") return false;

  if (evidence.owner.kind === "farcaster") {
    return evidence.provider === "farcaster"
      && evidence.subject === String(evidence.owner.fid);
  }

  const candidateAddresses = verifiedWalletAddresses(evidence);
  if (candidateAddresses.length > 0) {
    const mappedUsers = await tx
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(inArray(schema.users.walletAddress, candidateAddresses));
    if (mappedUsers.some((candidate) => candidate.id !== user.id)) return false;
  }

  if (
    user.walletAddress
    && candidateAddresses.length > 0
    && !candidateAddresses.includes(user.walletAddress)
  ) {
    return false;
  }

  if (evidence.owner.kind === "email") {
    const claim = (await tx
      .select()
      .from(schema.verifiedEmailClaims)
      .where(eq(
        schema.verifiedEmailClaims.emailHash,
        hashAccountEmail(evidence.owner.normalizedEmail),
      )))[0];
    if (!claim || claim.state !== "active" || claim.userId !== user.id) return false;
  }
  return true;
}

async function resolveLegacyUser(
  tx: AuthenticationTransaction,
  evidence: VerifiedProviderEvidence,
): Promise<
  | { status: "none" }
  | { status: "found"; user: AuthenticatedAccount }
  | { status: "conflict" }
> {
  const candidates = new Map<string, AuthenticatedAccount>();
  const subjectUser = await loadUser(tx, evidence.subject);
  if (subjectUser) candidates.set(subjectUser.id, subjectUser);

  const addresses = verifiedWalletAddresses(evidence);
  if (addresses.length > 0) {
    const walletUsers = await tx
      .select()
      .from(schema.users)
      .where(inArray(schema.users.walletAddress, addresses));
    for (const user of walletUsers) candidates.set(user.id, user);
  }

  if (candidates.size === 0) return { status: "none" };
  if (candidates.size > 1) return { status: "conflict" };
  return { status: "found", user: [...candidates.values()][0]! };
}

async function validateClaimAttachment(
  tx: AuthenticationTransaction,
  userId: string,
  evidence: VerifiedProviderEvidence,
): Promise<"ok" | "support_blocked" | "link_required"> {
  if (evidence.owner.kind !== "email") return "ok";

  const [claim, existingUserClaim] = await Promise.all([
    tx.select()
      .from(schema.verifiedEmailClaims)
      .where(eq(
        schema.verifiedEmailClaims.emailHash,
        hashAccountEmail(evidence.owner.normalizedEmail),
      ))
      .then((rows) => rows[0]),
    tx.select()
      .from(schema.verifiedEmailClaims)
      .where(and(
        eq(schema.verifiedEmailClaims.userId, userId),
        eq(schema.verifiedEmailClaims.state, "active"),
      ))
      .then((rows) => rows[0]),
  ]);

  if (claim && (claim.state !== "active" || claim.userId !== userId)) {
    return "support_blocked";
  }
  if (
    existingUserClaim
    && existingUserClaim.emailHash !== hashAccountEmail(evidence.owner.normalizedEmail)
  ) {
    return "support_blocked";
  }
  return "ok";
}

async function validateNewAccount(
  tx: AuthenticationTransaction,
  evidence: VerifiedProviderEvidence,
): Promise<"ok" | "support_blocked" | "link_required"> {
  if (evidence.owner.kind !== "email") return "ok";
  const claim = (await tx
    .select()
    .from(schema.verifiedEmailClaims)
    .where(eq(
      schema.verifiedEmailClaims.emailHash,
      hashAccountEmail(evidence.owner.normalizedEmail),
    )))[0];
  if (!claim) return "ok";
  return claim.state === "active" ? "link_required" : "support_blocked";
}

async function insertCredentialAndClaim(
  tx: AuthenticationTransaction,
  userId: string,
  evidence: VerifiedProviderEvidence,
): Promise<void> {
  await tx.insert(schema.authenticationCredentials).values({
    userId,
    provider: evidence.provider,
    providerSubject: evidence.subject,
    loginWalletAddress: loginWalletAddressForEvidence(evidence),
  });

  if (evidence.owner.kind === "email") {
    const existingClaim = (await tx
      .select()
      .from(schema.verifiedEmailClaims)
      .where(eq(
        schema.verifiedEmailClaims.emailHash,
        hashAccountEmail(evidence.owner.normalizedEmail),
      )))[0];
    if (
      existingClaim?.state === "active"
      && existingClaim.userId === userId
    ) {
      return;
    }
    await tx.insert(schema.verifiedEmailClaims).values({
      emailHash: hashAccountEmail(evidence.owner.normalizedEmail),
      userId,
      state: "active",
    });
  }
}

function loginWalletAddressForEvidence(evidence: VerifiedProviderEvidence): string | null {
  return evidence.provider === "privy" && evidence.owner.kind === "external_wallet"
    ? evidence.owner.address.toLowerCase()
    : null;
}

async function syncCredentialLoginWallet(
  tx: AuthenticationTransaction,
  credential: typeof schema.authenticationCredentials.$inferSelect,
  evidence: VerifiedProviderEvidence,
): Promise<void> {
  if (credential.provider !== "privy") return;
  const nextLoginWallet = loginWalletAddressForEvidence(evidence);
  if ((credential.loginWalletAddress ?? null) === nextLoginWallet) return;
  await tx
    .update(schema.authenticationCredentials)
    .set({ loginWalletAddress: nextLoginWallet })
    .where(eq(schema.authenticationCredentials.id, credential.id));
}

function getProjectedWalletAddress(evidence: VerifiedProviderEvidence): string | null {
  if (evidence.productWalletAddress) return evidence.productWalletAddress;
  return evidence.owner.kind === "external_wallet"
    ? evidence.owner.address
    : null;
}
