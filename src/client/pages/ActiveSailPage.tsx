import { useCallback, useEffect, useRef, useState } from "react";
import { AppFrame } from "../components/AppFrame";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { LocationSummary } from "../components/LocationSummary";
import { StatusItem } from "../components/SystemStatus";
import { useNetworkStatus } from "../hooks/useNetworkStatus";
import { useNow } from "../hooks/useNow";
import { ApiError, apiRequest, errorMessage } from "../lib/api";
import {
  distanceMetres,
  FRESH_LOCATION_OPTIONS,
  getFreshLocation,
  positionToLocation,
} from "../lib/geolocation";
import {
  clearQueuedLocations,
  queueLocation,
  queuedLocations,
  removeQueuedLocation,
} from "../lib/idb";
import { ownerPushPermissionPresentation } from "../lib/capability-truth";
import { normalizeHealth, normalizeSession } from "../lib/normalizers";
import { confirmsNewerServerCheckin, shouldAdoptSessionSnapshot } from "../lib/session-snapshot";
import {
  estimatedServerNow,
  formatAge,
  formatDateTime,
  formatDuration,
  parseInstant,
} from "../lib/time";
import type { AppConfig, HealthView, LocationInput, SessionView } from "../types";

type CheckinState =
  | { kind: "idle" }
  | { kind: "locating" }
  | { kind: "submitting"; gpsFailed: boolean }
  | {
      kind: "accepted";
      gpsFailed: boolean;
      confirmedAt: string;
      locationMessage?: string;
      recoveredAfterLostResponse?: boolean;
    }
  | { kind: "failed"; message: string };

type TrackingState = "off" | "starting" | "running" | "paused" | "degraded";
type WakeState = "off" | "requesting" | "active" | "unavailable" | "released";

interface SessionResponse {
  session: unknown;
  publicStatusUrl?: string;
  locationUpdated?: boolean;
  locationWarning?: string;
  idempotentReplay?: boolean;
  contactDeliveries?: Array<{
    channel: "sms" | "push";
    status: string;
    providerAcceptedAt: string | null;
    errorCode: string | null;
  }>;
  expectedDestinationCount?: number;
  providerAcceptedCount?: number;
  allSelectedDestinationsAccepted?: boolean;
}

type SosNotice = { tone: "accepted" | "warning"; message: string };

function randomRequestId(): string {
  return crypto.randomUUID();
}

function clearBadge(): void {
  if ("clearAppBadge" in navigator) navigator.clearAppBadge().catch(() => undefined);
  navigator.serviceWorker?.controller?.postMessage({
    type: "CLEAR_BADGE",
    closeNotifications: "owner_reminders",
  });
}

function readReturnedSession(value: unknown): SessionView | null {
  if (typeof value !== "object" || value === null) return null;
  const source = value as Record<string, unknown>;
  if (!("session" in source) || source.session === null) return null;
  const session = normalizeSession(source.session);
  return session.id ? session : null;
}

type ContactDeliveryView = {
  channel: "sms" | "push";
  status: string;
  providerAcceptedAt: string | null;
  errorCode: string | null;
};

function readContactDeliveries(value: unknown): ContactDeliveryView[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (typeof entry !== "object" || entry === null) return [];
    const source = entry as Record<string, unknown>;
    const channel = source.channel;
    const status = source.status;
    if ((channel !== "sms" && channel !== "push") || typeof status !== "string") return [];
    return [
      {
        channel,
        status,
        providerAcceptedAt:
          typeof source.providerAcceptedAt === "string" ? source.providerAcceptedAt : null,
        errorCode: typeof source.errorCode === "string" ? source.errorCode : null,
      },
    ];
  });
}

function selectedContactChannels(session: SessionView): Array<"sms" | "push"> {
  return session.contactChannels === "sms,push" ? ["sms", "push"] : [session.contactChannels];
}

