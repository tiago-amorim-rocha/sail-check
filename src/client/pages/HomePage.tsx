import { AppFrame } from "../components/AppFrame";
import { InstallGuide } from "../components/InstallAndPermissions";
import { SafetyDisclaimer } from "../components/SafetyDisclaimer";
import { PreflightChecklist, StatusItem, contactChannelsLabel } from "../components/SystemStatus";
import { Link } from "../lib/navigation";
import { estimatedServerNow, formatAge, formatDateTime } from "../lib/time";
import type { AppConfig, HealthView, PreflightView, SessionView } from "../types";

export function HomePage({
  config,
  health,
  preflight,
  currentSession,
  loading,
  error,
  onRefresh,
}: {
  config: AppConfig;
  health: HealthView | null;
  preflight: PreflightView | null;
  currentSession: SessionView | null;
  loading: boolean;
  error: string | null;
  onRefresh: () => void;
}) {
  const permission = "Notification" in window ? Notification.permission : "unsupported";
  return (
    <AppFrame testMode={currentSession?.testMode}>
      <div className="content-stack">
        <header className="hero">
          <p className="eyebrow">Helsinki solo-sailing check-ins</p>
          <h1>
            {currentSession
              ? "Your sail is still active"
              : `Ready when you are, ${config.ownerDisplayName}`}
          </h1>
          <p>
            The Cloudflare Worker owns every deadline. A button tap is not a check-in until the
            server confirms it.
          </p>
          {currentSession ? (
            <Link href="/active" className="button button--primary button--wide">
              Return to active sail
            </Link>
          ) : (
            <div className="button-stack">
              {preflight?.canStartRealSession ? (
                <Link href="/start" className="button button--primary button--wide">
                  Start sail
                </Link>
              ) : (
                <span
                  className="button button--primary button--wide button--disabled"
                  aria-disabled="true"
                >
                  Start sail — blocked
                </span>
              )}
              {preflight?.canStartTestSession ? (
                <Link href="/start-test" className="button button--secondary button--wide">
                  Open Test Mode
                </Link>
              ) : (
                <span
                  className="button button--secondary button--wide button--disabled"
                  aria-disabled="true"
                >
                  Test Mode — blocked
                </span>
              )}
            </div>
          )}
        </header>
        {error ? (
          <div className="alert alert--danger" role="alert">
            <strong>Server status unavailable.</strong> {error}
            <button type="button" className="text-button" onClick={onRefresh}>
              Try again
            </button>
          </div>
        ) : null}
        {loading ? (
          <div className="loading-block" role="status">
            Contacting the safety server…
          </div>
        ) : null}
        <section className="panel" aria-labelledby="overview-title">
          <div className="section-heading">
            <div>
              <p className="eyebrow">At a glance</p>
              <h2 id="overview-title">System readiness</h2>
            </div>
            <button
              type="button"
              className="button button--small button--secondary"
              onClick={onRefresh}
              disabled={loading}
            >
              Refresh
            </button>
          </div>
          <div className="status-list">
            <StatusItem
              label="Server API"
              value={health?.ready ? "Ready" : health ? "Not ready" : "Unknown"}
              tone={health?.ready ? "good" : "danger"}
              detail={health ? `Environment: ${health.environment}` : "No confirmed response"}
            />
            <StatusItem
              label="Scheduler heartbeat"
              value={health?.schedulerHealthy ? "Healthy" : "Unhealthy"}
              tone={health?.schedulerHealthy ? "good" : "danger"}
              detail={
                health?.schedulerHeartbeatAt
                  ? formatAge(health.schedulerHeartbeatAt, estimatedServerNow())
                  : "No heartbeat reported"
              }
            />
            <StatusItem
              label="Emergency-contact alert path"
              value={
                preflight ? (preflight.realContactAlertPathReady ? "Ready" : "Blocked") : "Unknown"
              }
              tone={
                preflight ? (preflight.realContactAlertPathReady ? "good" : "danger") : "neutral"
              }
              detail={`${contactChannelsLabel(config.emergencyContactChannels)} selected${
                config.emergencyContactChannels.includes("sms") &&
                config.emergencyContact.maskedPhone
                  ? ` · ${config.emergencyContact.maskedPhone}`
                  : config.emergencyContactChannels.includes("push")
                    ? ` · ${preflight?.contactPushSubscriptionCount ?? 0} paired push subscription${preflight?.contactPushSubscriptionCount === 1 ? "" : "s"}`
                    : ""
              }`}
            />
            <StatusItem
              label="Owner Web Push"
              value={
                permission === "granted"
                  ? "Permission granted; device unverified here"
                  : permission === "denied"
                    ? "Denied"
                    : "Not enabled"
              }
              tone="warning"
              detail="Permission alone is not proof of a current subscription. Verify this owner device during onboarding or before Start sail; this reminder path is separate from the contact channels."
            />
            {config.emergencyContactChannels.includes("sms") ? (
              <StatusItem
                label="Last provider-accepted SMS test"
                value={
                  health?.lastSuccessfulSmsTestAt
                    ? formatDateTime(health.lastSuccessfulSmsTestAt, config.timeZone)
                    : health?.lastMockSmsTestAt
                      ? `${formatDateTime(health.lastMockSmsTestAt, config.timeZone)} (mock only)`
                      : "Never recorded"
                }
                tone={health?.lastSuccessfulSmsTestAt ? "good" : "warning"}
                detail="Provider acceptance does not prove handset delivery or human receipt."
              />
            ) : null}
            {config.emergencyContactChannels.includes("push") ? (
              <StatusItem
                label="Last explicitly confirmed contact push test"
                value={formatDateTime(preflight?.lastConfirmedContactPushTestAt, config.timeZone)}
                tone={preflight?.contactPushTestConfirmed ? "good" : "danger"}
                detail="Provider acceptance alone is not human receipt."
              />
            ) : null}
            <StatusItem
              label="App version"
              value={
                health?.appVersion && health.appVersion !== "unknown"
                  ? health.appVersion
                  : config.appVersion || "unknown"
              }
            />
          </div>
        </section>
        {preflight ? (
          <PreflightChecklist
            preflight={preflight}
            timeZone={config.timeZone}
            contactChannels={config.emergencyContactChannels}
          />
        ) : null}
        <InstallGuide />
        <SafetyDisclaimer compact />
      </div>
    </AppFrame>
  );
}
