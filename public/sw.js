/* SailCheck service worker. Private/API/responder data is deliberately network-only. */
// Production builds replace the two values below with a content-derived cache
// version and the actual hashed Vite assets. Keeping valid development values
// here lets `vite dev` serve the same worker without a separate code path.
const CACHE_VERSION = "sailcheck-shell-development";
const BUILD_ASSET_URLS = []; // SAILCHECK_BUILD_ASSETS
const SHELL_URLS = [
  "/",
  "/manifest.webmanifest",
  "/icons/sailcheck-192.png",
  "/icons/sailcheck-512.png",
  "/icons/apple-touch-icon.png",
  ...BUILD_ASSET_URLS,
];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE_VERSION).then((cache) => cache.addAll(SHELL_URLS)));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    Promise.all([
      caches
        .keys()
        .then((keys) =>
          Promise.all(keys.filter((key) => key !== CACHE_VERSION).map((key) => caches.delete(key))),
        ),
      self.clients.claim(),
    ]),
  );
});

function isPrivateRequest(url) {
  return url.pathname.startsWith("/api/") || url.pathname.startsWith("/s/");
}

function mayCache(response) {
  return (
    response.ok &&
    !/\bno-store\b/i.test(response.headers.get("Cache-Control") || "") &&
    response.type !== "opaque"
  );
}

function safeNotificationTarget(value) {
  try {
    const target = new URL(typeof value === "string" ? value : "/active", self.location.origin);
    if (target.origin !== self.location.origin) return `${self.location.origin}/active`;
    return target.href;
  } catch {
    return `${self.location.origin}/active`;
  }
}

function updateAppBadge(count) {
  if (count > 0 && self.navigator?.setAppBadge) return self.navigator.setAppBadge(count);
  if (count === 0 && self.navigator?.clearAppBadge) return self.navigator.clearAppBadge();
  return Promise.resolve();
}

function isOwnerReminderNotification(notification) {
  try {
    const target = new URL(notification.data?.url || "", self.location.origin);
    return target.origin === self.location.origin && target.pathname === "/active";
  } catch {
    return false;
  }
}

async function closeOwnerReminderNotifications() {
  if (typeof self.registration.getNotifications !== "function") return;
  const notifications = await self.registration.getNotifications();
  for (const notification of notifications) {
    if (isOwnerReminderNotification(notification)) notification.close();
  }
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);

  if (request.method !== "GET" || url.origin !== self.location.origin || isPrivateRequest(url)) {
    return;
  }

  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then(async (response) => {
          if (mayCache(response) && url.pathname === "/") {
            const cache = await caches.open(CACHE_VERSION);
            await cache.put("/", response.clone());
          }
          return response;
        })
        .catch(() => caches.match("/")),
    );
    return;
  }

  event.respondWith(
    caches.match(request).then((cached) => {
      const update = fetch(request)
        .then(async (response) => {
          if (mayCache(response)) {
            const cache = await caches.open(CACHE_VERSION);
            await cache.put(request, response.clone());
          }
          return response;
        })
        .catch(() => cached);
      return cached || update;
    }),
  );
});

self.addEventListener("push", (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = { body: event.data ? event.data.text() : "Open SailCheck to review your session." };
  }

  const notification =
    payload.notification && typeof payload.notification === "object"
      ? payload.notification
      : payload;
  const title = notification.title || "SailCheck reminder";
  const target = safeNotificationTarget(notification.navigate || notification.url || "/active");
  const rawBadge = notification.app_badge ?? notification.badge;
  const parsedBadge = rawBadge === undefined || rawBadge === null ? null : Number(rawBadge);
  const badgeCount = parsedBadge !== null && Number.isFinite(parsedBadge) ? parsedBadge : null;
  const urgent = Boolean(notification.urgent) || (badgeCount !== null && badgeCount > 0);
  const options = {
    body: notification.body || "Your sailing check-in needs attention.",
    tag: notification.tag || "sailcheck-reminder",
    renotify: urgent,
    requireInteraction: urgent,
    icon: "/icons/sailcheck-192.png",
    badge: "/icons/sailcheck-192.png",
    data: { url: target },
  };

  const work = [self.registration.showNotification(title, options)];
  if (badgeCount !== null) work.push(updateAppBadge(badgeCount));
  event.waitUntil(Promise.all(work));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = safeNotificationTarget(event.notification.data?.url);
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(async (clients) => {
      for (const client of clients) {
        if (new URL(client.url).origin === self.location.origin) {
          await client.navigate(target);
          return client.focus();
        }
      }
      return self.clients.openWindow(target);
    }),
  );
});

self.addEventListener("message", (event) => {
  if (event.data?.type === "CLEAR_BADGE") {
    const work = [];
    if (self.navigator?.clearAppBadge) work.push(self.navigator.clearAppBadge());
    if (event.data.closeNotifications === "owner_reminders") {
      work.push(closeOwnerReminderNotifications());
    }
    if (work.length > 0) event.waitUntil(Promise.all(work));
  }
  if (event.data?.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});
