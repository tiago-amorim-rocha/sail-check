import type { Context, MiddlewareHandler } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { type AppBindings, type Env, isProduction } from "../env";
import { HttpError } from "../routes/http";
import { constantTimeEqual, hmacSha256 } from "../security/crypto";

const PROD_CONTACT_COOKIE = "__Host-sailcheck_contact";
const DEV_CONTACT_COOKIE = "sailcheck_contact_dev";

export type ContactDeviceSessionRow = {
  id: string;
  device_label: string;
  created_at: string;
  expires_at: string;
  last_seen_at: string;
};

export function contactSessionCookieName(context: Context<AppBindings>): string {
  return isProduction(context.env) ? PROD_CONTACT_COOKIE : DEV_CONTACT_COOKIE;
}

export function writeContactSessionCookie(
  context: Context<AppBindings>,
  token: string,
  expires: Date,
): void {
  setCookie(context, contactSessionCookieName(context), token, {
    httpOnly: true,
    secure: isProduction(context.env),
    sameSite: "Strict",
    path: "/",
    expires,
  });
}

export function clearContactSessionCookie(context: Context<AppBindings>): void {
  setCookie(context, contactSessionCookieName(context), "", {
    httpOnly: true,
    secure: isProduction(context.env),
    sameSite: "Strict",
    path: "/",
    maxAge: 0,
  });
}

export function hashContactPairingToken(env: Env, rawToken: string): Promise<string> {
  return hmacSha256(env.TOKEN_HASH_SECRET, `contact-pairing:${rawToken}`);
}

export function hashContactSessionToken(env: Env, rawToken: string): Promise<string> {
  return hmacSha256(env.TOKEN_HASH_SECRET, `contact-session:${rawToken}`);
}

export function contactCsrfForToken(env: Env, rawToken: string): Promise<string> {
  return hmacSha256(env.TOKEN_HASH_SECRET, `contact-csrf:${rawToken}`);
}

export async function authenticateContact(context: Context<AppBindings>): Promise<{
  row: ContactDeviceSessionRow;
  rawToken: string;
  csrfToken: string;
} | null> {
  const rawToken = getCookie(context, contactSessionCookieName(context));
  if (!rawToken) return null;
  const tokenHash = await hashContactSessionToken(context.env, rawToken);
  const now = new Date().toISOString();
  const row = await context.env.DB.prepare(
    `SELECT id, device_label, created_at, expires_at, last_seen_at
       FROM contact_device_sessions
      WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?`,
  )
    .bind(tokenHash, now)
    .first<ContactDeviceSessionRow>();
  if (!row) return null;
  await context.env.DB.prepare(
    "UPDATE contact_device_sessions SET last_seen_at = ? WHERE id = ? AND revoked_at IS NULL",
  )
    .bind(now, row.id)
    .run();
  return {
    row,
    rawToken,
    csrfToken: await contactCsrfForToken(context.env, rawToken),
  };
}

export const requireContactAuth: MiddlewareHandler<AppBindings> = async (context, next) => {
  const auth = await authenticateContact(context);
  if (!auth) {
    throw new HttpError(
      401,
      "CONTACT_AUTH_REQUIRED",
      "Emergency-contact device authentication is required.",
    );
  }
  context.set("contactDeviceSessionId", auth.row.id);
  context.set("contactCsrfToken", auth.csrfToken);
  await next();
};

export const requireContactMutationSecurity: MiddlewareHandler<AppBindings> = async (
  context,
  next,
) => {
  const origin = context.req.header("origin");
  const expectedOrigin = context.env.APP_ORIGIN.replace(/\/$/u, "");
  if (!origin || origin.replace(/\/$/u, "") !== expectedOrigin) {
    throw new HttpError(403, "ORIGIN_REJECTED", "Request Origin is not allowed.");
  }
  const supplied = context.req.header("x-csrf-token") ?? "";
  const expected = context.get("contactCsrfToken") ?? "";
  if (!supplied || !constantTimeEqual(supplied, expected)) {
    throw new HttpError(403, "CONTACT_CSRF_REJECTED", "Contact CSRF token is missing or invalid.");
  }
  await next();
};
