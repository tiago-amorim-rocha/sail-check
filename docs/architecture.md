# Architecture and engineering decisions

## System boundary

SailCheck is one TypeScript application deployed as a Cloudflare Worker with static assets and a D1 binding. It does not depend on the owner's Raspberry Pi, Immich, Docker Compose, existing Cloudflare Tunnel, or existing DNS routes.

The deployment procedure creates the dedicated D1 database with Cloudflare's EU jurisdiction option (`--jurisdiction=eu`). This data-location control complements, but does not replace, bearer-token protection, access control, retention, and careful logging.

```text
Owner iPhone Home Screen PWA
  | same-origin HTTPS; secure cookie + Origin + CSRF
  v
Cloudflare Worker (Hono)
  |-- owner, restricted contact-device, and public APIs
  |-- scheduled deadline/retention handlers
  |-- static app assets
  |
  +--> D1: sessions, locations, devices, subscriptions, alert jobs, health
  +--> SMS provider: console/mock now; guarded Twilio adapter available
  +--> Push provider: mock by default; VAPID Web Push adapter available

Emergency-contact Home Screen PWA
  | one-time pairing; separate contact cookie + CSRF
  | push subscription and explicit test confirmation only
  v
Cloudflare Worker

Private responder-token holder
  | bearer-token, read-only polling
  v
/s/:token and /api/public/s/:token
```

The browser is not the safety timer. Closing, suspending, crashing, or losing the PWA does not remove the D1 deadline. It does stop browser-only foreground location updates.

## Code boundaries

- `src/client`: React UI, browser capabilities, server-time offset, foreground geolocation, IndexedDB retry queue, wake lock, and service-worker registration.
- `src/worker/routes`: HTTP routing, authentication/security middleware, bounded parsing, and response envelopes.
- `src/worker/services`: session state transitions and preflight.
- `src/worker/db`: D1 row mapping and queries.
- `src/worker/scheduler`: time calculations, durable alert creation/claiming, retries, and retention.
- `src/worker/alerts` and `src/worker/push`: provider boundaries and message construction.
- `src/shared`: strict request schemas, constants, and transport types usable by a future native client.

Routes are intentionally thin. State transitions generate their own server time and IDs and use prepared D1 statements. Time-dependent scheduler functions accept an injected clock for deterministic tests.

## Local browser-test isolation

Playwright does not run against the normal local-development Worker. Its web-server command invokes `scripts/start-e2e-server.mjs`, which explicitly selects the nested `tests/e2e/wrangler.e2e.jsonc` and a unique temporary D1 persistence directory. The runner migrates that disposable database before Vite starts and removes it afterward. The E2E Worker is fixed to synthetic local values, console SMS, mock push, both live switches false, and `TEST_ONLY_ENVIRONMENT=true`; accelerated scheduled-time override exists only inside this local test boundary.

The child process sets `CLOUDFLARE_INCLUDE_PROCESS_ENV=false` and `CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV=false`, and removes inherited `CLOUDFLARE_ENV`, so normal `.dev.vars`, `.env`, shell Twilio/VAPID values, and deployed-environment selection are not imported into Worker bindings. Vite listens on strict port 4173, while Playwright uses `reuseExistingServer=false`. An occupied port is therefore a hard failure rather than an opportunity to attach the safety suite to an unknown or live-configured server. `npm run test:e2e` is safe from local live-alert credentials by construction; manually substituting `npm run dev` would leave this boundary and is not an equivalent test command.

## Authoritative state and check-in protocol

All stored timestamps are RFC 3339 UTC strings. `Europe/Helsinki` is a presentation choice only.

At session start, the Worker creates cycle 1 and computes:

```text
next due = server acceptance time + check-in interval
pre-reminder = next due - reminder lead
first contact alert = next due + grace
follow-up = earliest selected contact-provider acceptance time + follow-up delay
```

Each check-in carries a UUID `clientRequestId`. D1 has unique constraints on both `(session, clientRequestId)` and `(session, resultingCycle)`. A retry of the same request returns an idempotent replay instead of advancing another cycle. The UI retains the old deadline until the Worker acknowledges the new one.

