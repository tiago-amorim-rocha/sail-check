import type { ApiEnvelope, ApiErrorShape } from "../types";
import { observeServerTime } from "./time";

export class ApiError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details?: unknown;
  readonly retryable: boolean;

  constructor(error: ApiErrorShape, status: number) {
    super(error.message);
    this.name = "ApiError";
    this.code = error.code;
    this.status = status;
    this.details = error.details;
    this.retryable = error.retryable === true;
  }
}

export interface ApiResult<T> {
  data: T;
  serverTime: string;
}

export const DEFAULT_API_TIMEOUT_MS = 12_000;

let csrfToken: string | null = null;

export function setCsrfToken(token: string | null | undefined): void {
  csrfToken = token || null;
}

export function getCsrfToken(): string | null {
  return csrfToken;
}

function isEnvelope<T>(value: unknown): value is ApiEnvelope<T> {
  return typeof value === "object" && value !== null && "ok" in value && "serverTime" in value;
}

export async function apiRequest<T>(
  path: string,
  options: {
    method?: "GET" | "POST" | "DELETE";
    body?: unknown;
    signal?: AbortSignal;
    csrf?: boolean;
    csrfTokenOverride?: string | null;
    timeoutMs?: number;
  } = {},
): Promise<ApiResult<T>> {
  const method = options.method ?? "GET";
  const startedAt = Date.now();
  const headers = new Headers({ Accept: "application/json" });
  if (options.body !== undefined) headers.set("Content-Type", "application/json");
  const requestCsrfToken =
    options.csrfTokenOverride === undefined ? csrfToken : options.csrfTokenOverride;
  if ((options.csrf ?? method !== "GET") && requestCsrfToken) {
    headers.set("X-CSRF-Token", requestCsrfToken);
  }

  const controller = new AbortController();
  let timedOut = false;
  const timeoutMs =
    options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_API_TIMEOUT_MS;
  const abortFromCaller = () => controller.abort(options.signal?.reason);
  if (options.signal?.aborted) abortFromCaller();
  else options.signal?.addEventListener("abort", abortFromCaller, { once: true });
  const timeout = globalThis.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    const response = await fetch(path, {
      method,
      headers,
      credentials: "same-origin",
      cache: "no-store",
      signal: controller.signal,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
    const endedAt = Date.now();
    const contentType = response.headers.get("Content-Type") ?? "";
    if (!contentType.toLowerCase().includes("application/json")) {
      throw new ApiError(
        {
          code: "INVALID_SERVER_RESPONSE",
          message:
            "The safety server returned an unreadable response. No action has been confirmed.",
        },
        response.status,
      );
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch (error) {
      if (timedOut || controller.signal.aborted) throw error;
      throw new ApiError(
        {
          code: "INVALID_SERVER_RESPONSE",
          message: "The safety server response was incomplete. No action has been confirmed.",
        },
        response.status,
      );
    }

    if (!isEnvelope<T>(payload)) {
      throw new ApiError(
        {
          code: "INVALID_SERVER_RESPONSE",
          message:
            "The safety server response did not match the expected format. No action has been confirmed.",
        },
        response.status,
      );
    }

    observeServerTime(payload.serverTime, startedAt, endedAt);
    if (!payload.ok) throw new ApiError(payload.error, response.status);
    if (!response.ok) {
      throw new ApiError(
        {
          code: "HTTP_ERROR",
          message: `The safety server rejected the request (${response.status}).`,
        },
        response.status,
      );
    }

    const dataRecord =
      typeof payload.data === "object" && payload.data !== null
        ? (payload.data as Record<string, unknown>)
        : undefined;
    // A caller using a role-specific override owns that token locally. In particular,
    // contact-device auth must never replace the owner CSRF token kept by this module.
    if (
      options.csrfTokenOverride === undefined &&
      dataRecord &&
      typeof dataRecord.csrfToken === "string"
    ) {
      setCsrfToken(dataRecord.csrfToken);
    }
    return { data: payload.data, serverTime: payload.serverTime };
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (timedOut) {
      throw new ApiError(
        {
          code: "NETWORK_TIMEOUT",
          message:
            "The safety server did not respond in time. No action has been confirmed; retry now.",
          retryable: true,
        },
        0,
      );
    }
    if (controller.signal.aborted) {
      throw new ApiError(
        {
          code: "REQUEST_CANCELLED",
          message: "The server request was cancelled. No action has been confirmed.",
          retryable: true,
        },
        0,
      );
    }
    throw new ApiError(
      {
        code: "NETWORK_ERROR",
        message: "The safety server could not be reached. No action has been confirmed.",
        retryable: true,
      },
      0,
    );
  } finally {
    globalThis.clearTimeout(timeout);
    options.signal?.removeEventListener("abort", abortFromCaller);
  }
}

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return "An unexpected error occurred. No safety action has been confirmed.";
}
