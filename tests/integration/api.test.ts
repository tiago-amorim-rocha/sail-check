import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { ApiEnvelope, SessionView } from "../../src/shared/types/api";
import { getLatestLocation, listLocations } from "../../src/worker/db/sessions";
import type { Env } from "../../src/worker/env";
import { app } from "../../src/worker/routes/app";
import { buildTwilioSignature } from "../../src/worker/security/twilio-signature";
import { buildPreflight } from "../../src/worker/services/preflight";
import { uploadLocation } from "../../src/worker/services/sessions";

const origin = "https://sailcheck.test";
const testEnv = env as unknown as Env;

type Auth = { cookie: string; csrf: string };

async function request(path: string, init: RequestInit = {}): Promise<Response> {
  return app.request(`${origin}${path}`, init, testEnv);
}

async function bootstrap(acceptDisclaimer = true): Promise<Auth> {
  const response = await request("/api/auth/bootstrap", {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({
      code: "test-bootstrap-secret-at-least-32-bytes-long",
      deviceLabel: "Integration iPhone",
    }),
  });
  expect(response.status).toBe(201);
  const payload = (await response.json()) as ApiEnvelope<{ csrfToken: string }>;
  if (!payload.ok) throw new Error(payload.error.message);
  const cookie = response.headers.get("set-cookie")?.split(";", 1)[0];
  if (!cookie) throw new Error("Missing session cookie");
  const auth = { cookie, csrf: payload.data.csrfToken };
  if (acceptDisclaimer) {
    const accepted = await request("/api/auth/disclaimer", {
      method: "POST",
      headers: authHeaders(auth, true),
      body: "{}",
    });
    expect(accepted.status).toBe(200);
  }
  return auth;
}

function authHeaders(auth: Auth, mutation = false): Record<string, string> {
  return {
    Cookie: auth.cookie,
    Origin: origin,
    ...(mutation ? { "Content-Type": "application/json", "X-CSRF-Token": auth.csrf } : {}),
  };
}

async function freshHeartbeat(): Promise<void> {
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO system_health(key, value, updated_at) VALUES ('scheduler_last_success_at', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  )
    .bind(now, now)
    .run();
}

function startBody() {
  return {
    boatName: "Koopa Troopa",
    boatModel: "My Helmsman 20",
    homePort: "NJK Koivusaari, Helsinki",
    routeNote: "Staying close to Helsinki shore",
    expectedReturnAt: new Date(Date.now() + 2 * 60 * 60_000).toISOString(),
    checkinIntervalSeconds: 60,
    graceSeconds: 20,
    foregroundLocationEnabled: true,
    keepAwake: false,
    testMode: true,
    notifyContactAtStart: false,
    acknowledgedWarnings: ["MOCK_ALERTS", "PUSH_UNAVAILABLE"],
    initialLocation: {
      latitude: 60.162,
      longitude: 24.878,
      accuracyM: 12,
      capturedAt: new Date().toISOString(),
    },
  };
}

