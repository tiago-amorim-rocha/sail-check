import {
  Component,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ErrorInfo,
  type ReactNode,
} from "react";
import { AppFrame } from "./components/AppFrame";
import { apiRequest, errorMessage, setCsrfToken } from "./lib/api";
import { pruneQueuedLocations } from "./lib/idb";
import { navigate, usePathname } from "./lib/navigation";
import {
  DEFAULT_CONFIG,
  normalizeAuth,
  normalizeConfig,
  normalizeHealth,
  normalizePreflight,
  normalizeSession,
} from "./lib/normalizers";
import { ActiveSailPage } from "./pages/ActiveSailPage";
import { BootstrapPage } from "./pages/BootstrapPage";
import { ContactSetupPage } from "./pages/ContactSetupPage";
import { DiagnosticsPage } from "./pages/DiagnosticsPage";
import { HomePage } from "./pages/HomePage";
import { OnboardingPage } from "./pages/OnboardingPage";
import { PublicStatusPage } from "./pages/PublicStatusPage";
import { SafeReturnPage } from "./pages/SafeReturnPage";
import { SettingsPage } from "./pages/SettingsPage";
import { StartSailPage } from "./pages/StartSailPage";
import type { AppConfig, AuthSessionView, HealthView, PreflightView, SessionView } from "./types";

type AuthState =
  | { kind: "loading" }
  | { kind: "signed-out" }
  | { kind: "authenticated"; auth: AuthSessionView }
  | { kind: "error"; message: string };

function currentSessionFrom(value: unknown): SessionView | null {
  if (typeof value !== "object" || value === null) return null;
  const source = value as Record<string, unknown>;
  if (source.session === null || source.session === undefined) return null;
  const session = normalizeSession(source.session);
  return session.id ? session : null;
}

function publicTokenFromPath(pathname: string): string | null {
  const match = pathname.match(/^\/s\/([^/]+)\/?$/);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Avoid logging private session or location state. Server-side diagnostics should use redacted events.
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <AppFrame showNavigation={false}>
        <div className="narrow-stack">
          <div className="alert alert--danger" role="alert">
            <h1>SailCheck could not display this screen</h1>
            <p>
              No check-in or session action has been confirmed. Reload and verify the
              server-confirmed deadline.
            </p>
            <button
              type="button"
              className="button button--primary"
              onClick={() => window.location.reload()}
            >
              Reload SailCheck
            </button>
          </div>
        </div>
      </AppFrame>
    );
  }
}

