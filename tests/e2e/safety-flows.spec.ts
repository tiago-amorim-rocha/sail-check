import { expect, test, type Page, type Route } from "@playwright/test";

async function installFreshTestGeolocation(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const currentPosition = () => ({
      coords: {
        latitude: 60.162,
        longitude: 24.878,
        accuracy: 18,
        altitude: null,
        altitudeAccuracy: null,
        heading: null,
        speed: null,
      },
      timestamp: Date.now(),
    });
    Object.defineProperty(navigator, "geolocation", {
      configurable: true,
      value: {
        getCurrentPosition(success: PositionCallback) {
          queueMicrotask(() => success(currentPosition() as GeolocationPosition));
        },
        watchPosition(success: PositionCallback) {
          queueMicrotask(() => success(currentPosition() as GeolocationPosition));
          return 1;
        },
        clearWatch() {},
      },
    });
  });
}

const serverTime = () => new Date().toISOString();
const envelope = (data: unknown) => ({ ok: true, data, serverTime: serverTime() });

function location(capturedAt = serverTime(), receivedAt = capturedAt) {
  return {
    id: "location-1",
    source: "checkin",
    capturedAt,
    receivedAt,
    latitude: 60.162,
    longitude: 24.878,
    accuracyM: 18,
    altitudeM: null,
    speedMps: null,
    headingDeg: null,
  };
}

function session(overrides: Record<string, unknown> = {}) {
  const now = new Date();
  return {
    id: "session-1",
    status: "active",
    mode: "test",
    alertState: "none",
    boatName: "Koopa Troopa",
    boatModel: "My Helmsman 20",
    homePort: "NJK Koivusaari, Helsinki",
    routeNote: "Staying close to Helsinki shore",
    startedAt: now.toISOString(),
    expectedReturnAt: new Date(now.getTime() + 2 * 60 * 60_000).toISOString(),
    endedAt: null,
    checkinIntervalSeconds: 60,
    reminderLeadSeconds: 20,
    graceSeconds: 20,
    followupSeconds: 60,
    checkinCycle: 1,
    lastCheckinAt: now.toISOString(),
    nextCheckinDueAt: new Date(now.getTime() + 60_000).toISOString(),
    lastClientContactAt: now.toISOString(),
    lastLocationAt: now.toISOString(),
    firstAlertSentAt: null,
    followupAlertSentAt: null,
    resolvedAt: null,
    foregroundLocationEnabled: false,
    keepAwake: false,
    schedulerHealthy: true,
    schedulerHeartbeatAt: now.toISOString(),
    latestLocation: location(now.toISOString()),
    ...overrides,
  };
}

const config = {
  ownerDisplayName: "Tiago",
  timeZone: "Europe/Helsinki",
  homePort: "NJK Koivusaari, Helsinki",
  defaultRouteNote: "Staying close to Helsinki shore",
  boats: [
    { name: "Koopa Troopa", model: "My Helmsman 20" },
    { name: "Luigi", model: "Birdie 24" },
  ],
  defaults: {
    checkinIntervalSeconds: 1200,
    reminderLeadSeconds: 300,
    graceSeconds: 300,
    followupSeconds: 600,
    locationUploadSeconds: 60,
  },
  emergencyContact: { name: "Test Contact", maskedPhone: "+•••••••567" },
  emergencyNumbers: { maritimeRescue: "+3582941000", generalEmergency: "112" },
  liveAlertsEnabled: false,
  appVersion: "e2e",
  environment: "test",
};

const health = {
  d1Status: "reachable",
  schedulerHealthy: true,
  schedulerHeartbeatAt: serverTime(),
  schedulerAgeSeconds: 0,
  activeSessionCount: 0,
  appVersion: "e2e",
  environment: "test",
  liveAlertsEnabled: false,
  pushSubscriptionCount: 0,
};

const preflight = {
  canStartRealSession: false,
  canStartTestSession: true,
  hardBlocks: [{ code: "LIVE_ALERTS_DISABLED", message: "Live alerts disabled." }],
  warnings: [{ code: "PUSH_UNAVAILABLE", message: "Push unavailable." }],
  checks: {
    serverReachable: true,
    d1Reachable: true,
    schedulerHealthy: true,
    emergencyContactConfigured: true,
    smsProviderConfigured: true,
    pushConfigured: false,
    pushSubscriptionCount: 0,
  },
  schedulerHeartbeatAt: serverTime(),
  emergencyContactMasked: "+•••••••567",
  lastSuccessfulSmsTestAt: null,
};

async function fulfil(route: Route, data: unknown, status = 200): Promise<void> {
  await route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(envelope(data)),
  });
}

