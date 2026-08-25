# SailCheck

SailCheck is a server-backed check-in PWA for one person sailing alone near Helsinki. During an active session, the Cloudflare Worker and D1 database own the check-in deadline. The sailor presses **I'M OK**, the browser attempts a fresh position, and the deadline moves only after the server confirms the write. A scheduled Worker creates owner reminders and emergency-contact SMS, Web Push, or parallel SMS-and-push work according to server configuration.

> **Readiness: controlled mock-only Test Mode deployment.** The isolated test Worker is deployed at <https://sailcheck-test.tiagoamorimrocha.workers.dev> with console SMS, mock push, `ALERTS_LIVE=false`, `CONTACT_PUSH_LIVE=false`, and a server-enforced Test Mode lock. No real Twilio message or iPhone push has been sent. Do not use SailCheck as a real safety system yet.

SailCheck is supplemental. It does not replace a lifejacket, float plan, VHF, PLB, suitable weather judgement, or proper seamanship. It does not guarantee rescue and never automatically contacts emergency services. Any displayed position is the last successfully transmitted position, not necessarily the sailor's current position. An iPhone PWA cannot promise continuous background location.

## What works in this implementation

- Owner bootstrap authentication plus separately scoped emergency-contact device pairing, hashed 180-day device tokens, secure production cookies, origin checks, and role-specific CSRF protection.
- One active session at a time, with server-generated IDs, timestamps, public responder tokens, check-in cycles, and deadlines in D1.
- Start, GPS-optional idempotent check-in, foreground location upload, deliberate end, SOS, and public-link revocation APIs.
- Minute scheduler, scheduler heartbeat/start gate, idempotent per-channel alert rows, bounded provider retries, follow-up and resolution jobs, daily retention cleanup.
- Console/mock SMS by default and a guarded Twilio adapter. Non-live/test messages are clearly prefixed.
- Standards-based VAPID Web Push using `web-push` and `aes128gcm`, with mock-by-default selection, bounded retry, expired-subscription revocation, stable tags, owner reminders, and first-class emergency-contact alerts.
- Server-selectable `sms`, `push`, or `sms,push` emergency-contact policy. Contact push requires a paired installed PWA and an explicit recipient-confirmed test; provider acceptance alone is insufficient.
- Immutable per-session SMS and contact-push recipient snapshots prevent a later configuration edit, new pairing, or ordinary credential expiry from silently redirecting an active incident; explicit revocation and provider/key failure still fail closed.
- Mobile-first PWA shell, installation/onboarding guidance, active-sail controls, foreground location watching, wake lock, offline location queue, diagnostics, and a read-only responder page.
- App-shell service worker whose production build precaches the actual hashed JS/CSS assets while excluding API and responder data from caching.
- A deployment preflight that requires an exact HTTPS origin, real D1 ID, coherent selected contact channels, independent live-provider switches, and deliberate `SAILCHECK_DEPLOY_APPROVED=yes` invocation.
- A separate deployed test environment that is server-locked to Test Mode even while allowlisted Twilio testing is enabled.

Current limitations are material:

- Live Web Push remains unverified on Cloudflare and either installed iPhone. Push can be delayed, suppressed by Focus or notification settings, or lost while a device is offline; provider acceptance does not prove display or receipt.
- Push-only contact alerting has no independent second delivery channel. A recipient-confirmed test is historical evidence, not a promise that the next alert will arrive; `sms,push` improves path diversity but still cannot guarantee rescue or delivery.
- Signed Twilio delivery-status callbacks are implemented and can record later delivery states, but the callback path has not been exercised against a live Twilio account. Provider acceptance still does not prove handset receipt.
- Resolution work created by a late check-in is normally sent on the next Cron sweep, which can be almost a minute later.
- A Twilio network timeout has an ambiguous outcome. The scheduler waits for a signed callback, then makes at most two delayed retries; this avoids silently losing the chain but can duplicate a message if Twilio accepted an earlier request without returning a SID. A possibly received alert still creates one resolution when the sailor becomes safe, and an exhausted first-alert path permits the separate follow-up as a fallback.
- The responder uses a Leaflet map with OpenStreetMap tiles. `Referrer-Policy: no-referrer` hides the private status URL, but the tile provider still learns the requested map area and viewer IP.
- Browser automation cannot establish iPhone Home Screen Web Push or background behavior; the wife's installed-PWA pairing, notification display/open, explicit test confirmation, and resolution path require real-device testing.

See [Architecture](docs/architecture.md), [Threat model](docs/threat-model.md), [Deployment](docs/deployment.md), [Operating runbook](docs/operating-runbook.md), [alert testing](docs/testing-real-alerts.md), and [future native client](docs/future-native-client.md).

## Current controlled test deployment

