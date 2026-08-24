export function SafetyDisclaimer({ compact = false }: { compact?: boolean }) {
  return (
    <section
      className={`safety-disclaimer ${compact ? "safety-disclaimer--compact" : ""}`}
      aria-labelledby="safety-title"
    >
      <h2 id="safety-title">Important safety limits</h2>
      <p>
        SailCheck is a supplemental personal tool. It does not replace a lifejacket, float plan,
        VHF, PLB, suitable weather judgment, or proper seamanship. It does not guarantee rescue and
        never automatically contacts emergency services.
      </p>
      {!compact ? (
        <ul>
          <li>
            The server deadline continues if this app closes; the on-screen countdown is
            informational.
          </li>
          <li>A check-in succeeds only when the server explicitly confirms it.</li>
          <li>
            Every shown position is the last successfully transmitted position, not necessarily the
            current one.
          </li>
          <li>An iPhone PWA cannot provide reliable continuous background GPS tracking.</li>
        </ul>
      ) : null}
    </section>
  );
}
