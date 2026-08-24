import type { Context } from "hono";
import type { AppBindings } from "../env";
import { HttpError } from "../routes/http";
import { hmacSha256 } from "./crypto";

export async function enforceRateLimit(
  context: Context<AppBindings>,
  scope: string,
  limit: number,
  windowSeconds: number,
  scopedSubject = "",
): Promise<void> {
  const ip = context.req.header("cf-connecting-ip") ?? "local";
  const subject = await hmacSha256(
    context.env.TOKEN_HASH_SECRET,
    `rate:${scope}:${ip}:${scopedSubject}`,
  );
  const bucketKey = `${scope}:${subject}`;
  const now = new Date();
  const nowIso = now.toISOString();
  const windowStart = new Date(now.getTime() - windowSeconds * 1_000).toISOString();
  const row = await context.env.DB.prepare(
    `INSERT INTO rate_limit_buckets(bucket_key, window_started_at, count, updated_at)
     VALUES (?, ?, 1, ?)
     ON CONFLICT(bucket_key) DO UPDATE SET
       count = CASE WHEN window_started_at <= ? THEN 1 ELSE count + 1 END,
       window_started_at = CASE WHEN window_started_at <= ? THEN excluded.window_started_at ELSE window_started_at END,
       updated_at = excluded.updated_at
     RETURNING count`,
  )
    .bind(bucketKey, nowIso, nowIso, windowStart, windowStart)
    .first<{ count: number }>();
  if ((row?.count ?? limit + 1) > limit) {
    throw new HttpError(429, "RATE_LIMITED", "Too many attempts. Try again later.", true);
  }
}