- Worker: `sailcheck-test`
- URL: <https://sailcheck-test.tiagoamorimrocha.workers.dev>
- D1: separate EU `sailcheck-test` database at schema version 8
- Scheduler: minute deadline sweep plus daily retention cleanup
- Messaging: console SMS and mock push only
- Live switches: both disabled
- Real sessions: rejected server-side; accelerated Test Mode only

The top-level production Worker and production D1 binding remain intentionally unconfigured. Deployment credentials and authentication secrets exist only in Cloudflare or the local secure setup flow; they are not in Git.

## Local quick start

Requirements: Node.js 22.12 or later and npm.

```sh
npm install
cp .dev.vars.example .dev.vars
```

Always replace `OWNER_BOOTSTRAP_SECRET` and `TOKEN_HASH_SECRET` in `.dev.vars` with generated, independent values. Provider placeholders are inert under the checked-in console/mock live-off defaults and need replacement only for a deliberately configured provider. Do not use a real contact number for ordinary local work. The safe local policy remains console `sms`, `PUSH_PROVIDER=mock`, `ALERTS_LIVE=false`, and `CONTACT_PUSH_LIVE=false`. `.dev.vars` is ignored by Git.

Initialize local D1 and run the app:

```sh
npm run db:migrate:local
npm run dev
```

In another terminal, create the scheduler heartbeat required by preflight:

```sh
npm run cron:local
```

Open `http://localhost:5173`. Bootstrap with the code from `.dev.vars`. Console SMS records only redacted metadata and does not contact anyone. A fresh local database intentionally blocks session start until the scheduler has completed successfully.

## Push-only emergency-contact setup

A deployed test can use the wife's installed PWA instead of Twilio by selecting `EMERGENCY_CONTACT_CHANNELS=push`, `PUSH_PROVIDER=webpush`, and—only during an explicitly approved external test—`CONTACT_PUSH_LIVE=true`. Keep `ALERTS_LIVE=false`; no emergency-contact phone, Twilio account, or SMS allowlist is required for push-only operation.

On the final HTTPS origin, the owner creates a short-lived invitation in Settings. The wife installs that same origin to her iPhone Home Screen, opens `/contact-setup`, redeems the one-time pairing code, and taps the visible notification button. The owner then sends an unmistakable test push. A push service returning `accepted` is not success: the wife must visibly receive and open it, then explicitly confirm the test in the contact PWA. Real push-selected sessions remain blocked until a confirmation from real Web Push under the current VAPID key is fresh enough to remain valid throughout the maximum eight-day sailing/alert preflight window, and every selected contact device remains authenticated through that window. With the default 30-day test age, a confirmation more than 22 days old therefore cannot start a maximum-window real session. Mock or pre-key-rotation evidence does not count. Her sailing-data access is limited to private read-only responder links; she cannot start, check in, SOS, end, or otherwise control a sailing session.

