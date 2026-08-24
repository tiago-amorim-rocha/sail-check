import { useState } from "react";
import { AppFrame } from "../components/AppFrame";
import { InstallGuide, SetupCapabilities } from "../components/InstallAndPermissions";
import { SafetyDisclaimer } from "../components/SafetyDisclaimer";
import { contactChannelsLabel } from "../components/SystemStatus";
import { errorMessage } from "../lib/api";
import type { AppConfig, PreflightView } from "../types";

export function OnboardingPage({
  config,
  preflight,
  onComplete,
}: {
  config: AppConfig;
  preflight: PreflightView | null;
  onComplete: () => Promise<void>;
}) {
  const [accepted, setAccepted] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function completeOnboarding(): Promise<void> {
    if (!accepted || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await onComplete();
    } catch (caught) {
      setError(`${errorMessage(caught)} Setup remains incomplete.`);
      setSubmitting(false);
    }
  }
  return (
    <AppFrame>
      <div className="content-stack">
        <header className="hero hero--compact">
          <p className="eyebrow">First-use setup</p>
          <h1>Prepare SailCheck before relying on it</h1>
          <p>
            This setup checks this device. A real full-chain alert test is still required before
            real use.
          </p>
        </header>
        <SafetyDisclaimer />
        <section className="panel" aria-labelledby="contact-title">
          <p className="eyebrow">Emergency contact</p>
          <h2 id="contact-title">Confirm the configured recipient</h2>
          {(preflight?.emergencyContactConfigured ?? config.emergencyContact.configured) ? (
            <p className="large-copy">
              <strong>{config.emergencyContact.name ?? "Configured contact"}</strong>
              <br />
              {contactChannelsLabel(config.emergencyContactChannels)}
              {config.emergencyContactChannels.includes("sms") ? (
                <>
                  <br />
                  {config.emergencyContact.maskedPhone ?? "Phone number masked"}
                </>
              ) : null}
            </p>
          ) : (
            <div className="alert alert--danger" role="alert">
              No usable emergency-contact alert path is configured. The backend will block real
              sessions.
            </div>
          )}
          {config.emergencyContactChannels.includes("sms") ? (
            <p className="fine-print">
              The complete phone number is never embedded in the frontend.
            </p>
          ) : null}
        </section>
        <InstallGuide />
        <SetupCapabilities
          timeZone={config.timeZone}
          contactChannels={config.emergencyContactChannels}
        />
        <section className="panel">
          <h2>Foreground location limit</h2>
          <p>
            While an active sail is open and visible, SailCheck can upload periodic positions and
            optionally request a screen wake lock. iPhone may stop web location updates when the app
            is hidden or the device locks. The server timer continues independently.
          </p>
          <label className="check-row">
            <input
              type="checkbox"
              checked={accepted}
              onChange={(event) => setAccepted(event.target.checked)}
            />
            <span>
              I understand the safety limits and that the displayed map contains only transmitted
              positions.
            </span>
          </label>
          {error ? (
            <div className="alert alert--danger" role="alert">
              {error}
            </div>
          ) : null}
          <button
            type="button"
            className="button button--primary button--wide"
            disabled={!accepted || submitting}
            onClick={completeOnboarding}
          >
            {submitting ? "Waiting for server…" : "Continue to SailCheck"}
          </button>
        </section>
      </div>
    </AppFrame>
  );
}
