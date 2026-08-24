import type { ReactNode } from "react";
import { Link } from "../lib/navigation";

interface AppFrameProps {
  children: ReactNode;
  active?: boolean;
  testMode?: boolean;
  showNavigation?: boolean;
}

export function AppFrame({
  children,
  active = false,
  testMode = false,
  showNavigation = true,
}: AppFrameProps) {
  return (
    <div className={`app ${active ? "app--active" : ""} ${testMode ? "app--test" : ""}`}>
      {testMode ? <div className="test-ribbon">TEST MODE — NO EMERGENCY</div> : null}
      <header className="site-header">
        <Link href="/" className="brand" aria-label="SailCheck home">
          <img src="/icons/sailcheck.svg" width="42" height="42" alt="" />
          <span>SailCheck</span>
        </Link>
        {showNavigation ? (
          <nav aria-label="Owner navigation">
            <Link href="/">Home</Link>
            <Link href="/diagnostics">Diagnostics</Link>
            <Link href="/settings">Settings</Link>
          </nav>
        ) : null}
      </header>
      <main id="main-content" className="page-shell">
        {children}
      </main>
      <footer className="site-footer">
        Supplemental safety tool only. It does not guarantee rescue or automatically contact
        emergency services.
      </footer>
    </div>
  );
}
