import { getCookie, setCookie } from "hono/cookie";
import type { Context, MiddlewareHandler } from "hono";
import { isProduction, type AppBindings } from "../env";
import { HttpError } from "../routes/http";
import { constantTimeEqual, hmacSha256, sha256 } from "../security/crypto";

const PROD_COOKIE = "__Host-sailcheck_session";
const DEV_COOKIE = "sailcheck_session_dev";

export type DeviceSessionRow = {
  id: string;
  device_label: string;
  created_at: string;
  expires_at: string;
  last_seen_at: string;
  disclaimer_accepted_at: string | null;
};

export function sessionCookieName(context: Context<AppBindings>): string {
  return isProduction(context.env) ? PROD_COOKIE : DEV_COOKIE;
}

export function writeSessionCookie(
  context: Context<AppBindings>,
  token: string,
  expires: Date,
): void {
  setCookie(context, sessionCookieName(context), token, {
    httpOnly: true,
    secure: isProduction(context.env),
    sameSite: "Strict",
    path: "/",
    expires,
  });
}

export function clearSessionCookie(context: Context<AppBindings>): void {
  setCookie(context, sessionCookieName(context), "", {
    httpOnly: true,
    secure: isProduction(context.env),
    sameSite: "Strict",
    path: "/",
    maxAge: 0,
  });
}

export async function csrfForToken(
  env: AppBindings["Bindings"],
  rawToken: string,
): Promise<string> {
  return hmacSha256(env.TOKEN_HASH_SECRET, `csrf:${rawToken}`);
}

export async function authenticate(
  context: Context<AppBindings>,
): Promise<{ row: DeviceSessionRow; rawToken: string; csrfToken: string } | null> {
  const rawToken = getCookie(context, sessionCookieName(context));
  if (!rawToken) return null;
  const tokenHash = await sha256(`${context.env.TOKEN_HASH_SECRET}:${rawToken}`);
  const now = new Date().toISOString();
  const row = await context.env.DB.prepare(
    `SELECT id, device_label, created_at, expires_at, last_seen_at, disclaimer_accepted_at
       FROM owner_device_sessions
      WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?`,
  )
    .bind(tokenHash, now)
    .first<DeviceSessionRow>();
  if (!row) return null;
  await context.env.DB.prepare("UPDATE owner_device_sessions SET last_seen_at = ? WHERE id = ?")
    .bind(now, row.id)
    .run();
  return { row, rawToken, csrfToken: await csrfForToken(context.env, rawToken) };
}

export const requireAuth: MiddlewareHandler<AppBindings> = async (context, next) => {
  const auth = await authenticate(context);
  if (!auth) throw new HttpError(401, "AUTH_REQUIRED", "Owner authentication is required.");
  context.set("deviceSessionId", auth.row.id);
  context.set("csrfToken", auth.csrfToken);
  await next();
};

export const requireMutationSecurity: MiddlewareHandler<AppBindings> = async (context, next) => {
  const origin = context.req.header("origin");
  const expectedOrigin = context.env.APP_ORIGIN.replace(/\/$/u, "");
  if (!origin || origin.replace(/\/$/u, "") !== expectedOrigin) {
    throw new HttpError(403, "ORIGIN_REJECTED", "Request Origin is not allowed.");
  }
  const supplied = context.req.header("x-csrf-token") ?? "";
  const expected = context.get("csrfToken") ?? "";
  if (!supplied || !constantTimeEqual(supplied, expected)) {
    throw new HttpError(403, "CSRF_REJECTED", "CSRF token is missing or invalid.");
  }
  await next();
};