async function mockOwnerApi(
  page: Page,
  initialSession: ReturnType<typeof session> | null = null,
  rejectFirstInitialLocation = false,
) {
  let current = initialSession;
  let blockPreflight = false;
  let dropNextAcceptedCheckinResponse = false;
  let sessionCreateRequests = 0;
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    if (path === "/api/auth/session") {
      return fulfil(route, {
        authenticated: true,
        csrfToken: "e2e-csrf",
        device: {
          id: "device-1",
          label: "E2E iPhone",
          expiresAt: "2027-01-01T00:00:00Z",
          disclaimerAcceptedAt: "2026-01-01T00:00:00Z",
        },
      });
    }
    if (path === "/api/auth/disclaimer") {
      return fulfil(route, { disclaimerAcceptedAt: "2026-01-01T00:00:00Z" });
    }
    if (path === "/api/config") return fulfil(route, config);
    if (path === "/api/health")
      return fulfil(route, { ...health, activeSessionCount: current ? 1 : 0 });
    if (path === "/api/preflight") {
      return fulfil(
        route,
        blockPreflight
          ? {
              ...preflight,
              canStartTestSession: false,
              hardBlocks: [
                {
                  code: "SCHEDULER_STALE",
                  message: "The scheduler heartbeat became stale before submission.",
                },
              ],
              checks: { ...preflight.checks, schedulerHealthy: false },
              schedulerHeartbeatAt: new Date(Date.now() - 10 * 60_000).toISOString(),
            }
          : preflight,
      );
    }
    if (path === "/api/sessions/current") return fulfil(route, { session: current });
    if (path === "/api/sessions" && request.method() === "POST") {
      sessionCreateRequests += 1;
      const body = request.postDataJSON() as { initialLocation?: unknown };
      if (rejectFirstInitialLocation && body.initialLocation) {
        rejectFirstInitialLocation = false;
        return route.fulfill({
          status: 422,
          contentType: "application/json",
          body: JSON.stringify({
            ok: false,
            error: {
              code: "DEGRADED_CONFIRMATION_REQUIRED",
              message: "Explicit GPS warning confirmation is required.",
              details: ["GPS_UNAVAILABLE"],
            },
            serverTime: serverTime(),
          }),
        });
      }
      current = session(body.initialLocation ? {} : { latestLocation: null, lastLocationAt: null });
      return fulfil(
        route,
        {
          session: current,
          publicStatusUrl: "http://127.0.0.1:4173/s/e2e-private-token",
          locationUpdated: Boolean(body.initialLocation),
        },
        201,
      );
    }
    if (path.endsWith("/checkins") && request.method() === "POST" && current) {
      const acceptedAt = serverTime();
      current = {
        ...current,
        checkinCycle: Number(current.checkinCycle) + 1,
        lastCheckinAt: acceptedAt,
        lastClientContactAt: acceptedAt,
        nextCheckinDueAt: new Date(Date.now() + 60_000).toISOString(),
      };
      if (dropNextAcceptedCheckinResponse) {
        dropNextAcceptedCheckinResponse = false;
        return route.abort("connectionfailed");
      }
      return fulfil(route, { session: current, locationUpdated: false, idempotentReplay: false });
    }
    if (path.endsWith("/locations")) return fulfil(route, { session: current, accepted: true });
    if (path.endsWith("/end") && current) {
      current = { ...current, status: "ended", endedAt: serverTime(), nextCheckinDueAt: null };
      return fulfil(route, { session: current });
    }
    if (path.includes("/revoke-public-link")) {
      return fulfil(route, { revoked: true, publicStatusUrl: "http://127.0.0.1:4173/s/rotated" });
    }
    if (
      current &&
      path === `/api/sessions/${encodeURIComponent(String(current.id))}` &&
      request.method() === "GET"
    ) {
      return fulfil(route, { session: current });
    }
    return fulfil(route, {});
  });
  return {
    blockFuturePreflight() {
      blockPreflight = true;
    },
    dropNextCheckinResponseAfterCommit() {
      dropNextAcceptedCheckinResponse = true;
    },
    sessionCreateRequestCount() {
      return sessionCreateRequests;
    },
  };
}

test("normal test session starts only on server response, checks in, and ends safely", async ({
  page,
}) => {
  await installFreshTestGeolocation(page);
  await mockOwnerApi(page);
  await page.goto("/start-test");
  const readiness = page.getByRole("group", { name: "Manual readiness" });
  await expect(readiness).toBeVisible();
  for (const checkbox of await readiness.getByRole("checkbox").all()) await checkbox.check();
  await page
    .getByLabel("I understand and want to continue without confirmed push reminders.")
    .check();
  await page.getByRole("button", { name: "Start test session" }).click();
  await expect(page.getByRole("heading", { name: "Koopa Troopa" })).toBeVisible();
  await expect(page.getByText(/server deadline is authoritative/i)).toBeVisible();

  await page.getByRole("button", { name: "I’M OK" }).click();
  await expect(page.getByText(/Server accepted the check-in/)).toBeVisible();
  await page.getByRole("button", { name: "End sail safely" }).click();
  await page.getByRole("button", { name: "Confirm safe return" }).click();
  await expect(page.getByRole("heading", { name: "Sail ended safely" })).toBeVisible();
});

