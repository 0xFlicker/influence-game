import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { isSignupCampaignLinkCode, SHARE_CODE_PATTERN, SIGNUP_CAMPAIGN_CODE_PATTERN } from "@influence/engine/house-share-target";
import { schema, type DrizzleDB } from "../db/index.js";
import { readSignupCampaignSharePath } from "./house-share-links.js";
import { refreshPublicProjectionsBestEffort } from "./public-read-projections.js";

type Transaction = Parameters<Parameters<DrizzleDB["transaction"]>[0]>[0];
const DAY = 86_400_000n;
const CAMPAIGN_TTL_SECONDS = 86_400;
export const CAMPAIGN_COOKIE = "house_signup_campaign";
const CODE = SIGNUP_CAMPAIGN_CODE_PATTERN;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

export class SignupAdmissionError extends Error {
  constructor(readonly code: string, message: string, readonly status: 403 | 429 | 503, readonly nextAvailableAt?: string) {
    super(message);
  }
}

type Bucket = { rate: string; balance: string; updated_ms: string; now_ms: string };
type Executor = Pick<DrizzleDB, "execute">;
const clockMs = sql`floor(extract(epoch from clock_timestamp()) * 1000)::bigint`;

async function readBucket(db: Executor, lock: boolean) {
  if (lock) {
    await db.execute(sql`INSERT INTO signup_bucket (rate, balance, updated_ms)
      VALUES (25, 25 * ${DAY.toString()}::bigint, ${clockMs}) ON CONFLICT (id) DO NOTHING`);
  }
  const [stored] = await db.execute<Bucket>(sql`SELECT rate, balance, updated_ms, ${clockMs} AS now_ms
    FROM signup_bucket WHERE id = true ${lock ? sql`FOR UPDATE` : sql``}`);
  if (!stored) return { rate: 25, balance: 25n * DAY, now: 0n };
  // The lock may have had to wait. Sample the refill clock after acquiring it.
  const [elapsed] = lock ? await db.execute<{ now_ms: string }>(sql`SELECT ${clockMs} AS now_ms`) : [stored];
  const observed = BigInt(elapsed!.now_ms);
  const updated = BigInt(stored.updated_ms);
  const now = observed > updated ? observed : updated;
  const filled = BigInt(stored.balance) + (now - BigInt(stored.updated_ms)) * BigInt(stored.rate);
  const capacity = DAY * BigInt(stored.rate);
  return { rate: Number(stored.rate), balance: filled < capacity ? filled : capacity, now };
}

function availability(bucket: Awaited<ReturnType<typeof readBucket>>) {
  const rate = BigInt(bucket.rate);
  const delay = bucket.balance >= DAY ? 0n : (DAY - bucket.balance + rate - 1n) / rate;
  return { available: delay === 0n, nextAvailableAt: delay ? new Date(Number(bucket.now + delay)).toISOString() : null };
}

async function writeBucket(tx: Transaction, rate: number, balance: bigint, now: bigint) {
  await tx.execute(sql`UPDATE signup_bucket SET rate = ${String(rate)}::bigint, balance = ${balance.toString()}::numeric,
    updated_ms = ${now.toString()}::bigint WHERE id = true`);
}

export interface SignupBucketState {
  rate: number;
  balance: string;
  updatedMs: string;
}

export async function readSignupBucketState(db: Executor): Promise<SignupBucketState> {
  const [stored] = await db.execute<Bucket>(sql`SELECT rate, balance, updated_ms, ${clockMs} AS now_ms
    FROM signup_bucket WHERE id = true`);
  if (!stored) {
    return { rate: 25, balance: (25n * DAY).toString(), updatedMs: "0" };
  }
  return {
    rate: Number(stored.rate),
    balance: String(stored.balance),
    updatedMs: String(stored.updated_ms),
  };
}

export function computeSignupAvailabilityFromBucketState(
  state: SignupBucketState,
  nowMs = Date.now(),
): { rate: number; available: boolean; nextAvailableAt: string | null } {
  const observed = BigInt(Math.floor(nowMs));
  const updated = BigInt(state.updatedMs);
  const now = observed > updated ? observed : updated;
  const rateBig = BigInt(state.rate);
  const filled = BigInt(state.balance) + (now - updated) * rateBig;
  const capacity = DAY * rateBig;
  const balance = filled < capacity ? filled : capacity;
  return {
    rate: state.rate,
    ...availability({ rate: state.rate, balance, now }),
  };
}