A location is optional. Its client capture time and server receipt time are stored separately. Recent-point ordering and the prominent user-facing age use the older of those two times, with server receipt time as a tie-breaker; both exact times remain visible. A future-dated phone clock therefore cannot make a point look newer than the Worker observed it, while a delayed upload cannot disguise an old device capture as current. A failed GPS attempt cannot block the timestamp check-in or erase an older valid position.

Session lifecycle (`active|ended`) is separate from alert state (`none|missed|sos|resolved`). A partial unique index on active lifecycle status enforces one active session in D1, not merely in the UI.

## Scheduler and alert outbox

Wrangler configures:

- `* * * * *`: deadline processing and `scheduler_last_success_at` heartbeat.
- `15 2 * * *`: retention cleanup at 02:15 UTC. Cloudflare Cron expressions use UTC.

Each alert has a unique logical identity covering session, check-in cycle, alert type, channel, and recipient key. `EMERGENCY_CONTACT_CHANNELS` accepts exactly `sms`, `push`, or `sms,push`; its canonical value is copied into `sailing_sessions.contact_channels` at start. For an SMS-selected session, the validated destination is snapshotted into the private session row. For a push-selected session, D1 atomically snapshots every eligible contact subscription ID together with `mock|webpush` provider kind and the VAPID public-key hash. A later environment edit or newly paired device therefore cannot redirect or expand an active incident; changing intended recipients requires ending and starting a new session. `sms,push` creates independent work for both providers, and push acceptance never suppresses SMS. Repeated or overlapping Cron invocations use `INSERT OR IGNORE`; atomic claims use a two-minute lease. Before provider work, the scheduler re-reads the session and cancels stale-cycle jobs. Provider acceptance is recorded only after the provider returns an accepted identifier.

Production sweeps evaluate deadlines and write their heartbeat using the Worker's actual execution time, not the Cron event's nominal scheduled time. That matters when Cloudflare delivers an invocation late. A scheduled-time override exists only for explicitly configured non-production browser automation and is rejected by the deployment guard.

Pre-reminders are created only before their deadline and can be skipped by a delayed Cron run. Due reminders remain eligible after the deadline, while database uniqueness still permits only one logical reminder for the cycle. Contact alerts (`missed`, `followup`, `sos`, optional `start_link`, and `resolution`) fan out to the selected channel and each snapshotted contact recipient. Once a session starts, ordinary contact-cookie expiry or the later ageing of its test confirmation does not remove that recipient: preflight required both to cover the sailing/alert window before committing the snapshot. Explicit device/subscription revocation, a provider or VAPID-key change, and a push-service 404/410 remain deliberate fail-closed conditions. A replacement subscription is not silently substituted into the active session. If no snapshotted push recipient remains eligible, the incident and follow-up remain visible as permanent-failure audit rows rather than silently producing no work.

Each follow-up is timed from that specific recipient delivery's provider-acceptance time, or from the time its first-alert attempt became terminal; a faster parallel channel cannot start another channel's follow-up clock. Transient errors receive bounded backoff; permanent errors stop. Ambiguous SMS and contact-push outcomes receive at most three total attempts with stable logical identities. Twilio callbacks may reconcile an SMS attempt; Web Push has no handset delivery callback. Expired 404/410 subscriptions are revoked.

Two heartbeat keys distinguish a scheduler that merely began from one that completed. Preflight gates on `scheduler_last_success_at` being less than three minutes old. This means a new local or remote database correctly reports not-ready until a scheduled sweep succeeds.

### Important residual scheduler behavior

Cron is minute-resolution, not real-time. Alerts can be delivered almost one minute after becoming eligible, in addition to Cloudflare or provider delay. Test mode's 20-second boundaries must be interpreted with that resolution.

A late check-in durably creates a resolution job, but the normal check-in route does not synchronously drain the outbox. Resolution is ordinarily attempted by the next Cron run. This delay must be tested and communicated before real use.

Database idempotency prevents duplicate logical deliveries from repeated Cron runs. It cannot provide exactly-once external SMS or Web Push across a crash or network failure around provider acceptance. Bounded retries prefer preserving the alert chain but can produce duplicate notifications; stable Web Push topics/tags reduce piles but are not an exactly-once guarantee. A terminally failed first-alert destination gets its own unique follow-up fallback after the normal delay measured from exhaustion. If the sailor becomes safe while an alert is accepted or ambiguous, exactly one resolution is created for each possibly reached channel/recipient; this can produce a standalone resolution when the original never arrived.

