import { expect, test } from "@playwright/test";

test("registers the installable service worker and caches only the public app shell", async ({
  browser,
}) => {
  const context = await browser.newContext({ serviceWorkers: "allow" });
  const page = await context.newPage();
  try {
    await page.goto("/");
    await expect
      .poll(
        () =>
          page.evaluate(async () => {
            const registration = await navigator.serviceWorker.ready;
            return Boolean(registration.active?.scriptURL.endsWith("/sw.js"));
          }),
        { timeout: 10_000 },
      )
      .toBe(true);

    const cached = await page.evaluate(async () => {
      const cacheNames = await caches.keys();
      const shellCacheName = cacheNames.find((name) => name.startsWith("sailcheck-shell-"));
      if (!shellCacheName) return null;
      const cache = await caches.open(shellCacheName);
      const shellUrls = [
        "/",
        "/manifest.webmanifest",
        "/icons/sailcheck-192.png",
        "/icons/sailcheck-512.png",
        "/icons/apple-touch-icon.png",
      ];
      return {
        shell: await Promise.all(
          shellUrls.map(async (url) => Boolean(await cache.match(new URL(url, location.origin)))),
        ),
        privateApiCached: Boolean(await cache.match(new URL("/api/health", location.origin))),
        responderCached: Boolean(await cache.match(new URL("/s/private-token", location.origin))),
      };
    });

    expect(cached?.shell.every(Boolean)).toBe(true);
    expect(cached?.privateApiCached).toBe(false);
    expect(cached?.responderCached).toBe(false);
  } finally {
    await context.close();
  }
});
