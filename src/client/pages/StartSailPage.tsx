import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { AppFrame } from "../components/AppFrame";
import { PreflightChecklist } from "../components/SystemStatus";
import { ApiError, apiRequest, errorMessage } from "../lib/api";
import { getFreshLocation, isRecentLocation, type LocationAttempt } from "../lib/geolocation";
import { navigate } from "../lib/navigation";
import { normalizePreflight, normalizeSession } from "../lib/normalizers";
import { subscriptionUsesVapidKey } from "../lib/push";
import { serverPreflightAllowsStart } from "../lib/start-gate";
import { formatDateTime, toDateTimeLocal, toIsoFromDateTimeLocal } from "../lib/time";
import type { AppConfig, PreflightView, SessionView, StartSessionInput } from "../types";

interface StartResponse {
  session: unknown;
  publicStatusUrl?: string;
  locationUpdated?: boolean;
  locationWarning?: string;
}

const SAFETY_ITEMS = [
  "Lifejacket is on",
  "Phone is attached to my body in a waterproof case",
  "Phone battery is sufficient",
  "Somebody knows the general sailing plan",
];

function expectedReturnDefault(timeZone: string): string {
  const value = new Date(Date.now() + 2 * 60 * 60 * 1_000);
  value.setMinutes(Math.ceil(value.getMinutes() / 15) * 15, 0, 0);
  return toDateTimeLocal(value, timeZone);
}

