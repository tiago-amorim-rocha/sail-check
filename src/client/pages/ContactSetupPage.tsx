import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { AppFrame } from "../components/AppFrame";
import { InstallGuide } from "../components/InstallAndPermissions";
import { SafetyDisclaimer } from "../components/SafetyDisclaimer";
import { StatusItem, type StatusTone } from "../components/SystemStatus";
import { useInstallStatus } from "../hooks/useInstallStatus";
import { apiRequest, errorMessage } from "../lib/api";
import { Link } from "../lib/navigation";
import { ensurePushSubscription, keyToBase64Url, subscriptionUsesVapidKey } from "../lib/push";
import { formatDateTime } from "../lib/time";

type ContactDevice = {
  id: string;
  label: string;
  createdAt: string | null;
  expiresAt: string | null;
  lastSeenAt: string | null;
};

type ContactSession =
  | { authenticated: false }
  | { authenticated: true; csrfToken: string; device: ContactDevice };

type ContactAuthState =
  | { kind: "loading" }
  | { kind: "signed-out" }
  | { kind: "authenticated"; device: ContactDevice }
  | { kind: "error"; message: string };

type ContactPushState =
  | "idle"
  | "checking"
  | "install-required"
  | "unsupported"
  | "permission-needed"
  | "denied"
  | "missing"
  | "subscribing"
  | "verified"
  | "error";

type TestConfirmationState = "idle" | "confirming" | "confirmed" | "error";

type JsonRecord = Record<string, unknown>;

const CONTACT_SESSION_PATH = "/api/contact/session";
const CONTACT_ENROLL_PATH = "/api/contact/enroll";
const CONTACT_LOGOUT_PATH = "/api/contact/logout";
const CONTACT_PUSH_PUBLIC_KEY_PATH = "/api/contact/push/public-key";
const CONTACT_PUSH_SUBSCRIPTIONS_PATH = "/api/contact/push/subscriptions";
const CONTACT_PUSH_VERIFY_PATH = "/api/contact/push/subscriptions/verify";

function record(value: unknown): JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonRecord)
    : {};
}

