import { apiErrorMessage, readApiErrorBody } from "../api-error-message";

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code?: string,
    public readonly retryable?: boolean,
    public readonly payload?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export const DATABASE_WAKING_ERROR_CODE = "database_waking";

export function isDatabaseWakingError(error: unknown): boolean {
  return error instanceof ApiError && error.status === 503 && error.code === DATABASE_WAKING_ERROR_CODE;
}

/** Read once. Keep protocol fields available while masking server and proxy messages. */
export async function readApiError(response: Response): Promise<ApiError> {
  const { status } = response;
  const body = await readApiErrorBody(response, true);
  const contentType = response.headers.get("content-type");
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return new ApiError(status, apiErrorMessage(status, body, contentType));
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return new ApiError(status, apiErrorMessage(status, body, contentType));
  }

  const payload = parsed as Record<string, unknown>;
  const message = apiErrorMessage(
    status,
    typeof payload.error === "string" ? payload.error : body,
    contentType,
  );
  const code =
    typeof payload.code === "string"
      ? payload.code
      : typeof payload.status === "string"
        ? payload.status
        : undefined;
  return new ApiError(
    status,
    message,
    code,
    typeof payload.retryable === "boolean" ? payload.retryable : undefined,
    status >= 500 ? { ...payload, error: message } : payload,
  );
}
