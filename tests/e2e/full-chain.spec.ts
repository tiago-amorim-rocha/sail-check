import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

async function installFreshTestGeolocation(page: Page): Promise<void> {
  await page.addInitScript(() => {
    let nextWatchId = 1;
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
          const id = nextWatchId++;
          queueMicrotask(() => success(currentPosition() as GeolocationPosition));
          return id;
        },
        clearWatch() {},
      },
    });
  });
}

type JsonRecord = Record<string, unknown>;

async function runLocalScheduler(
  request: APIRequestContext,
  scheduledTime = Date.now(),
): Promise<void> {
  const response = await request.get(
    `/cdn-cgi/handler/scheduled?cron=*+*+*+*+*&time=${scheduledTime}&format=json`,
  );
  expect(response.ok(), await response.text()).toBe(true);
}

async function ownerApi<T>(
  page: Page,
  path: string,
  method: "GET" | "POST" | "DELETE" = "GET",
  body?: unknown,
): Promise<T> {
  return page.evaluate(
    async ({ path: requestPath, method: requestMethod, body: requestBody }) => {
      const sessionResponse = await fetch("/api/auth/session", {
        credentials: "same-origin",
        cache: "no-store",
        headers: { Accept: "application/json" },
      });
      const sessionEnvelope = (await sessionResponse.json()) as {
        ok: boolean;
        data?: { authenticated?: boolean; csrfToken?: string };
      };
      if (!sessionEnvelope.ok || !sessionEnvelope.data?.authenticated) {
        throw new Error("The browser test does not have an authenticated device session.");
      }
      const headers = new Headers({ Accept: "application/json" });
      if (requestMethod !== "GET") {
        headers.set("Content-Type", "application/json");
        headers.set("X-CSRF-Token", sessionEnvelope.data.csrfToken ?? "");
      }
      const response = await fetch(requestPath, {
        method: requestMethod,
        credentials: "same-origin",
        cache: "no-store",
        headers,
        ...(requestBody === undefined ? {} : { body: JSON.stringify(requestBody) }),
      });
      const envelope = (await response.json()) as {
        ok: boolean;
        data?: unknown;
        error?: { code?: string; message?: string };
      };
      if (!response.ok || !envelope.ok) {
        throw new Error(
          `${envelope.error?.code ?? response.status}: ${envelope.error?.message ?? "API request failed"}`,
        );
      }
      return envelope.data;
    },
    { path, method, body },
  ) as Promise<T>;
}

test("full local Worker, D1, scheduler, mock SMS, resolution, and responder chain", async ({
  page,
  request,
  context,
}) => {
  test.setTimeout(60_000);
  await page.setExtraHTTPHeaders({
    "CF-Connecting-IP": `198.51.100.${(Date.now() % 200) + 1}`,
  });
  await installFreshTestGeolocation(page);
  await runLocalScheduler(request);
  await page.goto("/");

  await page.getByLabel("Bootstrap access code").fill("local-only-bootstrap-code-6cf1744f3b42");
  await page.getByLabel("Device label").fill("Playwright full-chain device");
  await page.getByRole("button", { name: "Authorise this device" }).click();

  await expect(
    page.getByRole("heading", { name: "Prepare SailCheck before relying on it" }),
  ).toBeVisible();
  await page
    .getByLabel(
      /I understand the safety limits and that the displayed map contains only transmitted positions/i,
    )
    .check();
  await page.getByRole("button", { name: "Continue to SailCheck" }).click();
  await expect(page.getByRole("button", { name: "Continue to SailCheck" })).toHaveCount(0);

  const stale = await ownerApi<{ session: { id: string } | null }>(page, "/api/sessions/current");
  if (stale.session) {
    await ownerApi(page, `/api/sessions/${encodeURIComponent(stale.session.id)}/end`, "POST", {
      notifyContact: true,
    });
    await runLocalScheduler(request);
  }

  await page.goto("/start-test");
  await expect(
    page.getByText(/configured selected contact channels may send test notifications/i),
  ).toBeVisible();
  const readiness = page.getByRole("group", { name: "Manual readiness" });
  for (const checkbox of await readiness.getByRole("checkbox").all()) await checkbox.check();
  await page
    .getByLabel("I understand and want to continue without confirmed push reminders.")
    .check();
  await page.getByRole("button", { name: "Start test session" }).click();

  await expect(page.getByRole("button", { name: "I’M OK" })).toBeVisible();
  await expect(page.getByText(/server deadline is authoritative/i)).toBeVisible();
  const responderLink = await page
    .getByRole("link", { name: "Open private responder page" })
    .getAttribute("href");
  expect(responderLink).toMatch(/^http:\/\/localhost:4173\/s\/[A-Za-z0-9._~-]+$/);

  const active = await ownerApi<{
    session: {
      id: string;
      nextCheckinDueAt: string;
      graceSeconds: number;
      latestLocation: { accuracyM: number } | null;
    };
  }>(page, "/api/sessions/current");
  expect(active.session.latestLocation?.accuracyM).toBeGreaterThan(0);
  const missedAt =
    Date.parse(active.session.nextCheckinDueAt) + active.session.graceSeconds * 1_000 + 1_000;
  await runLocalScheduler(request, missedAt);

  const missed = await ownerApi<{
    session: { alertState: string; firstAlertSentAt: string | null; alertStartedAt: string | null };
  }>(page, `/api/sessions/${encodeURIComponent(active.session.id)}`);
  expect(missed.session.alertState).toBe("missed");
  expect(missed.session.firstAlertSentAt).not.toBeNull();
  expect(missed.session.alertStartedAt).not.toBeNull();

  await context.route("https://*.tile.openstreetmap.org/**", (route) => route.abort());
  const responder = await context.newPage();
  await responder.goto(responderLink ?? "about:blank");
  await expect(responder.getByRole("heading", { name: "Tiago — missed check-in" })).toBeVisible();
  await expect(responder.getByText(/Alert began/i)).toBeVisible();
  await expect(responder.locator(".location-age")).toContainText(/Location age: (just now|\d+)/i);
  await expect(
    responder.locator('[aria-labelledby="position-title"]').getByText(/Server received/i),
  ).toBeVisible();
  await expect(responder.getByText(/Accuracy.*m/i)).toBeVisible();
  await expect(responder.getByRole("button", { name: /I’M OK|End sail/i })).toHaveCount(0);
  await responder.close();

  await page.reload();
  await expect(page.getByText(/Check-in missed/i)).toBeVisible();
  await context.clearPermissions();
  await context.setGeolocation(null);
  await page.getByRole("button", { name: "I’M OK" }).click();
  await expect(page.getByText(/Server accepted the check-in/)).toBeVisible({ timeout: 15_000 });
  await runLocalScheduler(request);

  const health = await ownerApi<{
    latestAlertDelivery: JsonRecord | null;
  }>(page, "/api/health");
  expect(health.latestAlertDelivery?.alert_type).toBe("resolution");
  expect(health.latestAlertDelivery?.status).toBe("accepted");

  await page.getByRole("button", { name: "End sail safely" }).click();
  await page.getByRole("button", { name: "Confirm safe return" }).click();
  await expect(page.getByRole("heading", { name: "Sail ended safely" })).toBeVisible();
  await page.getByRole("button", { name: "Delete this completed session data" }).click();
  await page.getByRole("button", { name: "Permanently delete data" }).click();
  await expect(page.getByText(/server confirmed permanent deletion/i)).toBeVisible();

  const afterDelete = await ownerApi<{ session: unknown | null }>(page, "/api/sessions/current");
  expect(afterDelete.session).toBeNull();
});