function OwnerApplication() {
  const pathname = usePathname();
  const contactRelaunchAtRoot = useRef(pathname === "/");
  const [authState, setAuthState] = useState<AuthState>({ kind: "loading" });
  const [config, setConfig] = useState<AppConfig>(DEFAULT_CONFIG);
  const [health, setHealth] = useState<HealthView | null>(null);
  const [preflight, setPreflight] = useState<PreflightView | null>(null);
  const [currentSession, setCurrentSession] = useState<SessionView | null>(null);
  const [endedSession, setEndedSession] = useState<SessionView | null>(null);
  const [publicStatusUrl, setPublicStatusUrl] = useState<string | undefined>();
  const [activeSafetyNotice, setActiveSafetyNotice] = useState<string | undefined>();
  const [overviewLoading, setOverviewLoading] = useState(false);
  const [overviewLoaded, setOverviewLoaded] = useState(false);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const [onboardingComplete, setOnboardingComplete] = useState(false);

  const loadOverview = useCallback(async () => {
    setOverviewLoading(true);
    setOverviewError(null);
    const [configResult, healthResult, preflightResult, sessionResult] = await Promise.allSettled([
      apiRequest<unknown>("/api/config"),
      apiRequest<unknown>("/api/health"),
      apiRequest<unknown>("/api/preflight"),
      apiRequest<unknown>("/api/sessions/current"),
    ]);

    const failures: string[] = [];
    if (configResult.status === "fulfilled") setConfig(normalizeConfig(configResult.value.data));
    else failures.push(`Configuration: ${errorMessage(configResult.reason)}`);
    if (healthResult.status === "fulfilled") setHealth(normalizeHealth(healthResult.value.data));
    else failures.push(`Health: ${errorMessage(healthResult.reason)}`);
    if (preflightResult.status === "fulfilled")
      setPreflight(normalizePreflight(preflightResult.value.data));
    else {
      setPreflight(null);
      failures.push(`Preflight: ${errorMessage(preflightResult.reason)}`);
    }
    if (sessionResult.status === "fulfilled") {
      const confirmedSession = currentSessionFrom(sessionResult.value.data);
      setCurrentSession(confirmedSession);
      if ("indexedDB" in window) {
        void pruneQueuedLocations(confirmedSession?.id ?? null).catch(() => undefined);
      }
    } else failures.push(`Current session: ${errorMessage(sessionResult.reason)}`);
    setOverviewError(failures.length ? failures.join(" ") : null);
    setOverviewLoading(false);
    setOverviewLoaded(true);
  }, []);

  useEffect(() => {
    let cancelled = false;
    if ("indexedDB" in window) {
      void pruneQueuedLocations(undefined).catch(() => undefined);
    }
    apiRequest<unknown>("/api/auth/session", { csrf: false })
      .then(async (result) => {
        if (cancelled) return;
        const auth = normalizeAuth(result.data);
        if (auth.authenticated) {
          setCsrfToken(auth.csrfToken);
          setOnboardingComplete(Boolean(auth.device?.disclaimerAcceptedAt));
          setAuthState({ kind: "authenticated", auth });
        } else {
          setCsrfToken(null);
          if (contactRelaunchAtRoot.current) {
            try {
              const contact = await apiRequest<unknown>("/api/contact/session", {
                csrf: false,
                csrfTokenOverride: null,
              });
              if (cancelled) return;
              const source =
                typeof contact.data === "object" && contact.data !== null
                  ? (contact.data as Record<string, unknown>)
                  : {};
              if (source.authenticated === true) {
                navigate("/contact-setup", true);
                return;
              }
            } catch {
              // Owner bootstrap still links to the contact route, where contact API errors are explicit.
            }
          }
          setAuthState({ kind: "signed-out" });
        }
      })
      .catch((error) => {
        if (!cancelled) setAuthState({ kind: "error", message: errorMessage(error) });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (authState.kind === "authenticated") void loadOverview();
  }, [authState.kind, loadOverview]);

  useEffect(() => {
    if (authState.kind !== "authenticated" || overviewLoading || !overviewLoaded) return;
    if (!onboardingComplete && pathname !== "/onboarding") navigate("/onboarding", true);
    else if (
      onboardingComplete &&
      currentSession &&
      (pathname === "/" || pathname === "/start" || pathname === "/start-test")
    ) {
      navigate("/active", true);
    } else if (onboardingComplete && !currentSession && pathname === "/active") {
      navigate("/", true);
    }
  }, [
    authState.kind,
    currentSession,
    onboardingComplete,
    overviewLoaded,
    overviewLoading,
    pathname,
  ]);

  if (authState.kind === "loading") {
    return (
      <AppFrame showNavigation={false}>
        <div className="loading-screen" role="status">
          Establishing a secure device session…
        </div>
      </AppFrame>
    );
  }
  if (authState.kind === "error") {
    return (
      <AppFrame showNavigation={false}>
        <div className="narrow-stack">
          <div className="alert alert--danger" role="alert">
            <h1>Safety server unavailable</h1>
            <p>{authState.message}</p>
            <button
              type="button"
              className="button button--primary"
              onClick={() => window.location.reload()}
            >
              Retry
            </button>
          </div>
        </div>
      </AppFrame>
    );
  }
  if (authState.kind === "signed-out") {
    return (
      <BootstrapPage
        onAuthenticated={(auth) => {
          setOnboardingComplete(Boolean(auth.device?.disclaimerAcceptedAt));
          setAuthState({ kind: "authenticated", auth });
          navigate(auth.device?.disclaimerAcceptedAt ? "/" : "/onboarding", true);
        }}
      />
    );
  }

  if (!overviewLoaded) {
    return (
      <AppFrame showNavigation={false}>
        <div className="loading-screen" role="status">
          Checking server health and active sessions…
        </div>
      </AppFrame>
    );
  }

  if (!onboardingComplete || pathname === "/onboarding") {
    return (
      <OnboardingPage
        config={config}
        preflight={preflight}
        onComplete={async () => {
          const result = await apiRequest<{ disclaimerAcceptedAt: string }>(
            "/api/auth/disclaimer",
            { method: "POST", body: {} },
          );
          if (!result.data.disclaimerAcceptedAt) {
            throw new Error("The server did not confirm the safety disclaimer acceptance.");
          }
          setOnboardingComplete(true);
          setAuthState((current) =>
            current.kind === "authenticated"
              ? {
                  kind: "authenticated",
                  auth: {
                    ...current.auth,
                    device: current.auth.device
                      ? {
                          ...current.auth.device,
                          disclaimerAcceptedAt: result.data.disclaimerAcceptedAt,
                        }
                      : current.auth.device,
                  },
                }
              : current,
          );
          navigate("/", true);
        }}
      />
    );
  }

  if (pathname === "/diagnostics") return <DiagnosticsPage config={config} />;
  if (pathname === "/settings") {
    return (
      <SettingsPage
        config={config}
        preflight={preflight}
        activeSession={currentSession !== null}
        onRefreshReadiness={loadOverview}
        onLogout={() => {
          if ("indexedDB" in window) void pruneQueuedLocations(null).catch(() => undefined);
          setCurrentSession(null);
          setAuthState({ kind: "signed-out" });
          navigate("/", true);
        }}
      />
    );
  }
  if ((pathname === "/start" || pathname === "/start-test") && !currentSession) {
    return (
      <StartSailPage
        config={config}
        preflight={preflight}
        testMode={pathname === "/start-test"}
        onStarted={(session, statusUrl, safetyNotice) => {
          setCurrentSession(session);
          setPublicStatusUrl(statusUrl);
          setActiveSafetyNotice(safetyNotice);
          setEndedSession(null);
          navigate("/active", true);
        }}
      />
    );
  }
  if (pathname === "/active" && currentSession) {
    return (
      <ActiveSailPage
        initialSession={currentSession}
        initialPublicStatusUrl={publicStatusUrl}
        initialSafetyNotice={activeSafetyNotice}
        config={config}
        onSessionChange={setCurrentSession}
        onEnded={(session) => {
          setEndedSession(session);
          setCurrentSession(null);
          setActiveSafetyNotice(undefined);
          navigate("/safe-return", true);
        }}
      />
    );
  }
  if (pathname === "/safe-return" && endedSession)
    return <SafeReturnPage session={endedSession} config={config} />;

  return (
    <HomePage
      config={config}
      health={health}
      preflight={preflight}
      currentSession={currentSession}
      loading={overviewLoading}
      error={overviewError}
      onRefresh={loadOverview}
    />
  );
}

export default function App() {
  const pathname = usePathname();
  const token = publicTokenFromPath(pathname);
  const contactSetup = /^\/contact-setup\/?$/.test(pathname);
  return (
    <ErrorBoundary>
      {token ? (
        <PublicStatusPage token={token} />
      ) : contactSetup ? (
        <ContactSetupPage />
      ) : (
        <OwnerApplication />
      )}
    </ErrorBoundary>
  );
}