export async function changeSignupRate(db: DrizzleDB, rate: number) {
  const result = await db.transaction(async tx => {
    const bucket = await readBucket(tx, true);
    const capacity = BigInt(rate) * DAY;
    const balance = bucket.balance < capacity ? bucket.balance : capacity;
    await writeBucket(tx, rate, balance, bucket.now);
    return { rate, ...availability({ ...bucket, rate, balance }) };
  });
  await refreshPublicProjectionsBestEffort(db, { kind: "auth_settings_changed" });
  return result;
}

export async function signupAvailability(db: Executor, campaignToken?: string) {
  const bucket = await readBucket(db, false);
  const [session] = campaignToken && CODE.test(campaignToken)
    ? await db.execute(sql`SELECT 1 FROM signup_campaign_sessions
      WHERE digest = ${digest(campaignToken)} AND expires_at > clock_timestamp()`)
    : [];
  return { rate: bucket.rate, ...(session ? { available: true, nextAvailableAt: null } : availability(bucket)) };
}

export async function admitSignup(tx: Transaction, proofDigest: string, campaignToken?: string) {
  await tx.execute(sql`DELETE FROM signup_human_proofs WHERE expires_at <= clock_timestamp()`);
  const [proof] = await tx.execute(sql`INSERT INTO signup_human_proofs (digest, expires_at)
    VALUES (${proofDigest}, clock_timestamp() + interval '10 minutes') ON CONFLICT DO NOTHING RETURNING digest`);
  if (!proof) throw new SignupAdmissionError("SIGNUP_VERIFICATION_REQUIRED", "Complete a fresh human verification.", 403);
  if (campaignToken && CODE.test(campaignToken)) {
    const [session] = await tx.execute(sql`DELETE FROM signup_campaign_sessions
      WHERE digest = ${digest(campaignToken)} AND expires_at > clock_timestamp() RETURNING digest`);
    if (session) return;
  }
  const bucket = await readBucket(tx, true);
  if (bucket.balance < DAY) {
    throw new SignupAdmissionError("SIGNUP_LIMIT_REACHED", "Signups are full.", 429, availability(bucket).nextAvailableAt!);
  }
  await writeBucket(tx, bucket.rate, bucket.balance - DAY, bucket.now);
}

export async function createSignupCampaign(db: DrizzleDB, label: string, startsAt: Date, endsAt: Date) {
  const code = randomBytes(32).toString("base64url");
  const [campaign] = await db.execute<{ id: string }>(sql`INSERT INTO signup_campaigns (label, link_digest, starts_at, ends_at)
    VALUES (${label}, ${digest(code)}, ${startsAt.toISOString()}, ${endsAt.toISOString()}) RETURNING id`);
  return { id: campaign!.id, code };
}

export async function issueCampaignSession(db: DrizzleDB, code: unknown, existingToken?: string) {
  if (!isSignupCampaignLinkCode(code)) return null;
  return db.transaction(async tx => {
    let match = sql`link_digest = ${digest(code)}`;
    if (SHARE_CODE_PATTERN.test(code)) {
      const [link] = await tx.select({ path: schema.houseShareLinks.path }).from(schema.houseShareLinks)
        .where(eq(schema.houseShareLinks.code, code));
      const target = link && readSignupCampaignSharePath(link.path);
      if (!target) return null;
      match = sql`id = ${target.campaignId}`;
    }
    await tx.execute(sql`DELETE FROM signup_campaign_sessions WHERE expires_at <= clock_timestamp()`);
    const [campaign] = await tx.execute<{ id: string }>(sql`SELECT id FROM signup_campaigns
      WHERE ${match} AND closed_at IS NULL
      AND starts_at <= clock_timestamp() AND ends_at > clock_timestamp() FOR SHARE`);
    if (!campaign) return null;
    if (existingToken && CODE.test(existingToken)) {
      const [existing] = await tx.execute(sql`SELECT 1 FROM signup_campaign_sessions
        WHERE digest = ${digest(existingToken)} AND expires_at > clock_timestamp()`);
      if (existing) return { existing: true } as const;
    }
    const token = randomBytes(32).toString("base64url");
    await tx.execute(sql`INSERT INTO signup_campaign_sessions (digest, campaign_id, expires_at)
      VALUES (${digest(token)}, ${campaign.id}, clock_timestamp() + ${CAMPAIGN_TTL_SECONDS} * interval '1 second')`);
    return { existing: false, token, maxAge: CAMPAIGN_TTL_SECONDS } as const;
  });
}