describe("owner API vertical slice", () => {
  beforeEach(async () => {
    await freshHeartbeat();
  });

  it("authenticates with an HttpOnly cookie and records disclaimer acceptance only on consent", async () => {
    const auth = await bootstrap(false);
    expect(auth.cookie).toContain("sailcheck_session_dev=");
    const beforeResponse = await request("/api/auth/session", { headers: authHeaders(auth) });
    const before = (await beforeResponse.json()) as ApiEnvelope<{
      device: { disclaimerAcceptedAt: string | null };
    }>;
    expect(before.ok && before.data.device.disclaimerAcceptedAt).toBeNull();
    const blockedStart = await request("/api/sessions", {
      method: "POST",
      headers: authHeaders(auth, true),
      body: JSON.stringify(startBody()),
    });
    expect(blockedStart.status).toBe(409);

    const acceptance = await request("/api/auth/disclaimer", {
      method: "POST",
      headers: authHeaders(auth, true),
      body: "{}",
    });
    expect(acceptance.status).toBe(200);
    const response = await request("/api/auth/session", { headers: authHeaders(auth) });
    const payload = (await response.json()) as ApiEnvelope<Record<string, unknown>>;
    expect(payload.ok).toBe(true);
    expect(JSON.stringify(payload)).toContain("disclaimerAcceptedAt");
    expect(JSON.stringify(payload)).not.toContain("token_hash");
    expect(JSON.stringify(payload)).not.toContain("test-bootstrap-secret");
  });

  it("rejects invalid authentication, missing CSRF, and invalid bodies", async () => {
    const unauthenticated = await request("/api/sessions/current");
    expect(unauthenticated.status).toBe(401);
    const auth = await bootstrap();
    const noCsrf = await request("/api/sessions", {
      method: "POST",
      headers: { Cookie: auth.cookie, Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify(startBody()),
    });
    expect(noCsrf.status).toBe(403);
    const invalid = await request("/api/sessions", {
      method: "POST",
      headers: authHeaders(auth, true),
      body: JSON.stringify({ boatName: "Only one field" }),
    });
    expect(invalid.status).toBe(422);
  });

  it("rate-limits repeated bootstrap failures", async () => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const response = await request("/api/auth/bootstrap", {
        method: "POST",
        headers: {
          Origin: origin,
          "Content-Type": "application/json",
          "CF-Connecting-IP": "203.0.113.44",
        },
        body: JSON.stringify({
          code: "wrong-bootstrap-secret-with-enough-length",
          deviceLabel: "Rate limit probe",
        }),
      });
      expect(response.status).toBe(401);
    }
    const blocked = await request("/api/auth/bootstrap", {
      method: "POST",
      headers: {
        Origin: origin,
        "Content-Type": "application/json",
        "CF-Connecting-IP": "203.0.113.44",
      },
      body: JSON.stringify({
        code: "wrong-bootstrap-secret-with-enough-length",
        deviceLabel: "Rate limit probe",
      }),
    });
    expect(blocked.status).toBe(429);
  });

  it("does not reassign a push endpoint until its active owner revokes it", async () => {
    const firstAuth = await bootstrap();
    const subscription = {
      endpoint: "https://push.example.test/shared-endpoint",
      p256dh: "p256dh-value-at-least-twenty-characters",
      authSecret: "auth-secret",
    };
    const firstResponse = await request("/api/push/subscriptions", {
      method: "POST",
      headers: authHeaders(firstAuth, true),
      body: JSON.stringify(subscription),
    });
    const first = (await firstResponse.json()) as ApiEnvelope<{ id: string }>;
    if (!first.ok) throw new Error(first.error.message);
    const firstVerified = await request("/api/push/subscriptions/verify", {
      method: "POST",
      headers: authHeaders(firstAuth, true),
      body: JSON.stringify({ endpoint: subscription.endpoint }),
    });
    const firstVerification = (await firstVerified.json()) as ApiEnvelope<{
      registered: boolean;
    }>;
    expect(firstVerification.ok && firstVerification.data.registered).toBe(true);

    const secondAuth = await bootstrap();
    const secondResponse = await request("/api/push/subscriptions", {
      method: "POST",
      headers: authHeaders(secondAuth, true),
      body: JSON.stringify(subscription),
    });
    expect(secondResponse.status).toBe(409);
    const oldDeviceVerification = (await (
      await request("/api/push/subscriptions/verify", {
        method: "POST",
        headers: authHeaders(firstAuth, true),
        body: JSON.stringify({ endpoint: subscription.endpoint }),
      })
    ).json()) as ApiEnvelope<{ registered: boolean }>;
    expect(oldDeviceVerification.ok && oldDeviceVerification.data.registered).toBe(true);
    const currentDeviceVerification = (await (
      await request("/api/push/subscriptions/verify", {
        method: "POST",
        headers: authHeaders(secondAuth, true),
        body: JSON.stringify({ endpoint: subscription.endpoint }),
      })
    ).json()) as ApiEnvelope<{ registered: boolean }>;
    expect(currentDeviceVerification.ok && currentDeviceVerification.data.registered).toBe(false);

    const revoked = await request(`/api/push/subscriptions/${first.data.id}`, {
      method: "DELETE",
      headers: authHeaders(firstAuth, true),
      body: "{}",
    });
    expect(revoked.status).toBe(200);

    const reassignedResponse = await request("/api/push/subscriptions", {
      method: "POST",
      headers: authHeaders(secondAuth, true),
      body: JSON.stringify(subscription),
    });
    const reassigned = (await reassignedResponse.json()) as ApiEnvelope<{ id: string }>;
    expect(reassigned.ok && reassigned.data.id).toBe(first.data.id);
  });

  it("makes a retried test-alert request idempotent", async () => {
    const auth = await bootstrap();
    const clientRequestId = crypto.randomUUID();
    const init = {
      method: "POST",
      headers: authHeaders(auth, true),
      body: JSON.stringify({ clientRequestId }),
    };
    const firstResponse = await request("/api/alerts/test", init);
    expect(firstResponse.status).toBe(200);
    const first = (await firstResponse.json()) as ApiEnvelope<{
      acceptedAt: string;
      idempotentReplay: boolean;
    }>;
    expect(first.ok && first.data.idempotentReplay).toBe(false);

    const replayResponse = await request("/api/alerts/test", init);
    const replay = (await replayResponse.json()) as ApiEnvelope<{
      acceptedAt: string;
      idempotentReplay: boolean;
    }>;
    expect(replay.ok && replay.data.idempotentReplay).toBe(true);
    expect(replay.ok && first.ok && replay.data.acceptedAt).toBe(
      first.ok ? first.data.acceptedAt : "",
    );
    const rows = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM test_alert_requests WHERE client_request_id = ?",
    )
      .bind(clientRequestId)
      .first<{ count: number }>();
    expect(rows?.count).toBe(1);
  });

  it("starts, idempotently checks in without GPS, uploads location, and ends", async () => {
    const auth = await bootstrap();
    const start = await request("/api/sessions", {
      method: "POST",
      headers: authHeaders(auth, true),
      body: JSON.stringify(startBody()),
    });
    expect(start.status).toBe(201);
    const started = (await start.json()) as ApiEnvelope<{
      session: SessionView & {
        contactSmsRecipientMasked: string | null;
        contactPushRecipientCount: number;
      };
      publicStatusUrl: string;
    }>;
    if (!started.ok) throw new Error(started.error.message);
    expect(started.data.session.contactSmsRecipientMasked).toMatch(/^\+•+\d{3}$/u);
    expect(started.data.session.contactPushRecipientCount).toBe(0);
    expect(started.data.session.checkinCycle).toBe(1);
    expect(started.data.session.latestLocation?.accuracyM).toBe(12);

    const duplicateStart = await request("/api/sessions", {
      method: "POST",
      headers: authHeaders(auth, true),
      body: JSON.stringify(startBody()),
    });
    expect(duplicateStart.status).toBe(409);

    const clientRequestId = crypto.randomUUID();
    const checkinInit = {
      method: "POST",
      headers: authHeaders(auth, true),
      body: JSON.stringify({ clientRequestId }),
    };
    const checkin = await request(`/api/sessions/${started.data.session.id}/checkins`, checkinInit);
    expect(checkin.status).toBe(200);
    const checked = (await checkin.json()) as ApiEnvelope<{
      session: SessionView;
      locationUpdated: boolean;
    }>;
    if (!checked.ok) throw new Error(checked.error.message);
    expect(checked.data.session.checkinCycle).toBe(2);
    expect(checked.data.locationUpdated).toBe(false);
    expect(checked.data.session.latestLocation?.receivedAt).toBe(
      started.data.session.latestLocation?.receivedAt,
    );

    const replay = await request(`/api/sessions/${started.data.session.id}/checkins`, checkinInit);
    const replayed = (await replay.json()) as ApiEnvelope<{ session: SessionView }>;
    expect(replayed.ok && replayed.data.session.checkinCycle).toBe(2);

    const pointId = crypto.randomUUID();
    const point = {
      clientPointId: pointId,
      latitude: 60.17,
      longitude: 24.89,
      accuracyM: 20,
      capturedAt: new Date().toISOString(),
    };
    const locationUpload = await request(`/api/sessions/${started.data.session.id}/locations`, {
      method: "POST",
      headers: authHeaders(auth, true),
      body: JSON.stringify({
        source: "foreground_watch",
        location: point,
      }),
    });
    expect(locationUpload.status).toBe(200);
    const locationReplay = await request(`/api/sessions/${started.data.session.id}/locations`, {
      method: "POST",
      headers: authHeaders(auth, true),
      body: JSON.stringify({ source: "foreground_watch", location: point }),
    });
    const replayPayload = (await locationReplay.json()) as ApiEnvelope<{
      accepted: true;
      idempotentReplay: boolean;
    }>;
    expect(replayPayload.ok && replayPayload.data.idempotentReplay).toBe(true);
    const conflictingPoint = await request(`/api/sessions/${started.data.session.id}/locations`, {
      method: "POST",
      headers: authHeaders(auth, true),
      body: JSON.stringify({
        source: "foreground_watch",
        location: { ...point, latitude: 60.18 },
      }),
    });
    expect(conflictingPoint.status).toBe(409);
    const forgedSource = await request(`/api/sessions/${started.data.session.id}/locations`, {
      method: "POST",
      headers: authHeaders(auth, true),
      body: JSON.stringify({
        source: "sos",
        location: { ...point, clientPointId: crypto.randomUUID() },
      }),
    });
    expect(forgedSource.status).toBe(422);

    const endedResponse = await request(`/api/sessions/${started.data.session.id}/end`, {
      method: "POST",
      headers: authHeaders(auth, true),
      body: JSON.stringify({ notifyContact: true }),
    });
    const ended = (await endedResponse.json()) as ApiEnvelope<{ session: SessionView }>;
    expect(ended.ok && ended.data.session.status).toBe("ended");
    expect(
      (
        await request(`/api/sessions/${started.data.session.id}/locations`, {
          method: "POST",
          headers: authHeaders(auth, true),
          body: JSON.stringify({
            source: "foreground_watch",
            location: { ...point, clientPointId: crypto.randomUUID() },
          }),
        })
      ).status,
    ).toBe(409);
    const current = (await (
      await request("/api/sessions/current", { headers: authHeaders(auth) })
    ).json()) as ApiEnvelope<{
      session: SessionView | null;
    }>;
    expect(current.ok && current.data.session).toBeNull();

    const deleted = await request(`/api/sessions/${started.data.session.id}`, {
      method: "DELETE",
      headers: authHeaders(auth, true),
      body: "{}",
    });
    expect(deleted.status).toBe(200);
    expect(
      (await request(`/api/sessions/${started.data.session.id}`, { headers: authHeaders(auth) }))
        .status,
    ).toBe(404);
  });

  it("refuses foreground uploads when the session opted out", async () => {
    const auth = await bootstrap();
    const start = await request("/api/sessions", {
      method: "POST",
      headers: authHeaders(auth, true),
      body: JSON.stringify({ ...startBody(), foregroundLocationEnabled: false }),
    });
    const started = (await start.json()) as ApiEnvelope<{ session: SessionView }>;
    if (!started.ok) throw new Error(started.error.message);
    const previousLastLocationAt = started.data.session.lastLocationAt;

    const upload = await request(`/api/sessions/${started.data.session.id}/locations`, {
      method: "POST",
      headers: authHeaders(auth, true),
      body: JSON.stringify({
        source: "foreground_watch",
        location: {
          clientPointId: crypto.randomUUID(),
          latitude: 60.17,
          longitude: 24.89,
          accuracyM: 20,
          capturedAt: new Date().toISOString(),
        },
      }),
    });
    expect(upload.status).toBe(409);
    const payload = (await upload.json()) as ApiEnvelope<unknown>;
    expect(!payload.ok && payload.error.code).toBe("FOREGROUND_LOCATION_DISABLED");
    const stored = await env.DB.prepare(
      `SELECT COUNT(*) AS count FROM locations
        WHERE sailing_session_id = ? AND source = 'foreground_watch'`,
    )
      .bind(started.data.session.id)
      .first<{ count: number }>();
    expect(stored?.count).toBe(0);
    const session = await env.DB.prepare(
      "SELECT last_location_at FROM sailing_sessions WHERE id = ?",
    )
      .bind(started.data.session.id)
      .first<{ last_location_at: string | null }>();
    expect(session?.last_location_at).toBe(previousLastLocationAt);
  });

  it("does not advance location metadata for a conflicting point ID in the same server instant", async () => {
    const auth = await bootstrap();
    const body = startBody();
    const start = await request("/api/sessions", {
      method: "POST",
      headers: authHeaders(auth, true),
      body: JSON.stringify({
        ...body,
        initialLocation: undefined,
        acknowledgedWarnings: [...body.acknowledgedWarnings, "GPS_UNAVAILABLE"],
      }),
    });
    const started = (await start.json()) as ApiEnvelope<{ session: SessionView }>;
    if (!started.ok) throw new Error(started.error.message);

    const serverNow = new Date();
    const clientPointId = crypto.randomUUID();
    const firstPoint = {
      clientPointId,
      latitude: 60.17,
      longitude: 24.89,
      accuracyM: 20,
      capturedAt: new Date(serverNow.getTime() - 60_000).toISOString(),
    };
    await uploadLocation(testEnv, started.data.session.id, firstPoint, serverNow);
    const beforeConflict = await env.DB.prepare(
      "SELECT last_location_at FROM sailing_sessions WHERE id = ?",
    )
      .bind(started.data.session.id)
      .first<{ last_location_at: string | null }>();
    expect(beforeConflict?.last_location_at).toBe(firstPoint.capturedAt);

    await expect(
      uploadLocation(
        testEnv,
        started.data.session.id,
        { ...firstPoint, latitude: 60.18, capturedAt: serverNow.toISOString() },
        serverNow,
      ),
    ).rejects.toMatchObject({ code: "LOCATION_POINT_ID_CONFLICT" });
    const afterConflict = await env.DB.prepare(
      "SELECT last_location_at FROM sailing_sessions WHERE id = ?",
    )
      .bind(started.data.session.id)
      .first<{ last_location_at: string | null }>();
    expect(afterConflict?.last_location_at).toBe(firstPoint.capturedAt);
    const stored = await env.DB.prepare(
      `SELECT COUNT(*) AS count FROM locations
        WHERE sailing_session_id = ? AND client_point_id = ?`,
    )
      .bind(started.data.session.id, clientPointId)
      .first<{ count: number }>();
    expect(stored?.count).toBe(1);
  });

  it("isolates authoritative check-in and SOS locations from foreground point IDs", async () => {
    const auth = await bootstrap();
    const start = await request("/api/sessions", {
      method: "POST",
      headers: authHeaders(auth, true),
      body: JSON.stringify(startBody()),
    });
    const started = (await start.json()) as ApiEnvelope<{ session: SessionView }>;
    if (!started.ok) throw new Error(started.error.message);

    const reusedId = crypto.randomUUID();
    const location = {
      clientPointId: reusedId,
      latitude: 60.17,
      longitude: 24.89,
      accuracyM: 20,
      capturedAt: new Date().toISOString(),
    };
    expect(
      (
        await request(`/api/sessions/${started.data.session.id}/locations`, {
          method: "POST",
          headers: authHeaders(auth, true),
          body: JSON.stringify({ source: "foreground_watch", location }),
        })
      ).status,
    ).toBe(200);

    const checkin = await request(`/api/sessions/${started.data.session.id}/checkins`, {
      method: "POST",
      headers: authHeaders(auth, true),
      body: JSON.stringify({
        clientRequestId: reusedId,
        location: { ...location, latitude: 60.18 },
      }),
    });
    const checked = (await checkin.json()) as ApiEnvelope<{ locationUpdated: boolean }>;
    expect(checked.ok && checked.data.locationUpdated).toBe(true);

    const sos = await request(`/api/sessions/${started.data.session.id}/sos`, {
      method: "POST",
      headers: authHeaders(auth, true),
      body: JSON.stringify({
        clientRequestId: reusedId,
        location: { ...location, latitude: 60.19 },
      }),
    });
    const sosPayload = (await sos.json()) as ApiEnvelope<{ locationUpdated: boolean }>;
    expect(sosPayload.ok && sosPayload.data.locationUpdated).toBe(true);

    const stored = await env.DB.prepare(
      `SELECT source, client_point_id FROM locations
        WHERE sailing_session_id = ? AND client_point_id IN (?, ?, ?)
        ORDER BY source`,
    )
      .bind(started.data.session.id, reusedId, `checkin:${reusedId}`, `sos:${reusedId}`)
      .all<{ source: string; client_point_id: string }>();
    expect(stored.results).toEqual([
      { source: "checkin", client_point_id: `checkin:${reusedId}` },
      { source: "foreground_watch", client_point_id: reusedId },
      { source: "sos", client_point_id: `sos:${reusedId}` },
    ]);
  });

  it("requires explicit degraded-start consent when a supplied GPS timestamp is unusable", async () => {
    const auth = await bootstrap();
    const invalidPoint = {
      ...startBody(),
      initialLocation: {
        ...startBody().initialLocation,
        capturedAt: "2020-01-01T00:00:00.000Z",
      },
    };
    const blocked = await request("/api/sessions", {
      method: "POST",
      headers: authHeaders(auth, true),
      body: JSON.stringify(invalidPoint),
    });
    expect(blocked.status).toBe(422);
    const blockedPayload = (await blocked.json()) as ApiEnvelope<unknown>;
    expect(!blockedPayload.ok && blockedPayload.error.code).toBe("DEGRADED_CONFIRMATION_REQUIRED");

    const accepted = await request("/api/sessions", {
      method: "POST",
      headers: authHeaders(auth, true),
      body: JSON.stringify({
        ...invalidPoint,
        acknowledgedWarnings: [...invalidPoint.acknowledgedWarnings, "GPS_UNAVAILABLE"],
      }),
    });
    expect(accepted.status).toBe(201);
    const payload = (await accepted.json()) as ApiEnvelope<{
      locationUpdated: boolean;
      locationWarning: string;
    }>;
    expect(payload.ok && payload.data.locationUpdated).toBe(false);
    expect(payload.ok && payload.data.locationWarning).toContain("not stored");
  });

  it("does not let a late offline upload displace a newer captured position", async () => {
    const auth = await bootstrap();
    const body = startBody();
    const start = await request("/api/sessions", {
      method: "POST",
      headers: authHeaders(auth, true),
      body: JSON.stringify(body),
    });
    const started = (await start.json()) as ApiEnvelope<{ session: SessionView }>;
    if (!started.ok) throw new Error(started.error.message);
    const initial = started.data.session.latestLocation;
    if (!initial) throw new Error("Expected the initial location");

    const queuedOldPoint = await request(`/api/sessions/${started.data.session.id}/locations`, {
      method: "POST",
      headers: authHeaders(auth, true),
      body: JSON.stringify({
        source: "foreground_watch",
        location: {
          clientPointId: crypto.randomUUID(),
          latitude: 60.1,
          longitude: 24.7,
          accuracyM: 30,
          capturedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
        },
      }),
    });
    expect(queuedOldPoint.status).toBe(200);
    const upload = (await queuedOldPoint.json()) as ApiEnvelope<{ session: SessionView }>;
    expect(upload.ok && upload.data.session.latestLocation?.latitude).toBe(initial.latitude);

    const storedCount = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM locations WHERE sailing_session_id = ?",
    )
      .bind(started.data.session.id)
      .first<{ count: number }>();
    expect(storedCount?.count).toBe(2);
  });

  it("does not let a future-skewed client clock displace a later received position", async () => {
    const auth = await bootstrap();
    const start = await request("/api/sessions", {
      method: "POST",
      headers: authHeaders(auth, true),
      body: JSON.stringify(startBody()),
    });
    const started = (await start.json()) as ApiEnvelope<{ session: SessionView }>;
    if (!started.ok) throw new Error(started.error.message);

    const base = Date.now();
    await uploadLocation(
      testEnv,
      started.data.session.id,
      {
        clientPointId: crypto.randomUUID(),
        latitude: 60.11,
        longitude: 24.71,
        accuracyM: 20,
        capturedAt: new Date(base + 5 * 60_000).toISOString(),
      },
      new Date(base + 60_000),
    );
    const fresherAt = new Date(base + 2 * 60_000).toISOString();
    await uploadLocation(
      testEnv,
      started.data.session.id,
      {
        clientPointId: crypto.randomUUID(),
        latitude: 60.22,
        longitude: 24.82,
        accuracyM: 15,
        capturedAt: fresherAt,
      },
      new Date(fresherAt),
    );

    const latest = await getLatestLocation(testEnv.DB, started.data.session.id);
    expect(latest?.latitude).toBe(60.22);
    const track = await listLocations(testEnv.DB, started.data.session.id);
    expect(track.at(-1)?.latitude).toBe(60.22);
    const storedSession = await env.DB.prepare(
      "SELECT last_location_at FROM sailing_sessions WHERE id = ?",
    )
      .bind(started.data.session.id)
      .first<{ last_location_at: string }>();
    expect(storedSession?.last_location_at).toBe(fresherAt);
  });

  it("keeps active responder access valid and rejects revoked or ended-expired tokens", async () => {
    const auth = await bootstrap();
    const start = await request("/api/sessions", {
      method: "POST",
      headers: authHeaders(auth, true),
      body: JSON.stringify(startBody()),
    });
    const started = (await start.json()) as ApiEnvelope<{
      session: SessionView;
      publicStatusUrl: string;
    }>;
    if (!started.ok) throw new Error(started.error.message);
    const token = new URL(started.data.publicStatusUrl).pathname.split("/").at(-1);
    if (!token) throw new Error("Missing public token");
    await env.DB.prepare("UPDATE sailing_sessions SET public_token_expires_at = ? WHERE id = ?")
      .bind("2020-01-01T00:00:00.000Z", started.data.session.id)
      .run();
    const publicResponse = await request(`/api/public/s/${token}`);
    expect(publicResponse.status).toBe(200);
    expect(publicResponse.headers.get("cache-control")).toContain("no-store");
    const publicPayload = (await publicResponse.json()) as ApiEnvelope<{
      locations: unknown[];
      session: Record<string, unknown>;
    }>;
    expect(publicPayload.ok && publicPayload.data.locations).toHaveLength(1);
    if (!publicPayload.ok) throw new Error(publicPayload.error.message);
    expect(publicPayload.data.session).not.toHaveProperty("contactSmsRecipientMasked");
    expect(publicPayload.data.session).not.toHaveProperty("contactPushRecipientCount");

    const revoke = await request(`/api/sessions/${started.data.session.id}/revoke-public-link`, {
      method: "POST",
      headers: authHeaders(auth, true),
      body: "{}",
    });
    expect(revoke.status).toBe(200);
    const rotated = (await revoke.json()) as ApiEnvelope<{ publicStatusUrl: string | null }>;
    if (!rotated.ok || !rotated.data.publicStatusUrl) throw new Error("Missing rotated token");
    const rotatedToken = new URL(rotated.data.publicStatusUrl).pathname.split("/").at(-1);
    if (!rotatedToken) throw new Error("Missing rotated public token");
    expect((await request(`/api/public/s/${token}`)).status).toBe(404);
    expect((await request(`/api/public/s/${rotatedToken}`)).status).toBe(200);

    const ended = await request(`/api/sessions/${started.data.session.id}/end`, {
      method: "POST",
      headers: authHeaders(auth, true),
      body: JSON.stringify({ notifyContact: true }),
    });
    expect(ended.status).toBe(200);
    await env.DB.prepare("UPDATE sailing_sessions SET public_token_expires_at = ? WHERE id = ?")
      .bind("2020-01-01T00:00:00.000Z", started.data.session.id)
      .run();
    expect((await request(`/api/public/s/${rotatedToken}`)).status).toBe(404);
  });

  it("reports the exact SOS SMS job and does not refresh the Cron heartbeat", async () => {
    const auth = await bootstrap();
    const heartbeat = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO system_health(key, value, updated_at) VALUES ('scheduler_last_success_at', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
      .bind(heartbeat, heartbeat)
      .run();
    const start = await request("/api/sessions", {
      method: "POST",
      headers: authHeaders(auth, true),
      body: JSON.stringify(startBody()),
    });
    const started = (await start.json()) as ApiEnvelope<{ session: SessionView }>;
    if (!started.ok) throw new Error(started.error.message);
    const sos = await request(`/api/sessions/${started.data.session.id}/sos`, {
      method: "POST",
      headers: authHeaders(auth, true),
      body: JSON.stringify({ clientRequestId: crypto.randomUUID() }),
    });
    expect(sos.status).toBe(200);
    const payload = (await sos.json()) as ApiEnvelope<{
      session: SessionView;
      contactDeliveries: Array<{
        channel: "sms" | "push";
        status: string;
        providerAcceptedAt: string | null;
      }>;
      expectedDestinationCount: number;
      providerAcceptedCount: number;
      allSelectedDestinationsAccepted: boolean;
    }>;
    expect(payload.ok && payload.data.allSelectedDestinationsAccepted).toBe(true);
    expect(payload.ok && payload.data.expectedDestinationCount).toBe(1);
    expect(payload.ok && payload.data.providerAcceptedCount).toBe(1);
    expect(payload.ok && payload.data.contactDeliveries).toMatchObject([
      { channel: "sms", status: "accepted", providerAcceptedAt: expect.any(String) },
    ]);
    expect(payload.ok && payload.data.session.alertState).toBe("sos");
    expect(payload.ok && payload.data.session.alertStartedAt).toBeTruthy();
    const after = await env.DB.prepare(
      "SELECT value FROM system_health WHERE key = 'scheduler_last_success_at'",
    ).first<{ value: string }>();
    expect(after?.value).toBe(heartbeat);
  });

  it("does not let a resolution on another channel hide an unresolved contact delivery", async () => {
    const auth = await bootstrap();
    await freshHeartbeat();
    const start = await request("/api/sessions", {
      method: "POST",
      headers: authHeaders(auth, true),
      body: JSON.stringify(startBody()),
    });
    const started = (await start.json()) as ApiEnvelope<{ session: SessionView }>;
    if (!started.ok) throw new Error(started.error.message);
    expect(
      (
        await request(`/api/sessions/${started.data.session.id}/end`, {
          method: "POST",
          headers: authHeaders(auth, true),
          body: JSON.stringify({ notifyContact: false }),
        })
      ).status,
    ).toBe(200);
    const nowIso = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO alert_deliveries(
           id, sailing_session_id, checkin_cycle, alert_type, channel, recipient_kind,
           recipient_key, status, next_attempt_at, created_at, sent_at
         ) VALUES (?, ?, 1, 'sos', 'push', 'emergency_contact',
                   'contact-push-subscription', 'accepted', ?, ?, ?)`,
      ).bind(crypto.randomUUID(), started.data.session.id, nowIso, nowIso, nowIso),
      env.DB.prepare(
        `INSERT INTO alert_deliveries(
           id, sailing_session_id, checkin_cycle, alert_type, channel, recipient_kind,
           recipient_key, status, next_attempt_at, created_at, sent_at
         ) VALUES (?, ?, 1, 'resolution', 'sms', 'emergency_contact',
                   'masked-sms-recipient', 'accepted', ?, ?, ?)`,
      ).bind(crypto.randomUUID(), started.data.session.id, nowIso, nowIso, nowIso),
    ]);
    const blocked = await request(`/api/sessions/${started.data.session.id}`, {
      method: "DELETE",
      headers: authHeaders(auth, true),
      body: "{}",
    });
    expect(blocked.status).toBe(409);
    const blockedPayload = (await blocked.json()) as ApiEnvelope<unknown>;
    expect(!blockedPayload.ok && blockedPayload.error.code).toBe("ALERT_DELIVERY_UNSETTLED");

    await env.DB.prepare(
      `INSERT INTO alert_deliveries(
         id, sailing_session_id, checkin_cycle, alert_type, channel, recipient_kind,
         recipient_key, status, next_attempt_at, created_at, sent_at
       ) VALUES (?, ?, 1, 'resolution', 'push', 'emergency_contact',
                 'contact-push-subscription', 'accepted', ?, ?, ?)`,
    )
      .bind(crypto.randomUUID(), started.data.session.id, nowIso, nowIso, nowIso)
      .run();
    const deleted = await request(`/api/sessions/${started.data.session.id}`, {
      method: "DELETE",
      headers: authHeaders(auth, true),
      body: "{}",
    });
    expect(deleted.status).toBe(200);
  });

  it("authenticates Twilio callbacks and reconciles an ambiguous provider result", async () => {
    const auth = await bootstrap();
    const start = await request("/api/sessions", {
      method: "POST",
      headers: authHeaders(auth, true),
      body: JSON.stringify(startBody()),
    });
    const started = (await start.json()) as ApiEnvelope<{ session: SessionView }>;
    if (!started.ok) throw new Error(started.error.message);
    const deliveryId = crypto.randomUUID();
    const nowIso = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO alert_deliveries(
        id, sailing_session_id, checkin_cycle, alert_type, channel, recipient_kind,
        recipient_key, status, next_attempt_at, created_at, last_error_code
      ) VALUES (?, ?, 1, 'missed', 'sms', 'emergency_contact',
                'emergency_contact', 'ambiguous', ?, ?, 'TWILIO_AMBIGUOUS_NETWORK')`,
    )
      .bind(deliveryId, started.data.session.id, nowIso, nowIso)
      .run();
    const messageSid = `SM${"a".repeat(32)}`;
    const parameters = new URLSearchParams({
      AccountSid: "ACbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      MessageSid: messageSid,
      MessageStatus: "delivered",
    });
    const callbackUrl = `${origin}/api/providers/twilio/status/${deliveryId}`;
    const signature = await buildTwilioSignature("twilio-test-auth-token", callbackUrl, parameters);
    const callback = await request(`/api/providers/twilio/status/${deliveryId}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "X-Twilio-Signature": signature,
      },
      body: parameters.toString(),
    });
    expect(callback.status).toBe(204);
    const delivery = await env.DB.prepare(
      `SELECT status, provider_message_id, provider_delivery_status
         FROM alert_deliveries WHERE id = ?`,
    )
      .bind(deliveryId)
      .first<Record<string, string>>();
    expect(delivery).toMatchObject({
      status: "accepted",
      provider_message_id: messageSid,
      provider_delivery_status: "delivered",
    });

    const rejected = await request(`/api/providers/twilio/status/${deliveryId}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "X-Twilio-Signature": "invalid",
      },
      body: parameters.toString(),
    });
    expect(rejected.status).toBe(403);
  });
});