function optionalText(source: JsonRecord, key: string): string | null {
  const value = source[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function readContactSession(value: unknown): ContactSession {
  const source = record(value);
  if (source.authenticated !== true) return { authenticated: false };
  const csrfToken = optionalText(source, "csrfToken");
  const deviceSource = record(source.device);
  const id = optionalText(deviceSource, "id");
  if (!csrfToken || !id) {
    throw new Error("The server returned an incomplete emergency-contact session.");
  }
  return {
    authenticated: true,
    csrfToken,
    device: {
      id,
      label: optionalText(deviceSource, "label") ?? "Emergency-contact device",
      createdAt: optionalText(deviceSource, "createdAt"),
      expiresAt: optionalText(deviceSource, "expiresAt"),
      lastSeenAt: optionalText(deviceSource, "lastSeenAt"),
    },
  };
}

function readPublicKey(value: unknown): string | null {
  const source = record(value);
  return optionalText(source, "publicKey");
}

function readRegistered(value: unknown): boolean {
  return record(value).registered === true;
}

function pairingTokenFromHash(hashText: string): string {
  const normalizedHash = hashText.replace(/^#/u, "");
  const hashParameters = new URLSearchParams(normalizedHash);
  const token =
    hashParameters.get("pair") ??
    hashParameters.get("pairingToken") ??
    hashParameters.get("token") ??
    hashParameters.get("code") ??
    (normalizedHash && !normalizedHash.includes("=") ? normalizedHash : null) ??
    "";
  return token.length <= 512 ? token : "";
}

export function pairingTokenFromInput(value: string): string {
  const input = value.trim();
  if (!input || input.length > 2_048) return "";
  try {
    const url = new URL(input);
    if (
      url.origin !== window.location.origin ||
      !/^\/contact-setup\/?$/u.test(url.pathname) ||
      url.search
    ) {
      return "";
    }
    return pairingTokenFromHash(url.hash);
  } catch {
    return input.length <= 512 ? input : "";
  }
}

function pairingTokenFromLocation(): string {
  // Invitation bearer material belongs in the URL fragment so it is not sent
  // in the HTTP request, reverse-proxy logs, or referrers. Query-string values
  // are deliberately never consumed; users can paste a code manually instead.
  return pairingTokenFromHash(window.location.hash);
}

function testDeliveryIdFromLocation(): string | null {
  const parameters = new URLSearchParams(window.location.hash.replace(/^#/u, ""));
  const value = parameters.get("test");
  return value &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value)
    ? value
    : null;
}

function clearContactSecretsFromAddressBar(): void {
  const url = new URL(window.location.href);
  const hasSensitiveQuery = ["pair", "pairingToken", "token", "code"].some((key) =>
    url.searchParams.has(key),
  );
  if (hasSensitiveQuery || url.hash) {
    window.history.replaceState(window.history.state, "", "/contact-setup");
  }
}

async function contactSessionRequest(): Promise<ContactSession> {
  const result = await apiRequest<unknown>(CONTACT_SESSION_PATH, {
    csrf: false,
    // Explicit null selects the contact role without reading or replacing owner CSRF state.
    csrfTokenOverride: null,
  });
  return readContactSession(result.data);
}

async function serviceWorkerRegistration(): Promise<ServiceWorkerRegistration> {
  return new Promise((resolve, reject) => {
    const timeout = window.setTimeout(() => {
      reject(new Error("The SailCheck service worker was not ready in time."));
    }, 12_000);
    void navigator.serviceWorker.ready.then(
      (registration) => {
        window.clearTimeout(timeout);
        resolve(registration);
      },
      (error: unknown) => {
        window.clearTimeout(timeout);
        reject(error);
      },
    );
  });
}

function notificationPermissionGranted(): boolean {
  return "Notification" in window && Notification.permission === "granted";
}

function pushPresentation(state: ContactPushState): {
  value: string;
  detail: string;
  tone: StatusTone;
} {
  switch (state) {
    case "verified":
      return {
        value: "Server verified",
        detail: "This installed device is registered for emergency-contact notifications.",
        tone: "good",
      };
    case "checking":
      return {
        value: "Checking",
        detail: "Inspecting this device and server registration.",
        tone: "neutral",
      };
    case "subscribing":
      return {
        value: "Waiting",
        detail: "Permission or server confirmation is still pending.",
        tone: "neutral",
      };
    case "install-required":
      return {
        value: "Install first",
        detail: "On iPhone, notifications require the installed Home Screen app.",
        tone: "warning",
      };
    case "unsupported":
      return {
        value: "Unavailable",
        detail: "This browser does not expose the required Service Worker and Push APIs.",
        tone: "danger",
      };
    case "denied":
      return {
        value: "Permission denied",
        detail: "Allow SailCheck notifications in device settings, then return and recheck.",
        tone: "danger",
      };
    case "missing":
      return {
        value: "Not registered",
        detail: "Permission may exist, but the server has not verified this contact device.",
        tone: "warning",
      };
    case "error":
      return {
        value: "Could not verify",
        detail: "No contact notification readiness has been confirmed.",
        tone: "danger",
      };
    default:
      return {
        value: "Not enabled",
        detail: "Use the button below to request permission and register this device.",
        tone: "warning",
      };
  }
}

export function ContactSetupPage() {
  const installed = useInstallStatus();
  const mountedRef = useRef(true);
  const [authState, setAuthState] = useState<ContactAuthState>({ kind: "loading" });
  const [contactCsrfToken, setContactCsrfToken] = useState<string | null>(null);
  const [pairingToken, setPairingToken] = useState(pairingTokenFromLocation);
  const [testDeliveryId] = useState(testDeliveryIdFromLocation);
  const [deviceLabel, setDeviceLabel] = useState("Emergency contact iPhone");
  const [enrolling, setEnrolling] = useState(false);
  const [enrollmentError, setEnrollmentError] = useState<string | null>(null);
  const [sessionNotice, setSessionNotice] = useState<string | null>(null);
  const [pushState, setPushState] = useState<ContactPushState>("idle");
  const [pushError, setPushError] = useState<string | null>(null);
  const [loggingOut, setLoggingOut] = useState(false);
  const [testConfirmationState, setTestConfirmationState] = useState<TestConfirmationState>("idle");
  const [testConfirmedAt, setTestConfirmedAt] = useState<string | null>(null);
  const [testConfirmationError, setTestConfirmationError] = useState<string | null>(null);

  const adoptSession = useCallback((session: ContactSession): boolean => {
    if (!mountedRef.current) return false;
    if (!session.authenticated) {
      setContactCsrfToken(null);
      setAuthState({ kind: "signed-out" });
      return false;
    }
    setContactCsrfToken(session.csrfToken);
    setAuthState({ kind: "authenticated", device: session.device });
    return true;
  }, []);

  const loadSession = useCallback(async () => {
    setAuthState({ kind: "loading" });
    try {
      adoptSession(await contactSessionRequest());
    } catch (error) {
      if (mountedRef.current) {
        setContactCsrfToken(null);
        setAuthState({ kind: "error", message: errorMessage(error) });
      }
    }
  }, [adoptSession]);

  const inspectSubscription = useCallback(
    async (csrfToken: string) => {
      setPushError(null);
      if (!installed) {
        setPushState("install-required");
        return;
      }
      if (
        !("Notification" in window) ||
        !("serviceWorker" in navigator) ||
        !("PushManager" in window)
      ) {
        setPushState("unsupported");
        return;
      }
      if (Notification.permission === "denied") {
        setPushState("denied");
        return;
      }
      if (Notification.permission !== "granted") {
        setPushState("permission-needed");
        return;
      }
      setPushState("checking");
      try {
        const [{ data }, registration] = await Promise.all([
          apiRequest<unknown>(CONTACT_PUSH_PUBLIC_KEY_PATH, {
            csrf: false,
            csrfTokenOverride: csrfToken,
          }),
          serviceWorkerRegistration(),
        ]);
        const publicKey = readPublicKey(data);
        if (!publicKey) throw new Error("The server has no usable contact-notification VAPID key.");
        const subscription = await registration.pushManager.getSubscription();
        if (!subscription || !subscriptionUsesVapidKey(subscription, publicKey)) {
          if (mountedRef.current) setPushState("missing");
          return;
        }
        const result = await apiRequest<unknown>(CONTACT_PUSH_VERIFY_PATH, {
          method: "POST",
          body: { endpoint: subscription.endpoint },
          csrfTokenOverride: csrfToken,
        });
        if (!mountedRef.current) return;
        setPushState(readRegistered(result.data) ? "verified" : "missing");
      } catch (error) {
        if (mountedRef.current) {
          setPushState("error");
          setPushError(errorMessage(error));
        }
      }
    },
    [installed],
  );

  useLayoutEffect(() => {
    // Pairing and test-delivery bearer material must not remain in browser chrome/history.
    clearContactSecretsFromAddressBar();
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void loadSession();
    return () => {
      mountedRef.current = false;
    };
  }, [loadSession]);

  useEffect(() => {
    if (authState.kind === "authenticated" && contactCsrfToken) {
      void inspectSubscription(contactCsrfToken);
    } else {
      setPushState("idle");
      setPushError(null);
    }
  }, [authState.kind, contactCsrfToken, inspectSubscription]);

  async function enroll(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const normalizedPairingToken = pairingTokenFromInput(pairingToken);
    if (!installed) {
      setEnrollmentError(
        "Install SailCheck and open the Home Screen app before pairing. The one-time code was not sent or consumed.",
      );
      return;
    }
    if (!normalizedPairingToken || !deviceLabel.trim() || enrolling) return;
    setEnrolling(true);
    setEnrollmentError(null);
    setSessionNotice(null);
    try {
      const result = await apiRequest<unknown>(CONTACT_ENROLL_PATH, {
        method: "POST",
        csrf: false,
        csrfTokenOverride: null,
        body: { pairingToken: normalizedPairingToken, deviceLabel: deviceLabel.trim() },
      });
      const session = readContactSession(result.data);
      if (!session.authenticated) {
        throw new Error("The server did not confirm emergency-contact device enrollment.");
      }
      if (adoptSession(session)) {
        setPairingToken("");
        setSessionNotice("The server enrolled this emergency-contact device.");
      }
    } catch (error) {
      // A one-time token can be consumed even when its response is lost. Recover the
      // role-specific cookie before asking the contact to obtain another invitation.
      try {
        const recovered = await contactSessionRequest();
        if (recovered.authenticated && adoptSession(recovered)) {
          setPairingToken("");
          setSessionNotice(
            "The enrollment response was interrupted, but the server confirms this contact device is enrolled.",
          );
          return;
        }
      } catch {
        // Preserve the original enrollment failure below.
      }
      if (mountedRef.current) {
        setEnrollmentError(
          `${errorMessage(error)} No contact-device enrollment has been confirmed. Ask the owner for a new one-time pairing code if this code was already used or expired.`,
        );
      }
    } finally {
      if (mountedRef.current) setEnrolling(false);
    }
  }

  async function enableNotifications(): Promise<void> {
    if (!contactCsrfToken || authState.kind !== "authenticated") return;
    setPushError(null);
    if (!installed) {
      setPushState("install-required");
      setPushError(
        "Install SailCheck to the iPhone Home Screen, open the installed app, and return to Emergency-contact setup before enabling notifications.",
      );
      return;
    }
    if (
      !("Notification" in window) ||
      !("serviceWorker" in navigator) ||
      !("PushManager" in window)
    ) {
      setPushState("unsupported");
      return;
    }
    setPushState("subscribing");
    try {
      // This permission request is intentionally inside the explicit user-click handler.
      const permission = await Notification.requestPermission();
      if (permission !== "granted") {
        setPushState(permission === "denied" ? "denied" : "permission-needed");
        return;
      }
      const [{ data }, registration] = await Promise.all([
        apiRequest<unknown>(CONTACT_PUSH_PUBLIC_KEY_PATH, {
          csrf: false,
          csrfTokenOverride: contactCsrfToken,
        }),
        serviceWorkerRegistration(),
      ]);
      const publicKey = readPublicKey(data);
      if (!publicKey) throw new Error("The server has no usable contact-notification VAPID key.");
      const subscription = await ensurePushSubscription(registration, publicKey);
      const p256dh = keyToBase64Url(subscription.getKey("p256dh"));
      const authSecret = keyToBase64Url(subscription.getKey("auth"));
      if (!p256dh || !authSecret) {
        throw new Error("The browser returned an incomplete push subscription.");
      }
      await apiRequest(CONTACT_PUSH_SUBSCRIPTIONS_PATH, {
        method: "POST",
        body: { endpoint: subscription.endpoint, p256dh, authSecret },
        csrfTokenOverride: contactCsrfToken,
      });
      const verification = await apiRequest<unknown>(CONTACT_PUSH_VERIFY_PATH, {
        method: "POST",
        body: { endpoint: subscription.endpoint },
        csrfTokenOverride: contactCsrfToken,
      });
      if (!readRegistered(verification.data)) {
        throw new Error("The server did not verify this contact push subscription.");
      }
      if (mountedRef.current) setPushState("verified");
    } catch (error) {
      if (mountedRef.current) {
        setPushState("error");
        setPushError(errorMessage(error));
      }
    }
  }

  async function logout(): Promise<void> {
    if (!contactCsrfToken || authState.kind !== "authenticated" || loggingOut) return;
    if (
      !window.confirm(
        "Remove this emergency-contact device? This may be the sailor's only push alert path. Coordinate with Tiago and do not continue during an active sail unless another confirmed alert path is available.",
      )
    ) {
      return;
    }
    setLoggingOut(true);
    setSessionNotice(null);
    setEnrollmentError(null);
    try {
      await apiRequest(CONTACT_LOGOUT_PATH, {
        method: "POST",
        body: {},
        csrfTokenOverride: contactCsrfToken,
      });
      if (!mountedRef.current) return;
      setContactCsrfToken(null);
      setAuthState({ kind: "signed-out" });
      setPushState("idle");
      setSessionNotice(
        "The server signed out this contact device and revoked its contact notification registration.",
      );
    } catch (error) {
      if (mountedRef.current) {
        setEnrollmentError(`${errorMessage(error)} Contact-device logout was not confirmed.`);
      }
    } finally {
      if (mountedRef.current) setLoggingOut(false);
    }
  }

  async function confirmTestNotification(): Promise<void> {
    if (
      !testDeliveryId ||
      !contactCsrfToken ||
      authState.kind !== "authenticated" ||
      testConfirmationState === "confirming" ||
      testConfirmationState === "confirmed"
    ) {
      return;
    }
    setTestConfirmationState("confirming");
    setTestConfirmationError(null);
    try {
      const result = await apiRequest<unknown>(
        `/api/contact/push/tests/${encodeURIComponent(testDeliveryId)}/confirm`,
        {
          method: "POST",
          body: {},
          csrfTokenOverride: contactCsrfToken,
        },
      );
      const response = record(result.data);
      const confirmedAt = optionalText(response, "confirmedAt");
      if (response.confirmed !== true || !confirmedAt) {
        throw new Error("The server did not confirm receipt of this TEST notification.");
      }
      if (mountedRef.current) {
        setTestConfirmedAt(confirmedAt);
        setTestConfirmationState("confirmed");
      }
    } catch (error) {
      if (mountedRef.current) {
        setTestConfirmationState("error");
        setTestConfirmationError(
          `${errorMessage(error)} Receipt of this TEST notification has not been confirmed.`,
        );
      }
    }
  }

  const push = pushPresentation(pushState);
  const notificationBusy = pushState === "checking" || pushState === "subscribing";

  return (
    <AppFrame showNavigation={false}>
      <div className="narrow-stack">
        <header className="hero hero--compact">
          <p className="eyebrow">Emergency-contact device</p>
          <h1>Receive SailCheck safety alerts</h1>
          <p>
            Pair this device only if the sailor asked you to be their emergency contact. Pairing
            does not grant owner controls or general access to location history.
          </p>
        </header>

        {sessionNotice ? (
          <div className="alert alert--success" role="status">
            {sessionNotice}
          </div>
        ) : null}
        {enrollmentError ? (
          <div className="alert alert--danger" role="alert">
            {enrollmentError}
          </div>
        ) : null}

        {authState.kind === "loading" ? (
          <div className="loading-block" role="status">
            Checking this emergency-contact device with the server…
          </div>
        ) : null}

        {authState.kind === "error" ? (
          <div className="alert alert--danger" role="alert">
            <strong>Contact setup could not reach the safety server.</strong> {authState.message}
            <button type="button" className="text-button" onClick={loadSession}>
              Retry server check
            </button>
          </div>
        ) : null}

        {authState.kind === "signed-out" ? (
          <>
            <InstallGuide />
            {!installed ? (
              <div className="alert alert--warning" role="status">
                <strong>Install before consuming the one-time code on iPhone.</strong> After opening
                the installed Home Screen app, choose <em>Emergency-contact setup</em> from the
                owner sign-in screen and enter the code there. This keeps contact authentication and
                the push subscription in the intended installed app.
              </div>
            ) : null}
            <form className="panel form-stack" onSubmit={enroll}>
              <div>
                <p className="eyebrow">One-time enrollment</p>
                <h2>Pair this device</h2>
                <p>
                  Paste the full setup URL or enter the separate pairing code supplied by the
                  sailor. It is sent only to SailCheck and is never stored in localStorage.
                </p>
              </div>
              <label>
                <span>One-time pairing code</span>
                <input
                  type="password"
                  value={pairingToken}
                  onChange={(event) => setPairingToken(event.target.value)}
                  autoComplete="one-time-code"
                  minLength={43}
                  maxLength={512}
                  required
                  disabled={enrolling}
                  aria-describedby="contact-pairing-help"
                />
                <small id="contact-pairing-help">
                  Pairing is enabled only inside the installed Home Screen app so Safari cannot
                  consume the one-time code in a different storage context.
                </small>
              </label>
              <label>
                <span>Device label</span>
                <input
                  type="text"
                  value={deviceLabel}
                  onChange={(event) => setDeviceLabel(event.target.value)}
                  autoComplete="off"
                  maxLength={80}
                  required
                  disabled={enrolling}
                />
              </label>
              <button
                type="submit"
                className="button button--primary button--wide"
                disabled={
                  enrolling ||
                  !installed ||
                  !pairingTokenFromInput(pairingToken) ||
                  !deviceLabel.trim()
                }
              >
                {enrolling ? "Waiting for server…" : "Pair emergency-contact device"}
              </button>
            </form>
          </>
        ) : null}

        {authState.kind === "authenticated" ? (
          <>
            <section className="panel" aria-labelledby="contact-device-title">
              <p className="eyebrow">Server-confirmed contact session</p>
              <h2 id="contact-device-title">{authState.device.label}</h2>
              <dl className="data-list">
                <div>
                  <dt>Installed PWA</dt>
                  <dd>{installed ? "Detected" : "Not detected"}</dd>
                </div>
                <div>
                  <dt>Session expires</dt>
                  <dd>{formatDateTime(authState.device.expiresAt)}</dd>
                </div>
              </dl>
            </section>

            <InstallGuide />

            {testDeliveryId ? (
              <section className="panel" aria-labelledby="contact-test-confirmation-title">
                <p className="eyebrow">TEST ONLY — NO EMERGENCY</p>
                <h2 id="contact-test-confirmation-title">Confirm this test notification</h2>
                <p>
                  Confirm only because you opened the test notification on this device. Receiving a
                  push is distinct from the push service merely accepting it.
                </p>
                {testConfirmationState === "confirmed" ? (
                  <div className="alert alert--success" role="status">
                    The server confirmed test-notification receipt at{" "}
                    {formatDateTime(testConfirmedAt)}.
                  </div>
                ) : null}
                {testConfirmationError ? (
                  <div className="alert alert--danger" role="alert">
                    {testConfirmationError}
                  </div>
                ) : null}
                <button
                  type="button"
                  className="button button--primary button--wide"
                  onClick={confirmTestNotification}
                  disabled={
                    testConfirmationState === "confirming" || testConfirmationState === "confirmed"
                  }
                >
                  {testConfirmationState === "confirming"
                    ? "Waiting for server…"
                    : testConfirmationState === "confirmed"
                      ? "TEST notification receipt confirmed"
                      : "I received this TEST notification"}
                </button>
              </section>
            ) : null}

            <section className="panel" aria-labelledby="contact-notifications-title">
              <p className="eyebrow">Explicit permission</p>
              <h2 id="contact-notifications-title">Contact notifications</h2>
              <p>
                SailCheck will ask for notification permission only when you press the button. A
                successful setup requires both a local subscription and explicit server
                verification.
              </p>
              <StatusItem
                label="Emergency-contact push"
                value={push.value}
                detail={pushError ? `${push.detail} ${pushError}` : push.detail}
                tone={push.tone}
              />
              <div className="button-stack">
                <button
                  type="button"
                  className="button button--primary button--wide"
                  onClick={enableNotifications}
                  disabled={notificationBusy || pushState === "verified"}
                >
                  {pushState === "subscribing"
                    ? "Waiting for permission and server…"
                    : pushState === "verified"
                      ? "Contact notifications verified"
                      : notificationPermissionGranted()
                        ? "Register this contact device"
                        : "Enable contact notifications"}
                </button>
                <button
                  type="button"
                  className="button button--secondary button--wide"
                  onClick={() => void inspectSubscription(contactCsrfToken ?? "")}
                  disabled={notificationBusy || !contactCsrfToken}
                >
                  Recheck server registration
                </button>
              </div>
              <p className="fine-print">
                Push delivery is not guaranteed. If the owner selected SMS too, it remains a
                separate alert path. Opening a notification may reveal a private, read-only
                responder link; do not forward it.
              </p>
            </section>

            <section className="panel" aria-labelledby="contact-logout-title">
              <h2 id="contact-logout-title">Remove contact access from this device</h2>
              <p>
                Logout revokes the server-side contact session and its contact push registration. It
                does not alter or stop a sailing session, and may remove its only push recipient.
              </p>
              <button
                type="button"
                className="button button--secondary button--wide"
                onClick={logout}
                disabled={loggingOut}
              >
                {loggingOut ? "Waiting for server…" : "Log out contact device"}
              </button>
            </section>
          </>
        ) : null}

        <section className="panel" aria-labelledby="contact-scope-title">
          <p className="eyebrow">Limited role</p>
          <h2 id="contact-scope-title">What this device can and cannot do</h2>
          <ul>
            <li>It can receive emergency-contact notifications from SailCheck.</li>
            <li>It can open the private, read-only responder link included in an alert.</li>
            <li>It cannot start, check in, end, resolve, or change a sailing session.</li>
            <li>
              It cannot open owner settings, diagnostics, devices, or general location history.
            </li>
          </ul>
        </section>

        <SafetyDisclaimer compact />
        <Link href="/" className="button button--secondary button--wide">
          Go to owner sign-in
        </Link>
      </div>
    </AppFrame>
  );
}
