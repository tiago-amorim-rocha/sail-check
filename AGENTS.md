# SailCheck engineering rules

These rules apply to every future change in this repository.

## Safety model

- SailCheck is supplemental and never a replacement for a lifejacket, float plan, VHF, PLB, weather judgement, or proper seamanship. It does not guarantee rescue or automatically contact emergency services.
- The Cloudflare Worker and D1 clock are authoritative. Browser countdowns are informational.
- Never show a successful start, check-in, SOS creation, or session end until the server explicitly acknowledges it.
- A GPS failure may not block a timestamp check-in. Clearly retain and label the prior last-known point.
- Never imply that an iPhone PWA supplies reliable continuous background location. Always show location time, age, and accuracy beside coordinates.
- A stale scheduler, missing emergency contact, unreachable backend, or unavailable selected emergency-contact channel blocks a real session. GPS and owner-reminder push can be explicit, acknowledged warnings; emergency-contact push cannot when it is selected as the contact alert path.
- Never silently lose or blindly duplicate an emergency notification. Enforce logical idempotency; when provider acceptance is ambiguous, preserve that state, allow a callback-reconciliation window, then use only bounded retries and expose the residual duplicate risk.

## Alerts and test isolation

- Development and automated tests use mock providers. `ALERTS_LIVE` and `CONTACT_PUSH_LIVE` default to false.
- Never send a real SMS or push, deploy production, or enable live alerting without the owner's explicit approval.
- Every non-production SMS begins `TEST ONLY — NO EMERGENCY` and may target only `TEST_SMS_ALLOWLIST`.
- Every emergency-contact test push and every Test Mode contact alert visibly begins `TEST ONLY — NO EMERGENCY`. No test may resemble an actual emergency message without the test prefix.
- Playwright must run only through the isolated E2E launcher and nested test Wrangler config: disposable D1, synthetic values, console/mock providers, live switches off, `TEST_ONLY_ENVIRONMENT=true`, no `.dev.vars`/`.env` or process-env bindings, strict dedicated port, and no reuse of an existing server. Never point automated browser tests at ordinary local or deployed live configuration.
- Web Push provider acceptance is not proof that a notification appeared or that the contact read it. Only an explicit contact-device confirmation may satisfy the real-session push test gate, and that confirmation never resolves a sailing alert.
- A live contact-push test counts only when its immutable provenance is real Web Push under the currently configured VAPID public key; mock, stale-key, expired-device, or revoked-subscription evidence must fail closed.
- The server-selected emergency-contact policy is exactly `sms`, `push`, or `sms,push` and is snapshotted on session start. When both are selected, send both independently; never suppress SMS because push was accepted.
- Snapshot the concrete emergency-contact SMS destination and contact-push subscription IDs plus provider/VAPID provenance when a session starts. An active session may outlive ordinary test-age or contact-cookie expiry, but explicit device/subscription revocation, provider or VAPID drift, and push-service 404/410 responses must still fail closed and remain auditable; never silently substitute a newly paired recipient into an existing session.
- Alert jobs are unique on session, cycle, alert type, channel, and recipient; do not mark a delivery sent before provider acceptance.
- Retention must not delete an accepted or possibly accepted emergency-contact delivery before its required session side effects have been reconciled. Keep currently valid explicit contact-push test evidence through its configured validity window even when ordinary audit retention is shorter.
- Cron is delayed/repeated and may overlap. Scheduler and retry changes must be tested with a fake clock and duplicate invocation.

## Security and privacy

- Never commit secrets or the real emergency-contact phone number. Secrets are Worker secrets; `.dev.vars` stays ignored.
- Generate IDs and bearer tokens on the server using cryptographically secure randomness. Store only token hashes.
- Owner and emergency-contact authentication use separate HttpOnly, Secure, SameSite=Strict cookies and separate CSRF contexts in production; never use localStorage as auth authority.
- A contact pairing token is random, hashed in D1, short-lived, and single-use; the resulting contact device/session and subscription are independently revocable. Pairing grants only contact push setup/test-confirmation capabilities, never owner session control.
- Require authenticated cookies, matching Origin, CSRF tokens, JSON content types, bounded bodies, strict schemas, and prepared D1 statements for state changes.
- Public responder URLs are random, read-only, revocable, expiring bearer links with no-store/no-referrer/noindex behavior.
- Do not log precise coordinates, full phone numbers, SMS bodies, access/bootstrap tokens, cookie values, push endpoints, or provider secrets.
- Apply rate limits to bootstrap and pairing failures, invitation creation, test alerts, SOS, and public-status reads. Keep live-alert cost amplification and contact-notification abuse in the threat model.
- Preserve constant-time comparisons where secrets or hashes are compared. Avoid XSS sinks and unsafe HTML.

## Data and API invariants

- Store timestamps in UTC ISO-8601 form and convert only at display time (`Europe/Helsinki` by default).
- The server generates session IDs, server timestamps, cycles, deadlines, states, and public tokens. Reject client-supplied authority fields.
- At most one active real or test session exists. Never mix test and real deliveries.
- Check-ins require a client request ID and are idempotent. An offline queue may contain location points only, never successful-looking check-ins.
- Foreground location uploads are accepted only for an active session that opted into foreground tracking. Each queued point has a UUID, replay is valid only for the exact same payload, and IndexedDB must prune points after 24 hours and whenever they do not belong to the server-confirmed current session.
- Use small, typed JSON envelopes and strict shared validation schemas so a future native Swift client can use the same API.
- Public APIs expose only fields needed by the responder and never subscription secrets, device-token hashes, or provider responses.
- Contact-role APIs cannot start, check in, end, resolve, revoke links, inspect owner diagnostics, or otherwise mutate sailing state.

## Engineering practice

- TypeScript remains strict with no unexplained `any`. Validate all untrusted input at the boundary.
- Keep dependencies minimal and prefer Web Platform APIs. Use current official Cloudflare, WebKit, and Twilio guidance; record meaningful architecture changes.
- Use prepared D1 statements and migrations. Never edit an applied migration; add a new one.
- Never bypass a migration safety guard or invent legacy alert-recipient snapshots. End active sessions, reconcile unsettled provider work, verify the guard counts are zero, and take a recovery bookmark before upgrading an existing D1 database.
- Add behavior tests for every safety-state transition and failure path. A green path snapshot alone is insufficient.
- Run `npm run typecheck`, `npm run lint`, `npm run test`, and `npm run build` before claiming a milestone complete. Run Playwright for critical UI changes.
- Do not touch or depend on Raspberry Pi, Immich, Docker Compose, existing tunnels, or existing DNS routes.
- Report unresolved operational risks honestly. Do not call the app production-ready before a deployed test-mode rehearsal and explicit live end-to-end verification.
