import { expect, test, type Route } from "@playwright/test";

const envelope = (data: unknown) => ({ ok: true, data, serverTime: new Date().toISOString() });

async function fulfill(route: Route, data: unknown, status = 200): Promise<void> {
  await route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(envelope(data)),
  });
}

test("owner creates a contact invite, sees sanitized readiness, tests without false receipt, and revokes", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const trackedWindow = window as typeof window & { copiedContactInvitation: string | null };
    trackedWindow.copiedContactInvitation = null;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        async writeText(value: string) {
          trackedWindow.copiedContactInvitation = value;
        },
      },
    });
  });

  const pairingToken = "q".repeat(43);
  const setupUrl = `http://localhost:4173/contact-setup#pair=${pairingToken}`;
  let contactDevices = [
    {
      id: "contact-device-1",
      label: "Contact iPhone",
      createdAt: "2026-08-24T20:00:00.000Z",
      expiresAt: "2027-02-20T20:00:00.000Z",
      lastSeenAt: "2026-08-24T20:10:00.000Z",
      subscriptionCount: 1,
      lastPushSuccessAt: "2026-08-24T20:15:00.000Z",
      lastConfirmedTestAt: null,
      endpoint: "https://private-push-endpoint.invalid/secret",
      authSecret: "must-not-render",
    },
  ];
  const mutationCsrf: Array<string | undefined> = [];

  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() !== "GET") mutationCsrf.push(request.headers()["x-csrf-token"]);
    if (path === "/api/auth/session") {
      await fulfill(route, {
        authenticated: true,
        csrfToken: "owner-csrf",
        device: {
          id: "owner-device",
          label: "Owner iPhone",
          expiresAt: "2027-02-20T20:00:00.000Z",
          disclaimerAcceptedAt: "2026-08-24T19:00:00.000Z",
        },
      });
      return;
    }
    if (path === "/api/config") {
      await fulfill(route, {
        ownerDisplayName: "Tiago",
        emergencyContact: {
          name: "Emergency contact",
          maskedPhone: "+••••123",
          channels: "push",
        },
        liveAlertsEnabled: false,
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
        canStartTestSession: true,
        checks: {
          schedulerHealthy: true,
          emergencyContactConfigured: true,
          contactChannelsValid: true,
          contactPushConfigured: true,
          contactPushSubscriptionCount: contactDevices.length,
          contactPushTestConfirmed: false,
          realContactAlertPathReady: false,
          testContactAlertPathReady: true,
        },
        hardBlocks: [
          {
            code: "CONTACT_PUSH_TEST_STALE",
            message: "The contact has not explicitly confirmed a current push test.",
          },
        ],
        warnings: [],
        lastConfirmedContactPushTestAt: null,
      });
      return;
    }
    if (path === "/api/sessions/current") {
      await fulfill(route, { session: null });
      return;
    }
    if (path === "/api/auth/devices") {
      await fulfill(route, [
        {
          id: "owner-device",
          label: "Owner iPhone",
          expiresAt: "2027-02-20T20:00:00.000Z",
          lastSeenAt: "2026-08-24T20:00:00.000Z",
          current: true,
        },
      ]);
      return;
    }
    if (path === "/api/contact/devices" && request.method() === "GET") {
      await fulfill(route, { devices: contactDevices });
      return;
    }
    if (path === "/api/contact/invitations") {
      await fulfill(
        route,
        {
          pairingToken,
          setupUrl,
          expiresAt: "2026-08-24T20:30:00.000Z",
        },
        201,
      );
      return;
    }
    if (path === "/api/contact/push/tests") {
      await fulfill(route, {
        clientRequestId: crypto.randomUUID(),
        acceptedByPushService: false,
        confirmed: false,
        provider: "mock",
        deliveries: [{ id: "delivery-1", status: "accepted" }],
      });
      return;
    }
    if (path === "/api/contact/devices/contact-device-1" && request.method() === "DELETE") {
      contactDevices = [];
      await fulfill(route, { revoked: true });
      return;
    }
    await fulfill(route, {}, 500);
  });

  await page.goto("/settings");
  await expect(page.getByText("Emergency-contact Web Push only")).toBeVisible();
  await expect(page.getByText("Contact iPhone")).toBeVisible();
  await expect(page.getByText(/never confirmed by this contact/i)).toBeVisible();
  await expect(page.getByText("must-not-render")).toHaveCount(0);
  await expect(page.getByText(/private-push-endpoint/i)).toHaveCount(0);

  await page.getByRole("button", { name: "Create one-time setup URL" }).click();
  await expect(page.getByLabel("One-time contact setup URL")).toHaveValue(setupUrl);
  await expect(page.getByLabel("One-time pairing code")).toHaveValue(pairingToken);
  await page.getByRole("button", { name: "Copy one-time setup URL" }).click();
  await expect(page.getByText(/one-time setup URL was copied/i)).toBeVisible();
  expect(
    await page.evaluate(
      () =>
        (window as typeof window & { copiedContactInvitation: string | null })
          .copiedContactInvitation,
    ),
  ).toBe(setupUrl);
  await page.getByRole("button", { name: "Copy one-time pairing code" }).click();
  await expect(page.getByText(/one-time pairing code was copied/i)).toBeVisible();
  expect(
    await page.evaluate(
      () =>
        (window as typeof window & { copiedContactInvitation: string | null })
          .copiedContactInvitation,
    ),
  ).toBe(pairingToken);

  await page.getByRole("button", { name: "Send TEST push" }).click();
  await expect(page.getByText(/mock path processed 1 test deliver(?:y|ies)/i)).toBeVisible();
  await expect(page.getByText(/server reports explicit contact confirmation/i)).toHaveCount(0);

  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Revoke contact device" }).click();
  await expect(page.getByText(/No active paired emergency-contact device/i)).toBeVisible();
  expect(mutationCsrf.every((value) => value === "owner-csrf")).toBe(true);
});