export function StartSailPage({
  config,
  preflight,
  testMode,
  onStarted,
}: {
  config: AppConfig;
  preflight: PreflightView | null;
  testMode: boolean;
  onStarted: (session: SessionView, publicStatusUrl?: string, safetyNotice?: string) => void;
}) {
  const [boatIndex, setBoatIndex] = useState(0);
  const [homePort, setHomePort] = useState(config.homePort);
  const [routeNote, setRouteNote] = useState(config.defaultRouteNote);
  const [expectedReturn, setExpectedReturn] = useState(() =>
    expectedReturnDefault(config.timeZone),
  );
  const [intervalSeconds, setIntervalSeconds] = useState(
    testMode ? 60 : config.defaultCheckinIntervalSeconds,
  );
  const [graceSeconds, setGraceSeconds] = useState(testMode ? 20 : config.defaultGraceSeconds);
  const [foregroundLocationEnabled, setForegroundLocationEnabled] = useState(true);
  const [keepAwake, setKeepAwake] = useState(true);
  const [notifyContactAtStart, setNotifyContactAtStart] = useState(false);
  const [safetyChecks, setSafetyChecks] = useState(() => SAFETY_ITEMS.map(() => false));
  const [phase, setPhase] = useState<"idle" | "preflight" | "locating" | "submitting">("idle");
  const [latestPreflight, setLatestPreflight] = useState(preflight);
  const [locationAttempt, setLocationAttempt] = useState<LocationAttempt | null>(null);
  const [acceptGpsWarning, setAcceptGpsWarning] = useState(false);
  const [acceptPushWarning, setAcceptPushWarning] = useState(false);
  const [localPushState, setLocalPushState] = useState<
    "checking" | "ready" | "missing" | "unsupported"
  >("checking");
  const [error, setError] = useState<string | null>(null);
  const submitInFlight = useRef(false);

  const boat = config.boats[boatIndex] ?? config.boats[0];
  const pushReady =
    "Notification" in window &&
    Notification.permission === "granted" &&
    latestPreflight?.pushConfigured === true &&
    latestPreflight.pushSubscriptionCount > 0 &&
    localPushState === "ready";
  const allSafetyChecked = safetyChecks.every(Boolean);
  const expectedIso = useMemo(
    () => toIsoFromDateTimeLocal(expectedReturn, config.timeZone),
    [config.timeZone, expectedReturn],
  );
  const expectedIsValid = expectedIso !== null && Date.parse(expectedIso) > Date.now() + 60_000;
  const serverAllowsStart = serverPreflightAllowsStart(latestPreflight, testMode);
  const busy = phase !== "idle";
  const startBlockDetail = !serverAllowsStart
    ? "Waiting for a passing server preflight."
    : !allSafetyChecked
      ? "Complete every manual readiness check."
      : !expectedIsValid
        ? "Choose a valid future return time."
        : null;

  useEffect(() => {
    setLatestPreflight(preflight);
  }, [preflight]);

  useEffect(() => {
    let cancelled = false;
    async function inspectLocalPush(): Promise<void> {
      if (
        !("Notification" in window) ||
        Notification.permission !== "granted" ||
        !("serviceWorker" in navigator) ||
        !("PushManager" in window)
      ) {
        if (!cancelled) setLocalPushState("unsupported");
        return;
      }
      try {
        const [keyResult, registration] = await Promise.all([
          apiRequest<unknown>("/api/push/public-key"),
          navigator.serviceWorker.ready,
        ]);
        const keySource =
          typeof keyResult.data === "object" && keyResult.data !== null
            ? (keyResult.data as Record<string, unknown>)
            : {};
        const publicKey = typeof keySource.publicKey === "string" ? keySource.publicKey : null;
        if (!publicKey) {
          if (!cancelled) setLocalPushState("missing");
          return;
        }
        const subscription = await registration.pushManager.getSubscription();
        if (!subscription || !subscriptionUsesVapidKey(subscription, publicKey)) {
          if (!cancelled) setLocalPushState("missing");
          return;
        }
        const result = await apiRequest<{ registered: boolean }>("/api/push/subscriptions/verify", {
          method: "POST",
          body: { endpoint: subscription.endpoint },
        });
        if (!cancelled) setLocalPushState(result.data.registered ? "ready" : "missing");
      } catch {
        if (!cancelled) setLocalPushState("missing");
      }
    }
    void inspectLocalPush();
    return () => {
      cancelled = true;
    };
  }, []);

  async function tryLocation(): Promise<LocationAttempt> {
    setPhase("locating");
    setError(null);
    const result = await getFreshLocation();
    setLocationAttempt(result);
    setPhase("idle");
    return result;
  }

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (submitInFlight.current) return;
    setError(null);
    if (!serverAllowsStart) {
      setError("The server preflight has not confirmed that starting is safe.");
      return;
    }
    if (!boat || !expectedIso || !expectedIsValid || !allSafetyChecked) {
      setError("Complete the required sail plan and manual safety checks.");
      return;
    }
    if (!pushReady && !acceptPushWarning) {
      setError("Confirm that you understand owner push reminders are unavailable.");
      return;
    }

    // The overview preflight may be minutes old by the time a sail plan is
    // submitted. Recheck it immediately before GPS and the authoritative start
    // request so a newly stale scheduler or lost contact path is visible and no
    // session POST is attempted on the strength of cached readiness.
    submitInFlight.current = true;
    setPhase("preflight");
    let confirmedPreflight: PreflightView;
    try {
      const result = await apiRequest<unknown>("/api/preflight");
      confirmedPreflight = normalizePreflight(result.data);
      setLatestPreflight(confirmedPreflight);
    } catch (caught) {
      submitInFlight.current = false;
      setPhase("idle");
      setError(
        `${errorMessage(caught)} A fresh server preflight could not be confirmed, so no session start was attempted.`,
      );
      return;
    }
    if (!serverPreflightAllowsStart(confirmedPreflight, testMode)) {
      submitInFlight.current = false;
      setPhase("idle");
      setError(
        `The fresh server preflight blocked this ${testMode ? "test" : "real"} session. Review the failed checks below; no session start was attempted.`,
      );
      return;
    }

    let gps = locationAttempt;
    if (!gps || (gps.ok && !isRecentLocation(gps.location)) || (!gps.ok && !acceptGpsWarning)) {
      gps = await tryLocation();
    }
    if (!gps.ok && !acceptGpsWarning) {
      submitInFlight.current = false;
      setError(
        "No fresh GPS position was obtained. Review the warning before starting without it.",
      );
      return;
    }

    const body: StartSessionInput = {
      boatName: boat.name,
      boatModel: boat.model,
      homePort: homePort.trim(),
      routeNote: routeNote.trim(),
      expectedReturnAt: expectedIso,
      checkinIntervalSeconds: intervalSeconds,
      graceSeconds,
      foregroundLocationEnabled,
      keepAwake,
      testMode,
      notifyContactAtStart,
      acknowledgedWarnings: [
        ...(!pushReady && acceptPushWarning ? ["PUSH_UNAVAILABLE"] : []),
        ...(!gps.ok && acceptGpsWarning ? ["GPS_UNAVAILABLE"] : []),
      ],
      ...(gps.ok ? { initialLocation: gps.location } : {}),
    };

    setPhase("submitting");
    try {
      const result = await apiRequest<StartResponse>("/api/sessions", { method: "POST", body });
      const session = normalizeSession(result.data.session);
      if (!session.id || !session.nextCheckinDueAt)
        throw new Error("The server did not return an authoritative session deadline.");
      const locationWasStored = result.data.locationUpdated === true;
      const safetyNotice = !locationWasStored
        ? `${
            result.data.locationWarning ??
            (gps.ok
              ? "The server started the session but did not confirm storage of the initial GPS point."
              : "The session was deliberately started without an initial GPS point.")
          } The server timer is active. The responder page shows only the last position successfully received by the server.`
        : undefined;
      submitInFlight.current = false;
      onStarted(session, result.data.publicStatusUrl, safetyNotice);
    } catch (caught) {
      // A start request can commit even when its response is lost. Never issue a
      // blind second POST: first recover the server's authoritative active session.
      try {
        const recovery = await apiRequest<unknown>("/api/sessions/current");
        const source =
          typeof recovery.data === "object" && recovery.data !== null
            ? (recovery.data as Record<string, unknown>)
            : {};
        const recovered = source.session ? normalizeSession(source.session) : null;
        if (recovered?.id && recovered.status === "active" && recovered.nextCheckinDueAt) {
          onStarted(
            recovered,
            undefined,
            "The start response was lost or conflicted with an already-active session. SailCheck recovered the authoritative active server timer. Verify the deadline and last received location now; rotate the responder link if you need to recover its URL.",
          );
          submitInFlight.current = false;
          return;
        }
      } catch {
        // Preserve the original error below. The UI remains on the start screen
        // and explicitly says that no recovered active timer could be verified.
      }
      if (
        caught instanceof ApiError &&
        (caught.code === "INVALID_LOCATION_TIME" ||
          (caught.code === "DEGRADED_CONFIRMATION_REQUIRED" &&
            JSON.stringify(caught.details).includes("GPS_UNAVAILABLE")))
      ) {
        setLocationAttempt({
          ok: false,
          reason: "invalid",
          message:
            "The server rejected the GPS capture time. The device clock may be wrong; start without GPS only after reviewing the warning.",
        });
        setAcceptGpsWarning(false);
        setError(
          "The server rejected the initial GPS point as stale or unusable. Review the GPS warning, then retry GPS or explicitly continue without a new position. No active server session was created.",
        );
        setPhase("idle");
        submitInFlight.current = false;
        return;
      }
      setError(
        `${errorMessage(caught)} No active server session could be recovered. Reload or retry the server check before attempting another start.`,
      );
      setPhase("idle");
      submitInFlight.current = false;
    }
  }

  return (
    <AppFrame testMode={testMode}>
      <div className="content-stack">
        <header className="hero hero--compact">
          <p className="eyebrow">
            {testMode ? "Accelerated provider test" : "New sailing session"}
          </p>
          <h1>{testMode ? "Start Test Mode" : "Start sail"}</h1>
          <p>
            The session begins only after the server stores it and returns an authoritative
            deadline.
            {testMode ? " All alert messages must be marked TEST ONLY — NO EMERGENCY." : ""}
          </p>
        </header>
        {latestPreflight ? (
          <PreflightChecklist
            preflight={latestPreflight}
            timeZone={config.timeZone}
            mode={testMode ? "test" : "real"}
            contactChannels={config.emergencyContactChannels}
          />
        ) : (
          <div className="alert alert--danger" role="alert">
            No server preflight result is available. Starting is blocked.
          </div>
        )}
        {error ? (
          <div className="alert alert--danger" role="alert" tabIndex={-1}>
            {error}
          </div>
        ) : null}
        {testMode ? (
          <div className="alert alert--warning" role="status">
            <strong>TEST MODE — NO EMERGENCY.</strong> Every message is unmistakably test-labelled.
            The configured selected contact channels may send test notifications; accelerated
            sessions cannot mix with real sessions.
          </div>
        ) : null}
        <form className="panel form-stack" onSubmit={submit}>
          <label>
            <span>Boat</span>
            <select
              value={boatIndex}
              onChange={(event) => setBoatIndex(Number(event.target.value))}
              disabled={busy}
            >
              {config.boats.map((option, index) => (
                <option key={`${option.name}-${option.model}`} value={index}>
                  {option.name} — {option.model}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span>Home port</span>
            <input
              value={homePort}
              onChange={(event) => setHomePort(event.target.value)}
              required
              maxLength={160}
              disabled={busy}
            />
          </label>
          <label>
            <span>Sailing area or route note</span>
            <textarea
              value={routeNote}
              onChange={(event) => setRouteNote(event.target.value)}
              rows={3}
              maxLength={500}
              disabled={busy}
            />
          </label>
          <label>
            <span>Expected return ({config.timeZone})</span>
            <input
              type="datetime-local"
              value={expectedReturn}
              onChange={(event) => setExpectedReturn(event.target.value)}
              required
              disabled={busy}
            />
            {!expectedIsValid ? (
              <small className="field-error">
                Choose a time at least one minute in the future.
              </small>
            ) : null}
            {expectedIso ? (
              <small>Interpreted as {formatDateTime(expectedIso, config.timeZone)}.</small>
            ) : null}
          </label>
          <div className="form-grid">
            <label>
              <span>Check-in interval</span>
              <select
                value={intervalSeconds}
                onChange={(event) => setIntervalSeconds(Number(event.target.value))}
                disabled={busy || testMode}
              >
                {testMode ? (
                  <option value={60}>60 seconds (test)</option>
                ) : (
                  [10, 15, 20, 30].map((minutes) => (
                    <option key={minutes} value={minutes * 60}>
                      {minutes} minutes
                    </option>
                  ))
                )}
              </select>
            </label>
            <label>
              <span>Grace period</span>
              <select
                value={graceSeconds}
                onChange={(event) => setGraceSeconds(Number(event.target.value))}
                disabled={busy || testMode}
              >
                {testMode ? (
                  <option value={20}>20 seconds (test)</option>
                ) : (
                  [3, 5, 10].map((minutes) => (
                    <option key={minutes} value={minutes * 60}>
                      {minutes} minutes
                    </option>
                  ))
                )}
              </select>
            </label>
          </div>
          <fieldset>
            <legend>Session options</legend>
            <label className="check-row">
              <input
                type="checkbox"
                checked={foregroundLocationEnabled}
                onChange={(event) => setForegroundLocationEnabled(event.target.checked)}
              />
              <span>Enable foreground location updates</span>
            </label>
            <label className="check-row">
              <input
                type="checkbox"
                checked={keepAwake}
                onChange={(event) => setKeepAwake(event.target.checked)}
              />
              <span>Keep screen awake when possible</span>
            </label>
            <label className="check-row">
              <input
                type="checkbox"
                checked={notifyContactAtStart}
                onChange={(event) => setNotifyContactAtStart(event.target.checked)}
              />
              <span>Send emergency contact a start-session link</span>
            </label>
          </fieldset>
          <fieldset>
            <legend>Manual readiness</legend>
            {SAFETY_ITEMS.map((item, index) => (
              <label className="check-row" key={item}>
                <input
                  type="checkbox"
                  checked={safetyChecks[index]}
                  onChange={(event) =>
                    setSafetyChecks((values) =>
                      values.map((value, itemIndex) =>
                        itemIndex === index ? event.target.checked : value,
                      ),
                    )
                  }
                />
                <span>{item}</span>
              </label>
            ))}
          </fieldset>
          {!pushReady ? (
            <div className="alert alert--warning">
              <strong>This device's push reminders are not confirmed.</strong>{" "}
              {localPushState === "checking"
                ? "SailCheck is still checking the local subscription. "
                : localPushState === "missing"
                  ? "This browser has no server-confirmed subscription for the current signed-in device. "
                  : "Notification permission or Push API support is unavailable here. "}
              If the server preflight remains ready, the server timer and selected emergency-contact
              alert path still operate, but personal reminders are weaker.
              <label className="check-row">
                <input
                  type="checkbox"
                  checked={acceptPushWarning}
                  onChange={(event) => setAcceptPushWarning(event.target.checked)}
                />
                <span>I understand and want to continue without confirmed push reminders.</span>
              </label>
            </div>
          ) : null}
          {locationAttempt && !locationAttempt.ok ? (
            <div className="alert alert--warning">
              <strong>Fresh GPS failed.</strong> {locationAttempt.message} A timestamp-only check-in
              can still start the server timer; no new location will be shown.
              <label className="check-row">
                <input
                  type="checkbox"
                  checked={acceptGpsWarning}
                  onChange={(event) => setAcceptGpsWarning(event.target.checked)}
                />
                <span>
                  I understand the previous or absent location will remain the last known position.
                </span>
              </label>
              <button type="button" className="text-button" onClick={tryLocation} disabled={busy}>
                Try GPS again
              </button>
            </div>
          ) : null}
          {locationAttempt?.ok ? (
            <div className="alert alert--success" role="status">
              Position captured{" "}
              {formatDateTime(locationAttempt.location.capturedAt, config.timeZone)}, accuracy ±
              {Math.round(locationAttempt.location.accuracyM)} m. It is not transmitted until the
              server accepts Start sail, and SailCheck will reacquire it at submission if it is over
              two minutes old.
            </div>
          ) : null}
          <div className="button-stack">
            <button
              type="submit"
              className="button button--primary button--wide"
              disabled={busy || !serverAllowsStart || !allSafetyChecked || !expectedIsValid}
            >
              {phase === "locating"
                ? "Getting location…"
                : phase === "preflight"
                  ? "Rechecking safety server…"
                  : phase === "submitting"
                    ? "Waiting for server…"
                    : testMode
                      ? "Start test session"
                      : "Start sail"}
            </button>
            {startBlockDetail ? (
              <small role="status">Start blocked: {startBlockDetail}</small>
            ) : null}
            <button
              type="button"
              className="button button--secondary button--wide"
              onClick={() => navigate("/")}
              disabled={busy}
            >
              Cancel
            </button>
          </div>
        </form>
      </div>
    </AppFrame>
  );
}
