import { useCallback, useEffect, useRef, useState } from "react";
import { AppFrame } from "../components/AppFrame";
import { InstallGuide, SetupCapabilities } from "../components/InstallAndPermissions";
import { StatusItem, contactChannelsLabel } from "../components/SystemStatus";
import { apiRequest, errorMessage, setCsrfToken } from "../lib/api";
import { formatDateTime } from "../lib/time";
import type { AppConfig, ContactDeviceView, DeviceView, PreflightView } from "../types";

type JsonRecord = Record<string, unknown>;

type ContactInvitation = {
  pairingToken: string;
  setupUrl: string;
  expiresAt: string;
};

type ContactTestResult = {
  deliveryCount: number;
  explicitlyConfirmed: boolean;
  acceptedByPushService: boolean;
  provider: string | null;
};

function record(value: unknown): JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonRecord)
    : {};
}

function optionalText(source: JsonRecord, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

function optionalInstant(source: JsonRecord, ...keys: string[]): string | null {
  const value = optionalText(source, ...keys);
  return value && Number.isFinite(Date.parse(value)) ? value : null;
}

function nonNegativeInteger(source: JsonRecord, ...keys: string[]): number {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "number" && Number.isInteger(value) && value >= 0) return value;
  }
  return 0;
}

function readOwnerDevices(value: unknown): DeviceView[] {
  const source = record(value);
  const values = Array.isArray(value) ? value : Array.isArray(source.devices) ? source.devices : [];
  return values.flatMap((value) => {
    const item = record(value);
    const id = optionalText(item, "id");
    if (!id || id.length > 128) return [];
    return [
      {
        id,
        label: optionalText(item, "label", "deviceLabel")?.slice(0, 80) ?? "Authorised device",
        createdAt: optionalInstant(item, "createdAt") ?? undefined,
        expiresAt: optionalInstant(item, "expiresAt") ?? undefined,
        lastSeenAt: optionalInstant(item, "lastSeenAt") ?? undefined,
        current: item.current === true,
      },
    ];
  });
}

export function readContactDevices(value: unknown): ContactDeviceView[] {
  const source = record(value);
  const values = Array.isArray(source.devices) ? source.devices : [];
  return values.flatMap((value) => {
    const item = record(value);
    const id = optionalText(item, "id");
    if (!id || id.length > 128) return [];
    return [
      {
        id,
        label: optionalText(item, "label", "deviceLabel")?.slice(0, 80) ?? "Paired contact device",
        createdAt: optionalInstant(item, "createdAt"),
        expiresAt: optionalInstant(item, "expiresAt"),
        lastSeenAt: optionalInstant(item, "lastSeenAt"),
        subscriptionCount: nonNegativeInteger(item, "subscriptionCount"),
        lastPushSuccessAt: optionalInstant(item, "lastPushSuccessAt"),
        lastConfirmedTestAt: optionalInstant(item, "lastConfirmedTestAt"),
      },
    ];
  });
}

