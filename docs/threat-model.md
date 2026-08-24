# Threat model

## Scope and safety objective

SailCheck handles precise location, private phone numbers, bearer status links, authentication tokens, and alert-provider credentials. Its security objective is not only confidentiality: it must also avoid missed alerts, false success, duplicate/cost-amplified messages, and misleading stale location.

This model covers the owner and emergency-contact PWA roles, Worker, D1, Cloudflare scheduler, Twilio adapter, Web Push subscription storage, responder page, and Leaflet/OpenStreetMap tile requests. It does not claim protection from a compromised iPhone OS, Cloudflare account, Twilio account, or malicious owner.

## Assets and trust boundaries

Sensitive assets:

- current and historical sailing locations;
- route note, boat, expected return, and session state;
- owner and emergency-contact phone numbers;
- owner bootstrap secret, owner device cookie, one-time contact-pairing token, and restricted contact device cookie;
- public responder bearer token;
- Twilio and VAPID private credentials;
- push endpoints and subscription keys;
- alert audit state and scheduler health.

Trust boundaries:

1. Owner or paired-contact browser/PWA to the same-origin Worker over HTTPS, with separate roles, cookies, and CSRF scopes.
2. Unauthenticated responder-token holder to public read-only API.
3. Worker to D1.
4. Worker to Twilio and Web Push services.
5. Responder browser to OpenStreetMap, Apple Maps, or Google Maps.
6. Developer/CI environment to Cloudflare and Twilio control planes.

## Threats, controls, and remaining risk

### Unauthorized precise-location access

Controls: owner APIs require a hashed, revocable device session; the public endpoint requires a high-entropy bearer token; private responses are `no-store`; the service worker never caches API/responder data; there is no analytics. D1 queries use prepared statements.

Remaining risk: anyone with the responder URL can read up to 200 recent points until revocation/expiry. The token may remain in SMS history, browser history, screenshots, Cloudflare request metadata, or backups. D1 administrators and a compromised Cloudflare account can access stored data. There is no application-level encryption for location rows.

### Leaked public status token

Controls: 32-byte random selector plus HMAC, hashed verification, constant-time comparison, read-only routes, `noindex`, `noarchive`, `no-referrer`, explicit revocation, ended-session expiry, and rate limiting.

Remaining risk: the token is in the URL path. Application logging avoids it, but browser/platform infrastructure may retain paths. Revocation invalidates access but cannot recall copied data. The checked-in Worker observability setting is disabled so automatic request-path retention is not silently enabled; any future logging export requires a privacy review.

### Bootstrap brute force

Controls: minimum secret length, constant-time comparison, generic failure, and D1 rate limiting keyed by a secret HMAC of source IP.

Remaining risk: source-IP limiting is not a substitute for Cloudflare WAF/rate limiting and can be distributed. Shared NAT addresses can suffer denial of service. The long bootstrap secret must live in a password manager, not notes or source control.

### Stolen owner cookie

Controls: only a token hash is stored in D1; production cookie is `__Host-`, HttpOnly, Secure, SameSite=Strict, path `/`, expires after 180 days, and is individually revocable. Device listings avoid exposing raw tokens.

Remaining risk: a stolen unlocked phone or browser profile can act as the owner until revocation. There is no second factor or device-bound cryptographic key. Last-seen updates provide limited investigation data, not proof of who acted.

### Contact pairing and stolen contact session

Controls: only an authenticated owner can create a pairing invitation; the high-entropy token is stored only as a hash, expires, and is single-use. The installed contact PWA redeems it into a distinct, restricted HttpOnly/Secure/SameSite cookie with its own CSRF token. Pairing and enrollment are rate-limited, and the URL fragment is scrubbed after the client reads it. The contact role can manage only its own push subscription, session, and test confirmation; it cannot start, check in, end, SOS, read owner diagnostics, or alter sailing state. The owner can list and revoke paired contact devices and their subscriptions.

Remaining risk: anyone who copies an unused invitation before expiry can redeem it first, and this revision has no owner API to revoke an unredeemed invitation early. Pair in person, use the 15-minute lifetime, and wait for expiry if an unused token leaks. A stolen unlocked contact phone can receive responder links and confirm tests until its contact device is revoked. Confirm the device label and revoke/re-pair after loss or an origin change.

### CSRF

Controls: SameSite=Strict cookie, exact `APP_ORIGIN` comparison, and an HMAC-derived CSRF token required in a custom header on mutations.

Remaining risk: XSS or a malicious same-origin deployment can read the CSRF value and perform owner actions. A wrong `APP_ORIGIN` can break legitimate actions; weakening the check is not an acceptable fix.

### XSS and content injection

Controls: React escaping, schema length limits, no raw HTML rendering, CSP, no analytics, `frame-ancestors 'none'`, and `base-uri 'none'`.

Remaining risk: dependency compromise or a future unsafe render can bypass these controls. CSP currently permits inline styles and external OpenStreetMap imagery. Treat route notes and all D1 text as untrusted forever.

