# Future native iPhone client

SailCheck's server model is intentionally independent of React. A native Swift client can supplement or replace the PWA without changing the fundamental safety semantics: the Worker owns time, D1 owns session state, check-ins are idempotent, and external alerting runs without the phone.

Do not build the native app until the server contract and live alert path have passed controlled tests.

## API compatibility principles

- Keep request/response JSON schemas and stable error codes transport-neutral.
- Continue returning server time and full authoritative session snapshots after mutations.
- Preserve UUID client request IDs for check-in, SOS, and location idempotency.
- Never accept client deadlines, cycles, lifecycle state, or provider status.
- Keep public responder links client-independent.
- Version breaking API changes explicitly before shipping two client types.
- Add contract tests that run the same session scenarios against PWA and native clients.

The current owner authentication is deliberately browser-specific: HttpOnly cookie, exact Origin, and CSRF. A native app should receive a separate device credential through a dedicated enrollment/exchange endpoint and send it in an authorization header. Store it in iOS Keychain, hash it in D1, make it independently revocable, scope it to the owner API, and do not weaken browser CSRF/origin protections to accommodate native traffic.

## Reliable background Core Location

A native client can request appropriate Core Location background modes and upload significant movement or timed positions more reliably than a PWA. It still cannot promise uninterrupted tracking: the user can deny permission, force-quit, disable radios, exhaust the battery, or lose the phone.

Native points should use the existing location fields and sources, adding a versioned source such as `native_background`. Preserve:

- capture and server-receipt timestamps;
- horizontal accuracy;
- speed, heading, and altitude when available;
- client point ID for retry idempotency;
- explicit location age in owner/responder UI;
- server-side validation and retention.

Use adaptive sampling based on movement, accuracy, battery, and session state. Do not stream useless duplicate points. The current server accepts a retry of a point ID only when the complete client-supplied payload matches, rejects uploads unless the session is active and opted into foreground tracking, and rejects capture times more than 24 hours old. A native queue may improve transport, but it must preserve or strengthen those bounds rather than weaken them. Background location disclosure, iOS permission strings, and App Store privacy declarations require a separate review.

## Lock-screen and notification behavior

A native client could add richer notification categories, critical-state actions, Live Activities, and lock-screen presentation. An action labelled check-in must still perform a server request and display success only after acknowledgement. Notification delivery remains best-effort: provider acceptance is not human receipt, and the app must preserve the session's configured emergency-contact channel policy rather than silently substituting one channel for another.

Any use of Critical Alerts requires Apple's entitlement and policy approval; do not assume it is available. Standard APNs delivery should have its own provider abstraction, token cleanup, idempotent alert identity, and diagnostics alongside Web Push.

## Apple Watch check-ins

A Watch app could initiate a check-in through the paired phone or direct networking on capable models. It must:

- display pending until the Worker responds;
- reuse a durable request ID across ambiguous retries;
- show the authoritative new deadline;
- say clearly when the watch-to-phone/server path failed;
- never treat haptic feedback alone as confirmation.

Watch connectivity queues must not be described as timer-resetting until D1 acknowledges them.

## More robust offline behavior

Native background transfer and local persistence can improve retry of location points. Offline safety check-ins remain fundamentally different: a queued check-in cannot reset a server timer. The app may preserve a pending request ID and reconcile when connectivity returns, but must continue to show the last server-confirmed deadline and an offline warning.

Consider encrypted local storage, bounded queues, monotonic sequencing, and server receipts. Avoid exposing precise tracks in device logs, crash reports, notification payloads, or backups.

## Spouse/responder app

The PWA now has a separate, restricted emergency-contact role. The owner creates a short-lived, one-time pairing invitation; the contact installs SailCheck on their own iPhone, redeems the invitation, enables Web Push, and explicitly confirms a test notification. That contact session can manage only its own subscription/session and test confirmation. It cannot start, check in, end, SOS, acknowledge an actual alert, or mutate sailing state. Actual alert notifications open the same random, revocable, read-only responder link used by SMS. Session start snapshots the selected contact subscription IDs and provider/key provenance, so a future native responder must not silently join or replace recipients in an already-active incident.

A future native responder app should keep that separation. It should exchange a pairing invitation for a native contact credential stored in Keychain, not reuse an owner credential or broaden the browser cookie. Possible improvements include:

- native device attestation or stronger owner-approved pairing and revocation;
- a pinned, expiring session capability in Keychain;
- local notification when status changes;
- clear call-sailor and emergency-number actions;
- cached emergency instructions while marking all session/location data with last refresh time.

The responder link should remain a distinct, expiring capability even when a persistent contact device exists. Minimize retained relationship data and require an explicit threat-model update before adding broader contact-account powers.

## Suggested migration sequence

1. Freeze and document an API v1 contract with conformance tests.
2. Add separate native owner and contact device enrollment without weakening either browser role.
3. Implement foreground native check-in parity.
4. Add background Core Location behind explicit consent and diagnostics.
5. Add APNs, then Watch, each behind provider interfaces and test-mode safeguards.
6. Run dual-client sessions and failure drills before deprecating any PWA path.

The native client can improve continuity, but the same disclaimer remains: SailCheck is supplemental, does not guarantee rescue, and never automatically contacts emergency services.
