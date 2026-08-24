import { useCallback, useEffect, useState } from "react";
import { AppFrame } from "../components/AppFrame";
import { StatusItem, contactChannelsLabel } from "../components/SystemStatus";
import { apiRequest, errorMessage } from "../lib/api";
import { normalizeHealth } from "../lib/normalizers";
import { estimatedServerNow, formatAge, formatDateTime } from "../lib/time";
import type { AppConfig, HealthView } from "../types";

export function DiagnosticsPage({ config }: { config: AppConfig }) {
  const [health, setHealth] = useState<HealthView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      const result = await apiRequest<unknown>("/api/health");
      setHealth(normalizeHealth(result.data));
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <AppFrame>
      <div className="content-stack">
        <header className="hero hero--compact">
          <p className="eyebrow">Owner-only</p>
          <h1>Diagnostics</h1>
          <p>
            Operational signals only. Secrets, complete phone numbers, push endpoints, and
            coordinates are never shown here.
          </p>
        </header>
        {error ? (
          <div className="alert alert--danger" role="alert">
            {error}
          </div>
        ) : null}
        <section className="panel">
          <div className="section-heading">
            <h2>System health</h2>
            <button
              type="button"
              className="button button--small button--secondary"
              disabled={loading}
              onClick={load}
            >
              Refresh
            </button>
          </div>
          {loading && !health ? <div role="status">Loading diagnostics…</div> : null}
          {health ? (
            <div className="status-list">
              <StatusItem label="App version" value={health.appVersion || config.appVersion} />
              <StatusItem label="Environment" value={health.environment} />
              <StatusItem
                label="D1 database"
                value={
                  health.d1Healthy === true
                    ? "Healthy"
                    : health.d1Healthy === false
                      ? "Failed"
                      : "Not reported"
                }
                tone={
                  health.d1Healthy === true
                    ? "good"
                    : health.d1Healthy === false
                      ? "danger"
                      : "neutral"
                }
              />
              <StatusItem
                label="Scheduler"
                value={health.schedulerHealthy ? "Healthy" : "Unhealthy"}
                tone={health.schedulerHealthy ? "good" : "danger"}
                detail={
                  health.schedulerHeartbeatAt
                    ? `${formatAge(health.schedulerHeartbeatAt, estimatedServerNow())} · ${formatDateTime(health.schedulerHeartbeatAt, config.timeZone)}`
                    : "No heartbeat"
                }
              />
              <StatusItem
                label="Active sessions"
                value={
                  health.activeSessionCount === null
                    ? "Not reported"
                    : String(health.activeSessionCount)
                }
              />
              <StatusItem
                label="SMS provider"
                value={health.smsProvider}
                detail={
                  health.liveAlertsEnabled
                    ? "The live SMS switch is ON. This flag alone does not prove production environment, Twilio credentials, test history, or end-to-end delivery readiness."
                    : "The live SMS switch is OFF; real SMS cannot be sent."
                }
                tone={
                  health.selectedContactChannels.includes("sms") && !health.liveAlertsEnabled
                    ? "danger"
                    : "neutral"
                }
              />
              <StatusItem
                label="Selected emergency-contact channels"
                value={contactChannelsLabel(health.selectedContactChannels)}
                tone={health.contactChannelsValid ? "good" : "danger"}
              />
              <StatusItem
                label="Contact Web Push live switch"
                value={health.contactPushLiveEnabled ? "ON — not a readiness result" : "OFF"}
                tone={
                  health.selectedContactChannels.includes("push") && !health.contactPushLiveEnabled
                    ? "danger"
                    : "neutral"
                }
                detail={`${health.contactPushSubscriptionCount} active contact push subscription${health.contactPushSubscriptionCount === 1 ? "" : "s"}. Real readiness additionally requires production, Web Push/VAPID, sufficient device lifetime, and a recent explicit confirmation on every recipient.`}
              />
              <StatusItem
                label="Last explicitly confirmed contact push test"
                value={formatDateTime(health.lastConfirmedContactPushTestAt, config.timeZone)}
                tone={health.lastConfirmedContactPushTestAt ? "good" : "warning"}
                detail="Only an explicit confirmation on the paired device is recorded; provider acceptance is not human receipt."
              />
              <StatusItem
                label="Active push subscriptions"
                value={String(health.pushSubscriptionCount)}
                tone={health.pushSubscriptionCount > 0 ? "good" : "warning"}
              />
              <StatusItem
                label="Push provider"
                value={health.pushProvider}
                tone={health.pushProvider === "webpush" ? "good" : "warning"}
                detail={
                  health.pushProvider === "webpush"
                    ? health.vapidConfigured
                      ? "VAPID keys are configured; receipt still requires device testing"
                      : "Web Push selected, but VAPID configuration is incomplete"
                    : "Mock push selected; no external reminder is sent"
                }
              />
              <StatusItem
                label="Session environment"
                value={
                  health.testOnlyEnvironment
                    ? "Test sessions only"
                    : health.environment === "production"
                      ? "Production environment — preflight still decides"
                      : "Non-production — real starts blocked"
                }
                tone={health.testOnlyEnvironment ? "warning" : "neutral"}
                detail={
                  health.testOnlyEnvironment
                    ? "The server rejects real-session starts even during Twilio test windows"
                    : "Environment labels and live switches are not proof that the complete alert path is ready."
                }
              />
              <StatusItem
                label="Browser push permission only"
                value={"Notification" in window ? Notification.permission : "unsupported"}
                tone="warning"
                detail="Permission alone does not verify the current VAPID key or server registration."
              />
              <StatusItem
                label="Last owner push"
                value={formatDateTime(health.lastSuccessfulOwnerPushAt, config.timeZone)}
              />
              <StatusItem
                label="Last provider-accepted SMS test"
                value={formatDateTime(health.lastSuccessfulSmsTestAt, config.timeZone)}
                detail="This records provider acceptance, not handset delivery or human receipt."
              />
              <StatusItem
                label="Last mock SMS test"
                value={formatDateTime(health.lastMockSmsTestAt, config.timeZone)}
                tone={health.lastMockSmsTestAt ? "warning" : "neutral"}
              />
              <StatusItem
                label="Latest alert delivery"
                value={health.latestAlertStatus ?? "None reported"}
              />
              <StatusItem
                label="Latest provider delivery status"
                value={health.latestProviderDeliveryStatus ?? "None reported"}
              />
              <StatusItem
                label="Latest provider error code"
                value={health.latestProviderErrorCode ?? "None reported"}
                tone={health.latestProviderErrorCode ? "warning" : "neutral"}
              />
              <StatusItem
                label="Next retention cleanup"
                value={formatDateTime(health.retentionNextRunAt, config.timeZone)}
              />
              <StatusItem
                label="Last retention cleanup"
                value={formatDateTime(health.retentionLastRunAt, config.timeZone)}
              />
            </div>
          ) : null}
        </section>
        <section className="panel">
          <h2>Fast safety interpretation</h2>
          <ul>
            <li>A scheduler age over three minutes must block a new real session.</li>
            <li>A successful API probe does not prove delivery through any selected channel.</li>
            <li>
              Selected contact channels:{" "}
              {contactChannelsLabel(
                health?.selectedContactChannels ?? config.emergencyContactChannels,
              )}
              .
            </li>
          </ul>
        </section>
      </div>
    </AppFrame>
  );
}
