# SailCheck implementation plan

SailCheck is a server-backed, single-owner sailing check-in PWA. The Worker and D1 database own every deadline and alert transition. The browser is a controller and display, never the safety timer.

## Non-negotiable invariants

1. A tap is not a check-in. Only a successful server response may display acceptance or a new deadline.
2. A session starts or ends only after D1 commits and the Worker acknowledges it.
3. The current D1 time line survives a closed, suspended, lost, or dead phone.
4. Scheduler alert identities are unique by session, check-in cycle, alert type, channel, and recipient.
5. Test and production sessions are isolated. Live SMS and contact push require independent explicit switches; every external test message is unmistakably labelled.
6. Every displayed location is labelled with its captured/received time, age, and accuracy. It is the last transmitted point, not a claim of current position.
7. Private tokens, phone numbers, message bodies, subscriptions, and coordinates do not enter ordinary logs.

## Milestones

### 1. Local vertical slice

- [x] Initialize Git and repository structure.
- [x] Record the architecture and enduring safety rules.
- [x] Add strict React/Vite PWA shell and accessible outdoor-first UI.
- [x] Add D1 schema and local migration.
- [x] Add bootstrap/device-session authentication, Origin checks, and CSRF.
- [x] Add server-authoritative start, current, check-in, location, SOS, and end routes.
- [x] Add idempotent scheduler engine, mock/console SMS, and responder token page.
- [x] Add meaningful unit and Worker integration tests.
- [x] Run local migration, typecheck, lint, tests, and production build.

### 2. Production scheduler and SMS (live disabled)

- [x] Wire minute and daily Cron handlers with heartbeat and retention cleanup.
- [x] Add Twilio provider with bounded timeouts and transient/permanent classification.
- [x] Add delivery claiming, retry backoff, diagnostics, test-alert flow, and accelerated test mode.
- [x] Verify duplicate scheduler calls create one logical alert.

### 3. PWA Web Push

- [x] Add explicit user-gesture subscription flow and VAPID public-key endpoint.
- [x] Add standards-based Worker push provider and dead-subscription cleanup.
- [x] Add visible reminder notifications, stable tags, click handling, and badge clearing.
- [x] Document the installed Home Screen requirement on iPhone.

### 3a. Emergency-contact Web Push

- [x] Add server-selectable `sms`, `push`, and `sms,push` contact policies, snapshotted per session.
- [x] Add short-lived one-time pairing, separate restricted contact sessions, and independently revocable contact subscriptions.
- [x] Add missed, follow-up, SOS, optional start, and resolution push deliveries with per-recipient idempotency.
- [x] Add contact push testing that distinguishes provider acceptance from explicit recipient confirmation.
- [x] Bind live preflight evidence to real Web Push and the current VAPID public key, and require that evidence plus contact credentials to cover the maximum eight-day sailing/alert window.
- [x] Snapshot each session's concrete contact-push recipients and provider/VAPID provenance; add guarded schema 7/8 upgrades for legacy SMS and push work.
- [ ] Pair the wife's installed Home Screen PWA and complete a deployed push-only full-chain rehearsal.

### 4. Foreground live location

- [x] Add visible-page `watchPosition`, 60-second/movement throttling, and upload validation.
- [x] Add a 24-hour, current-session-only IndexedDB queue for unsent location points, with exact-payload idempotency and no queued check-ins.
- [x] Add optional wake lock with reacquisition/fallback status.
- [x] Add responder track/map, polling, prominent age, and accuracy.

### 5. Hardening and readiness

- [x] Complete security headers, rate limits, data retention, revocation, and diagnostics.
- [x] Preserve valid confirmed push-test evidence and possibly accepted contact deliveries until their validity/side effects have been reconciled.
- [x] Complete threat model, operating runbook, deployment guide, and real-alert test checklist.
- [x] Add Playwright critical flows, an isolated disposable-D1 E2E runner that cannot load local live credentials, and CI dependency audit.
- [ ] Perform a deployed test-mode rehearsal before considering any live use.

## Validation gates

Each milestone must pass formatting/lint, strict type checking, focused tests, integration tests, and a production build before it is marked complete. Production deployment and live SMS or contact push are separate user-approved operations and are not part of this implementation pass.

## Honest readiness states

- **Local testing:** mocks and local D1 verified.
- **Test-mode deployment:** Cloudflare account, D1, VAPID, paired contact device, and any selected test messaging configured; full-chain rehearsal passed.
- **Real use:** additionally requires explicit live-alert approval, a recent contact-confirmed push test for push deployments and/or real Twilio tests for SMS deployments, operational monitoring, and acceptance of documented PWA/push/SMS limitations.
