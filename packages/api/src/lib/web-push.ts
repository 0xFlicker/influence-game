import {
  createCipheriv,
  createECDH,
  createHmac,
  createPrivateKey,
  randomBytes,
  sign as cryptoSign,
} from "node:crypto";
import { isIP } from "node:net";

export interface VapidConfig {
  publicKey: string;
  privateKey: string;
  subject: string;
}

export interface WebPushSubscriptionKeys {
  endpoint: string;
  p256dh: string;
  auth: string;
}

export interface WebPushMessageInput {
  subscription: WebPushSubscriptionKeys;
  payload: string | Uint8Array;
  vapid: VapidConfig;
  ttlSeconds?: number;
  urgency?: "very-low" | "low" | "normal" | "high";
  topic?: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

export type WebPushSendResult =
  | { outcome: "delivered"; status: number }
  | { outcome: "gone"; status: number }
  | { outcome: "retry"; status?: number; retryAfterSeconds?: number; error: string }
  | { outcome: "failed"; status: number; error: string };

const MAX_ENDPOINT_LENGTH = 2048;
const MAX_PAYLOAD_BYTES = 3800; // Leave headroom under the 4096-byte RFC 8291 record size
const DEFAULT_TTL_SECONDS = 24 * 60 * 60;
const DEFAULT_TIMEOUT_MS = 10_000;
const VAPID_EXPIRY_SECONDS = 12 * 60 * 60;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const TOPIC_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

export function decodeBase64Url(value: string): Buffer | null {
  if (!value || !BASE64URL_PATTERN.test(value)) return null;
  try {
    return Buffer.from(value, "base64url");
  } catch {
    return null;
  }
}

export function encodeBase64Url(value: Uint8Array | Buffer): string {
  return Buffer.from(value).toString("base64url");
}

export function generateVapidKeyPair(): { publicKey: string; privateKey: string } {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return {
    publicKey: encodeBase64Url(ecdh.getPublicKey(undefined, "uncompressed")),
    privateKey: encodeBase64Url(ecdh.getPrivateKey()),
  };
}

export function readVapidConfig(env: NodeJS.ProcessEnv = process.env): VapidConfig | null {
  const publicKey = (env.WEB_PUSH_VAPID_PUBLIC_KEY ?? env.VAPID_PUBLIC_KEY ?? "").trim();
  const privateKey = (env.WEB_PUSH_VAPID_PRIVATE_KEY ?? env.VAPID_PRIVATE_KEY ?? "").trim();
  const subject = (env.WEB_PUSH_VAPID_SUBJECT ?? env.VAPID_SUBJECT ?? "").trim();
  if (!publicKey || !privateKey || !subject) return null;
  if (!validateVapidKeyPair(publicKey, privateKey)) return null;
  if (!subject.startsWith("mailto:") && !subject.startsWith("https://")) return null;
  return { publicKey, privateKey, subject };
}

export function validateVapidKeyPair(publicKey: string, privateKey: string): boolean {
  const pub = decodeBase64Url(publicKey);
  const priv = decodeBase64Url(privateKey);
  if (!pub || !priv) return false;
  if (pub.length !== 65 || pub[0] !== 0x04) return false;
  if (priv.length !== 32) return false;
  try {
    const ecdh = createECDH("prime256v1");
    ecdh.setPrivateKey(priv);
    return Buffer.compare(ecdh.getPublicKey(undefined, "uncompressed"), pub) === 0;
  } catch {
    return false;
  }
}

function isDisallowedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((part) => Number.parseInt(part, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true; // 0.0.0.0/8, 10/8, 127/8
  if (a === 169 && b === 254) return true; // link-local / AWS IMDS
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16/12
  if (a === 192 && b === 168) return true; // 192.168/16
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale 100.64/10
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function isDisallowedIpv6(ip: string): boolean {
  const normalized = ip.toLowerCase();
  if (normalized === "::" || normalized === "::1") return true;
  if (normalized.startsWith("fc") || normalized.startsWith("fd")) return true; // ULA
  if (normalized.startsWith("fe8") || normalized.startsWith("fe9") || normalized.startsWith("fea") || normalized.startsWith("feb")) {
    return true; // link-local fe80::/10
  }
  if (normalized.startsWith("ff")) return true; // multicast
  const v4Mapped = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (v4Mapped?.[1]) return isDisallowedIpv4(v4Mapped[1]);
  return false;
}

export function validatePushEndpointUrl(endpoint: string): { ok: true; url: URL } | { ok: false; error: string } {
  if (typeof endpoint !== "string" || endpoint.length === 0 || endpoint.length > MAX_ENDPOINT_LENGTH) {
    return { ok: false, error: "Push endpoint URL is invalid." };
  }
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    return { ok: false, error: "Push endpoint must be a valid HTTPS URL." };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, error: "Push endpoint must use HTTPS." };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "Push endpoint must not include embedded credentials." };
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    !hostname
    || hostname === "localhost"
    || hostname.endsWith(".localhost")
    || hostname.endsWith(".local")
    || hostname.endsWith(".internal")
    || !hostname.includes(".")
  ) {
    return { ok: false, error: "Push endpoint host is not allowed." };
  }
  const ipVersion = isIP(hostname);
  if (ipVersion === 4 && isDisallowedIpv4(hostname)) {
    return { ok: false, error: "Push endpoint IP address is not allowed." };
  }
  if (ipVersion === 6 && isDisallowedIpv6(hostname)) {
    return { ok: false, error: "Push endpoint IP address is not allowed." };
  }
  return { ok: true, url: parsed };
}

