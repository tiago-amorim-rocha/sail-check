import { useEffect, useRef, useState } from "react";
import { apiRequest, errorMessage } from "../lib/api";
import { acceptedSmsTestTimestamp } from "../lib/capability-truth";
import { getFreshLocation } from "../lib/geolocation";
import { ensurePushSubscription, keyToBase64Url, subscriptionUsesVapidKey } from "../lib/push";
import { formatDateTime } from "../lib/time";
import { useInstallStatus } from "../hooks/useInstallStatus";
import type { EmergencyContactChannels } from "../types";

type CapabilityState = "unknown" | "working" | "ready" | "warning" | "unavailable";

function readPublicKey(value: unknown): string | null {
  if (typeof value !== "object" || value === null) return null;
  const source = value as Record<string, unknown>;
  return typeof source.publicKey === "string"
    ? source.publicKey
    : typeof source.vapidPublicKey === "string"
      ? source.vapidPublicKey
      : null;
}

export function InstallGuide() {
  const installed = useInstallStatus();
  if (installed) {
    return (
      <div className="status-inline status-inline--good">
        <span aria-hidden="true">✓</span>
        <span>
          <strong>Installed Home Screen app</strong>
          <small>Standalone PWA mode detected.</small>
        </span>
      </div>
    );
  }
  return (
    <section className="install-guide" aria-labelledby="install-title">
      <p className="eyebrow">iPhone installation</p>
      <h2 id="install-title">Add SailCheck to your Home Screen</h2>
      <ol>
        <li>Open this page in Safari on your iPhone.</li>
        <li>Tap the Share button.</li>
        <li>
          Choose <strong>Add to Home Screen</strong>, then open SailCheck from its new icon.
        </li>
      </ol>
      <p>
        Web Push reminders on iPhone require the installed Home Screen app. This browser view does
        not count as notification-ready.
      </p>
    </section>
  );
}