Provider acceptance and its session-state side effects are separate durable steps. If D1 records an accepted or possibly accepted emergency-contact delivery but cannot yet apply the corresponding missed/SOS/resolution state, `side_effects_applied_at` remains empty. Later scheduler sweeps reconcile that state before retention may remove the delivery row. This preserves enough evidence to create the correct follow-up or resolution after a partial failure.

## Authentication and public access

The owner bootstrap access code exists only as a Worker secret. A successful bootstrap creates a 32-byte random owner-device token; only its hash is persisted. Owner invitation creation instead returns a 32-byte one-time contact pairing token. D1 stores only its domain-separated HMAC; it expires after 15, 30, or 60 minutes and is single-use. The route returns `/contact-setup#pairingToken=...`; owner Settings validates the same-origin URL and copies the canonical `/contact-setup#pair=...` form. In either form the fragment is not sent in an HTTP referrer or initial request. The contact client scrubs it immediately and exchanges it through `POST /api/contact/enroll`; the resulting contact device/session and subscription are independently revocable.

Contact enrollment creates an independent row in `contact_device_sessions` and a separate `__Host-sailcheck_contact` cookie. Contact-role APIs can inspect their own session, register/verify/revoke their own push subscription, sign out, and explicitly confirm a targeted push test. They cannot call owner APIs or mutate sailing state. Owner and contact cookies are HttpOnly, Secure, SameSite=Strict in production and use separate CSRF derivations. All state-changing routes also require exact configured `Origin`, JSON content type, bounded bodies, and strict Zod validation.

The owner manages the contact role through `POST /api/contact/invitations`, `GET /api/contact/devices`, `DELETE /api/contact/devices/:id`, and `POST /api/contact/push/tests` with `{clientRequestId}`. The contact PWA uses `POST /api/contact/enroll`, `GET /api/contact/session`, `POST /api/contact/logout`, `GET /api/contact/push/public-key`, `POST /api/contact/push/subscriptions`, `POST /api/contact/push/subscriptions/verify`, optional `DELETE /api/contact/push/subscriptions/:id`, and `POST /api/contact/push/tests/:deliveryId/confirm` with an empty JSON object. Invitation creation returns `{pairingToken, setupUrl, expiresAt}` exactly once. Device listings return `{devices:[{id,label,createdAt,expiresAt,lastSeenAt,subscriptionCount,lastPushSuccessAt,lastConfirmedTestAt}]}`; contact-test creation separates `acceptedByPushService` from `confirmed` and lists delivery IDs/statuses; confirmation returns `{confirmed,confirmedAt}`. None of these responses expose cookies, token hashes, endpoints, or subscription keys.

The public responder link is a bearer capability. Its token combines a random 32-byte selector and HMAC. D1 stores the selector and a hash of the complete token, allowing the Worker to regenerate links for SMS without storing the raw bearer token. It is read-only and immediately rotatable while active. It remains usable for the whole active safety session, then expires 24 hours after the session ends by default; the owner can revoke it immediately after end.

Responder and API responses are `no-store`; responder routes add `noindex`, `nofollow`, `noarchive`, and `no-referrer`. The service worker explicitly excludes `/api/` and `/s/` from caching. The production build finalizer injects the actual content-hashed Vite JavaScript and CSS paths into the install-time app-shell cache. Its cache name hashes the contents and relative paths of the HTML shell, manifest, every icon, JavaScript/CSS assets, and normalized service-worker source, so a manifest-, icon-, shell-, or worker-only release also rotates the cache. No private response is added to that manifest.

## Messaging provider choices

`SmsProvider` separates the scheduling domain from delivery. The console provider is the safe default and logs only redacted metadata. SMS is optional when `EMERGENCY_CONTACT_CHANNELS=push`. When SMS is selected, the Twilio adapter uses a 10-second timeout, validates E.164 numbers, uses a test allowlist in Test Mode, and refuses Twilio work unless `ALERTS_LIVE` is exactly `true`. A real-session SMS additionally fails closed unless the runtime is production, is not test-only, and still selects live Twilio.