export function validatePushKeys(keys: { p256dh: string; auth: string }): { ok: true } | { ok: false; error: string } {
  const p256dh = decodeBase64Url(keys.p256dh);
  const auth = decodeBase64Url(keys.auth);
  if (!p256dh || p256dh.length !== 65 || p256dh[0] !== 0x04) {
    return { ok: false, error: "Push subscription p256dh key must be a 65-byte uncompressed P-256 public key." };
  }
  if (!auth || auth.length !== 16) {
    return { ok: false, error: "Push subscription auth secret must be 16 bytes." };
  }
  try {
    const ecdh = createECDH("prime256v1");
    ecdh.generateKeys();
    ecdh.computeSecret(p256dh);
  } catch {
    return { ok: false, error: "Push subscription p256dh key is not a valid P-256 point." };
  }
  return { ok: true };
}

function hmacSha256(key: Buffer, data: Buffer): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

export function buildVapidAuthorizationHeader(input: {
  endpoint: string;
  subject: string;
  publicKey: string;
  privateKey: string;
  nowSeconds?: number;
}): string {
  const audience = new URL(input.endpoint).origin;
  const nowSeconds = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  const pubBytes = decodeBase64Url(input.publicKey);
  const privBytes = decodeBase64Url(input.privateKey);
  if (!pubBytes || pubBytes.length !== 65 || pubBytes[0] !== 0x04 || !privBytes || privBytes.length !== 32) {
    throw new Error("Invalid VAPID key pair");
  }
  const x = encodeBase64Url(pubBytes.subarray(1, 33));
  const y = encodeBase64Url(pubBytes.subarray(33, 65));
  const d = encodeBase64Url(privBytes);
  const signingKey = createPrivateKey({
    key: { kty: "EC", crv: "P-256", x, y, d },
    format: "jwk",
  });
  const headerB64 = encodeBase64Url(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" }), "utf8"));
  const payloadB64 = encodeBase64Url(
    Buffer.from(
      JSON.stringify({
        aud: audience,
        exp: nowSeconds + VAPID_EXPIRY_SECONDS,
        sub: input.subject,
      }),
      "utf8",
    ),
  );
  const signingInput = `${headerB64}.${payloadB64}`;
  const signature = cryptoSign("sha256", Buffer.from(signingInput, "utf8"), {
    key: signingKey,
    dsaEncoding: "ieee-p1363",
  });
  return `vapid t=${signingInput}.${encodeBase64Url(signature)}, k=${input.publicKey}`;
}

/**
 * Encrypt a Web Push payload according to RFC 8291 (aes128gcm content coding).
 */
export function encryptWebPushPayload(input: {
  payload: string | Uint8Array;
  p256dh: string;
  auth: string;
  salt?: Buffer;
  localPrivateKey?: Buffer;
}): Buffer {
  const plaintext = typeof input.payload === "string"
    ? Buffer.from(input.payload, "utf8")
    : Buffer.from(input.payload);
  if (plaintext.length > MAX_PAYLOAD_BYTES) {
    throw new Error(`Web push payload exceeds maximum size (${MAX_PAYLOAD_BYTES} bytes)`);
  }

  const uaPublic = decodeBase64Url(input.p256dh);
  const authSecret = decodeBase64Url(input.auth);
  if (!uaPublic || uaPublic.length !== 65 || uaPublic[0] !== 0x04) {
    throw new Error("Invalid subscriber p256dh public key");
  }
  if (!authSecret || authSecret.length !== 16) {
    throw new Error("Invalid subscriber auth secret");
  }

  const ecdh = createECDH("prime256v1");
  if (input.localPrivateKey) {
    ecdh.setPrivateKey(input.localPrivateKey);
  } else {
    ecdh.generateKeys();
  }
  const asPublic = ecdh.getPublicKey(undefined, "uncompressed");
  const ecdhSecret = ecdh.computeSecret(uaPublic);
  const salt = input.salt ?? randomBytes(16);
  if (salt.length !== 16) {
    throw new Error("Salt must be 16 bytes");
  }

  // RFC 8291 Section 3.3: IKM derivation
  const keyInfo = Buffer.concat([
    Buffer.from("WebPush: info\0", "utf8"),
    uaPublic,
    asPublic,
  ]);
  const prkKey = hmacSha256(authSecret, ecdhSecret);
  const ikm = hmacSha256(prkKey, Buffer.concat([keyInfo, Buffer.from([0x01])]));

  // RFC 8188 Section 2.2-2.3: CEK and NONCE derivation
  const prk = hmacSha256(salt, ikm);
  const cekInfo = Buffer.from("Content-Encoding: aes128gcm\0\x01", "utf8");
  const nonceInfo = Buffer.from("Content-Encoding: nonce\0\x01", "utf8");
  const cek = hmacSha256(prk, cekInfo).subarray(0, 16);
  const nonce = hmacSha256(prk, nonceInfo).subarray(0, 12);

  // Final record delimiter 0x02 (RFC 8188)
  const record = Buffer.concat([plaintext, Buffer.from([0x02])]);
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const ciphertext = Buffer.concat([cipher.update(record), cipher.final()]);
  const authTag = cipher.getAuthTag();

  // RFC 8188 Header: salt (16) || rs (4, uint32be = 4096) || idlen (1 = 65) || keyid (65)
  const header = Buffer.alloc(16 + 4 + 1 + asPublic.length);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header.writeUInt8(asPublic.length, 20);
  asPublic.copy(header, 21);

  return Buffer.concat([header, ciphertext, authTag]);
}

function parseRetryAfterSeconds(headerValue: string | null): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (/^\d+$/.test(trimmed)) {
    return Math.max(1, Math.min(900, Number.parseInt(trimmed, 10)));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const delta = Math.ceil((dateMs - Date.now()) / 1000);
    return Math.max(1, Math.min(900, delta));
  }
  return undefined;
}