function readInvitation(value: unknown): ContactInvitation {
  const source = record(value);
  const pairingToken = optionalText(source, "pairingToken");
  const setupUrl = optionalText(source, "setupUrl", "pairingUrl");
  const expiresAt = optionalInstant(source, "expiresAt");
  if (!expiresAt) throw new Error("The server did not return a valid invitation expiry.");

  let url: URL;
  try {
    url = setupUrl
      ? new URL(setupUrl, window.location.origin)
      : new URL("/contact-setup", window.location.origin);
  } catch {
    throw new Error("The server returned an invalid contact setup URL.");
  }
  if (url.origin !== window.location.origin || !/^\/contact-setup\/?$/u.test(url.pathname)) {
    throw new Error("The server returned a contact setup URL outside this SailCheck app.");
  }
  const hash = new URLSearchParams(url.hash.replace(/^#/u, ""));
  const token = hash.get("pair") ?? pairingToken;
  if (!token || token.length < 43 || token.length > 512) {
    throw new Error("The server returned an incomplete one-time pairing invitation.");
  }
  url.search = "";
  url.hash = new URLSearchParams({ pair: token }).toString();
  return { pairingToken: token, setupUrl: url.toString(), expiresAt };
}

function readContactTest(value: unknown): ContactTestResult {
  const source = record(value);
  const deliveries = Array.isArray(source.deliveries)
    ? source.deliveries.flatMap((value) => {
        const status = optionalText(record(value), "status");
        return status ? [status] : [];
      })
    : [];
  const everyProviderAccepted =
    deliveries.length > 0 &&
    deliveries.every((status) => status === "accepted" || status === "confirmed");
  if (!everyProviderAccepted) {
    throw new Error("The server did not settle every configured TEST push delivery.");
  }
  return {
    deliveryCount: deliveries.length,
    explicitlyConfirmed:
      source.confirmed === true && deliveries.every((status) => status === "confirmed"),
    acceptedByPushService: source.acceptedByPushService === true,
    provider: optionalText(source, "provider"),
  };
}

export function SettingsPage({
  config,
  preflight,
  activeSession,
  onRefreshReadiness,
  onLogout,
}: {
  config: AppConfig;
  preflight: PreflightView | null;
  activeSession: boolean;
  onRefreshReadiness: () => Promise<void>;
  onLogout: () => void;
}) {
  const [devices, setDevices] = useState<DeviceView[]>([]);
  const [contactDevices, setContactDevices] = useState<ContactDeviceView[]>([]);
  const [ownerDeviceError, setOwnerDeviceError] = useState<string | null>(null);
  const [contactDeviceError, setContactDeviceError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [contactBusyId, setContactBusyId] = useState<string | null>(null);
  const [contactDevicesLoading, setContactDevicesLoading] = useState(true);
  const [invitationBusy, setInvitationBusy] = useState(false);
  const [invitation, setInvitation] = useState<ContactInvitation | null>(null);
  const [copyNotice, setCopyNotice] = useState<{ ok: boolean; message: string } | null>(null);
  const [testBusy, setTestBusy] = useState(false);
  const [testResult, setTestResult] = useState<ContactTestResult | null>(null);
  const pendingTestRequestId = useRef<string | null>(null);

  const loadOwnerDevices = useCallback(async (): Promise<void> => {
    setOwnerDeviceError(null);
    try {
      const result = await apiRequest<unknown>("/api/auth/devices");
      setDevices(readOwnerDevices(result.data));
    } catch (caught) {
      setOwnerDeviceError(errorMessage(caught));
    }
  }, []);

  const loadContactDevices = useCallback(async (): Promise<void> => {
    setContactDevicesLoading(true);
    setContactDeviceError(null);
    try {
      const result = await apiRequest<unknown>("/api/contact/devices");
      setContactDevices(readContactDevices(result.data));
    } catch (caught) {
      setContactDeviceError(errorMessage(caught));
    } finally {
      setContactDevicesLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadOwnerDevices();
    void loadContactDevices();
  }, [loadContactDevices, loadOwnerDevices]);

  async function refreshContactReadiness(): Promise<void> {
    await Promise.all([loadContactDevices(), onRefreshReadiness()]);
  }

  async function createInvitation(): Promise<void> {
    if (invitationBusy) return;
    setInvitationBusy(true);
    setActionError(null);
    setCopyNotice(null);
    try {
      const result = await apiRequest<unknown>("/api/contact/invitations", {
        method: "POST",
        body: { expiresInMinutes: 15 },
      });
      setInvitation(readInvitation(result.data));
    } catch (caught) {
      setInvitation(null);
      setActionError(
        `${errorMessage(caught)} No new pairing invitation has been confirmed. A timed-out request may still have created a short-lived invitation; do not share an unconfirmed URL.`,
      );
    } finally {
      setInvitationBusy(false);
    }
  }

  async function copyInvitationValue(value: string, label: string): Promise<void> {
    if (!invitation) return;
    setCopyNotice(null);
    if (!navigator.clipboard?.writeText) {
      setCopyNotice({
        ok: false,
        message: "Automatic copy is unavailable. Select and copy the setup URL manually.",
      });
      return;
    }
    try {
      await navigator.clipboard.writeText(value);
      setCopyNotice({
        ok: true,
        message: `The one-time ${label} was copied. Share it only with the intended contact.`,
      });
    } catch {
      setCopyNotice({
        ok: false,
        message: `The browser did not confirm copying. Select and copy the ${label} manually.`,
      });
    }
  }

  async function sendContactPushTest(): Promise<void> {
    if (testBusy) return;
    const clientRequestId = pendingTestRequestId.current ?? crypto.randomUUID();
    pendingTestRequestId.current = clientRequestId;
    setTestBusy(true);
    setTestResult(null);
    setActionError(null);
    try {
      const result = await apiRequest<unknown>("/api/contact/push/tests", {
        method: "POST",
        body: { clientRequestId },
      });
      const accepted = readContactTest(result.data);
      pendingTestRequestId.current = null;
      setTestResult(accepted);
      await refreshContactReadiness();
    } catch (caught) {
      setActionError(
        `${errorMessage(caught)} No provider acceptance or human receipt has been confirmed. Retry uses the same request ID.`,
      );
    } finally {
      setTestBusy(false);
    }
  }

  async function revokeContactDevice(id: string): Promise<void> {
    const warning = activeSession
      ? "A sailing timer is ACTIVE on the server. Revoking this paired contact device does NOT end or resolve the session and may remove a selected emergency-alert destination. Revoke it anyway?"
      : "Revoke this paired emergency-contact device and its push subscriptions? A new one-time invitation will be required to pair it again.";
    if (!window.confirm(warning)) return;
    setContactBusyId(id);
    setActionError(null);
    try {
      const result = await apiRequest<unknown>(`/api/contact/devices/${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
      if (record(result.data).revoked !== true) {
        throw new Error("The server did not confirm contact-device revocation.");
      }
      await refreshContactReadiness();
    } catch (caught) {
      setActionError(`${errorMessage(caught)} Contact-device revocation was not confirmed.`);
    } finally {
      setContactBusyId(null);
    }
  }

  async function revokeOwnerDevice(id: string): Promise<void> {
    const currentDevice = devices.some((device) => device.id === id && device.current);
    const warning =
      activeSession && currentDevice
        ? "A sailing timer is ACTIVE on the server. Revoking this phone will hide that timer here and stop its owner push reminders, but it will NOT end the session or stop contact alerts. Revoke this phone anyway?"
        : "Revoke this owner device session? The device will need the bootstrap code to sign in again.";
    if (!window.confirm(warning)) return;
    setBusyId(id);
    setActionError(null);
    try {
      const result = await apiRequest<unknown>(`/api/auth/devices/${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
      if (record(result.data).revoked !== true) {
        throw new Error("The server did not confirm owner-device revocation.");
      }
      if (currentDevice) {
        setCsrfToken(null);
        onLogout();
        return;
      }
      await loadOwnerDevices();
    } catch (caught) {
      setActionError(`${errorMessage(caught)} Owner-device revocation was not confirmed.`);
    } finally {
      setBusyId(null);
    }
  }

  async function logout(): Promise<void> {
    if (
      activeSession &&
      !window.confirm(
        "A sailing timer is ACTIVE on the server. Signing out will hide it on this phone and stop this phone's owner push reminders, but it will NOT end the session or stop contact alerts. Sign out anyway?",
      )
    )
      return;
    setActionError(null);
    try {
      const result = await apiRequest<unknown>("/api/auth/logout", { method: "POST", body: {} });
      if (record(result.data).authenticated !== false) {
        throw new Error("The server did not confirm owner logout.");
      }
      setCsrfToken(null);
      onLogout();
    } catch (caught) {
      setActionError(`${errorMessage(caught)} Logout was not confirmed.`);
    }
  }

  const pushSelected =
    config.emergencyContactChannels === "push" || config.emergencyContactChannels === "sms,push";
  const subscriptionCount = contactDevices.reduce(
    (total, device) => total + device.subscriptionCount,
    0,
  );

  return (
    <AppFrame>
      <div className="content-stack">
        <header className="hero hero--compact">
          <p className="eyebrow">Owner-only</p>
          <h1>Settings and devices</h1>
        </header>

        {[ownerDeviceError, contactDeviceError, actionError]
          .filter((message): message is string => message !== null)
          .map((message) => (
            <div className="alert alert--danger" role="alert" key={message}>
              {message}
            </div>
          ))}

        <section className="panel" aria-labelledby="contact-alert-path-title">
          <p className="eyebrow">Emergency-contact delivery</p>
          <h2 id="contact-alert-path-title">Selected alert channels</h2>
          <div className="status-list">
            <StatusItem
              label="Server selection"
              value={contactChannelsLabel(config.emergencyContactChannels)}
              tone={preflight?.contactChannelsValid ? "neutral" : "danger"}
              detail={
                preflight?.contactChannelsValid
                  ? "Every selected channel must pass preflight before a real sail can start."
                  : "The server has not confirmed a valid channel selection."
              }
            />
            {pushSelected ? (
              <>
                <StatusItem
                  label="Paired contact subscriptions"
                  value={String(preflight?.contactPushSubscriptionCount ?? subscriptionCount)}
                  tone={
                    (preflight?.contactPushSubscriptionCount ?? subscriptionCount) > 0
                      ? "good"
                      : "danger"
                  }
                />
                <StatusItem
                  label="Last explicit contact test"
                  value={
                    preflight?.contactPushTestConfirmed
                      ? formatDateTime(preflight.lastConfirmedContactPushTestAt, config.timeZone)
                      : "Not confirmed"
                  }
                  tone={preflight?.contactPushTestConfirmed ? "good" : "danger"}
                  detail="A provider-accepted push does not prove that the contact received it."
                />
                <StatusItem
                  label="Real contact alert path"
                  value={preflight?.realContactAlertPathReady ? "Ready" : "Blocked"}
                  tone={preflight?.realContactAlertPathReady ? "good" : "danger"}
                  detail="The backend rejects a real-session start while any selected contact channel is unready."
                />
              </>
            ) : null}
          </div>
        </section>

        <section className="panel form-stack" aria-labelledby="contact-invitation-title">
          <div>
            <p className="eyebrow">One-time pairing</p>
            <h2 id="contact-invitation-title">Invite an emergency-contact device</h2>
            <p>
              The URL expires after 15 minutes and can pair one limited, notification-only contact
              device. Share it only with the intended emergency contact.
            </p>
          </div>
          <button
            type="button"
            className="button button--secondary button--wide"
            onClick={createInvitation}
            disabled={invitationBusy}
          >
            {invitationBusy ? "Waiting for server…" : "Create one-time setup URL"}
          </button>
          {invitation ? (
            <>
              <label>
                <span>One-time contact setup URL</span>
                <input
                  type="text"
                  readOnly
                  value={invitation.setupUrl}
                  onFocus={(event) => event.currentTarget.select()}
                  aria-describedby="contact-invitation-expiry"
                />
              </label>
              <small id="contact-invitation-expiry">
                Expires {formatDateTime(invitation.expiresAt, config.timeZone)}. SailCheck cannot
                show this one-time URL again after it leaves this screen.
              </small>
              <label>
                <span>One-time pairing code</span>
                <input
                  type="text"
                  readOnly
                  value={invitation.pairingToken}
                  onFocus={(event) => event.currentTarget.select()}
                  autoComplete="off"
                />
              </label>
              <button
                type="button"
                className="button button--primary button--wide"
                onClick={() => copyInvitationValue(invitation.setupUrl, "setup URL")}
              >
                Copy one-time setup URL
              </button>
              <button
                type="button"
                className="button button--secondary button--wide"
                onClick={() => copyInvitationValue(invitation.pairingToken, "pairing code")}
              >
                Copy one-time pairing code
              </button>
            </>
          ) : null}
          {copyNotice ? (
            <div
              className={`alert ${copyNotice.ok ? "alert--success" : "alert--danger"}`}
              role={copyNotice.ok ? "status" : "alert"}
            >
              {copyNotice.message}
            </div>
          ) : null}
        </section>

        <section className="panel" aria-labelledby="contact-devices-title">
          <div className="section-heading">
            <div>
              <p className="eyebrow">Sanitized device list</p>
              <h2 id="contact-devices-title">Paired emergency-contact devices</h2>
            </div>
            <button
              type="button"
              className="button button--small button--secondary"
              onClick={refreshContactReadiness}
              disabled={contactDevicesLoading}
            >
              Refresh
            </button>
          </div>
          {contactDevicesLoading && contactDevices.length === 0 ? (
            <div role="status">Loading paired contact devices…</div>
          ) : contactDevices.length ? (
            <ul className="device-list">
              {contactDevices.map((device) => (
                <li key={device.id}>
                  <span>
                    <strong>{device.label}</strong>
                    <small>
                      Last contact {formatDateTime(device.lastSeenAt, config.timeZone)} · expires{" "}
                      {formatDateTime(device.expiresAt, config.timeZone)}
                    </small>
                    <small>
                      Active push subscriptions: {device.subscriptionCount}. Push provider last
                      accepted a notification:{" "}
                      {formatDateTime(device.lastPushSuccessAt, config.timeZone)}.
                    </small>
                    <small>
                      Explicit TEST receipt:{" "}
                      {device.lastConfirmedTestAt
                        ? formatDateTime(device.lastConfirmedTestAt, config.timeZone)
                        : "never confirmed by this contact"}
                      .
                    </small>
                  </span>
                  <button
                    type="button"
                    className="button button--small button--danger"
                    onClick={() => revokeContactDevice(device.id)}
                    disabled={contactBusyId === device.id}
                  >
                    {contactBusyId === device.id ? "Revoking…" : "Revoke contact device"}
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p>No active paired emergency-contact device was returned.</p>
          )}
        </section>

        <section className="panel form-stack" aria-labelledby="contact-test-title">
          <div>
            <p className="eyebrow">TEST ONLY — NO EMERGENCY</p>
            <h2 id="contact-test-title">Test emergency-contact push</h2>
            <p>
              This sends an unmistakable test to every active paired contact subscription. Provider
              acceptance is not proof of device delivery or human receipt.
            </p>
          </div>
          <button
            type="button"
            className="button button--secondary button--wide"
            onClick={sendContactPushTest}
            disabled={testBusy || subscriptionCount < 1}
          >
            {testBusy ? "Waiting for provider…" : "Send TEST push"}
          </button>
          {subscriptionCount < 1 ? (
            <small>Pair and verify at least one contact push subscription first.</small>
          ) : null}
          {testResult ? (
            <div
              className={`alert ${testResult.explicitlyConfirmed ? "alert--success" : "alert--warning"}`}
              role="status"
            >
              <strong>TEST ONLY — NO EMERGENCY.</strong>{" "}
              {testResult.explicitlyConfirmed
                ? `The server reports explicit contact confirmation for all ${testResult.deliveryCount} test deliveries.`
                : testResult.acceptedByPushService
                  ? `The external push service accepted ${testResult.deliveryCount} test deliveries. Contact receipt is NOT confirmed. Ask the contact to open the notification and press “I received this TEST notification,” then refresh.`
                  : `The mock path processed ${testResult.deliveryCount} test deliveries, but no external push-service acceptance occurred. No human receipt is confirmed.`}
            </div>
          ) : null}
        </section>

        <section className="panel" aria-labelledby="owner-devices-title">
          <h2 id="owner-devices-title">Authorised owner devices</h2>
          {devices.length ? (
            <ul className="device-list">
              {devices.map((device) => (
                <li key={device.id}>
                  <span>
                    <strong>
                      {device.label}
                      {device.current ? " (this device)" : ""}
                    </strong>
                    <small>
                      Last used {formatDateTime(device.lastSeenAt, config.timeZone)} · expires{" "}
                      {formatDateTime(device.expiresAt, config.timeZone)}
                    </small>
                  </span>
                  <button
                    type="button"
                    className="button button--small button--danger"
                    onClick={() => revokeOwnerDevice(device.id)}
                    disabled={busyId === device.id}
                  >
                    {busyId === device.id ? "Revoking…" : "Revoke"}
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p>No owner device list was returned.</p>
          )}
        </section>

        <InstallGuide />
        <SetupCapabilities
          timeZone={config.timeZone}
          contactChannels={config.emergencyContactChannels}
          showContactAlertTests={false}
        />
        <section className="panel">
          <h2>Sign out this owner device</h2>
          <button type="button" className="button button--secondary" onClick={logout}>
            Sign out
          </button>
        </section>
      </div>
    </AppFrame>
  );
}