### SQL injection and malformed input

Controls: prepared D1 statements, strict Zod schemas, exact JSON content type, byte limits, numeric bounds, and sanitized errors.

Remaining risk: operational D1 commands run by an administrator bypass application validation. Copy exact IDs and inspect targets before maintenance updates.

### Messaging abuse and cost amplification

Controls: server-only SMS destination, E.164 validation when SMS is selected, rate-limited test/SOS/pairing APIs, one-active-session constraint, unique per-channel logical alert identity, bounded scheduler batch and retries, both live switches off by default, and unmistakable test prefixes. Twilio tests are also restricted to the configured allowlist.

Remaining risk: a stolen owner session can trigger SOS/test actions or create a contact invitation. Cron/provider crash boundaries can produce ambiguous acceptance or duplicate external notifications. Unicode SMS content may span multiple billed segments. Account-level Twilio spend limits and alerts are still needed when SMS is enabled.

### Accidental real alerts during testing

Controls: console/mock providers, `ALERTS_LIVE=false`, and `CONTACT_PUSH_LIVE=false` by default; Test Mode stored on each session; provider-level `TEST ONLY — NO EMERGENCY` prefix; Twilio test destination allowlist; the named deployed test Worker is server-locked with `TEST_ONLY_ENVIRONMENT=true`; selected contact channels, SMS destination, contact-push subscription IDs, and push provider/VAPID provenance are snapshotted on the session; and real-session jobs fail closed after provider/runtime configuration drift.

Automated browser tests have an additional isolation boundary. `npm run test:e2e` uses a dedicated nested Wrangler config with synthetic credentials, console/mock providers, both live switches false, and `TEST_ONLY_ENVIRONMENT=true`; creates and later removes a unique local D1 directory; disables Cloudflare process-env and `.dev.vars`/`.env` loading; clears environment selection; and refuses to reuse any server on strict port 4173. The suite therefore cannot inherit ordinary local live-alert credentials. A manually launched normal development server is outside this guarantee and must not replace the checked-in E2E runner.

Remaining risk: a privileged configuration deployment can remove several safeguards at once, and an approved test SMS or contact push still reaches a real handset. Use the separate Worker/D1, inspect the exact target, keep the contact present, and disable both live switches immediately after the controlled test.

### Location leakage through logs, referrers, and maps

Controls: structured logs omit bodies, coordinates, complete phone numbers, and provider responses; responder policy is `no-referrer`; external map links use explicit user actions. IndexedDB holds only unsent foreground points, prunes invalid/future or 24-hour-old entries, and removes points outside the server-confirmed current session.

Remaining risk: a precise point can remain on the owner's device for up to 24 hours while offline, and JavaScript running under a compromised same-origin app could read it. Leaflet tile requests reveal the vicinity of the last location and viewer IP to OpenStreetMap. Cloudflare/browser URL logs may contain responder tokens. Do not enable request-path logging, replay/analytics SDKs, or error reporters without a privacy review.

### Replayed or concurrent check-ins

Controls: UUID client request IDs, durable check-in receipts, unique cycle constraints, conditional cycle update, and server-generated deadlines.

Remaining risk: two distinct IDs sent concurrently can create a conflict requiring refresh/retry. The UI must preserve an ambiguous request ID and must never infer acceptance from a tap or offline queue.

Foreground location uploads use a separate UUID point ID and accept only `source: foreground_watch` for an active session that opted into tracking. Server insertion and active-state checks share the same D1 batch, and a repeated ID is accepted only when its full capture/coordinate/accuracy/optional-motion payload exactly matches the stored point. A conflicting replay, forged source, disabled tracking, or post-end upload is rejected and cannot refresh the session's last-contact metadata.

### Duplicate or delayed Cron execution

Controls: unique alert identity, conditional atomic claim, claim lease, stale-cycle recheck, bounded retries, separate started/success heartbeat, and evaluation against actual Worker execution time when a Cron event is delayed.

Remaining risk: Cron and external providers are at-least-once. A crash after Twilio accepts but before D1 records the SID cannot be resolved automatically with the current Message-create API. Minute scheduling also introduces delay. Alerting remains supplemental.

Accepted and provider-identified ambiguous emergency-contact rows carry a separate `side_effects_applied_at` marker. Retention keeps those rows until a later scheduler sweep reconciles the missed/SOS/resolution state, and it keeps other unsettled work from allowing ended-session deletion. This prevents cleanup from erasing the only durable evidence needed to complete a safety transition.

### Stale or misleading client state

Controls: server time and deadline in every response, last confirmed server contact, explicit offline failure, location capture/receipt times, age/accuracy display, and no cached private APIs.

Remaining risk: an already-rendered screen can remain visible after connectivity loss. Browser `navigator.onLine` is only a hint. Responder polling is rate-limited and can fail. Users must read timestamp and age, not only color.