export async function sendWebPushMessage(input: WebPushMessageInput): Promise<WebPushSendResult> {
  const endpointCheck = validatePushEndpointUrl(input.subscription.endpoint);
  if (!endpointCheck.ok) {
    return { outcome: "failed", status: 400, error: endpointCheck.error };
  }
  const body = encryptWebPushPayload({
    payload: input.payload,
    p256dh: input.subscription.p256dh,
    auth: input.subscription.auth,
  });
  const authorization = buildVapidAuthorizationHeader({
    endpoint: input.subscription.endpoint,
    subject: input.vapid.subject,
    publicKey: input.vapid.publicKey,
    privateKey: input.vapid.privateKey,
  });
  const headers: Record<string, string> = {
    Authorization: authorization,
    "Content-Encoding": "aes128gcm",
    "Content-Type": "application/octet-stream",
    TTL: String(Math.max(60, Math.floor(input.ttlSeconds ?? DEFAULT_TTL_SECONDS))),
    Urgency: input.urgency ?? "normal",
  };
  if (input.topic && TOPIC_PATTERN.test(input.topic)) {
    headers.Topic = input.topic;
  }

  const fetchFn = input.fetchFn ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), input.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    const response = await fetchFn(input.subscription.endpoint, {
      method: "POST",
      headers,
      body: new Uint8Array(body),
      redirect: "error",
      signal: controller.signal,
    });
    if (response.status >= 200 && response.status < 300) {
      return { outcome: "delivered", status: response.status };
    }
    if (response.status === 404 || response.status === 410) {
      return { outcome: "gone", status: response.status };
    }
    if (response.status === 429 || response.status >= 500) {
      return {
        outcome: "retry",
        status: response.status,
        retryAfterSeconds: parseRetryAfterSeconds(response.headers.get("retry-after")),
        error: `Push service returned HTTP ${response.status}`,
      };
    }
    return {
      outcome: "failed",
      status: response.status,
      error: `Push service rejected request with HTTP ${response.status}`,
    };
  } catch (error) {
    return {
      outcome: "retry",
      error: error instanceof Error ? error.message : "Push service network error",
    };
  } finally {
    clearTimeout(timer);
  }
}
