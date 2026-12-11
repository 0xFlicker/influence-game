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
  "HOUSE_DB_SECRET_ARN",
  "HOUSE_DB_SECRET_REGION",
  "HOUSE_DB_HOST",
  "HOUSE_DB_PORT",
  "HOUSE_DB_NAME",
  "HOUSE_DB_SSL_MODE",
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

interface GetParameterResponse {
  Parameter?: SsmParameterRecord;
}

interface GetParametersResponse {
  Parameters?: SsmParameterRecord[];
  InvalidParameters?: string[];
}

interface GetParametersByPathResponse {
  Parameters?: SsmParameterRecord[];
  NextToken?: string;
}

interface ActiveGenerationPointer {
  generation: string;
  chunks: number;
}

const GENERATION_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const SSM_GET_PARAMETERS_BATCH_SIZE = 10;

export interface LoadSsmEnvironmentOptions {
  env?: NodeJS.ProcessEnv;
  fetchFn?: typeof fetch;
  resolveCredentials?: AwsCredentialResolver;
}

let loadedPath: string | null = null;

export function resetSsmEnvironmentCacheForTests(): void {
  loadedPath = null;
}

function isSsmParameterNotFoundResponse(status: number, bodyText: string): boolean {
  if (status === 404) return true;
  if (status !== 400) return false;
  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>;
    const rawType = typeof parsed.__type === "string" ? parsed.__type : "";
    const rawCode =
      typeof parsed.code === "string"
        ? parsed.code
        : typeof parsed.Code === "string"
          ? parsed.Code
          : "";
    return (
      rawType === "ParameterNotFound"
      || rawType.endsWith("#ParameterNotFound")
      || rawCode === "ParameterNotFound"
    );
  } catch {
    return false;
  }
}

function parseActiveGenerationPointer(rawValue: string): ActiveGenerationPointer {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawValue);
  } catch {
    throw new Error("SSM active-generation parameter must contain valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("SSM active-generation parameter must be a JSON object");
  }
  const record = parsed as Record<string, unknown>;
  const generation = record.generation;
  const chunks = record.chunks;
  if (typeof generation !== "string" || !GENERATION_ID_RE.test(generation)) {
    throw new Error("SSM active-generation.generation must match ^[A-Za-z0-9._-]{1,64}$");
  }
  if (
    typeof chunks !== "number"
    || !Number.isInteger(chunks)
    || chunks < 0
    || chunks > 1_000
  ) {
    throw new Error("SSM active-generation.chunks must be a non-negative integer");
  }
  return { generation, chunks };
}

function mergeJsonChunkIntoMap(
  merged: Map<string, string>,
  chunkValue: string,
  chunkLabel: string,
): void {
  const parsed = JSON.parse(chunkValue) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`SSM parameter ${chunkLabel} must contain a JSON object`);
  }
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof v === "string") merged.set(k, v);
  }
}

