import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppFrame } from "../components/AppFrame";
import { LocationSummary } from "../components/LocationSummary";
import { useNetworkStatus } from "../hooks/useNetworkStatus";
import { useNow } from "../hooks/useNow";
import { ApiError, apiRequest, errorMessage } from "../lib/api";
import { normalizePublicStatus } from "../lib/normalizers";
import {
  effectiveLocationInstant,
  estimatedServerNow,
  formatAge,
  formatDateTime,
} from "../lib/time";
import type { LocationView, PublicStatusView } from "../types";

function latestLocation(view: PublicStatusView): LocationView | null {
  if (view.session.lastLocation) return view.session.lastLocation;
  return (
    [...view.locations].sort(
      (left, right) =>
        (effectiveLocationInstant(right) ?? 0) - (effectiveLocationInstant(left) ?? 0) ||
        Date.parse(right.receivedAt) - Date.parse(left.receivedAt),
    )[0] ?? null
  );
}

function encodedPhone(phone: string): string {
  return phone.replace(/[^+\d]/g, "");
}

function responderStateLabel(state: string): string {
  if (state === "missed") return "missed check-in";
  return state.replaceAll("_", " ");
}

function ResponderMap({ location, track }: { location: LocationView; track: LocationView[] }) {
  const mapElement = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!mapElement.current) return;
    const map = L.map(mapElement.current, {
      zoomControl: true,
      attributionControl: true,
    });
    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
      attribution: "&copy; OpenStreetMap contributors",
      maxZoom: 18,
    }).addTo(map);

    const ordered = [...track]
      .sort(
        (left, right) =>
          (effectiveLocationInstant(left) ?? 0) - (effectiveLocationInstant(right) ?? 0) ||
          Date.parse(left.receivedAt) - Date.parse(right.receivedAt),
      )
      .map((point) => L.latLng(point.latitude, point.longitude));
    if (ordered.length > 1) {
      L.polyline(ordered, { color: "#005646", weight: 5, opacity: 0.9 }).addTo(map);
    }
    L.circleMarker([location.latitude, location.longitude], {
      radius: 11,
      color: "#ffffff",
      weight: 4,
      fillColor: "#b42318",
      fillOpacity: 1,
    })
      .addTo(map)
      .bindTooltip("Last successfully transmitted position");

    if (ordered.length > 1)
      map.fitBounds(L.latLngBounds(ordered), { padding: [30, 30], maxZoom: 16 });
    else map.setView([location.latitude, location.longitude], 14);

    return () => {
      map.remove();
    };
  }, [location, track]);

  return (
    <figure className="map-card">
      <div
        ref={mapElement}
        className="responder-map"
        role="img"
        aria-label="OpenStreetMap showing the recent transmitted track and last transmitted position"
      />
      <figcaption>
        Map marker: last transmitted position, not a live position. © OpenStreetMap contributors.
      </figcaption>
    </figure>
  );
}