export function ActiveSailPage({
  initialSession,
  initialPublicStatusUrl,
  initialSafetyNotice,
  config,
  onSessionChange,
  onEnded,
}: {
  initialSession: SessionView;
  initialPublicStatusUrl?: string;
  initialSafetyNotice?: string;
  config: AppConfig;
  onSessionChange: (session: SessionView) => void;
  onEnded: (session: SessionView) => void;
}) {
  const [session, setSession] = useState(initialSession);
  const [publicStatusUrl, setPublicStatusUrl] = useState(initialPublicStatusUrl);
  const [safetyNotice, setSafetyNotice] = useState(initialSafetyNotice ?? null);
  const [checkin, setCheckin] = useState<CheckinState>({ kind: "idle" });
  const [lastServerContactAt, setLastServerContactAt] = useState<string | null>(
    initialSession.lastClientContactAt,
  );
  const [health, setHealth] = useState<HealthView | null>(null);
  const [endDialog, setEndDialog] = useState(false);
  const [sosDialog, setSosDialog] = useState(false);
  const [linkDialog, setLinkDialog] = useState(false);
  const [linkNotice, setLinkNotice] = useState<string | null>(null);
  const [sosNotice, setSosNotice] = useState<SosNotice | null>(null);
  const [criticalAction, setCriticalAction] = useState<"none" | "ending" | "sos" | "link">("none");
  const [criticalError, setCriticalError] = useState<string | null>(null);
  const [sessionRefreshFailed, setSessionRefreshFailed] = useState(false);
  const [healthRefreshFailed, setHealthRefreshFailed] = useState(false);
  const [trackingState, setTrackingState] = useState<TrackingState>(
    initialSession.foregroundLocationEnabled ? "starting" : "off",
  );
  const [trackingDetail, setTrackingDetail] = useState(
    initialSession.foregroundLocationEnabled
      ? "Waiting for a foreground position."
      : "Disabled for this session.",
  );
  const [wakeState, setWakeState] = useState<WakeState>(
    initialSession.keepAwake ? "requesting" : "off",
  );
  const pendingCheckinId = useRef<string | null>(null);
  const pendingSosId = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const endedRef = useRef(initialSession.status === "ended");
  const endedNotifiedRef = useRef(false);
  const sessionRef = useRef(initialSession);
  const now = useNow();
  const online = useNetworkStatus();

  const updateSession = useCallback(
    (next: SessionView): boolean => {
      if (endedRef.current || !mountedRef.current) return false;
      if (!shouldAdoptSessionSnapshot(sessionRef.current, next)) return false;
      sessionRef.current = next;
      if (next.status === "ended") endedRef.current = true;
      setSession(next);
      onSessionChange(next);
      return true;
    },
    [onSessionChange],
  );

  const notifyEnded = useCallback(
    (next: SessionView) => {
      if (endedNotifiedRef.current) return;
      endedNotifiedRef.current = true;
      if ("indexedDB" in window) void clearQueuedLocations(next.id).catch(() => undefined);
      clearBadge();
      onEnded(next);
    },
    [onEnded],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refreshSession = useCallback(async () => {
    try {
      const result = await apiRequest<unknown>(`/api/sessions/${encodeURIComponent(session.id)}`);
      const next = readReturnedSession(result.data) ?? normalizeSession(result.data);
      if (!next.id) return;
      if (!updateSession(next)) return;
      setLastServerContactAt(result.serverTime);
      setSessionRefreshFailed(false);
      if (next.status === "ended") notifyEnded(next);
    } catch {
      if (mountedRef.current && !endedRef.current) setSessionRefreshFailed(true);
    }
  }, [notifyEnded, session.id, updateSession]);

  const refreshHealth = useCallback(async () => {
    try {
      const result = await apiRequest<unknown>("/api/health");
      if (!mountedRef.current || endedRef.current) return;
      setHealth(normalizeHealth(result.data));
      setLastServerContactAt(result.serverTime);
      setHealthRefreshFailed(false);
    } catch {
      if (mountedRef.current && !endedRef.current) {
        setHealth(null);
        setHealthRefreshFailed(true);
      }
    }
  }, []);

  useEffect(() => {
    void refreshSession();
    void refreshHealth();
    const sessionTimer = window.setInterval(() => void refreshSession(), 30_000);
    const healthTimer = window.setInterval(() => void refreshHealth(), 60_000);
    const refreshVisible = () => {
      if (document.visibilityState === "visible") {
        void refreshSession();
        void refreshHealth();
      }
    };
    document.addEventListener("visibilitychange", refreshVisible);
    window.addEventListener("online", refreshVisible);
    return () => {
      window.clearInterval(sessionTimer);
      window.clearInterval(healthTimer);
      document.removeEventListener("visibilitychange", refreshVisible);
      window.removeEventListener("online", refreshVisible);
    };
  }, [refreshHealth, refreshSession]);

  useEffect(() => {
    if (!session.keepAwake || session.status === "ended") {
      setWakeState("off");
      return;
    }
    if (!("wakeLock" in navigator)) {
      setWakeState("unavailable");
      return;
    }
    let sentinel: WakeLockSentinel | null = null;
    let cancelled = false;
    const request = async () => {
      if (document.visibilityState !== "visible") {
        setWakeState("released");
        return;
      }
      setWakeState("requesting");
      try {
        sentinel = await navigator.wakeLock.request("screen");
        if (cancelled) {
          await sentinel.release();
          return;
        }
        setWakeState("active");
        sentinel.addEventListener("release", () => {
          if (!cancelled) setWakeState("released");
        });
      } catch {
        setWakeState("unavailable");
      }
    };
    const visibilityChanged = () => {
      if (document.visibilityState === "visible" && (!sentinel || sentinel.released))
        void request();
    };
    document.addEventListener("visibilitychange", visibilityChanged);
    void request();
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", visibilityChanged);
      void sentinel?.release();
    };
  }, [session.keepAwake, session.status]);

  useEffect(() => {
    if (
      !session.foregroundLocationEnabled ||
      session.status === "ended" ||
      !("geolocation" in navigator)
    ) {
      setTrackingState(session.foregroundLocationEnabled ? "degraded" : "off");
      if (session.foregroundLocationEnabled && !("geolocation" in navigator)) {
        setTrackingDetail("This browser has no Geolocation API.");
      }
      return;
    }

    let watchId: number | null = null;
    let cancelled = false;
    let uploadInFlight = false;
    let lastUploaded: LocationInput | null = null;
    let lastUploadAt = 0;

    const upload = async (
      location: LocationInput,
      queueOnFailure: boolean,
    ): Promise<"accepted" | "retry" | "discard"> => {
      if (cancelled || uploadInFlight) return "retry";
      uploadInFlight = true;
      try {
        const result = await apiRequest<unknown>(
          `/api/sessions/${encodeURIComponent(session.id)}/locations`,
          {
            method: "POST",
            body: { source: "foreground_watch", location },
          },
        );
        if (cancelled || !mountedRef.current || endedRef.current) return "accepted";
        const responseData =
          typeof result.data === "object" && result.data !== null
            ? (result.data as Record<string, unknown>)
            : {};
        if (responseData.accepted !== true) {
          throw new Error("The server did not confirm foreground location storage.");
        }
        lastUploaded = location;
        lastUploadAt = Date.now();
        setLastServerContactAt(result.serverTime);
        setTrackingState("running");
        setTrackingDetail(`Last foreground upload confirmed ${formatAge(result.serverTime)}.`);
        const returned = readReturnedSession(result.data);
        if (returned) {
          const accepted = updateSession(returned);
          if (accepted && returned.lastLocation) setSafetyNotice(null);
          if (accepted && returned.status === "ended") notifyEnded(returned);
        }
        return "accepted";
      } catch (error) {
        if (cancelled || !mountedRef.current || endedRef.current) return "discard";
        setTrackingState("degraded");
        lastUploaded = location;
        lastUploadAt = Date.now();
        const permanentRejection =
          error instanceof ApiError &&
          !error.retryable &&
          error.status >= 400 &&
          error.status < 500 &&
          error.status !== 429;
        if (permanentRejection) {
          setTrackingDetail(
            "The server permanently rejected a foreground point; it was not queued. The server timer is unaffected.",
          );
          return "discard";
        }
        setTrackingDetail(
          "A foreground position could not reach the server; it is queued only as a location point.",
        );
        if (queueOnFailure && "indexedDB" in window) {
          try {
            const pointId = location.clientPointId ?? randomRequestId();
            await queueLocation({
              id: pointId,
              sessionId: session.id,
              location: { ...location, clientPointId: pointId },
              queuedAt: new Date().toISOString(),
            });
          } catch {
            setTrackingDetail(`${errorMessage(error)} The local location queue also failed.`);
          }
        }
        return "retry";
      } finally {
        uploadInFlight = false;
      }
    };

    const flushQueue = async () => {
      if (!navigator.onLine || !("indexedDB" in window)) return;
      try {
        const queued = await queuedLocations(session.id);
        for (const point of queued.slice(0, 20)) {
          if (cancelled) return;
          const result = await upload(
            {
              ...point.location,
              clientPointId: point.location.clientPointId ?? point.id,
            },
            false,
          );
          if (result === "accepted" || result === "discard") {
            await removeQueuedLocation(point.id);
          } else return;
        }
      } catch {
        setTrackingState("degraded");
        setTrackingDetail("Stored foreground positions could not be retried.");
      }
    };

    const startWatch = () => {
      if (watchId !== null || document.visibilityState !== "visible") return;
      setTrackingState("starting");
      setTrackingDetail(
        "Foreground GPS is starting. It may stop when the app is hidden or the phone locks.",
      );
      watchId = navigator.geolocation.watchPosition(
        (position) => {
          const location = positionToLocation(position);
          if (!location) {
            setTrackingState("degraded");
            setTrackingDetail("The device returned an invalid foreground position.");
            return;
          }
          const elapsed = Date.now() - lastUploadAt;
          const moved = lastUploaded
            ? distanceMetres(lastUploaded, location)
            : Number.POSITIVE_INFINITY;
          if (elapsed >= config.defaultLocationUploadSeconds * 1_000 || moved >= 35)
            void upload(location, true);
          else {
            setTrackingState("running");
            setTrackingDetail("Foreground GPS is running; duplicate points are throttled.");
          }
        },
        (error) => {
          setTrackingState("degraded");
          setTrackingDetail(
            error.code === error.PERMISSION_DENIED
              ? "Location permission is denied. The server timer still runs."
              : "Foreground GPS is temporarily unavailable. The last server position is preserved.",
          );
        },
        { ...FRESH_LOCATION_OPTIONS, timeout: 20_000 },
      );
      void flushQueue();
    };

    const stopWatch = () => {
      if (watchId !== null) navigator.geolocation.clearWatch(watchId);
      watchId = null;
      if (!cancelled) {
        setTrackingState("paused");
        setTrackingDetail(
          "App is hidden; reliable continuous background location is not available.",
        );
      }
    };

    const visibilityChanged = () => {
      if (document.visibilityState === "visible") startWatch();
      else stopWatch();
    };
    const onlineAgain = () => void flushQueue();
    document.addEventListener("visibilitychange", visibilityChanged);
    window.addEventListener("online", onlineAgain);
    const retryTimer = window.setInterval(() => void flushQueue(), 60_000);
    startWatch();
    return () => {
      cancelled = true;
      if (watchId !== null) navigator.geolocation.clearWatch(watchId);
      document.removeEventListener("visibilitychange", visibilityChanged);
      window.removeEventListener("online", onlineAgain);
      window.clearInterval(retryTimer);
    };
  }, [
    config.defaultLocationUploadSeconds,
    session.foregroundLocationEnabled,
    session.id,
    session.status,
    notifyEnded,
    updateSession,
  ]);

  async function checkIn(): Promise<void> {
    if (checkin.kind === "locating" || checkin.kind === "submitting" || criticalAction !== "none")
      return;
    const requestId = pendingCheckinId.current ?? randomRequestId();
    pendingCheckinId.current = requestId;
    setCheckin({ kind: "locating" });
    setCriticalError(null);
    const location = await getFreshLocation();
    if (!mountedRef.current || endedRef.current) return;
    const beforeRequest = sessionRef.current;
    let gpsFailed = !location.ok;
    setCheckin({ kind: "submitting", gpsFailed });
    try {
      let result: Awaited<ReturnType<typeof apiRequest<SessionResponse>>>;
      try {
        result = await apiRequest<SessionResponse>(
          `/api/sessions/${encodeURIComponent(session.id)}/checkins`,
          {
            method: "POST",
            body: {
              clientRequestId: requestId,
              ...(location.ok ? { location: location.location } : {}),
            },
          },
        );
      } catch (error) {
        if (!(location.ok && error instanceof ApiError && error.code === "INVALID_LOCATION_TIME"))
          throw error;
        gpsFailed = true;
        setCheckin({ kind: "submitting", gpsFailed: true });
        result = await apiRequest<SessionResponse>(
          `/api/sessions/${encodeURIComponent(session.id)}/checkins`,
          { method: "POST", body: { clientRequestId: requestId } },
        );
      }
      const next = normalizeSession(result.data.session);
      if (!next.id || !next.lastCheckinAt || !next.nextCheckinDueAt) {
        throw new Error(
          "The server response did not contain a confirmed check-in and new deadline.",
        );
      }
      const locationUpdated = result.data.locationUpdated === true;
      gpsFailed = !locationUpdated;
      const locationMessage = result.data.locationWarning
        ? `${result.data.locationWarning} The previous location remains the last known position.`
        : !locationUpdated
          ? location.ok
            ? "The server accepted the timestamp but did not store the new GPS point; the previous location remains last known."
            : `${location.message} The previous location remains the last known position.`
          : undefined;
      if (!updateSession(next)) {
        if (mountedRef.current && !endedRef.current) {
          pendingCheckinId.current = null;
          const authoritative = sessionRef.current;
          if (authoritative.lastCheckinAt && authoritative.checkinCycle >= next.checkinCycle) {
            setCheckin({
              kind: "accepted",
              gpsFailed: !locationUpdated,
              confirmedAt: authoritative.lastCheckinAt,
              locationMessage:
                "A newer authoritative session state was already displayed, so the older response did not replace it.",
            });
          } else {
            setCheckin({
              kind: "failed",
              message:
                "An out-of-order response was ignored. Refresh and verify the authoritative deadline before retrying.",
            });
          }
        }
        return;
      }
      pendingCheckinId.current = null;
      setPublicStatusUrl(result.data.publicStatusUrl ?? publicStatusUrl);
      setLastServerContactAt(result.serverTime);
      setSessionRefreshFailed(false);
      setCheckin({
        kind: "accepted",
        gpsFailed,
        confirmedAt: next.lastCheckinAt,
        ...(locationMessage ? { locationMessage } : {}),
      });
      if (locationUpdated) setSafetyNotice(null);
      clearBadge();
      if ("vibrate" in navigator) navigator.vibrate?.([120, 60, 120]);
    } catch (error) {
      if (!mountedRef.current || endedRef.current) return;
      const definitivelyRejected =
        error instanceof ApiError && !error.retryable && error.status >= 400 && error.status < 500;
      if (!definitivelyRejected) {
        // The POST may have committed before its response was interrupted. A
        // read-only refresh is safe; only a strictly newer, internally complete
        // server cycle can replace the failure state.
        try {
          const recovery = await apiRequest<unknown>(
            `/api/sessions/${encodeURIComponent(session.id)}`,
          );
          const refreshed = readReturnedSession(recovery.data) ?? normalizeSession(recovery.data);
          const adopted = refreshed.id ? updateSession(refreshed) : false;
          if (adopted && refreshed.status === "ended") {
            setLastServerContactAt(recovery.serverTime);
            setSessionRefreshFailed(false);
            notifyEnded(refreshed);
            return;
          }
          const authoritative = adopted ? refreshed : sessionRef.current;
          if (confirmsNewerServerCheckin(beforeRequest, authoritative)) {
            pendingCheckinId.current = null;
            setLastServerContactAt(recovery.serverTime);
            setSessionRefreshFailed(false);
            setCheckin({
              kind: "accepted",
              gpsFailed: true,
              confirmedAt: authoritative.lastCheckinAt ?? recovery.serverTime,
              recoveredAfterLostResponse: true,
              locationMessage:
                "The check-in response was interrupted, but an authoritative refresh confirms a newer check-in cycle and deadline. The fresh GPS result from this attempt could not be confirmed, so rely only on the displayed last server position.",
            });
            clearBadge();
            return;
          }
          setLastServerContactAt(recovery.serverTime);
          setSessionRefreshFailed(false);
        } catch {
          // Keep the original request failure. The pending request ID is
          // retained so Retry I’M OK safely replays the same logical check-in.
        }
      }
      setCheckin({ kind: "failed", message: errorMessage(error) });
    }
  }

  async function endSail(): Promise<void> {
    setCriticalAction("ending");
    setCriticalError(null);
    try {
      const result = await apiRequest<SessionResponse>(
        `/api/sessions/${encodeURIComponent(session.id)}/end`,
        {
          method: "POST",
          body: { notifyContact: true },
        },
      );
      const next = normalizeSession(result.data.session);
      if (next.status !== "ended")
        throw new Error("The server did not confirm that the session ended.");
      if (!updateSession(next)) return;
      setLastServerContactAt(result.serverTime);
      setSessionRefreshFailed(false);
      setEndDialog(false);
      notifyEnded(next);
    } catch (error) {
      if (mountedRef.current && !endedRef.current) {
        setCriticalError(`${errorMessage(error)} The session remains active.`);
        setCriticalAction("none");
      }
    }
  }

  async function sendSos(): Promise<void> {
    setCriticalAction("sos");
    setCriticalError(null);
    setSosNotice(null);
    const location = await getFreshLocation();
    if (!mountedRef.current || endedRef.current) return;
    const requestId = pendingSosId.current ?? randomRequestId();
    pendingSosId.current = requestId;
    try {
      let result: Awaited<ReturnType<typeof apiRequest<SessionResponse>>>;
      try {
        result = await apiRequest<SessionResponse>(
          `/api/sessions/${encodeURIComponent(session.id)}/sos`,
          {
            method: "POST",
            timeoutMs: 30_000,
            body: {
              clientRequestId: requestId,
              ...(location.ok ? { location: location.location } : {}),
            },
          },
        );
      } catch (error) {
        if (!(location.ok && error instanceof ApiError && error.code === "INVALID_LOCATION_TIME"))
          throw error;
        result = await apiRequest<SessionResponse>(
          `/api/sessions/${encodeURIComponent(session.id)}/sos`,
          { method: "POST", timeoutMs: 30_000, body: { clientRequestId: requestId } },
        );
      }
      const next = normalizeSession(result.data.session);
      if (!next.id) throw new Error("The server did not return the SOS session state.");
      if (next.alertState !== "sos") {
        // A definitive replay response that no longer represents SOS must not
        // pin the old idempotency key forever. Adopt any newer state, then let
        // the owner make a genuinely new, explicitly confirmed SOS attempt.
        pendingSosId.current = null;
        const accepted = updateSession(next);
        if (accepted) {
          setLastServerContactAt(result.serverTime);
          setSessionRefreshFailed(false);
          if (next.status === "ended") notifyEnded(next);
        }
        if (!endedRef.current) {
          setSosDialog(false);
          setCriticalAction("none");
          setCriticalError(
            `${result.data.idempotentReplay ? "The earlier SOS request was replayed" : "The server responded"}, but SOS is no longer active. No new emergency-contact notification is confirmed. Press SOS and confirm again to create a new request if help is still needed.`,
          );
        }
        return;
      }
      const contactDeliveries = readContactDeliveries(result.data.contactDeliveries);
      const configuredChannels = selectedContactChannels(next);
      const providerAcceptedCount = contactDeliveries.filter(
        (delivery) => delivery.status === "accepted",
      ).length;
      const expectedDestinationCount = configuredChannels.reduce(
        (count, channel) => count + (channel === "sms" ? 1 : next.contactPushRecipientCount),
        0,
      );
      const everySelectedChannelRepresented = configuredChannels.every((channel) =>
        contactDeliveries.some((delivery) => delivery.channel === channel),
      );
      const allDestinationsAccepted =
        result.data.allSelectedDestinationsAccepted === true &&
        result.data.expectedDestinationCount === expectedDestinationCount &&
        result.data.providerAcceptedCount === providerAcceptedCount &&
        expectedDestinationCount > 0 &&
        contactDeliveries.length === expectedDestinationCount &&
        providerAcceptedCount === expectedDestinationCount &&
        everySelectedChannelRepresented &&
        contactDeliveries.every((delivery) => delivery.status === "accepted");
      const incidentPrefix = result.data.idempotentReplay
        ? "The server confirmed the existing SOS incident; this tap did not create duplicate contact-alert jobs."
        : "The server recorded a new SOS incident.";
      const locationDetail = result.data.locationUpdated
        ? " The fresh GPS point was stored."
        : result.data.locationWarning
          ? ` ${result.data.locationWarning} The previous position remains last known.`
          : !location.ok
            ? ` ${location.message} The previous position remains last known.`
            : " The server did not confirm storage of the new GPS point; the previous position remains last known.";
      pendingSosId.current = null;
      if (!updateSession(next)) {
        if (mountedRef.current && !endedRef.current) {
          setSosDialog(false);
          setCriticalAction("none");
          setCriticalError(
            sessionRef.current.alertState === "sos"
              ? "A newer authoritative SOS state is already displayed. The older response was ignored; check diagnostics for the latest delivery status."
              : "An out-of-order SOS response was ignored. No new contact notification is confirmed; press SOS and confirm again if help is still needed.",
          );
        }
        return;
      }
      setPublicStatusUrl(result.data.publicStatusUrl ?? publicStatusUrl);
      setLastServerContactAt(result.serverTime);
      setSessionRefreshFailed(false);
      const missingChannels = configuredChannels.filter(
        (channel) => !contactDeliveries.some((delivery) => delivery.channel === channel),
      );
      const failures = [
        ...contactDeliveries
          .filter((delivery) => delivery.status !== "accepted")
          .map(
            (delivery) =>
              `${delivery.channel.toUpperCase()}: ${delivery.status}${
                delivery.errorCode ? ` (${delivery.errorCode})` : ""
              }`,
          ),
        ...missingChannels.map((channel) => `${channel.toUpperCase()}: no delivery record`),
      ];
      if (!allDestinationsAccepted && failures.length === 0) {
        failures.push(
          `the server aggregate could not be verified (expected ${expectedDestinationCount} destination${expectedDestinationCount === 1 ? "" : "s"})`,
        );
      }
      const acceptedTimes = contactDeliveries
        .filter(
          (delivery): delivery is ContactDeliveryView & { providerAcceptedAt: string } =>
            delivery.status === "accepted" && delivery.providerAcceptedAt !== null,
        )
        .map(
          (delivery) =>
            `${delivery.channel.toUpperCase()} at ${formatDateTime(
              delivery.providerAcceptedAt,
              config.timeZone,
            )}`,
        );
      setSosNotice(
        allDestinationsAccepted
          ? {
              tone: "accepted",
              message: `${incidentPrefix} Providers accepted all ${providerAcceptedCount} selected destination${providerAcceptedCount === 1 ? "" : "s"}${
                acceptedTimes.length ? ` (${acceptedTimes.join("; ")})` : ""
              }. Provider acceptance is not proof of device delivery or human receipt.${locationDetail}`,
            }
          : {
              tone: "warning",
              message: `${incidentPrefix} Providers accepted ${providerAcceptedCount} of ${expectedDestinationCount} expected contact destination${expectedDestinationCount === 1 ? "" : "s"}; the server returned ${contactDeliveries.length} delivery record${contactDeliveries.length === 1 ? "" : "s"}. All selected destinations are NOT confirmed accepted${
                failures.length ? ` (${failures.join("; ")})` : ""
              }. Call the contact or emergency services yourself now when necessary.${locationDetail}`,
            },
      );
      setSosDialog(false);
      setCriticalAction("none");
    } catch (error) {
      if (mountedRef.current && !endedRef.current) {
        setCriticalError(
          `${errorMessage(error)} The SOS was not confirmed by the server. Use the call buttons now if needed.`,
        );
        setCriticalAction("none");
      }
    }
  }

  async function rotatePublicLink(): Promise<void> {
    setCriticalAction("link");
    setCriticalError(null);
    setLinkNotice(null);
    try {
      const result = await apiRequest<{ revoked: boolean; publicStatusUrl?: string | null }>(
        `/api/sessions/${encodeURIComponent(session.id)}/revoke-public-link`,
        { method: "POST", body: {} },
      );
      if (!result.data.revoked || !result.data.publicStatusUrl) {
        throw new Error("The server did not return a replacement responder link.");
      }
      if (!mountedRef.current || endedRef.current) return;
      setPublicStatusUrl(result.data.publicStatusUrl);
      setLastServerContactAt(result.serverTime);
      setSessionRefreshFailed(false);
      setLinkNotice("Private responder link rotated. The prior link is now invalid.");
      setLinkDialog(false);
    } catch (error) {
      if (mountedRef.current && !endedRef.current) {
        setCriticalError(`${errorMessage(error)} The existing responder link may still be valid.`);
      }
    } finally {
      if (mountedRef.current && !endedRef.current) setCriticalAction("none");
    }
  }

  const dueTimestamp = parseInstant(session.nextCheckinDueAt);
  const remainingSeconds =
    dueTimestamp === null ? null : Math.ceil((dueTimestamp - estimatedServerNow(now)) / 1_000);
  const busyCheckin = checkin.kind === "locating" || checkin.kind === "submitting";
  const checkinButtonLabel =
    checkin.kind === "locating"
      ? "Getting location…"
      : checkin.kind === "submitting"
        ? "Waiting for server…"
        : checkin.kind === "failed"
          ? "Retry I’M OK"
          : "I’M OK";
  const countdownClass =
    remainingSeconds !== null && remainingSeconds <= 0
      ? "countdown countdown--overdue"
      : "countdown";
  const serverNow = estimatedServerNow(now);
  const schedulerHeartbeatAt = health?.schedulerHeartbeatAt ?? session.schedulerHeartbeatAt;
  const schedulerHeartbeatMs = schedulerHeartbeatAt ? Date.parse(schedulerHeartbeatAt) : Number.NaN;
  const schedulerHeartbeatFresh =
    Number.isFinite(schedulerHeartbeatMs) &&
    serverNow - schedulerHeartbeatMs >= 0 &&
    serverNow - schedulerHeartbeatMs < 3 * 60_000;
  const schedulerUnconfirmed = !online || sessionRefreshFailed || healthRefreshFailed;
  const schedulerHealthy =
    !schedulerUnconfirmed &&
    (health?.schedulerHealthy ?? session.schedulerHealthy) &&
    schedulerHeartbeatFresh;
  const pushPermission = ownerPushPermissionPresentation(
    "Notification" in window ? Notification.permission : "unsupported",
  );

  return (
    <AppFrame active testMode={session.testMode} showNavigation={false}>
      <div className="active-stack">
        <header className="active-header">
          <p className="eyebrow">Solo sail active</p>
          <h1>{session.boatName}</h1>
          <span className="pill pill--active">Server session {session.status}</span>
          {session.alertState !== "none" ? (
            <span
              className={`pill ${session.alertState === "resolved" ? "pill--good" : "pill--danger"}`}
            >
              Alert {session.alertState}
            </span>
          ) : null}
        </header>

        {!online ? (
          <div className="alert alert--danger alert--sticky" role="alert">
            <strong>OFFLINE.</strong> A check-in cannot succeed until the server responds. The
            deadline below has not changed.
          </div>
        ) : null}
        {session.testMode ? (
          <div className="alert alert--warning alert--sticky" role="status">
            <strong>TEST MODE — NO EMERGENCY.</strong> Every notification is test-labelled. The
            session's selected emergency-contact channels may exercise configured test destinations.
          </div>
        ) : null}
        {safetyNotice ? (
          <div className="alert alert--danger alert--sticky" role="alert">
            <strong>ACTIVE SERVER TIMER — REVIEW RECOVERY WARNING.</strong> {safetyNotice}
          </div>
        ) : null}
        {!session.lastLocation ? (
          <div className="alert alert--danger" role="alert">
            <strong>No location has been confirmed by the server.</strong> The sailing timer is
            active, but the responder page has no successfully transmitted position yet. A
            server-confirmed timestamp check-in remains possible if GPS is unavailable.
          </div>
        ) : null}
        {!schedulerHealthy ? (
          <div className="alert alert--danger" role="alert">
            <strong>
              {schedulerUnconfirmed
                ? "Scheduler health cannot be confirmed."
                : "Scheduler heartbeat is unhealthy."}
            </strong>{" "}
            The active timer remains stored, but automatic reminders and alerts may be delayed or
            absent.
          </div>
        ) : null}
        {session.alertState === "missed" ? (
          <div className="alert alert--danger" role="alert">
            <strong>Check-in missed.</strong> Emergency-contact escalation may be active. Check in
            or end safely only when appropriate.
          </div>
        ) : null}
        {session.alertState === "sos" ? (
          <div className="alert alert--sos" role="alert">
            <strong>SOS ACTIVE ON THE SERVER.</strong> Check each selected contact-channel delivery
            result below. Call the contact, Maritime Rescue, or 112 yourself when necessary.
          </div>
        ) : null}
        {sosNotice ? (
          <div
            className={`alert ${sosNotice.tone === "accepted" ? "alert--warning" : "alert--danger"}`}
            role="alert"
          >
            <strong>
              {sosNotice.tone === "accepted"
                ? "ALL SELECTED PROVIDERS ACCEPTED — HUMAN RECEIPT NOT PROVEN."
                : "CONTACT NOTIFICATION DELIVERY INCOMPLETE."}
            </strong>{" "}
            {sosNotice.message}
          </div>
        ) : null}
        {criticalError ? (
          <div className="alert alert--danger" role="alert">
            {criticalError}
          </div>
        ) : null}

        <section className="deadline-card" aria-labelledby="deadline-title">
          <span id="deadline-title">Next check-in in</span>
          <strong className={countdownClass} aria-live="off">
            {remainingSeconds === null
              ? "Unknown"
              : remainingSeconds >= 0
                ? formatDuration(remainingSeconds)
                : `${formatDuration(Math.abs(remainingSeconds))} overdue`}
          </strong>
          <small>Informational countdown — server deadline is authoritative</small>
          <time dateTime={session.nextCheckinDueAt ?? undefined}>
            {formatDateTime(session.nextCheckinDueAt, config.timeZone)}
          </time>
        </section>

        <section aria-labelledby="checkin-title" className="checkin-section">
          <h2 id="checkin-title" className="visually-hidden">
            Confirm you are safe
          </h2>
          <button
            type="button"
            className={`checkin-button checkin-button--${checkin.kind}`}
            disabled={busyCheckin || criticalAction !== "none"}
            onClick={checkIn}
          >
            {checkinButtonLabel}
          </button>
          <div
            className="checkin-feedback"
            aria-live={checkin.kind === "failed" ? "assertive" : "polite"}
          >
            {checkin.kind === "idle" ? "Tap once. Wait for explicit server confirmation." : null}
            {checkin.kind === "locating" ? "Attempting a fresh high-accuracy GPS position." : null}
            {checkin.kind === "submitting"
              ? "The button tap is not yet a successful check-in."
              : null}
            {checkin.kind === "accepted" ? (
              <span className={checkin.gpsFailed ? "feedback-warning" : "feedback-success"}>
                <strong>
                  {checkin.recoveredAfterLostResponse
                    ? "Server refresh confirmed a newer check-in at "
                    : "Server accepted the check-in at "}
                  {formatDateTime(checkin.confirmedAt, config.timeZone)}.
                </strong>
                {" The deadline was reset."}
                {checkin.gpsFailed
                  ? ` ${checkin.locationMessage ?? "The previous location remains the last known position."}`
                  : " The fresh GPS position was stored."}
              </span>
            ) : null}
            {checkin.kind === "failed" ? (
              <span className="feedback-danger">
                <strong>NOT CONFIRMED. The server timer was not reset.</strong> {checkin.message}
              </span>
            ) : null}
          </div>
        </section>

        <section className="panel panel--dark" aria-labelledby="confirmed-title">
          <h2 id="confirmed-title">Server-confirmed state</h2>
          <dl className="data-list">
            <div>
              <dt>Last check-in</dt>
              <dd>{formatDateTime(session.lastCheckinAt, config.timeZone)}</dd>
            </div>
            <div>
              <dt>Last server contact</dt>
              <dd>
                {lastServerContactAt
                  ? `${formatAge(lastServerContactAt, serverNow)} · ${formatDateTime(lastServerContactAt, config.timeZone)}`
                  : "No recent contact"}
              </dd>
            </div>
            <div>
              <dt>Network</dt>
              <dd>
                {online ? "Device reports online; server response still required" : "Offline"}
              </dd>
            </div>
          </dl>
          <LocationSummary
            location={session.lastLocation}
            timeZone={config.timeZone}
            now={serverNow}
          />
        </section>

        <section className="panel" aria-labelledby="systems-title">
          <h2 id="systems-title">Session systems</h2>
          <div className="status-list">
            <StatusItem
              label="Scheduler"
              value={
                schedulerHealthy ? "Healthy" : schedulerUnconfirmed ? "Unconfirmed" : "Unhealthy"
              }
              tone={schedulerHealthy ? "good" : "danger"}
              detail={
                schedulerHeartbeatAt
                  ? `Heartbeat ${formatAge(schedulerHeartbeatAt, serverNow)}${
                      schedulerUnconfirmed ? "; latest refresh failed or device is offline" : ""
                    }`
                  : "No heartbeat confirmed"
              }
            />
            <StatusItem
              label="Foreground location"
              value={trackingState}
              tone={
                trackingState === "running"
                  ? "good"
                  : trackingState === "degraded"
                    ? "danger"
                    : "warning"
              }
              detail={trackingDetail}
            />
            <p className="fine-print foreground-limit-note">
              Foreground web GPS is not reliable background tracking. Updates may stop whenever this
              PWA is hidden or the iPhone locks; the server timer and last received position remain
              authoritative.
            </p>
            <StatusItem
              label="Screen wake lock"
              value={wakeState}
              tone={wakeState === "active" ? "good" : wakeState === "off" ? "neutral" : "warning"}
              detail="Convenience only; the session does not depend on wake lock."
            />
            <StatusItem
              label="Owner push permission"
              value={pushPermission.value}
              tone={pushPermission.tone}
              detail={pushPermission.detail}
            />
          </div>
        </section>

        <section className="panel" aria-labelledby="plan-title">
          <h2 id="plan-title">Sail plan</h2>
          <dl className="data-list">
            <div>
              <dt>Boat</dt>
              <dd>
                {session.boatName} — {session.boatModel}
              </dd>
            </div>
            <div>
              <dt>Home port</dt>
              <dd>{session.homePort}</dd>
            </div>
            <div>
              <dt>Expected return</dt>
              <dd>{formatDateTime(session.expectedReturnAt, config.timeZone)}</dd>
            </div>
            <div>
              <dt>Emergency-contact path</dt>
              <dd>
                {session.contactChannels}
                {session.contactSmsRecipientMasked
                  ? ` · SMS ${session.contactSmsRecipientMasked}`
                  : ""}
                {session.contactChannels.includes("push")
                  ? ` · ${session.contactPushRecipientCount} push recipient${session.contactPushRecipientCount === 1 ? "" : "s"}`
                  : ""}
                {" · snapshotted at start"}
              </dd>
            </div>
            <div>
              <dt>Started</dt>
              <dd>{formatDateTime(session.startedAt, config.timeZone)}</dd>
            </div>
            <div>
              <dt>Route note</dt>
              <dd>{session.routeNote || "None"}</dd>
            </div>
          </dl>
          {publicStatusUrl ? (
            <a
              className="text-link"
              href={publicStatusUrl}
              target="_blank"
              rel="noreferrer noopener"
            >
              Open private responder page
            </a>
          ) : null}
          {linkNotice ? (
            <p className="feedback-success" role="status">
              {linkNotice}
            </p>
          ) : null}
          <button
            type="button"
            className="button button--secondary button--wide"
            onClick={() => setLinkDialog(true)}
            disabled={criticalAction !== "none"}
          >
            Rotate private responder link
          </button>
          <p className="fine-print">
            Rotation immediately invalidates the prior bearer link and returns a replacement.
          </p>
        </section>

        <section className="critical-actions" aria-labelledby="critical-title">
          <h2 id="critical-title">Finish or get help</h2>
          <button
            type="button"
            className="button button--end button--wide"
            onClick={() => setEndDialog(true)}
            disabled={criticalAction !== "none"}
          >
            End sail safely
          </button>
          <button
            type="button"
            className="button button--sos button--wide"
            onClick={() => setSosDialog(true)}
            disabled={criticalAction === "sos"}
          >
            SOS — alert my contact
          </button>
          <div className="emergency-call-grid">
            <a
              className="button button--call"
              href={`tel:${config.maritimeRescuePhone.replace(/\s/g, "")}`}
            >
              Call Maritime Rescue
            </a>
            <a
              className="button button--call"
              href={`tel:${config.generalEmergencyPhone.replace(/\s/g, "")}`}
            >
              Call 112
            </a>
          </div>
          <p className="fine-print">
            SailCheck never places a call or contacts emergency services automatically.
          </p>
        </section>
      </div>

      <ConfirmDialog
        open={endDialog}
        title="End this sail safely?"
        description="Foreground tracking and reminders stop only after the server confirms the session ended."
        confirmLabel="Confirm safe return"
        busy={criticalAction === "ending"}
        onCancel={() => setEndDialog(false)}
        onConfirm={endSail}
      />
      <ConfirmDialog
        open={linkDialog}
        title="Rotate the private responder link?"
        description="The current link will stop working immediately. You must share the replacement with the intended contact. The sailing timer is unaffected."
        confirmLabel="Rotate private link"
        busy={criticalAction === "link"}
        onCancel={() => setLinkDialog(false)}
        onConfirm={rotatePublicLink}
      />
      <ConfirmDialog
        open={sosDialog}
        title="Send SOS to your emergency contact?"
        description="The server will immediately attempt every selected emergency-contact channel with the private status link. This does not call emergency services, and provider acceptance does not prove human receipt."
        confirmLabel="Send SOS alert"
        danger
        busy={criticalAction === "sos"}
        onCancel={() => setSosDialog(false)}
        onConfirm={sendSos}
      />
    </AppFrame>
  );
}
