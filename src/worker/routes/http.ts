import type { Context } from "hono";
import type { z } from "zod";
import type { AppBindings } from "../env";

export class HttpError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 415 | 422 | 429 | 500 | 503,
    readonly code: string,
    message: string,
    readonly retryable = false,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export function ok<T>(context: Context<AppBindings>, data: T, status: 200 | 201 = 200) {
  return context.json({ ok: true as const, data, serverTime: new Date().toISOString() }, status);
}

export function fail(context: Context<AppBindings>, error: HttpError) {
  return context.json(
    {
      ok: false as const,
      error: {
        code: error.code,
        message: error.message,
        retryable: error.retryable,
        ...(error.details === undefined ? {} : { details: error.details }),
      },
      serverTime: new Date().toISOString(),
    },
    error.status,
  );
}

export async function parseJson<T>(
  context: Context<AppBindings>,
  schema: z.ZodType<T>,
  maxBytes = 16_384,
): Promise<T> {
  const contentType = context.req.header("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (contentType !== "application/json") {
    throw new HttpError(415, "JSON_REQUIRED", "Content-Type must be application/json.");
  }
  const declaredLength = Number(context.req.header("content-length") ?? 0);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new HttpError(413, "BODY_TOO_LARGE", "Request body is too large.");
  }
  const text = await context.req.text();
  if (new TextEncoder().encode(text).byteLength > maxBytes) {
    throw new HttpError(413, "BODY_TOO_LARGE", "Request body is too large.");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new HttpError(400, "INVALID_JSON", "Request body is not valid JSON.");
  }
  const result = schema.safeParse(raw);
  if (!result.success) {
    throw new HttpError(
      422,
      "INVALID_REQUEST",
      "Request body failed validation.",
      false,
      result.error.flatten(),
    );
  }
  return result.data;
}
