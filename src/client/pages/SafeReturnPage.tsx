import { useState } from "react";
import { AppFrame } from "../components/AppFrame";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { apiRequest, errorMessage } from "../lib/api";
import { Link } from "../lib/navigation";
import { formatDateTime } from "../lib/time";
import type { AppConfig, SessionView } from "../types";

export function SafeReturnPage({ session, config }: { session: SessionView; config: AppConfig }) {
  const [deleteDialog, setDeleteDialog] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleted, setDeleted] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  async function deleteSessionData(): Promise<void> {
    setDeleting(true);
    setDeleteError(null);
    try {
      const result = await apiRequest<{ deleted: boolean }>(
        `/api/sessions/${encodeURIComponent(session.id)}`,
        { method: "DELETE", body: {} },
      );
      if (!result.data.deleted) throw new Error("The server did not confirm data deletion.");
      setDeleted(true);
      setDeleteDialog(false);
    } catch (caught) {
      setDeleteError(`${errorMessage(caught)} No deletion has been confirmed.`);
    } finally {
      setDeleting(false);
    }
  }

  return (
    <AppFrame testMode={session.testMode}>
      <div className="narrow-stack">
        <section className="safe-return" aria-labelledby="return-title">
          <div className="safe-return-mark" aria-hidden="true">
            ✓
          </div>
          <p className="eyebrow">Server confirmed</p>
          <h1 id="return-title">Sail ended safely</h1>
          <p>The server has stopped future check-in cycles for this session.</p>
          <dl className="data-list">
            <div>
              <dt>Boat</dt>
              <dd>{session.boatName}</dd>
            </div>
            <div>
              <dt>Started</dt>
              <dd>{formatDateTime(session.startedAt, config.timeZone)}</dd>
            </div>
            <div>
              <dt>Ended</dt>
              <dd>{formatDateTime(session.endedAt, config.timeZone)}</dd>
            </div>
            <div>
              <dt>Final check-in</dt>
              <dd>{formatDateTime(session.lastCheckinAt, config.timeZone)}</dd>
            </div>
          </dl>
          <p className="fine-print">
            Foreground location and wake lock have been released. Public-link expiry is enforced by
            the server.
          </p>
          {deleteError ? (
            <div className="alert alert--danger" role="alert">
              {deleteError}
            </div>
          ) : null}
          {deleted ? (
            <div className="alert alert--success" role="status">
              The server confirmed permanent deletion of this completed session and its location
              track.
            </div>
          ) : (
            <button
              type="button"
              className="button button--danger button--wide"
              onClick={() => setDeleteDialog(true)}
            >
              Delete this completed session data
            </button>
          )}
          <Link href="/" className="button button--primary button--wide">
            Return home
          </Link>
        </section>
      </div>
      <ConfirmDialog
        open={deleteDialog}
        title="Permanently delete this session?"
        description="This irreversibly removes the completed session, private link, and location track. The server refuses deletion while any contact-alert delivery is unsettled."
        confirmLabel="Permanently delete data"
        danger
        busy={deleting}
        onCancel={() => setDeleteDialog(false)}
        onConfirm={deleteSessionData}
      />
    </AppFrame>
  );
}
