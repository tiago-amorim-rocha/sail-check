import { useState, type FormEvent } from "react";
import { AppFrame } from "../components/AppFrame";
import { SafetyDisclaimer } from "../components/SafetyDisclaimer";
import { apiRequest, errorMessage, setCsrfToken } from "../lib/api";
import { Link } from "../lib/navigation";
import { normalizeAuth } from "../lib/normalizers";
import type { AuthSessionView } from "../types";

export function BootstrapPage({
  onAuthenticated,
}: {
  onAuthenticated: (auth: AuthSessionView) => void;
}) {
  const [code, setCode] = useState("");
  const [deviceLabel, setDeviceLabel] = useState("My iPhone");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!code.trim() || !deviceLabel.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const result = await apiRequest<unknown>("/api/auth/bootstrap", {
        method: "POST",
        csrf: false,
        body: { code, deviceLabel: deviceLabel.trim() },
      });
      const auth = normalizeAuth(result.data);
      if (!auth.authenticated || !auth.csrfToken)
        throw new Error("The server did not establish an authenticated device session.");
      setCsrfToken(auth.csrfToken);
      setCode("");
      onAuthenticated(auth);
    } catch (caught) {
      setCode("");
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <AppFrame showNavigation={false}>
      <div className="narrow-stack">
        <header className="hero hero--compact">
          <p className="eyebrow">Private owner access</p>
          <h1>Set up this device</h1>
          <p>
            Enter the one-time bootstrap code. It is sent only to the server and is never stored by
            this app.
          </p>
        </header>
        {error ? (
          <div className="alert alert--danger" role="alert">
            {error}
          </div>
        ) : null}
        <form className="panel form-stack" onSubmit={submit}>
          <label>
            <span>Bootstrap access code</span>
            <input
              type="password"
              value={code}
              onChange={(event) => setCode(event.target.value)}
              autoComplete="one-time-code"
              required
              minLength={12}
              disabled={busy}
            />
          </label>
          <label>
            <span>Device label</span>
            <input
              type="text"
              value={deviceLabel}
              onChange={(event) => setDeviceLabel(event.target.value)}
              autoComplete="off"
              required
              maxLength={80}
              disabled={busy}
            />
          </label>
          <button
            type="submit"
            className="button button--primary button--wide"
            disabled={busy || !code.trim() || !deviceLabel.trim()}
          >
            {busy ? "Verifying with server…" : "Authorise this device"}
          </button>
        </form>
        <section className="panel" aria-labelledby="contact-device-setup-title">
          <p className="eyebrow">Emergency contact</p>
          <h2 id="contact-device-setup-title">Were you invited to receive safety alerts?</h2>
          <p>
            Emergency-contact access is separate from owner access. Use the sailor's one-time
            pairing code to register notifications without gaining session controls.
          </p>
          <Link href="/contact-setup" className="button button--secondary button--wide">
            Set up an emergency-contact device
          </Link>
        </section>
        <SafetyDisclaimer />
      </div>
    </AppFrame>
  );
}