test("server-rejected GPS time requires degraded-start confirmation", async ({ page }) => {
  await installFreshTestGeolocation(page);
  await mockOwnerApi(page, null, true);
  await page.goto("/start-test");
  const readiness = page.getByRole("group", { name: "Manual readiness" });
  await expect(readiness).toBeVisible();
  for (const checkbox of await readiness.getByRole("checkbox").all()) await checkbox.check();
  await page
    .getByLabel("I understand and want to continue without confirmed push reminders.")
    .check();
  await page.getByRole("button", { name: "Start test session" }).click();
  await expect(page.getByText(/server rejected the initial GPS point/i)).toBeVisible();
  await page.getByLabel(/I understand the previous or absent location will remain/i).check();
  await page.getByRole("button", { name: "Start test session" }).click();
  await expect(page.getByRole("heading", { name: "Koopa Troopa" })).toBeVisible();
  await expect(page.getByText(/No location has been confirmed by the server/i)).toBeVisible();
});

test("fresh preflight blocks start when scheduler readiness changed after page load", async ({
  page,
}) => {
  await installFreshTestGeolocation(page);
  const api = await mockOwnerApi(page);
  await page.goto("/start-test");
  const readiness = page.getByRole("group", { name: "Manual readiness" });
  await expect(readiness).toBeVisible();
  for (const checkbox of await readiness.getByRole("checkbox").all()) await checkbox.check();
  await page
    .getByLabel("I understand and want to continue without confirmed push reminders.")
    .check();

  api.blockFuturePreflight();
  await page.getByRole("button", { name: "Start test session" }).click();

  await expect(page.getByText(/fresh server preflight blocked this test session/i)).toBeVisible();
  await expect(page.getByText(/scheduler heartbeat became stale/i)).toBeVisible();
  expect(api.sessionCreateRequestCount()).toBe(0);
});

test("offline check-in never produces a success state", async ({ page, context }) => {
  await mockOwnerApi(page, session());
  await page.goto("/active");
  await expect(page.getByRole("button", { name: "I’M OK" })).toBeVisible();
  await context.setOffline(true);
  await page.getByRole("button", { name: "I’M OK" }).click();
  await expect(page.getByText(/NOT CONFIRMED. The server timer was not reset/)).toBeVisible();
  await context.setOffline(false);
});

test("GPS denial still permits a server-confirmed timestamp check-in", async ({
  page,
  context,
}) => {
  await context.clearPermissions();
  await mockOwnerApi(page, session());
  await page.goto("/active");
  await page.getByRole("button", { name: "I’M OK" }).click();
  await expect(page.getByText(/Server accepted the check-in/)).toBeVisible();
  await expect(page.getByText(/previous location remains the last known position/i)).toBeVisible();
});

test("a lost check-in response is reconciled only after an authoritative newer cycle", async ({
  page,
}) => {
  const api = await mockOwnerApi(page, session());
  await page.goto("/active");
  await expect(page.getByRole("button", { name: "I’M OK" })).toBeVisible();
  api.dropNextCheckinResponseAfterCommit();

  await page.getByRole("button", { name: "I’M OK" }).click();

  await expect(page.getByText(/Server refresh confirmed a newer check-in/i)).toBeVisible();
  await expect(page.getByText(/NOT CONFIRMED/i)).toHaveCount(0);
});

test("responder uses a conservative location age despite client clock skew", async ({ page }) => {
  const capturedAt = new Date(Date.now() + 4 * 60_000).toISOString();
  const receivedAt = new Date(Date.now() - 10 * 60_000).toISOString();
  const publicSession = session({
    alertState: "missed",
    firstAlertSentAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    alertStartedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    latestLocation: location(capturedAt, receivedAt),
  });
  await page.route("**/api/public/s/e2e-token", (route) =>
    fulfil(route, {
      session: publicSession,
      state: "missed",
      ownerDisplayName: "Tiago",
      ownerPhone: "+358401234567",
      locations: [location(capturedAt, receivedAt)],
      emergencyNumbers: { maritimeRescue: "+3582941000", generalEmergency: "112" },
    }),
  );
  await page.route("https://*.tile.openstreetmap.org/**", (route) => route.abort());
  await page.goto("/s/e2e-token");
  await expect(page.getByRole("heading", { name: "Tiago — missed check-in" })).toBeVisible();
  await expect(page.locator(".responder-state--missed")).toBeVisible();
  await expect(page.getByText(/last successfully transmitted position/i).first()).toBeVisible();
  await expect(page.locator(".location-age")).toHaveText(/Location age: 10 minutes ago/i);
  await expect(page.locator(".location-age")).not.toContainText(/just now/i);
  await expect(page.getByText(/accuracy.*18 m/i)).toBeVisible();
  await expect(page.getByRole("link", { name: "Call 112" })).toHaveAttribute("href", "tel:112");
  await expect(page.getByRole("button", { name: /I’M OK|End sail/i })).toHaveCount(0);
});
