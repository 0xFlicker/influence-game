import {
  resolveAwsRuntimeCredentials,
  signAwsV4Request,
  type AwsCredentialResolver,
} from "./aws-sigv4.js";

/**
 * Keys that must never be overwritten from synced Doppler/SSM bundles inside
 * AWS Lambda or ECS Fargate (IAM execution credentials and container bindings).
 */
const RESERVED_RUNTIME_ENV_KEYS = new Set([
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_REGION",
  "AWS_DEFAULT_REGION",
  "AWS_EXECUTION_ENV",
  "AWS_LAMBDA_FUNCTION_NAME",
  "AWS_LAMBDA_FUNCTION_VERSION",
  "AWS_LAMBDA_RUNTIME_API",
  "ECS_CONTAINER_METADATA_URI_V4",
  "HOUSE_OBJECT_STORAGE_ACCESS_KEY",
  "HOUSE_OBJECT_STORAGE_SECRET_KEY",
  "HOUSE_OBJECT_STORAGE_SESSION_TOKEN",
  "HOUSE_STORAGE_MIGRATION_ACCESS_KEY",
  "HOUSE_STORAGE_MIGRATION_SECRET_KEY",
  "HOST",
  "PORT",
  "HOSTNAME",
]);

function isBlockedSyncedKey(key: string): boolean {
  return (
    RESERVED_RUNTIME_ENV_KEYS.has(key)
    || key.startsWith("LINODE_")
    || key.startsWith("DOPPLER_")
  );
}

interface SsmParameterRecord {
  Name?: string;
  Value?: string;
}

interface GetParametersByPathResponse {
  Parameters?: SsmParameterRecord[];
  NextToken?: string;
}

export interface LoadSsmEnvironmentOptions {
  env?: NodeJS.ProcessEnv;
  fetchFn?: typeof fetch;
  resolveCredentials?: AwsCredentialResolver;
}

let loadedPath: string | null = null;

export function resetSsmEnvironmentCacheForTests(): void {
  loadedPath = null;
}

/**
 * Loads runtime environment variables from Standard-tier AWS SSM SecureString
 * JSON chunks (`<path>/runtime-json-0`, `<path>/runtime-json-1`, ...) or
 * individual `<path>/<KEY>` parameters when `HOUSE_SSM_ENV_PATH` is set.
 * No-ops when `HOUSE_SSM_ENV_PATH` is unset.
 */
export async function loadSsmEnvironmentIfConfigured(
  options: LoadSsmEnvironmentOptions = {},
): Promise<{ loadedKeys: number; path: string | null }> {
  const targetEnv = options.env ?? process.env;
  const rawPath = targetEnv.HOUSE_SSM_ENV_PATH?.trim();
  if (!rawPath) return { loadedKeys: 0, path: null };
  if (!rawPath.startsWith("/house/") || rawPath.endsWith("/")) {
    throw new Error("HOUSE_SSM_ENV_PATH must start with /house/ and have no trailing slash");
  }
  if (options.env === undefined && loadedPath === rawPath) {
    return { loadedKeys: 0, path: rawPath };
  }

  const region =
    targetEnv.HOUSE_SSM_REGION?.trim()
    || targetEnv.AWS_REGION?.trim()
    || targetEnv.HOUSE_OBJECT_STORAGE_REGION?.trim()
    || "us-west-1";
  const fetchFn = options.fetchFn ?? fetch;
  const resolveCreds = options.resolveCredentials ?? resolveAwsRuntimeCredentials;
  const credentials = await resolveCreds(region);

  const parameters: SsmParameterRecord[] = [];
  let nextToken: string | undefined;
  do {
    const body = JSON.stringify({
      Path: rawPath,
      Recursive: false,
      WithDecryption: true,
      MaxResults: 10,
      ...(nextToken ? { NextToken: nextToken } : {}),
    });
    const signed = signAwsV4Request({
      url: `https://ssm.${region}.amazonaws.com/`,
      method: "POST",
      region,
      service: "ssm",
      headers: {
        "content-type": "application/x-amz-json-1.1",
        "x-amz-target": "AmazonSSM.GetParametersByPath",
      },
      body,
      credentials,
    });
    const response = await fetchFn(signed.url, {
      method: signed.method,
      headers: signed.headers,
      body: signed.body,
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      throw new Error(`SSM GetParametersByPath failed with HTTP ${response.status}`);
    }
    const payload = (await response.json()) as GetParametersByPathResponse;
    for (const param of payload.Parameters ?? []) {
      parameters.push(param);
    }
    nextToken = payload.NextToken;
  } while (nextToken);

  const prefix = `${rawPath}/`;
  const jsonChunks: Array<{ index: number; value: string }> = [];
  const directPairs = new Map<string, string>();

  for (const param of parameters) {
    if (!param.Name?.startsWith(prefix) || typeof param.Value !== "string") continue;
    const leaf = param.Name.slice(prefix.length);
    const chunkMatch = /^runtime-json-(\d+)$/.exec(leaf);
    if (chunkMatch) {
      jsonChunks.push({ index: Number(chunkMatch[1]), value: param.Value });
    } else if (/^[A-Z][A-Z0-9_]*$/.test(leaf)) {
      directPairs.set(leaf, param.Value);
    }
  }

  const merged = new Map<string, string>();
  jsonChunks.sort((a, b) => a.index - b.index);
  for (const chunk of jsonChunks) {
    const parsed = JSON.parse(chunk.value) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`SSM parameter runtime-json-${chunk.index} must contain a JSON object`);
    }
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string") merged.set(k, v);
    }
  }
  for (const [k, v] of directPairs) {
    merged.set(k, v);
  }

  let loadedKeys = 0;
  for (const [key, value] of merged) {
    if (isBlockedSyncedKey(key)) continue;
    if (targetEnv[key] !== undefined && targetEnv[key] !== "") continue;
    targetEnv[key] = value;
    loadedKeys += 1;
  }

  if (options.env === undefined) {
    loadedPath = rawPath;
  }
  return { loadedKeys, path: rawPath };
}