describe("scheduler health gate", () => {
  it("blocks a new session when the heartbeat is stale", async () => {
    const auth = await bootstrap();
    await env.DB.prepare(
      `INSERT INTO system_health(key, value, updated_at) VALUES ('scheduler_last_success_at', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
      .bind("2020-01-01T00:00:00.000Z", "2020-01-01T00:00:00.000Z")
      .run();
    const response = await request("/api/sessions", {
      method: "POST",
      headers: authHeaders(auth, true),
      body: JSON.stringify(startBody()),
    });
    expect(response.status).toBe(503);
    const payload = (await response.json()) as ApiEnvelope<unknown>;
    expect(!payload.ok && payload.error.code).toBe("PREFLIGHT_BLOCKED");
  });

  it("blocks real sessions while only mock alerting is configured", async () => {
    await freshHeartbeat();
    const auth = await bootstrap();
    const real = {
      ...startBody(),
      testMode: false,
      checkinIntervalSeconds: 1200,
      graceSeconds: 300,
    };
    const response = await request("/api/sessions", {
      method: "POST",
      headers: authHeaders(auth, true),
      body: JSON.stringify(real),
    });
    expect(response.status).toBe(503);
    const payload = (await response.json()) as ApiEnvelope<unknown>;
    expect(!payload.ok && JSON.stringify(payload.error.details)).toContain(
      "LIVE_CONTACT_PATH_UNAVAILABLE",
    );
  });

  it("keeps a deployed test environment locked to Test Mode even with live Twilio configured", async () => {
    await freshHeartbeat();
    const locked = await buildPreflight(
      {
        ...testEnv,
        APP_ENV: "production",
        TEST_ONLY_ENVIRONMENT: "true",
        SMS_PROVIDER: "twilio",
        ALERTS_LIVE: "true",
        TWILIO_FROM_NUMBER: "+15005550006",
      },
      new Date(),
    );
    expect(locked.canStartRealSession).toBe(false);
    expect(locked.canStartTestSession).toBe(true);
    expect(locked.hardBlocks.map((issue) => issue.code)).toContain("TEST_ONLY_ENVIRONMENT");

    const liveDisabled = await buildPreflight(
      {
        ...testEnv,
        APP_ENV: "production",
        TEST_ONLY_ENVIRONMENT: "true",
        SMS_PROVIDER: "twilio",
        ALERTS_LIVE: "false",
        TWILIO_FROM_NUMBER: "+15005550006",
      },
      new Date(),
    );
    expect(liveDisabled.canStartTestSession).toBe(false);
    expect(liveDisabled.hardBlocks.map((issue) => issue.code)).toContain(
      "TEST_CONTACT_PATH_UNAVAILABLE",
    );

    const destinationBlocked = await buildPreflight(
      {
        ...testEnv,
        APP_ENV: "production",
        TEST_ONLY_ENVIRONMENT: "true",
        SMS_PROVIDER: "twilio",
        ALERTS_LIVE: "true",
        TWILIO_FROM_NUMBER: "+15005550006",
        TEST_SMS_ALLOWLIST: "+358409999999",
      },
      new Date(),
    );
    expect(destinationBlocked.canStartTestSession).toBe(false);
    expect(destinationBlocked.hardBlocks.map((issue) => issue.code)).toContain(
      "TEST_CONTACT_PATH_UNAVAILABLE",
    );
  });
});
