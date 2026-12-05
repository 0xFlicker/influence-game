import { createHash, createHmac } from "node:crypto";
import { S3Client } from "@aws-sdk/client-s3";

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export type AwsCredentialResolver = (region: string) => Promise<AwsCredentials>;

const defaultCredentialProviders = new Map<string, () => Promise<AwsCredentials>>();

export async function resolveAwsRuntimeCredentials(region: string): Promise<AwsCredentials> {
  let provider = defaultCredentialProviders.get(region);
  if (!provider) {
    const client = new S3Client({ region });
    provider = async () => {
      const creds = await client.config.credentials();
      return {
        accessKeyId: creds.accessKeyId,
        secretAccessKey: creds.secretAccessKey,
        ...(creds.sessionToken ? { sessionToken: creds.sessionToken } : {}),
      };
    };
    defaultCredentialProviders.set(region, provider);
  }
  return provider();
}

function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function hmacSha256(key: string | Buffer, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

function formatAmzDate(now: Date): { amzDate: string; dateStamp: string } {
  const iso = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

function canonicalUriPath(pathname: string, service: string): string {
  return pathname
    .split("/")
    .map((segment) => {
      const source = service === "s3" ? decodeURIComponent(segment) : segment;
      return encodeURIComponent(source).replace(
        /[!'()*]/g,
        (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
      );
    })
    .join("/");
}

function canonicalQueryString(searchParams: URLSearchParams): string {
  const entries = [...searchParams.entries()].map(([k, v]) => [
    encodeURIComponent(k),
    encodeURIComponent(v),
  ] as const);
  entries.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
  return entries.map(([k, v]) => `${k}=${v}`).join("&");
}

export interface SignedAwsRequestInput {
  url: string;
  method: "GET" | "POST" | "DELETE";
  region: string;
  service: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  credentials: AwsCredentials;
  now?: Date;
}

export function signAwsV4Request(input: SignedAwsRequestInput): {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string | Uint8Array;
} {
  const parsed = new URL(input.url);
  const { amzDate, dateStamp } = formatAmzDate(input.now ?? new Date());
  const payloadHash = sha256Hex(input.body ?? "");

  const lowerHeaders = new Map<string, string>();
  for (const [k, v] of Object.entries(input.headers ?? {})) {
    lowerHeaders.set(k.toLowerCase(), v.trim());
  }
  lowerHeaders.set("host", parsed.host);
  lowerHeaders.set("x-amz-date", amzDate);
  lowerHeaders.set("x-amz-content-sha256", payloadHash);
  if (input.credentials.sessionToken) {
    lowerHeaders.set("x-amz-security-token", input.credentials.sessionToken);
  }

  const sortedHeaderKeys = [...lowerHeaders.keys()].sort();
  const canonicalHeaders = sortedHeaderKeys.map((k) => `${k}:${lowerHeaders.get(k)}\n`).join("");
  const signedHeaders = sortedHeaderKeys.join(";");

  const canonicalRequest = [
    input.method,
    canonicalUriPath(parsed.pathname || "/", input.service),
    canonicalQueryString(parsed.searchParams),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${input.region}/${input.service}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmacSha256(`AWS4${input.credentials.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, input.region);
  const kService = hmacSha256(kRegion, input.service);
  const kSigning = hmacSha256(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");

  const outHeaders: Record<string, string> = {};
  for (const k of sortedHeaderKeys) {
    if (k === "host") continue;
    outHeaders[k] = lowerHeaders.get(k)!;
  }
  outHeaders.authorization = `AWS4-HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return {
    url: parsed.toString(),
    method: input.method,
    headers: outHeaders,
    ...(input.body !== undefined ? { body: input.body } : {}),
  };
}