/**
 * Loads runtime environment variables from Standard-tier AWS SSM SecureString
 * versioned generation chunks (`<path>/active-generation` ->
 * `<path>/generations/<gen>/runtime-json-0..N-1`), falling back to legacy
 * `<path>/runtime-json-*` / `<path>/<KEY>` parameters when `active-generation`
 * does not exist yet. No-ops when `HOUSE_SSM_ENV_PATH` is unset.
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
  const ssmUrl = `https://ssm.${region}.amazonaws.com/`;

  const callSsm = async (target: string, payloadObj: Record<string, unknown>) => {
    const body = JSON.stringify(payloadObj);
    const signed = signAwsV4Request({
      url: ssmUrl,
      method: "POST",
      region,
      service: "ssm",
      headers: {
        "content-type": "application/x-amz-json-1.1",
        "x-amz-target": target,
      },
      body,
      credentials,
    });
    return fetchFn(signed.url, {
      method: signed.method,
      headers: signed.headers,
      body: signed.body,
      signal: AbortSignal.timeout(15_000),
    });
  };

  const merged = new Map<string, string>();
  const pointerName = `${rawPath}/active-generation`;
  const pointerRes = await callSsm("AmazonSSM.GetParameter", {
    Name: pointerName,
    WithDecryption: true,
  });

  if (pointerRes.ok) {
    const pointerPayload = (await pointerRes.json()) as GetParameterResponse;
    const rawPointerValue = pointerPayload.Parameter?.Value;
    if (typeof rawPointerValue !== "string" || !rawPointerValue.trim()) {
      throw new Error(`SSM parameter ${pointerName} returned an empty value`);
    }
    const { generation, chunks } = parseActiveGenerationPointer(rawPointerValue);
    const expectedNames = Array.from(
      { length: chunks },
      (_, idx) => `${rawPath}/generations/${generation}/runtime-json-${idx}`,
    );
    const fetchedByName = new Map<string, string>();

    for (
      let offset = 0;
      offset < expectedNames.length;
      offset += SSM_GET_PARAMETERS_BATCH_SIZE
    ) {
      const batchNames = expectedNames.slice(offset, offset + SSM_GET_PARAMETERS_BATCH_SIZE);
      const batchRes = await callSsm("AmazonSSM.GetParameters", {
        Names: batchNames,
        WithDecryption: true,
      });
      if (!batchRes.ok) {
        throw new Error(`SSM GetParameters failed with HTTP ${batchRes.status}`);
      }
      const batchPayload = (await batchRes.json()) as GetParametersResponse;
      if (
        Array.isArray(batchPayload.InvalidParameters)
        && batchPayload.InvalidParameters.length > 0
      ) {
        throw new Error(
          `SSM generation ${generation} has invalid/missing parameter(s): ${batchPayload.InvalidParameters.join(", ")}`,
        );
      }
      for (const param of batchPayload.Parameters ?? []) {
        if (typeof param.Name === "string" && typeof param.Value === "string") {
          fetchedByName.set(param.Name, param.Value);
        }
      }
    }

    for (let idx = 0; idx < chunks; idx++) {
      const expectedName = expectedNames[idx]!;
      const chunkValue = fetchedByName.get(expectedName);
      if (chunkValue === undefined) {
        throw new Error(
          `SSM generation ${generation} is missing required chunk runtime-json-${idx}`,
        );
      }
      mergeJsonChunkIntoMap(merged, chunkValue, `generations/${generation}/runtime-json-${idx}`);
    }
  } else {
    const errorBody = await pointerRes.text().catch(() => "");
    if (!isSsmParameterNotFoundResponse(pointerRes.status, errorBody)) {
      throw new Error(
        `SSM GetParameter for active-generation failed with HTTP ${pointerRes.status}`,
      );
    }

    const parameters: SsmParameterRecord[] = [];
    let nextToken: string | undefined;
    do {
      const response = await callSsm("AmazonSSM.GetParametersByPath", {
        Path: rawPath,
        Recursive: false,
        WithDecryption: true,
        MaxResults: 10,
        ...(nextToken ? { NextToken: nextToken } : {}),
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

    jsonChunks.sort((a, b) => a.index - b.index);
    for (const chunk of jsonChunks) {
      mergeJsonChunkIntoMap(merged, chunk.value, `runtime-json-${chunk.index}`);
    }
    for (const [k, v] of directPairs) {
      merged.set(k, v);
    }
  }

  const hasDynamicDbSecret = Boolean(targetEnv.HOUSE_DB_SECRET_ARN?.trim());
  let loadedKeys = 0;
  for (const [key, value] of merged) {
    if (isBlockedSyncedKey(key)) continue;
    // Never let a static SSM DATABASE_URL shadow dynamic Secrets Manager resolution.
    if (hasDynamicDbSecret && key === "DATABASE_URL") continue;
    if (targetEnv[key] !== undefined && targetEnv[key] !== "") continue;
    targetEnv[key] = value;
    loadedKeys += 1;
  }

  if (options.env === undefined) {
    loadedPath = rawPath;
  }
  return { loadedKeys, path: rawPath };
}
