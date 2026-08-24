import { expect, test, type Page, type Route } from "@playwright/test";

type ApiCall = {
  path: string;
  method: string;
  csrf: string | undefined;
  body: unknown;
};

function envelope(data: unknown) {
  return { ok: true, data, serverTime: new Date().toISOString() };
}

async function installContactPushBrowserMocks(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const trackedWindow = window as typeof window & { contactPermissionRequests: number };
    trackedWindow.contactPermissionRequests = 0;

    const nativeMatchMedia = window.matchMedia.bind(window);
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: (query: string) => {
        if (query !== "(display-mode: standalone)") return nativeMatchMedia(query);
        return {
          matches: true,
          media: query,
          onchange: null,
          addListener() {},
          removeListener() {},
          addEventListener() {},
          removeEventListener() {},
          dispatchEvent: () => true,
        };
      },
    });

    let notificationPermission: NotificationPermission = "default";
    Object.defineProperty(window, "Notification", {
      configurable: true,
      value: {
        get permission() {
          return notificationPermission;
        },
        async requestPermission() {
          trackedWindow.contactPermissionRequests += 1;
          notificationPermission = "granted";
          return notificationPermission;
        },
      },
    });
    Object.defineProperty(window, "PushManager", {
      configurable: true,
      value: class ContactPushManager {},
    });

    const endpoint = "https://push.example.test/contact-browser";
    const p256dh = new Uint8Array(65).fill(7).buffer;
    const auth = new Uint8Array(16).fill(9).buffer;
    const applicationServerKey = new Uint8Array(65).fill(5);
    applicationServerKey[0] = 4;
    let subscribed = false;
    const subscription = {
      endpoint,
      options: { applicationServerKey: applicationServerKey.buffer, userVisibleOnly: true },
      async unsubscribe() {
        subscribed = false;
        return true;
      },
      getKey(name: string) {
        return name === "p256dh" ? p256dh : name === "auth" ? auth : null;
      },
    };
    const registration = {
      pushManager: {
        async getSubscription() {
          return subscribed ? subscription : null;
        },
        async subscribe() {
          subscribed = true;
          return subscription;
        },
      },
    };
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: {
        ready: Promise.resolve(registration),
        async register() {
          return registration;
        },
      },
    });
  });
}

async function fulfill(route: Route, data: unknown, status = 200): Promise<void> {
  await route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(envelope(data)),
  });
}

test("contact setup bypasses owner auth, enrolls, verifies push, and explicitly confirms a test", async ({
  page,
}) => {
  await installContactPushBrowserMocks(page);
  const calls: ApiCall[] = [];
  let ownerSessionRequests = 0;
  let confirmRequests = 0;
  const csrfToken = "contact-csrf-token";
  const confirmedAt = "2026-08-24T20:45:00.000Z";
  const pairingToken = "p".repeat(43);
  const setupUrl = `http://localhost:4173/contact-setup#pair=${pairingToken}`;
  const testDeliveryId = "8f9e94b2-5fe8-4bc1-9b55-97e44622f31a";

  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const postData = request.postData();
    const body = postData ? (JSON.parse(postData) as unknown) : undefined;
    calls.push({
      path,
      method: request.method(),
      csrf: request.headers()["x-csrf-token"],
      body,
    });

    if (path === "/api/auth/session") {
      ownerSessionRequests += 1;
      await fulfill(route, { authenticated: false });
      return;
    }
    if (path === "/api/contact/session") {
      await fulfill(route, { authenticated: false });
      return;
    }
    if (path === "/api/contact/enroll") {
      await fulfill(route, {
        authenticated: true,
        csrfToken,
        device: {
          id: "contact-device-1",
          label: "Wife's iPhone",
          createdAt: "2026-08-24T20:30:00.000Z",
          expiresAt: "2027-02-20T20:30:00.000Z",
          lastSeenAt: "2026-08-24T20:30:00.000Z",
        },
      });
      return;
    }
    if (path === "/api/contact/push/public-key") {
      await fulfill(route, {
        publicKey:
          "BAUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQU",
      });
      return;
    }
    if (path === "/api/contact/push/subscriptions") {
      await fulfill(route, { id: "contact-subscription-1", subscribed: true }, 201);
      return;
    }
    if (path === "/api/contact/push/subscriptions/verify") {
      await fulfill(route, { registered: true });
      return;
    }
    if (path === `/api/contact/push/tests/${testDeliveryId}/confirm`) {
      confirmRequests += 1;
      await fulfill(route, { confirmed: true, confirmedAt });
      return;
    }
    if (path === "/api/contact/logout") {
      await fulfill(route, { loggedOut: true });
      return;
    }
    await fulfill(route, { message: "Unexpected mocked endpoint" }, 500);
  });

  await page.goto(`/contact-setup#test=${testDeliveryId}`);

  await expect(page).toHaveURL(/\/contact-setup$/u);
  await expect(
    page.getByRole("heading", { name: "Receive SailCheck safety alerts" }),
  ).toBeVisible();
  await page.getByLabel("One-time pairing code").fill(setupUrl);
  expect(ownerSessionRequests).toBe(0);
  expect(confirmRequests).toBe(0);

  await page.getByLabel("Device label").fill("Wife's iPhone");
  await page.getByRole("button", { name: "Pair emergency-contact device" }).click();
  await expect(page.getByText("Server-confirmed contact session")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Confirm this test notification" })).toBeVisible();

  const enrollment = calls.find((call) => call.path === "/api/contact/enroll");
  expect(enrollment).toMatchObject({
    method: "POST",
    csrf: undefined,
    body: { pairingToken, deviceLabel: "Wife's iPhone" },
  });
  expect(confirmRequests).toBe(0);

  await page.getByRole("button", { name: "I received this TEST notification" }).click();
  await expect(page.getByText(/server confirmed test-notification receipt/i)).toBeVisible();
  expect(confirmRequests).toBe(1);
  expect(
    calls.find((call) => call.path === `/api/contact/push/tests/${testDeliveryId}/confirm`),
  ).toMatchObject({ method: "POST", csrf: csrfToken, body: {} });

  expect(
    await page.evaluate(
      () =>
        (window as typeof window & { contactPermissionRequests: number }).contactPermissionRequests,
    ),
  ).toBe(0);
  await page.getByRole("button", { name: "Enable contact notifications" }).click();
  await expect(page.getByText("Server verified")).toBeVisible();
  expect(
    await page.evaluate(
      () =>
        (window as typeof window & { contactPermissionRequests: number }).contactPermissionRequests,
    ),
  ).toBe(1);

  for (const path of [
    "/api/contact/push/subscriptions",
    "/api/contact/push/subscriptions/verify",
  ]) {
    expect(calls.find((call) => call.path === path)).toMatchObject({
      method: "POST",
      csrf: csrfToken,
    });
  }

  page.once("dialog", async (dialog) => {
    expect(dialog.message()).toContain("only push alert path");
    await dialog.accept();
  });
  await page.getByRole("button", { name: "Log out contact device" }).click();
  await expect(page.getByRole("heading", { name: "Pair this device" })).toBeVisible();
  expect(calls.find((call) => call.path === "/api/contact/logout")).toMatchObject({
    method: "POST",
    csrf: csrfToken,
    body: {},
  });
});