export async function pruneSignupCredentials(db: Executor) {
  await Promise.all([
    db.execute(sql`DELETE FROM signup_campaign_sessions WHERE expires_at <= clock_timestamp()`),
    db.execute(sql`DELETE FROM signup_human_proofs WHERE expires_at <= clock_timestamp()`),
  ]);
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function urlHasLoopbackHost(raw: string | undefined): boolean {
  if (!raw?.trim()) return true;
  const parsed = URL.parse(raw.trim());
  if (!parsed) return false;
  return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
}

export function isLocalDevTurnstileDisabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (env.INFLUENCE_LOCAL_DEV_DISABLE_TURNSTILE === "false") return false;
  if (env.NODE_ENV === "production" || env.NODE_ENV === "staging") return false;
  if (
    env.INFLUENCE_DEPLOYMENT_ENVIRONMENT
    && env.INFLUENCE_DEPLOYMENT_ENVIRONMENT !== "local"
    && env.INFLUENCE_DEPLOYMENT_ENVIRONMENT !== "development"
  ) {
    return false;
  }
  if (!urlHasLoopbackHost(env.WEB_BASE_URL) || !urlHasLoopbackHost(env.DATABASE_URL)) {
    return false;
  }
  if (env.INFLUENCE_LOCAL_DEV_DISABLE_TURNSTILE === "true") return true;
  return env.DOPPLER_CONFIG === "dev" && !env.TURNSTILE_SECRET_KEY?.trim();
}

export function createLocalDevSignupProofDigest(): string {
  return digest(`local-dev-signup:${randomBytes(32).toString("hex")}`);
}

export function createLocalDevAnonymousProofDigest(): string {
  return digest(`local-dev-anonymous:${randomBytes(32).toString("hex")}`);
}

export const SIGNUP_TURNSTILE_ACTION = "house_signup";
export const ANONYMOUS_CREATION_TURNSTILE_ACTION = "house_anonymous_create";

const SIGNED_SIGNUP_PROOF_PREFIX = "hsp1.";
const SIGNED_ANONYMOUS_PROOF_PREFIX = "hap1.";
const SIGNED_SIGNUP_PROOF_TTL_MS = 5 * 60 * 1_000;
const HEX_64 = /^[0-9a-f]{64}$/;

function signupProofSigningSecret(): string {
  const secret = process.env.JWT_SECRET?.trim();
  if (!secret) throw unavailable();
  return secret;
}

function signHumanProofPayload(
  domain: string,
  proofDigest: string,
  expiresAtMs: number,
  secret: string,
): string {
  return createHmac("sha256", secret)
    .update(`${domain}:${proofDigest}:${expiresAtMs}`)
    .digest("hex");
}

function mintSignedHumanProof(
  prefix: string,
  domain: string,
  proofDigest: string,
  nowMs = Date.now(),
): string {
  if (!HEX_64.test(proofDigest)) {
    throw new SignupAdmissionError("SIGNUP_VERIFICATION_REQUIRED", "Complete a fresh human verification.", 403);
  }
  const expiresAtMs = Math.floor(nowMs) + SIGNED_SIGNUP_PROOF_TTL_MS;
  const sig = signHumanProofPayload(domain, proofDigest, expiresAtMs, signupProofSigningSecret());
  return `${prefix}${proofDigest}.${expiresAtMs}.${sig}`;
}

function verifySignedHumanProof(
  prefix: string,
  domain: string,
  token: string,
  nowMs = Date.now(),
): string | null {
  if (!token.startsWith(prefix)) return null;
  const parts = token.slice(prefix.length).split(".");
  if (parts.length !== 3) {
    throw new SignupAdmissionError("SIGNUP_VERIFICATION_REQUIRED", "Complete a fresh human verification.", 403);
  }
  const [proofDigest, rawExp, rawSig] = parts as [string, string, string];
  if (!HEX_64.test(proofDigest) || !HEX_64.test(rawSig) || !/^\d+$/.test(rawExp)) {
    throw new SignupAdmissionError("SIGNUP_VERIFICATION_REQUIRED", "Complete a fresh human verification.", 403);
  }
  const expiresAtMs = Number(rawExp);
  if (!Number.isSafeInteger(expiresAtMs) || expiresAtMs <= nowMs) {
    throw new SignupAdmissionError("SIGNUP_VERIFICATION_REQUIRED", "Complete a fresh human verification.", 403);
  }
  const expectedSig = signHumanProofPayload(domain, proofDigest, expiresAtMs, signupProofSigningSecret());
  const providedBuf = Buffer.from(rawSig, "hex");
  const expectedBuf = Buffer.from(expectedSig, "hex");
  if (providedBuf.length !== expectedBuf.length || !timingSafeEqual(providedBuf, expectedBuf)) {
    throw new SignupAdmissionError("SIGNUP_VERIFICATION_REQUIRED", "Complete a fresh human verification.", 403);
  }
  return proofDigest;
}

