import type { MiddlewareHandler } from "hono";
import type { AppBindings } from "../env";

export const securityHeaders: MiddlewareHandler<AppBindings> = async (context, next) => {
  await next();
  const isDev = context.env.APP_ENV !== "production";
  const connectSources = isDev ? "'self' ws: http:" : "'self'";
  const scriptSources = isDev ? "'self' 'unsafe-inline'" : "'self'";
  context.header(
    "Content-Security-Policy",
    [
      "default-src 'self'",
      "base-uri 'none'",
      `connect-src ${connectSources}`,
      "font-src 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
      "img-src 'self' data: blob: https://*.tile.openstreetmap.org",
      "manifest-src 'self'",
      "object-src 'none'",
      `script-src ${scriptSources}`,
      "style-src 'self' 'unsafe-inline'",
      "worker-src 'self' blob:",
    ].join("; "),
  );
  context.header("Referrer-Policy", "no-referrer");
  context.header("X-Content-Type-Options", "nosniff");
  context.header("X-Frame-Options", "DENY");
  context.header("Permissions-Policy", "camera=(), microphone=(), geolocation=(self)");
  if (!isDev) context.header("Strict-Transport-Security", "max-age=63072000; includeSubDomains");
  if (context.req.path.startsWith("/api/") || context.req.path.startsWith("/s/")) {
    context.header("Cache-Control", "no-store, max-age=0");
    context.header("Pragma", "no-cache");
  }
};