### Dependency or build compromise

Controls: committed lockfile, strict TypeScript, lint/type/test/build gates, minimal runtime dependencies, and intended CI dependency audit.

Remaining risk: npm, Vite plugins, browser libraries, and Cloudflare tooling are supply-chain dependencies. Review lockfile diffs, use protected CI, pin actions, and investigate audit findings rather than applying blind major upgrades.

### Push-subscription compromise

Controls: owner reminder subscriptions require owner authentication; contact subscriptions require the separate paired-contact session. Subscription secrets are never returned after storage and devices/subscriptions are revocable. A real session snapshots only subscriptions whose contact authentication and explicit current-key confirmation cover its sailing/alert horizon; the general preflight uses a conservative maximum eight-day window. Currently valid confirmed-test rows survive cleanup for `CONTACT_PUSH_TEST_MAX_AGE_DAYS` even when ordinary alert-audit retention is shorter. A public responder token is included only inside the encrypted contact-push payload, not in ordinary logs.

The VAPID sender uses standards-based `aes128gcm` encryption, bounded transient retries, and revokes subscriptions when a push service returns 404/410. Remaining risk: endpoint, `p256dh`, and auth values are stored directly in D1 rather than application-encrypted. Notification text can appear on a lock screen, and a delivered responder link remains sensitive until revoked or expired. The sender has not been exercised against a deployed Worker or installed iPhone, and push-service acceptance does not prove user-visible delivery. No live reliability claim should be made yet.

### False belief that contact push was received

Controls: provider acceptance and human confirmation are separate states. A contact test is not considered complete until the wife opens the test notification and explicitly confirms it through `POST /api/contact/push/tests/:deliveryId/confirm`; preflight requires a confirmation from real Web Push under the current VAPID public key that will remain fresh, plus contact authentication that will remain valid, through the maximum eight-day sailing/alert window. Mock and stale-key confirmations cannot pass the live gate. Session start atomically snapshots eligible subscription IDs and provider/VAPID provenance. Missed, follow-up, resolution, SOS, and start-link pushes remain audited per session, cycle, channel, and recipient.

Remaining risk: explicit confirmation proves only that one test reached and was understood by that device at that time. Ordinary test-age or contact-cookie expiry after start does not silently cancel a snapshotted recipient, but explicit revocation, a provider/VAPID change, or a push-service 404/410 does; a replacement pairing is not automatically added to the existing incident. Later notifications can still be delayed or suppressed by Focus, network loss, a dead battery, iOS policy, an expired subscription, or an unnoticed lock-screen notification. A successful push-service response is never proof that the contact saw the alert. Push-only operation therefore has no independent second delivery path.

### Unsafe legacy-schema upgrade

Controls: migration 7 aborts when an older SMS-selected session is active, emergency-contact SMS work is unsettled, or a provider-accepted incident lacks an accepted resolution; migration 8 applies the equivalent check for contact push before adding per-session recipient/provenance snapshots. Operators must verify zero guard counts and take a recovery bookmark before upgrading. No migration fabricates a destination that the legacy schema cannot prove.

Remaining risk: an operator with D1 access can bypass the guards, delete unsettled evidence, or deploy schema-8 code against a partial migration. Existing databases require the maintenance procedure in the deployment guide; rollback does not undo D1 migrations.

## Abuse and safety invariants

- Never use client-supplied status, cycle, deadline, or server timestamp.
- Never show check-in success before D1 acknowledgment.
- Never automatically place a telephone call or contact emergency services.
- Never turn a mock provider acceptance into a claim that the contact was reached.
- Never label contact push as received because a push service accepted it; only the dedicated test flow has an explicit human-confirmed state, and that confirmation is not a guarantee of future delivery.
- Never claim success for an ambiguous Twilio outcome. Wait for callback reconciliation first, retry only within the bounded policy, and surface the residual duplicate risk.
- Never allow the restricted contact session or test-confirmation endpoint to mutate or resolve sailing state.
- Never silently drop one selected contact channel because another channel was accepted.
- Never silently replace a snapshotted contact recipient during an active session or bypass a legacy-recipient migration guard.
- Never use public-page polling to update sailor-contact freshness.
- Never let an ordinary check-in silently clear SOS state.
- Never weaken scheduler preflight to make setup easier.

## Pre-production security work

Before real use, pair and revoke a real contact device on the final origin; verify confirmed contact test push plus missed/follow-up/resolution/SOS delivery on the wife's installed PWA; verify the owner reminder path; and, if SMS is selected, verify signed Twilio delivery callbacks and bounded ambiguity retries. Explicitly accept the duplicate-versus-loss policy and the lack of delivery proof for real contact pushes, configure Cloudflare account MFA/least-privilege tokens, set Twilio spend alerts when applicable, rehearse backup/restore, validate CSP/map behavior, run dependency-audit CI, and complete real-iPhone adversarial testing. A professional security and maritime-safety review remains appropriate.