Follow the exact safe deployment, origin-transition, pairing, revocation, and full-chain test sequence in [Deployment](docs/deployment.md#15-pair-and-prove-the-emergency-contact-pwa) and [controlled alert testing](docs/testing-real-alerts.md#stage-4-pair-and-explicitly-confirm-the-wifes-contact-push). Return `CONTACT_PUSH_LIVE=false` after every test window. A confirmed drill proves only that one notification; it does not guarantee later delivery.

## Quality commands

```sh
npm run typecheck
npm run lint
npm run format:check
npm run test:unit
npm run test:integration
npm run test:release
npm run test:e2e
npm run build
npm run build:test
```

`npm test` runs unit, Worker integration, and release-guard tests. Both build commands verify their generated Wrangler target, remove public client source maps while retaining the Worker upload map, ensure no local binding file remains, and validate the content-derived PWA cache. `npm run test:e2e` always starts its own isolated local Worker through `scripts/start-e2e-server.mjs`; it does not reuse `npm run dev`, an existing server, the normal local D1 state, or credentials from `.dev.vars`/`.env`. The runner selects the dedicated nested `tests/e2e/wrangler.e2e.jsonc`, migrates a newly created temporary D1 directory, fixes console SMS/mock push with both live switches off and `TEST_ONLY_ENVIRONMENT=true`, and removes that state afterward. Port 4173 is strict and Playwright sets `reuseExistingServer=false`, so an occupied port fails the run instead of attaching tests to an unknown process. End-to-end tests require Playwright's browser installation; use `npx playwright install webkit` if the local browser binary is absent.

The E2E launcher explicitly disables Cloudflare process-environment and `.dev.vars`/`.env` loading and clears `CLOUDFLARE_ENV`. Therefore `npm run test:e2e` never imports local Twilio, VAPID, phone-number, or live-alert credentials into its Worker. Do not replace the script with `npm run dev` or a manually started normal-config server when running Playwright.

Other scripts:

```sh
npm run dev
npm run preview
npm run db:migrate:local
npm run db:migrate:remote
npm run db:migrate:test:remote
npm run cron:local
SAILCHECK_DEPLOY_APPROVED=yes npm run deploy
SAILCHECK_DEPLOY_APPROVED=yes npm run deploy:test
```

Deploy commands, remote migrations, secret changes, custom-domain changes, and any real Twilio/push call alter external systems. The guarded `deploy:test` path has been run for the isolated mock-only environment; the production deploy, custom-domain flow, Twilio path, and real Web Push path have not been run. Each deploy script refuses to continue unless its selected environment has an exact non-placeholder HTTPS origin, a non-placeholder D1 binding, production cookie mode, valid emergency call-number formats, a valid contact-channel policy, coherent live-provider switches, and `SAILCHECK_DEPLOY_APPROVED=yes` for that invocation. After those local checks, it performs one read-only query through the selected `DB` binding and requires remote schema version `8` before Wrangler may deploy. The guard cannot inspect Worker-secret values, confirm an iPhone notification, or prevent direct Wrangler/Dashboard changes. Follow the staged gates in [docs/deployment.md](docs/deployment.md) and [docs/testing-real-alerts.md](docs/testing-real-alerts.md); do not enable live alerts merely to see whether they work.

This revision requires D1 schema version 8. A first install applies all migrations to an empty database. An existing SailCheck database needs the separate guarded upgrade procedure: migrations 7 and 8 refuse to invent SMS or contact-push recipient snapshots while legacy sessions or deliveries remain active/unsettled, or while a provider-accepted incident still lacks an accepted resolution. Do not run the normal remote-migration command against an existing database until the zero-count audit and recovery bookmark steps in [Create or upgrade the remote D1 database](docs/deployment.md#6-create-or-upgrade-the-remote-d1-database) are complete.

## Safety semantics

- The server's `nextCheckinDueAt` is authoritative; the client countdown is informational.
- A tap, GPS result, queued request, or client animation is never success. Only an acknowledged Worker response is.
- After an ambiguous network failure, retrying the same client request ID is safe and does not advance another cycle.
- GPS failure still permits a timestamp check-in and leaves the prior location clearly labelled as the last known position.
- Prominent location age is conservative: it uses the older of the device capture time and the Worker's receipt time; both exact timestamps remain visible so a bad phone clock cannot make a point look newer than the server observed it.
- Foreground points are accepted only while the server-confirmed session is active and opted into foreground tracking. Offline points stay in IndexedDB for less than 24 hours, are pruned when they are not for the current server-confirmed session, and use a UUID whose replay must match the original payload exactly.
- Test mode is stored separately from real mode and uses accelerated timings: 60-second interval, 20-second reminder lead, 20-second grace, and 60-second follow-up. The named test Worker rejects real-mode starts server-side.
- The configured contact channels, SMS destination, and eligible contact-push subscription IDs/provider/VAPID provenance are copied into D1 when the session starts. `sms,push` sends both independently; push acceptance never suppresses SMS. A later new pairing is not silently added to that session. Ordinary test-age or contact-session expiry after start does not rewrite the snapshot, while explicit revocation, provider/key drift, and 404/410 responses remain fail-closed conditions.
- A contact-device test is successful for real-session preflight only after the contact opens the unmistakable test notification and explicitly confirms it. That action never resolves or changes a sailing session.
- Cron is minute-granularity and at-least-once. Database uniqueness prevents duplicate logical alert rows, but external SMS or Web Push cannot be made mathematically exactly-once across provider/network ambiguity.

## Official references checked

The configuration and instructions were checked against current primary documentation on 2026-08-24:

- [Cloudflare Vite plugin](https://developers.cloudflare.com/workers/vite-plugin/)
- [Cloudflare Vite plugin secrets](https://developers.cloudflare.com/workers/vite-plugin/reference/secrets/)
- [Cloudflare Static Assets headers](https://developers.cloudflare.com/workers/static-assets/headers/)
- [Cloudflare environments with the Vite plugin](https://developers.cloudflare.com/workers/vite-plugin/reference/cloudflare-environments/)
- [Cloudflare Workers configuration and `wrangler.jsonc`](https://developers.cloudflare.com/workers/wrangler/configuration/)
- [Cloudflare D1 getting started](https://developers.cloudflare.com/d1/get-started/)
- [Cloudflare D1 data location](https://developers.cloudflare.com/d1/configuration/data-location/)
- [Cloudflare D1 migrations](https://developers.cloudflare.com/d1/reference/migrations/)
- [Cloudflare D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)
- [Cloudflare Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/)
- [Cloudflare Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/)
- [Cloudflare Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)
- [Cloudflare rollbacks](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/)
- [WebKit Web Push on iOS and iPadOS](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/)
- [Twilio Messaging API](https://www.twilio.com/docs/messaging/api)
- [Twilio REST API best practices](https://www.twilio.com/docs/usage/rest-api-best-practices)
- [web-push VAPID key generation](https://github.com/web-push-libs/web-push#command-line)