/**
 * Mints a short-lived HMAC-signed wrapper around a Cloudflare-verified Turnstile
 * proof digest so `/api/auth/signup-warm` can verify once and start warming the
 * database immediately while account creation still enforces single-use replay
 * protection via `signup_human_proofs(digest)`.
 */
export function mintSignedSignupProof(proofDigest: string, nowMs = Date.now()): string {
  return mintSignedHumanProof(SIGNED_SIGNUP_PROOF_PREFIX, "house:signup-human-proof:v1", proofDigest, nowMs);
}

/**
 * Verifies a signed signup proof minted by `/api/auth/signup-warm`. Returns
 * `null` when `token` is not a signed proof (so callers fall through to live
 * Turnstile verification), and throws `SIGNUP_VERIFICATION_REQUIRED` when a
 * `hsp1.` token is malformed, forged, or expired.
 */
export function verifySignedSignupProof(token: string, nowMs = Date.now()): string | null {
  return verifySignedHumanProof(SIGNED_SIGNUP_PROOF_PREFIX, "house:signup-human-proof:v1", token, nowMs);
}

/**
 * Mints a short-lived HMAC-signed wrapper around a Cloudflare-verified Turnstile
 * proof digest for anonymous character creation (`/api/agent-profiles/anonymous/warm`).
 * Uses a distinct prefix (`hap1.`) and domain separator so signup and preview proofs
 * can never be substituted for one another.
 */
export function mintSignedAnonymousProof(proofDigest: string, nowMs = Date.now()): string {
  return mintSignedHumanProof(SIGNED_ANONYMOUS_PROOF_PREFIX, "house:anonymous-creation-proof:v1", proofDigest, nowMs);
}

export function verifySignedAnonymousProof(token: string, nowMs = Date.now()): string | null {
  return verifySignedHumanProof(SIGNED_ANONYMOUS_PROOF_PREFIX, "house:anonymous-creation-proof:v1", token, nowMs);
}

export async function verifyTurnstileHuman(token: string, expectedAction: string): Promise<string> {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  const webUrl = URL.parse(process.env.WEB_BASE_URL ?? "");
  if (!secret || !webUrl?.hostname || (webUrl.protocol !== "https:" && webUrl.protocol !== "http:")) throw unavailable();
  const body = new URLSearchParams({ secret, response: token });
  let result: { success?: boolean; hostname?: string; action?: string; "error-codes"?: string[] };
  try {
    const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST", body, signal: AbortSignal.timeout(5_000), redirect: "error",
    });
    if (!response.ok) throw unavailable();
    const payload: unknown = await response.json();
    if (!payload || typeof payload !== "object") throw unavailable();
    result = payload;
  } catch {
    throw unavailable();
  }
  if (Array.isArray(result["error-codes"]) && result["error-codes"].includes("internal-error")) throw unavailable();
  if (result.success !== true || result.hostname !== webUrl.hostname || result.action !== expectedAction) {
    throw new SignupAdmissionError("SIGNUP_VERIFICATION_REQUIRED", "Complete a fresh human verification.", 403);
  }
  return digest(token);
}

export async function verifySignupHuman(token: string): Promise<string> {
  return verifyTurnstileHuman(token, SIGNUP_TURNSTILE_ACTION);
}

export async function verifyAnonymousCreationHuman(token: string): Promise<string> {
  return verifyTurnstileHuman(token, ANONYMOUS_CREATION_TURNSTILE_ACTION);
}

function unavailable() {
  return new SignupAdmissionError("SIGNUP_VERIFICATION_UNAVAILABLE", "Human verification is temporarily unavailable. Try again.", 503);
}
