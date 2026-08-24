import type { EmergencyContactChannels, PreflightCheck, PreflightView } from "../types";
import { estimatedServerNow, formatAge, formatDateTime } from "../lib/time";

export type StatusTone = "good" | "warning" | "danger" | "neutral";

export function StatusItem({
  label,
  value,
  detail,
  tone = "neutral",
}: {
  label: string;
  value: string;
  detail?: string;
  tone?: StatusTone;
}) {
  const symbol = tone === "good" ? "✓" : tone === "warning" ? "!" : tone === "danger" ? "×" : "•";
  return (
    <div className={`status-item status-item--${tone}`}>
      <span className="status-symbol" aria-hidden="true">
        {symbol}
      </span>
      <span>
        <span className="status-label">{label}</span>
        <strong>{value}</strong>
        {detail ? <small>{detail}</small> : null}
      </span>
    </div>
  );
}

function checkTone(check: PreflightCheck): StatusTone {
  if (check.state === "pass") return "good";
  if (check.state === "warning") return "warning";
  if (check.state === "fail") return "danger";
  return "neutral";
}

export function contactChannelsLabel(channels: EmergencyContactChannels): string {
  if (channels === "push") return "Emergency-contact Web Push only";
  if (channels === "sms,push") return "SMS + emergency-contact Web Push";
  return "SMS only";
}

export function PreflightChecklist({
  preflight,
  timeZone,
  mode = "real",
  contactChannels = "sms",
}: {
  preflight: PreflightView;
  timeZone: string;
  mode?: "real" | "test";
  contactChannels?: EmergencyContactChannels;
}) {
  const canStart = mode === "test" ? preflight.canStartTestSession : preflight.canStartRealSession;
  const contactPushSelected = contactChannels === "push" || contactChannels === "sms,push";
  const hardBlocks =
    mode === "test"
      ? preflight.hardBlocks.filter(
          (issue) =>
            ![
              "LIVE_ALERTS_DISABLED",
              "LIVE_CONTACT_PATH_UNAVAILABLE",
              "CONTACT_PUSH_TEST_STALE",
              "TEST_ONLY_ENVIRONMENT",
            ].includes(issue.code),
        )
      : preflight.hardBlocks.filter(
          (issue) =>
            !["TEST_SMS_PATH_UNAVAILABLE", "TEST_CONTACT_PATH_UNAVAILABLE"].includes(issue.code),
        );
  const explicitlyRenderedChecks = new Set([
    "schedulerHealthy",
    "emergencyContactConfigured",
    "contactChannelsValid",
    "contactPushConfigured",
    "contactPushSubscriptionCount",
    "contactPushTestConfirmed",
    "realContactAlertPathReady",
    "testContactAlertPathReady",
  ]);
  return (
    <section aria-labelledby="preflight-title">
      <div className="section-heading">
        <div>
          <p className="eyebrow">Server preflight</p>
          <h2 id="preflight-title">Safety path status</h2>
        </div>
        <span className={`pill ${canStart ? "pill--good" : "pill--danger"}`}>
          {canStart ? "Ready" : "Start blocked"}
        </span>
      </div>
      <div className="status-list">
        <StatusItem
          label="Scheduler"
          value={preflight.schedulerHealthy ? "Healthy" : "Unhealthy"}
          detail={
            preflight.schedulerHeartbeatAt
              ? `Heartbeat ${formatAge(preflight.schedulerHeartbeatAt, estimatedServerNow())} (${formatDateTime(preflight.schedulerHeartbeatAt, timeZone)})`
              : "No heartbeat received"
          }
          tone={preflight.schedulerHealthy ? "good" : "danger"}
        />
        <StatusItem
          label="Emergency contact"
          value={preflight.emergencyContactConfigured ? "Configured" : "Missing"}
          detail={preflight.emergencyContactMasked ?? undefined}
          tone={preflight.emergencyContactConfigured ? "good" : "danger"}
        />
        <StatusItem
          label="Selected emergency-contact channels"
          value={contactChannelsLabel(contactChannels)}
          detail={
            preflight.contactChannelsValid
              ? "The server accepted this channel selection."
              : "The server reports an invalid channel selection."
          }
          tone={preflight.contactChannelsValid ? "neutral" : "danger"}
        />
        {contactPushSelected ? (
          <>
            <StatusItem
              label="Paired contact push subscriptions"
              value={String(preflight.contactPushSubscriptionCount)}
              detail={
                preflight.contactPushSubscriptionCount > 0
                  ? "At least one active paired contact subscription exists."
                  : "No paired contact device can receive the selected push alert channel."
              }
              tone={preflight.contactPushSubscriptionCount > 0 ? "good" : "danger"}
            />
            <StatusItem
              label="Explicit contact push test"
              value={preflight.contactPushTestConfirmed ? "Contact-confirmed" : "Not confirmed"}
              detail={
                preflight.lastConfirmedContactPushTestAt
                  ? `Last explicitly confirmed ${formatDateTime(preflight.lastConfirmedContactPushTestAt, timeZone)}.`
                  : "Provider acceptance alone is not proof that the contact received the test."
              }
              tone={
                preflight.contactPushTestConfirmed ? "good" : mode === "real" ? "danger" : "warning"
              }
            />
          </>
        ) : null}
        <StatusItem
          label={`${mode === "real" ? "Real" : "Test"} contact alert path`}
          value={
            (
              mode === "real"
                ? preflight.realContactAlertPathReady
                : preflight.testContactAlertPathReady
            )
              ? "Ready"
              : "Blocked"
          }
          detail="Every selected emergency-contact channel must pass its server-side gate."
          tone={
            (
              mode === "real"
                ? preflight.realContactAlertPathReady
                : preflight.testContactAlertPathReady
            )
              ? "good"
              : "danger"
          }
        />
        {preflight.checks
          .filter((check) => !explicitlyRenderedChecks.has(check.key))
          .map((check) => (
            <StatusItem
              key={check.key}
              label={check.label}
              value={
                check.state === "pass" ? "Ready" : check.state === "fail" ? "Failed" : check.state
              }
              detail={check.detail}
              tone={checkTone(check)}
            />
          ))}
      </div>
      {hardBlocks.length > 0 ? (
        <div className="alert alert--danger" role="alert">
          <strong>
            {mode === "test" ? "A test session cannot start:" : "A real session cannot start:"}
          </strong>
          <ul>
            {hardBlocks.map((issue) => (
              <li key={issue.code}>{issue.detail || issue.label}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {preflight.warnings.length > 0 ? (
        <div className="alert alert--warning">
          <strong>Warnings:</strong>
          <ul>
            {preflight.warnings.map((issue) => (
              <li key={issue.code}>{issue.detail || issue.label}</li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
