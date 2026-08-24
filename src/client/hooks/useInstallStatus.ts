import { useEffect, useState } from "react";

type NavigatorWithStandalone = Navigator & { standalone?: boolean };

export function detectStandalone(): boolean {
  return (
    window.matchMedia("(display-mode: standalone)").matches ||
    (navigator as NavigatorWithStandalone).standalone === true
  );
}

export function useInstallStatus(): boolean {
  const [standalone, setStandalone] = useState(detectStandalone);
  useEffect(() => {
    const query = window.matchMedia("(display-mode: standalone)");
    const update = () => setStandalone(detectStandalone());
    query.addEventListener?.("change", update);
    window.addEventListener("pageshow", update);
    return () => {
      query.removeEventListener?.("change", update);
      window.removeEventListener("pageshow", update);
    };
  }, []);
  return standalone;
}