export function SetupCapabilities({
  timeZone,
  contactChannels,
  showContactAlertTests = true,
}: {
  timeZone: string;
  contactChannels: EmergencyContactChannels;
  showContactAlertTests?: boolean;
}) {
  const installed = useInstallStatus();
  const [pushState, setPushState] = useState<CapabilityState>("unknown");
  const [pushDetail, setPushDetail] = useState("Not checked");
  const [locationState, setLocationState] = useState<CapabilityState>("unknown");
  const [locationDetail, setLocationDetail] = useState("Not checked");
  const [smsTestState, setSmsTestState] = useState<CapabilityState>("unknown");
  const [smsTestDetail, setSmsTestDetail] = useState("No SMS test requested in this session.");
  const [contactTestState, setContactTestState] = useState<CapabilityState>("unknown");
  const [contactTestDetail, setContactTestDetail] = useState(
    "No emergency-contact push test requested in this session.",
  );
  const pendingSmsTestRequestId = useRef<string | null>(null);
  const pendingContactTestRequestId = useRef<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    if (
      !("Notification" in window) ||
      !("serviceWorker" in navigator) ||
      !("PushManager" in window)
    ) {
      setPushState("unavailable");
      setPushDetail("This browser does not expose standards-based Web Push.");
      return () => {
        cancelled = true;
      };
    }
    if (Notification.permission === "granted") {
      void Promise.all([apiRequest<unknown>("/api/push/public-key"), navigator.serviceWorker.ready])
        .then(async ([result, registration]) => {
          const publicKey = readPublicKey(result.data);
          if (!publicKey) throw new Error("The server has no usable VAPID public key.");
          const subscription = await registration.pushManager.getSubscription();
          if (!subscription || !subscriptionUsesVapidKey(subscription, publicKey)) {
            if (!cancelled) {
              setPushState("warning");
              setPushDetail(
                subscription
                  ? "The local subscription uses an outdated VAPID key and must be renewed."
                  : "Permission granted; subscription missing.",
              );
            }
            return;
          }
          const verification = await apiRequest<unknown>("/api/push/subscriptions/verify", {
            method: "POST",
            body: { endpoint: subscription.endpoint },
          });
          const source =
            typeof verification.data === "object" && verification.data !== null
              ? (verification.data as Record<string, unknown>)
              : {};
          if (!cancelled) {
            setPushState(source.registered === true ? "ready" : "warning");
            setPushDetail(
              source.registered === true
                ? "The current VAPID key and server registration are confirmed."
                : "The browser subscription is not registered for this owner device.",
            );
          }
        })
        .catch(() => {
          if (!cancelled) {
            setPushState("warning");
            setPushDetail("Could not verify the current push subscription with the server.");
          }
        });
    } else if (Notification.permission === "denied") {
      setPushState("warning");
      setPushDetail("Notifications are denied in device settings.");
    }
    return () => {
      cancelled = true;
    };
  }, []);

  async function enableNotifications(): Promise<void> {
    if (!installed) {
      setPushState("warning");
      setPushDetail("Install and open the Home Screen app before enabling iPhone reminders.");
      return;
    }
    if (
      !("Notification" in window) ||
      !("serviceWorker" in navigator) ||
      !("PushManager" in window)
    ) {
      setPushState("unavailable");
      setPushDetail("Web Push is not supported here.");
      return;
    }
    setPushState("working");
    setPushDetail("Waiting for notification permission…");
    try {
      const permission = await Notification.requestPermission();
      if (permission !== "granted") {
        setPushState("warning");
        setPushDetail(
          permission === "denied"
            ? "Notifications were denied."
            : "Notification permission was not granted.",
        );
        return;
      }
      const [{ data }, registration] = await Promise.all([
        apiRequest<unknown>("/api/push/public-key"),
        navigator.serviceWorker.ready,
      ]);
      const publicKey = readPublicKey(data);
      if (!publicKey) throw new Error("The server has no usable VAPID public key.");
      const subscription = await ensurePushSubscription(registration, publicKey);
      const stored = await apiRequest<unknown>("/api/push/subscriptions", {
        method: "POST",
        body: {
          endpoint: subscription.endpoint,
          p256dh: keyToBase64Url(subscription.getKey("p256dh")),
          authSecret: keyToBase64Url(subscription.getKey("auth")),
        },
      });
      const storedSource =
        typeof stored.data === "object" && stored.data !== null
          ? (stored.data as Record<string, unknown>)
          : {};
      if (storedSource.subscribed !== true) {
        throw new Error("The server did not confirm owner push-subscription storage.");
      }
      const verification = await apiRequest<unknown>("/api/push/subscriptions/verify", {
        method: "POST",
        body: { endpoint: subscription.endpoint },
      });
      const verificationSource =
        typeof verification.data === "object" && verification.data !== null
          ? (verification.data as Record<string, unknown>)
          : {};
      if (verificationSource.registered !== true) {
        throw new Error("The server did not verify this owner push subscription.");
      }
      setPushState("ready");
      setPushDetail("The server verified this device against the current VAPID key.");
    } catch (error) {
      setPushState("warning");
      setPushDetail(errorMessage(error));
    }
  }

  async function enableLocation(): Promise<void> {
    setLocationState("working");
    setLocationDetail("Requesting a fresh position…");
    const result = await getFreshLocation();
    if (!result.ok) {
      setLocationState("warning");
      setLocationDetail(result.message);
      return;
    }
    setLocationState("ready");
    setLocationDetail(
      `Position available at ${formatDateTime(result.location.capturedAt, timeZone)}, accuracy ±${Math.round(result.location.accuracyM)} m.`,
    );
  }

  async function sendSmsTestAlert(): Promise<void> {
    const clientRequestId = pendingSmsTestRequestId.current ?? crypto.randomUUID();
    pendingSmsTestRequestId.current = clientRequestId;
    setSmsTestState("working");
    setSmsTestDetail("Asking the server to send an unmistakably labelled SMS test…");
    try {
      const result = await apiRequest<unknown>("/api/alerts/test", {
        method: "POST",
        body: { clientRequestId },
      });
      const acceptedAt = acceptedSmsTestTimestamp(result.data);
      if (!acceptedAt) {
        throw new Error(
          "The server did not confirm SMS-provider acceptance with a valid server timestamp.",
        );
      }
      pendingSmsTestRequestId.current = null;
      setSmsTestState("warning");
      setSmsTestDetail(
        `The configured SMS provider accepted the TEST ONLY request at ${formatDateTime(acceptedAt, timeZone)}. This does not prove human receipt; confirm it directly with the contact.`,
      );
    } catch (error) {
      setSmsTestState("warning");
      setSmsTestDetail(`${errorMessage(error)} Retry uses the same request ID.`);
    }
  }

  async function sendContactPushTestAlert(): Promise<void> {
    const clientRequestId = pendingContactTestRequestId.current ?? crypto.randomUUID();
    pendingContactTestRequestId.current = clientRequestId;
    setContactTestState("working");
    setContactTestDetail("Asking the configured push provider to accept a TEST notification…");
    try {
      const result = await apiRequest<unknown>("/api/contact/push/tests", {
        method: "POST",
        body: { clientRequestId },
      });
      const source =
        typeof result.data === "object" && result.data !== null
          ? (result.data as Record<string, unknown>)
          : {};
      const deliveries = Array.isArray(source.deliveries) ? source.deliveries : [];
      const statuses = deliveries.flatMap((value) => {
        if (typeof value !== "object" || value === null) return [];
        const status = (value as Record<string, unknown>).status;
        return typeof status === "string" ? [status] : [];
      });
      const settled =
        statuses.length > 0 &&
        statuses.every((status) => status === "accepted" || status === "confirmed");
      if (!settled) {
        throw new Error("The server did not settle every configured TEST push delivery.");
      }
      const confirmed =
        source.confirmed === true && statuses.every((status) => status === "confirmed");
      pendingContactTestRequestId.current = null;
      setContactTestState(confirmed ? "ready" : "warning");
      setContactTestDetail(
        confirmed
          ? "The server reports that every TEST push was explicitly confirmed by the paired contact."
          : source.acceptedByPushService === true
            ? `The external push service accepted ${statuses.length} TEST notification${statuses.length === 1 ? "" : "s"}. Contact receipt is NOT confirmed; ask the contact to open it and press the explicit confirmation button.`
            : `The mock path processed ${statuses.length} TEST notification${statuses.length === 1 ? "" : "s"}, but no external push-service acceptance or human receipt occurred.`,
      );
    } catch (error) {
      setContactTestState("warning");
      setContactTestDetail(`${errorMessage(error)} Retry uses the same request ID.`);
    }
  }

  const smsSelected = contactChannels === "sms" || contactChannels === "sms,push";
  const contactPushSelected = contactChannels === "push" || contactChannels === "sms,push";

  return (
    <section aria-labelledby="capabilities-title">
      <p className="eyebrow">Device setup</p>
      <h2 id="capabilities-title">Permissions and test alert</h2>
      <div className="capability-card">
        <div>
          <h3>Owner reminders</h3>
          <p>{pushDetail}</p>
        </div>
        <button
          type="button"
          className="button button--secondary"
          onClick={enableNotifications}
          disabled={pushState === "working" || pushState === "ready"}
        >
          {pushState === "working"
            ? "Enabling…"
            : pushState === "ready"
              ? "Notifications enabled"
              : "Enable notifications"}
        </button>
      </div>
      <div className="capability-card">
        <div>
          <h3>GPS access</h3>
          <p>{locationDetail}</p>
        </div>
        <button
          type="button"
          className="button button--secondary"
          onClick={enableLocation}
          disabled={locationState === "working"}
        >
          {locationState === "working" ? "Getting location…" : "Check location access"}
        </button>
      </div>
      {showContactAlertTests && smsSelected ? (
        <div className="capability-card">
          <div>
            <h3>Emergency-contact SMS test</h3>
            <p>{smsTestDetail}</p>
          </div>
          <button
            type="button"
            className="button button--secondary"
            onClick={sendSmsTestAlert}
            disabled={smsTestState === "working"}
          >
            {smsTestState === "working" ? "Sending SMS test…" : "Send TEST SMS"}
          </button>
        </div>
      ) : null}
      {showContactAlertTests && contactPushSelected ? (
        <div className="capability-card">
          <div>
            <h3>Emergency-contact push test</h3>
            <p>{contactTestDetail}</p>
          </div>
          <button
            type="button"
            className="button button--secondary"
            onClick={sendContactPushTestAlert}
            disabled={contactTestState === "working"}
          >
            {contactTestState === "working" ? "Sending push test…" : "Send TEST push"}
          </button>
        </div>
      ) : null}
      {showContactAlertTests ? (
        <p className="fine-print">
          Every test message must begin “TEST ONLY — NO EMERGENCY”. Provider acceptance is not proof
          of human receipt.
        </p>
      ) : null}
    </section>
  );
}