Test prefixing is enforced in the provider, not only in the message template. This reduces the chance that a newly added test message accidentally resembles a real emergency.

Twilio's Message-create response represents provider acceptance, not confirmed delivery. SailCheck supplies a per-delivery status-callback URL, validates callbacks with Twilio's HMAC-SHA1 signature and primary Auth Token, and records the later provider status. A callback can reconcile an initially ambiguous request when Twilio supplies the message SID. A callback that never arrives leaves the final state unknown; bounded retries and possible standalone resolutions are intentional safety tradeoffs, and no currently documented Twilio Message-create idempotency key is used.

Web Push subscription capture, server delivery, and service-worker display/click handling exist for two separate recipient stores: owner reminders in `push_subscriptions` and contact alerts in `contact_push_subscriptions`. `PUSH_PROVIDER=webpush` selects the VAPID sender implemented with the `web-push` library, `aes128gcm` content encoding, a ten-minute TTL, high urgency, and stable topics. Contact pushes additionally fail closed unless `CONTACT_PUSH_LIVE=true` for external delivery. Encrypted missed/follow-up/SOS/start notifications carry the private read-only responder URL and no coordinates; opening one uses the same revocable bearer page as SMS. A resolution contains no responder link or location and returns the contact to setup.

`contact_push_test_deliveries.status=accepted` means only that the push service accepted the request. The test notification navigates to `/contact-setup#test=<delivery-id>`; the contact app scrubs the fragment and requires an explicit `POST /api/contact/push/tests/:deliveryId/confirm`. Only a `confirmed_at` on an active subscription, recorded through real `webpush` with the currently configured VAPID public key, can satisfy real push preflight. Every active contact subscription must remain authenticated through the maximum eight-day sailing/alert window, and its confirmation must remain inside `CONTACT_PUSH_TEST_MAX_AGE_DAYS` through that same window. With the default 30-day policy, maximum-window preflight therefore requires a confirmation no more than 22 days old. Session creation repeats the calculation against its exact expected-return, grace, and follow-up horizon before atomically storing the recipient/provenance snapshot. Mock confirmations and confirmations made with an older VAPID key deliberately do not count. Confirmation never acknowledges, ends, or resolves a sailing alert.

The checked-in defaults remain `PUSH_PROVIDER=mock`, `CONTACT_PUSH_LIVE=false`, `ALERTS_LIVE=false`, and console SMS. Neither installed iPhone has received a live notification from this implementation pass. Focus, permission settings, connectivity, battery state, and the push service can delay or prevent display; even explicit test confirmation is evidence from one test, not a delivery guarantee.

## PWA and location tradeoffs

WebKit supports standards-based Web Push for iPhone/iPad Home Screen web apps, and permission must be requested in direct response to a user action. SailCheck feature-detects capabilities and provides an explicit enable button. A browser tab is not represented as notification-ready.

Foreground tracking uses `watchPosition`, throttled uploads, movement filtering, and IndexedDB only for unsent location points. The local queue drops invalid/future entries and anything at least 24 hours old; once the Worker identifies the current session, it also drops every point belonging to another or ended session. An offline check-in is never queued as a successful safety action. Screen Wake Lock is optional and reacquired after visibility changes where supported.

The location API accepts only `source: foreground_watch`, requires a UUID `clientPointId`, and writes only when the target session is still active and opted into foreground tracking. A retry with the same point ID succeeds idempotently only when capture time and every coordinate/accuracy/optional motion field exactly match the stored point; reusing the ID for different data returns a conflict. The client treats a point as stored only after the Worker explicitly returns `accepted: true`; a permanent rejection is discarded with a degraded warning rather than represented as uploaded. An end racing the upload cannot create a post-session point.

No web API makes continuous iPhone PWA background GPS dependable. Locking the phone or hiding the app may stop points. The server deadline and push path remain independent, and responder UI emphasizes location age. Location recency and track ordering use the older of client capture time and Worker receipt time, with receipt time as a tie-breaker; both exact timestamps remain visible. This prevents a fast or incorrect phone clock from making an older point displace a later server-observed point.