test("contact pairing is not consumed outside the installed app", async ({ page }) => {
  const pairingToken = "r".repeat(43);
  let enrollmentRequests = 0;
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/contact/session") {
      await fulfill(route, { authenticated: false });
      return;
    }
    if (path === "/api/contact/enroll") {
      enrollmentRequests += 1;
      await fulfill(route, {}, 500);
      return;
    }
    await fulfill(route, {}, 500);
  });

  await page.goto("/contact-setup");
  await page
    .getByLabel("One-time pairing code")
    .fill(`http://localhost:4173/contact-setup#pair=${pairingToken}`);
  await expect(page.getByRole("button", { name: "Pair emergency-contact device" })).toBeDisabled();
  expect(enrollmentRequests).toBe(0);
});

test("an installed contact relaunch at root redirects to its separate contact session", async ({
  page,
}) => {
  let ownerChecks = 0;
  let contactChecks = 0;
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/auth/session") {
      ownerChecks += 1;
      await fulfill(route, { authenticated: false });
      return;
    }
    if (path === "/api/contact/session") {
      contactChecks += 1;
      await fulfill(route, {
        authenticated: true,
        csrfToken: "contact-csrf",
        device: {
          id: "contact-device",
          label: "Contact Home Screen app",
          createdAt: "2026-08-24T20:00:00.000Z",
          expiresAt: "2027-02-20T20:00:00.000Z",
          lastSeenAt: "2026-08-24T20:00:00.000Z",
        },
      });
      return;
    }
    await fulfill(route, {}, 500);
  });

  await page.goto("/");
  await expect(page).toHaveURL(/\/contact-setup$/u);
  await expect(page.getByRole("heading", { name: "Contact Home Screen app" })).toBeVisible();
  expect(ownerChecks).toBeGreaterThanOrEqual(1);
  expect(contactChecks).toBeGreaterThanOrEqual(2);
});

test("owner authentication takes precedence when both role cookies exist", async ({ page }) => {
  let contactChecks = 0;
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/auth/session") {
      await fulfill(route, {
        authenticated: true,
        csrfToken: "owner-csrf",
        device: {
          id: "owner-device",
          label: "Owner iPhone",
          expiresAt: "2027-02-20T20:00:00.000Z",
          disclaimerAcceptedAt: "2026-08-24T20:00:00.000Z",
        },
      });
      return;
    }
    if (path === "/api/contact/session") {
      contactChecks += 1;
      await fulfill(route, { authenticated: true, csrfToken: "contact-csrf" });
      return;
    }
    if (path === "/api/config") {
      await fulfill(route, {
        ownerDisplayName: "Tiago",
        emergencyContact: { name: "Contact", maskedPhone: "+••••123" },
        emergencyContactChannels: "push",
      });
      return;
    }
    if (path === "/api/health") {
      await fulfill(route, { d1Status: "reachable", schedulerHealthy: true });
      return;
    }
    if (path === "/api/preflight") {
      await fulfill(route, {
        canStartRealSession: false,
        canStartTestSession: false,
        checks: {},
        hardBlocks: [],
        warnings: [],
      });
      return;
    }
    if (path === "/api/sessions/current") {
      await fulfill(route, { session: null });
      return;
    }
    await fulfill(route, {}, 500);
  });

  await page.goto("/");
  await expect(page.getByRole("heading", { name: /Ready when you are, Tiago/i })).toBeVisible();
  await expect(page).toHaveURL(/\/$/u);
  expect(contactChecks).toBe(0);
});