export function PublicStatusPage({ token }: { token: string }) {
  const [view, setView] = useState<PublicStatusView | null>(null);
  const [lastRefresh, setLastRefresh] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [terminalError, setTerminalError] = useState<"expired" | "not-found" | null>(null);
  const [loading, setLoading] = useState(true);
  const online = useNetworkStatus();
  const now = useNow();
  const serverNow = estimatedServerNow(now);

  const refresh = useCallback(async () => {
    try {
      const result = await apiRequest<unknown>(`/api/public/s/${encodeURIComponent(token)}`);
      const next = normalizePublicStatus(result.data);
      if (!next.session.id) throw new Error("The status response was incomplete.");
      setView(next);
      setLastRefresh(result.serverTime);
      setError(null);
      setTerminalError(null);
    } catch (caught) {
      if (caught instanceof ApiError && (caught.status === 404 || caught.status === 410)) {
        setTerminalError(caught.status === 410 ? "expired" : "not-found");
        setView(null);
      } else {
        setError(errorMessage(caught));
      }
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, 25_000);
    const visible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", visible);
    window.addEventListener("online", visible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", visible);
      window.removeEventListener("online", visible);
    };
  }, [refresh]);

  const location = view ? latestLocation(view) : null;
  const displayState = view
    ? view.session.status === "ended"
      ? "ended"
      : view.session.alertState === "none"
        ? "active"
        : view.session.alertState
    : "active";
  const displayStateLabel = responderStateLabel(displayState);
  const mapLinks = useMemo(() => {
    if (!location) return null;
    const coordinates = `${location.latitude},${location.longitude}`;
    return {
      apple: `https://maps.apple.com/?ll=${encodeURIComponent(coordinates)}&q=${encodeURIComponent("Last received SailCheck position")}`,
      google: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(coordinates)}`,
    };
  }, [location]);

  if (terminalError) {
    return (
      <AppFrame showNavigation={false}>
        <div className="narrow-stack">
          <div className="alert alert--danger" role="alert">
            <h1>
              {terminalError === "expired"
                ? "This private status link has expired"
                : "Private status link not found"}
            </h1>
            <p>
              Ask the sailor for a current link. This page cannot alter or acknowledge any sailing
              session.
            </p>
          </div>
        </div>
      </AppFrame>
    );
  }

  return (
    <AppFrame showNavigation={false} testMode={view?.session.testMode}>
      <div className="responder-stack">
        <header className="responder-header">
          <p className="eyebrow">Private read-only sailing status</p>
          <h1>
            {view
              ? `${view.session.ownerDisplayName} — ${displayStateLabel}`
              : "Loading sailing status"}
          </h1>
          <p>This page cannot check in, end, resolve, or change the session.</p>
        </header>
        {!online || error ? (
          <div className="alert alert--danger alert--sticky" role="alert">
            <strong>{view ? "STATUS MAY BE STALE." : "NO STATUS RECEIVED."}</strong>{" "}
            {error ?? "This device is offline."}{" "}
            {view
              ? "The information below is retained from the last successful refresh."
              : "SailCheck has not received any responder data on this device; do not infer the sailor's state from this page."}
          </div>
        ) : null}
        {loading && !view ? (
          <div className="loading-block" role="status">
            Contacting the SailCheck server…
          </div>
        ) : null}
        {view ? (
          <>
            <section
              className={`responder-state responder-state--${displayState}`}
              aria-labelledby="state-title"
            >
              <span>Session state</span>
              <h2 id="state-title">{displayStateLabel}</h2>
              {view.session.alertStartedAt ? (
                <p>Alert began {formatAge(view.session.alertStartedAt, serverNow)}.</p>
              ) : null}
              {lastRefresh ? (
                <small>Page refreshed {formatAge(lastRefresh, serverNow)}.</small>
              ) : null}
            </section>

            <section className="instruction-card" aria-labelledby="instructions-title">
              <h2 id="instructions-title">What to do</h2>
              <ol>
                <li>First try calling {view.session.ownerDisplayName}.</li>
                <li>
                  Remember that every map point is only the last successfully transmitted position.
                </li>
                <li>If genuinely concerned, contact Finnish Maritime Search and Rescue or 112.</li>
              </ol>
              <div className="emergency-call-grid">
                {view.ownerPhone ? (
                  <a
                    className="button button--primary"
                    href={`tel:${encodedPhone(view.ownerPhone)}`}
                  >
                    Call {view.session.ownerDisplayName}
                  </a>
                ) : null}
                <a
                  className="button button--call"
                  href={`tel:${encodedPhone(view.emergencyNumbers.maritimeRescue)}`}
                >
                  Call Maritime Rescue
                </a>
                <a
                  className="button button--sos"
                  href={`tel:${encodedPhone(view.emergencyNumbers.generalEmergency)}`}
                >
                  Call 112
                </a>
              </div>
              <p className="fine-print">SailCheck never automatically calls emergency services.</p>
            </section>

            <section className="panel" aria-labelledby="position-title">
              <h2 id="position-title">Last received position</h2>
              <LocationSummary
                location={location}
                timeZone="Europe/Helsinki"
                now={serverNow}
                prominent
              />
              {location && mapLinks ? (
                <>
                  <ResponderMap location={location} track={view.locations} />
                  <div className="map-links">
                    <a
                      className="button button--secondary"
                      href={mapLinks.apple}
                      target="_blank"
                      rel="noreferrer noopener"
                    >
                      Open in Apple Maps
                    </a>
                    <a
                      className="button button--secondary"
                      href={mapLinks.google}
                      target="_blank"
                      rel="noreferrer noopener"
                    >
                      Open in Google Maps
                    </a>
                  </div>
                </>
              ) : null}
            </section>

            <section className="panel" aria-labelledby="details-title">
              <h2 id="details-title">Sail details</h2>
              <dl className="data-list">
                <div>
                  <dt>Sailor</dt>
                  <dd>{view.session.ownerDisplayName}</dd>
                </div>
                <div>
                  <dt>Boat</dt>
                  <dd>
                    {view.session.boatName} — {view.session.boatModel}
                  </dd>
                </div>
                <div>
                  <dt>Home port</dt>
                  <dd>{view.session.homePort}</dd>
                </div>
                <div>
                  <dt>Route note</dt>
                  <dd>{view.session.routeNote || "None provided"}</dd>
                </div>
                <div>
                  <dt>Started</dt>
                  <dd>{formatDateTime(view.session.startedAt)}</dd>
                </div>
                <div>
                  <dt>Expected return</dt>
                  <dd>{formatDateTime(view.session.expectedReturnAt)}</dd>
                </div>
                <div>
                  <dt>Last successful check-in</dt>
                  <dd>{formatDateTime(view.session.lastCheckinAt)}</dd>
                </div>
                {view.session.status === "active" ? (
                  <div>
                    <dt>Next due</dt>
                    <dd>{formatDateTime(view.session.nextCheckinDueAt)}</dd>
                  </div>
                ) : null}
                <div>
                  <dt>Last app/server contact</dt>
                  <dd>
                    {view.session.lastClientContactAt
                      ? `${formatAge(view.session.lastClientContactAt, serverNow)} · ${formatDateTime(view.session.lastClientContactAt)}`
                      : "Not yet"}
                  </dd>
                </div>
              </dl>
            </section>

            <section className="panel" aria-labelledby="track-title">
              <h2 id="track-title">Recent transmitted track</h2>
              {view.locations.length ? (
                <ol className="track-list">
                  {[...view.locations]
                    .sort(
                      (left, right) =>
                        (effectiveLocationInstant(right) ?? 0) -
                          (effectiveLocationInstant(left) ?? 0) ||
                        Date.parse(right.receivedAt) - Date.parse(left.receivedAt),
                    )
                    .slice(0, 20)
                    .map((point, index) => (
                      <li key={point.id ?? `${point.capturedAt}-${index}`}>
                        <strong>Captured {formatDateTime(point.capturedAt)}</strong>
                        <span>
                          {point.latitude.toFixed(5)}, {point.longitude.toFixed(5)} · ±
                          {Math.round(point.accuracyM)} m · {point.source}
                        </span>
                        <span>Server received {formatDateTime(point.receivedAt)}</span>
                      </li>
                    ))}
                </ol>
              ) : (
                <p>No track points have reached the server.</p>
              )}
            </section>
          </>
        ) : null}
      </div>
    </AppFrame>
  );
}