The responder uses Leaflet with OpenStreetMap tiles. The page's no-referrer policy prevents the private URL being sent as a referrer, but the tile service necessarily sees a map-area request and viewer IP. Self-hosted tiles or a no-third-party track view would reduce that privacy exposure. Validate CSP and actual iPhone rendering before relying on the map.

The deployed Content Security Policy permits scripts only from the application origin. `public/_headers` applies the same security baseline to app-shell files that Cloudflare Static Assets serves without invoking the Worker; Worker-generated API and responder responses receive headers from middleware. Local Worker development additionally permits inline scripts because Vite injects its React-refresh preamble, while the deployed static-assets rule remains strict.

Cloudflare's Vite plugin copies the selected local `.dev.vars` into Worker build output for `vite preview` and documents that the file is not deployed. SailCheck does not retain that preview convenience: both build scripts inspect root and environment-specific `.dev.vars*`/`.env*` inputs plus any copied binding file, scan the artifact for private identity, phone, authentication, Twilio, and VAPID values, and remove every copied binding file even when the scan fails. Public client source maps are deleted; the non-public Worker map is retained because the Vite integration marks it for Wrangler upload.

## Retention

The daily job:

- clears expired public token material;
- deletes ended-session locations older than 30 days;
- deletes settled alert rows and ended sessions older than 90 days;
- removes expired/revoked owner and contact devices and expired pairing tokens;
- prunes old revoked owner/contact subscriptions, old contact-push tests, and rate-limit buckets.

Active-session data remains until safely ended. An accepted or provider-identified ambiguous emergency-contact row is retained until its session side effects have been applied; pending, claimed, retrying, and unresolved ambiguous work also prevents automatic session deletion. A currently valid confirmed contact-push test is kept until its `confirmed_at` falls outside `CONTACT_PUSH_TEST_MAX_AGE_DAYS`, even if ordinary alert-audit retention is shorter, so cleanup cannot invalidate evidence that preflight still considers current. Revoked contact credentials referenced by an active session snapshot are likewise retained long enough to preserve the audit relationship, although revocation still prevents delivery.

Retention settings fail closed unless completed-location days are 1–365, alert-audit days are 1–3650 and at least as long as location retention, public-link hours are 1–720, and contact-push test age is 1–365 whole days. Public access can be rotated immediately through the owner UI/API while active and revoked after end. A guarded owner action can immediately delete an ended session only after its alert work has reached a settled state.

## Schema evolution

Schema version 8 is required. Migration 7 adds the private per-session SMS destination snapshot and deliberately refuses to run while a legacy SMS-selected session is active, emergency-contact SMS work is pending/claimed/retrying/ambiguous, or a provider-accepted incident lacks an accepted resolution for the same cycle and recipient. Migration 8 adds `sailing_session_contact_push_recipients` and deliberately applies the equivalent guard to legacy push-selected sessions/work before introducing recipient/provider/VAPID snapshots. A new empty database passes both guards normally. An existing database must end every affected session safely and let the old scheduler/provider state reconcile before upgrade; operators must never bypass the guards or fabricate a recipient snapshot that the old schema cannot prove. The exact first-install and upgrade procedures are in [deployment.md](deployment.md#6-create-or-upgrade-the-remote-d1-database).

## Deployment safety boundary

The deploy scripts run `scripts/validate-deploy.mjs` and refuse deployment unless `SAILCHECK_DEPLOY_APPROVED=yes` is supplied for that invocation, the selected environment uses production cookie mode, the origin is an exact non-placeholder HTTPS origin, the selected D1 placeholder ID is gone, emergency call numbers are dialable, scheduled-time overrides are disabled, the named test environment is server-locked to Test Mode, contact channels are valid, and enabled live switches match Twilio/Web Push selections. Only after that static check, `scripts/verify-remote-schema.mjs` performs a read-only query through the exact selected `DB` binding (`--env test` for the named target) and requires schema version 8. This deliberate-action guard cannot inspect secrets, pairing state, or real notification receipt; direct Wrangler commands, secret updates, and Dashboard changes still require the same review discipline.

## Future evolution

The shared JSON schemas, stable error codes, server-owned state, and provider-independent services allow a native client to coexist with the PWA. Authentication transport should be extended deliberately for native bearer credentials rather than weakening cookie/CSRF rules. See [future-native-client.md](future-native-client.md).
