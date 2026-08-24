# Operating runbook

## First rule

SailCheck is currently local/test-mode only. If safety may be involved, communicate directly with the sailor and emergency contact. In a genuine emergency at sea in Finland, call Maritime Search and Rescue (`+358 294 1000`) or `112` as appropriate. SailCheck never makes that call.

Do not interpret provider acceptance as handset delivery, a recent page refresh as a recent sailor location, or a green browser network indicator as proof the alert chain is working.

## Routine checks before any controlled test

1. Confirm the contact name and the exact snapshotted channel policy (`sms`, `push`, or `sms,push`). Confirm the masked number only when SMS is selected.
2. Confirm `ALERTS_LIVE`, `CONTACT_PUSH_LIVE`, and both provider names in Diagnostics.
3. Confirm D1 reachable and active session count expected.
4. Confirm `scheduler_last_success_at` is under three minutes old.
5. Confirm the latest alert has no unexplained `ambiguous` or `permanent_failure` state.
6. Confirm the public responder link opens in a private browser and shows location timestamp, age, and accuracy.
7. Confirm phone battery, waterproof attachment, lifejacket, VHF/PLB/float plan, and direct human awareness.

## Twilio fails

This section applies only when the session selected SMS. A healthy push path does not erase a failed selected SMS delivery.

Symptoms: latest delivery is `retry`, `permanent_failure`, or `ambiguous`; no expected test SMS; Twilio incident; invalid sender/destination.

Actions:

1. Treat the selected SMS path as unavailable. Do not start another real session that selects SMS.
2. If a session is active, contact the emergency contact directly and use the established float plan. The sailor should return/end the session when safe.
3. Check Twilio Message Logs and the Twilio status page using the delivery creation time and sanitized provider code. Do not paste SMS bodies, responder tokens, or full numbers into tickets/logs.
4. For `TWILIO_AMBIGUOUS_NETWORK`, determine in Twilio whether a message SID was created. Do not resend manually: the scheduler waits two minutes, retries at most twice with a second five-minute window, and may send a distinct fallback follow-up. A delayed callback can stop a pending retry, but duplicate delivery remains possible.
5. For HTTP 429 or 5xx, allow bounded retries and monitor the next Cron. For invalid number/auth/sender errors, correct configuration rather than repeatedly retrying.
6. Disable live SMS while investigating. Preserve `alert_deliveries` audit rows.
7. Run the standalone test message and full test chain again only during a newly approved window.

An accepted Twilio SID is not proof of delivery. SailCheck records signed Twilio status callbacks when they arrive, but a missing callback remains unknown and must not be treated as delivery.

## Web Push fails

Symptoms: no owner reminder or contact notification, `PUSH_HTTP_404`/`410`, retry/permanent/ambiguous push delivery, stale `last_successful_owner_push_at`, or a contact test left `accepted` but unconfirmed.

1. Identify the recipient role. If owner push fails, treat owner reminders as unavailable. If a session selected contact push, treat emergency-contact alerting as unavailable and do not start another real push-selected session. A separately selected SMS path may still run, but does not make the failed push healthy.
2. Confirm `PUSH_PROVIDER=webpush`, all three VAPID values, and the correct role's non-revoked subscription. Before starting a new contact-push session, also confirm `CONTACT_PUSH_LIVE=true`, every active paired contact device has at least eight days remaining, and every explicitly confirmed real-Web-Push test under the current VAPID public key will remain within `CONTACT_PUSH_TEST_MAX_AGE_DAYS` for that whole window. With the default 30-day policy, a confirmation older than 22 days cannot pass the maximum-window gate.
3. A 404/410 response revokes the expired subscription. Reopen the correct installed Home Screen app and use its explicit notification action to create a new subscription. For the contact role, send and explicitly confirm a new test before real-session preflight can pass.
4. Allow bounded retry for 429/5xx. Investigate an ambiguous network result without claiming receipt.
5. Do not rotate VAPID keys as a quick repair; existing subscriptions are bound to the application-server key.
6. Reproduce with the mock provider, then run a newly approved real-iPhone push drill for the affected role. Provider acceptance is not handset display, and no live push was verified during implementation.

For an already-active session, the recipient subscription IDs and provider/VAPID provenance were fixed at start. Ordinary later contact-cookie expiry or test-age expiry does not silently remove or replace those recipients. Explicit device/subscription revocation, a 404/410 from the push service, or changing the configured provider/VAPID key still disables that snapshotted path and leaves an auditable failure. Re-pairing a replacement does not add it to the existing session; coordinate directly and return/end safely rather than treating re-pairing as an in-session repair.

## Scheduler heartbeat is stale

Symptoms: `/readyz` returns 503, Diagnostics reports an age of three minutes or more, and new session start is blocked.

Actions:

1. Do not bypass the start gate or edit the heartbeat manually.
2. If a session is active, assume reminders and every selected contact channel may not run. Establish direct contact and use the float plan.
3. Check Cloudflare Worker status, Cron Trigger configuration, deployment health, and Worker logs for sanitized error codes.
4. Confirm both configured triggers still exist: `* * * * *` and `15 2 * * *`.
5. Distinguish `scheduler_last_started_at` from `scheduler_last_success_at`; only success proves the sweep completed.
6. In local development only, use `npm run cron:local`. Do not expose a production debug scheduler endpoint.
7. After repair, wait for a new successful heartbeat and run an accelerated Test Mode chain before trusting the path.

## An alert is triggered accidentally

1. Call the emergency contact immediately. Say it is a false SailCheck alert and confirm there is no emergency.
2. If the session is genuinely safe, deliberately end it in the app and wait for server acknowledgement. A resolution job may not send until the next minute Cron.
3. If repeated sends are possible, set both `ALERTS_LIVE=false` and `CONTACT_PUSH_LIVE=false` on the exact affected target. Change `env.test.vars` and use `SAILCHECK_DEPLOY_APPROVED=yes npm run deploy:test` for `sailcheck-test`, or change the top-level vars and use `SAILCHECK_DEPLOY_APPROVED=yes npm run deploy` for the separately approved top-level Worker. Revoke the Twilio API key for an SMS incident and revoke the contact device/subscription for a contact-push incident.
4. Do not delete audit rows. Record session ID, cycle, alert type, timestamps, app version, and sanitized provider status.
5. Determine whether the cause was test/real mode selection, stale Cron, duplicate/ambiguous provider outcome, user action, clock display, or configuration.
6. Re-enable only after a mock reproduction and approved test-message run.

An accepted SMS or push cannot be recalled. SailCheck does not automatically contact emergency services, so explicitly ask the contact not to escalate if safe.

## Phone is lost, damaged, or in the water

During a session:

1. The server deadline continues. The last position will age; it is not current.
2. Use VHF/PLB/another phone and the existing float plan. Do not rely on recovering PWA access.
3. If able from another trusted device, bootstrap/sign in, review the active session, and end only if the sailor is actually safe.
4. Tell the emergency contact what happened and provide current information through another channel.

Afterward:

1. Bootstrap a new trusted device.
2. In Settings, verify the lost device label and last-seen time, then revoke it.
3. Revoke other unexplained sessions.
4. Rotate the bootstrap secret if it may have been visible or stored on the phone.
5. Review location/public-link exposure and perform a fresh onboarding test.

If the wife's emergency-contact phone is lost, use owner Settings to revoke its exact contact-device label immediately. This revokes its restricted session and associated push subscription but does not end an active sail. During a push-selected session, assume the emergency-contact path is unavailable, establish direct contact, and return/end safely when possible; pairing a replacement is not an in-session safety repair. Before a later session, pair the replacement PWA with a new one-time invitation and complete a new explicit test confirmation. If the responder link was visible on the lost device, rotate it separately.

## A contact pairing invitation leaks

1. Do not ask the wife to redeem the leaked code; another holder may win the one-time exchange.
2. This revision cannot revoke an unredeemed invitation through the owner API. Wait until its displayed expiry (use 15 minutes by default) before issuing a replacement.
3. Inspect the owner contact-device list during and after that window. Revoke any unexpected label immediately; revocation also disables its contact subscription.
4. Create a fresh invitation only after expiry, pair in person, and explicitly confirm a new test notification.
5. Review how the token left the direct pairing flow. Do not put future invitations in durable chat, email, screenshots, browser support exports, or logs.

## Public responder link leaks

1. Assume anyone with the URL can see session and recent track data.
2. On the active-sail page, use **Rotate private responder link**, confirm the action, and copy only the newly returned URL to the intended contact. The old URL becomes invalid immediately. If that UI is unavailable, the following same-origin snippet on an already authenticated desktop session obtains the active ID and current CSRF value without exposing the HttpOnly cookie:

   ```js
   const auth = await fetch("/api/auth/session").then((response) => response.json());
   const current = await fetch("/api/sessions/current").then((response) => response.json());
   const sessionId = current.data.session.id;
   const rotated = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/revoke-public-link`, {
     method: "POST",
     credentials: "same-origin",
     headers: {
       "content-type": "application/json",
       "x-csrf-token": auth.data.csrfToken,
     },
     body: "{}",
   }).then((response) => response.json());
   console.log(rotated.data.publicStatusUrl);
   ```

   Inspect the returned response and then confirm the old URL fails. Do not paste this into any site except the exact SailCheck origin.

3. If owner API access is unavailable, first list exact candidate IDs without locations:

   ```sh
   npx wrangler d1 execute sailcheck-test --remote --env test --command "SELECT id, status, started_at, public_token_expires_at FROM sailing_sessions ORDER BY started_at DESC LIMIT 5"
   ```

4. After confirming the exact ID, clear only that session's token material using Cloudflare D1 tooling. Replace `PASTE-EXACT-SESSION-ID` only after checking the preceding query:

   ```sh
   npx wrangler d1 execute sailcheck-test --remote --env test --command "UPDATE sailing_sessions SET public_token_hash = NULL, public_token_selector = NULL, public_token_expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = 'PASTE-EXACT-SESSION-ID'"
   ```

   These commands intentionally target the current `sailcheck-test` readiness stage. For a later approved top-level incident, use database `sailcheck` and omit `--env test`. Re-run the read-only query and confirm exactly the intended row changed. Never omit the `WHERE id = ...` predicate or use a broad/unresolved target.
5. Confirm the old URL returns not found. For an active session, the API rotates and returns a replacement URL; for an ended session, it clears access permanently. Share a replacement only with the intended contact.
6. Consider copied screenshots/data irrecoverable. Review how the URL leaked, including SMS forwarding, contact-push notification history, a lost contact phone, browser history, screenshots, and logs.

## Production deployment breaks

1. If the defect could send SMS, revoke the active Twilio API key first. Coordinate directly with the contact and use a guarded forward deployment to set both live flags false when possible; a rollback may restore the target version's variables and bindings, including `ALERTS_LIVE=true` or `CONTACT_PUSH_LIVE=true`.
2. Check `/healthz`, `/readyz`, Diagnostics, D1 schema version (required: `8`), and the latest deployment.
3. If the prior code is compatible with the current D1 schema, select the exact affected Worker. For `sailcheck-test`, run:

   ```sh
   npx wrangler rollback --env test
   ```

   For a later approved top-level Worker, use `npx wrangler rollback` with no environment. Confirm Wrangler's printed target before approving the rollback.

4. Immediately after rollback, inspect the effective variables and Diagnostics. Reapply `ALERTS_LIVE=false` and `CONTACT_PUSH_LIVE=false` with a guarded forward deployment if the rolled-back version did not retain them. Select providers deliberately; mock/console acceptance is not real delivery. Worker rollback does not roll back D1.
5. Verify the scheduler heartbeat, owner and contact authentication boundaries, current-session read, check-in idempotency, responder page, and per-channel mock alert chain.
6. Keep the Twilio key revoked when applicable and both real contact paths disabled until newly approved end-to-end tests pass.

## D1 recovery and Time Travel

Cloudflare D1 Time Travel is always enabled on production-storage databases and supports point-in-time recovery within the plan's retention window. Treat restore as a destructive incident action, never a routine migration step.

1. Disable both live alert flags and coordinate directly with any active sailor/contact before touching data.
2. Confirm the exact database name and storage version:

   ```sh
   npx wrangler d1 info sailcheck-test --env test
   npx wrangler d1 time-travel info sailcheck-test --env test
   ```

   These commands target the named test environment. For a later approved top-level recovery, use `sailcheck` and omit `--env test`. Record the current bookmark somewhere access-controlled; do not export private location data into a ticket.
3. Identify an RFC 3339 UTC timestamp immediately before the bad migration or mutation, then inspect its bookmark without restoring:

   ```sh
   npx wrangler d1 time-travel info sailcheck-test --env test --timestamp="2026-08-24T12:00:00Z"
   ```

4. Obtain explicit owner approval for the exact database/bookmark. Restore overwrites the database in place and cancels in-flight queries:

   ```sh
   npx wrangler d1 time-travel restore sailcheck-test --env test --bookmark=PASTE-REVIEWED-BOOKMARK
   ```

5. Preserve the `previous_bookmark` printed by Wrangler so the restore can be undone. Verify schema version, session state, alert audit rows, public-token state, and scheduler health before re-enabling anything.
6. Run a mock/test-mode rehearsal after recovery. Never restore production data into the test database or vice versa.

Reference: [Cloudflare D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/).

## A schema upgrade is refused

Migration 7 refuses legacy active/unsettled SMS work and accepted incidents without accepted resolution; migration 8 applies the same rule to emergency-contact push work. This is a safety stop, not a database nuisance.

1. Do not bypass the migration guard, drop its temporary guard table manually, delete delivery rows, or fabricate a recipient snapshot.
2. Keep the last Worker version that is compatible with the current schema. Do not deploy schema-8 code after a partial or refused migration.
3. Confirm directly that no sailor is at sea before ending any active session. Let the old minute scheduler send/reconcile expected resolution work, and investigate every `pending`, `claimed`, `retry`, or `ambiguous` emergency-contact delivery through its normal provider path.
4. Take a D1 Time Travel bookmark and run both read-only audit queries in [deployment.md](deployment.md#existing-sailcheck-database-upgrade). Apply migrations only when all six counts are zero.
5. After schema version 8 is confirmed, deploy the matching Worker, wait for a fresh successful heartbeat, and complete a mock Test Mode chain. A guard failure or partial upgrade is an incident worth preserving in sanitized notes.

## Delete completed-session data immediately

After a session has ended and all alert work is settled, use **Delete this completed session data** on the safe-return page and confirm the destructive action. The server refuses deletion for an active session or while alert delivery remains pending, claimed, retrying, or ambiguous. Deletion removes the session, its locations, responder token, receipts, and delivery audit rows through D1 cascades; it cannot revoke copied screenshots or SMS content. If the UI is unavailable, use the authenticated `DELETE /api/sessions/:id` endpoint with the normal Origin, CSRF, and JSON protections—never direct broad SQL.

## Disable the system quickly

For an immediate contact-alert stop:

1. Change both `ALERTS_LIVE` and `CONTACT_PUSH_LIVE` to `false` for the exact affected target. For `sailcheck-test`, change `env.test.vars` and use `SAILCHECK_DEPLOY_APPROVED=yes npm run deploy:test`; for a later approved top-level Worker, change the top-level vars and use `SAILCHECK_DEPLOY_APPROVED=yes npm run deploy`.
2. If SMS or the Worker/account may be compromised, revoke the Twilio API key in Twilio Console. Revoke affected paired-contact devices for a push incident. No kill switch can recall already accepted messages.
3. Tell the emergency contact the automated system is disabled.
4. Do not start new sessions. Safely end any active session after direct coordination.
5. Verify both live flags are disabled in Diagnostics and inspect in-flight/ambiguous deliveries. A provider-accepted message cannot be canceled.

To stop external owner pushes as well, set `PUSH_PROVIDER=mock` in the same guarded deployment and tell the owner that reminder delivery is disabled. The mock provider records acceptance without reaching a device, so Diagnostics and operating status—not an alert row alone—must make that degraded state clear.

For a total service stop, remove/disable the Cron triggers or Worker route only after direct coordination with any active sailor/contact. Disabling the Worker makes the public page and check-in API unavailable and is therefore more disruptive than disabling live contact channels.

## Recovery checklist

Before returning even to controlled test use:

- root cause documented;
- both live flags remain false;
- tests, typecheck, lint, and build pass;
- D1 schema/data inspected without exporting precise tracks;
- schema version 8 confirmed and any migration 7/8 guard audit preserved;
- no active unexpected session;
- successful scheduler heartbeat observed;
- test-mode missed/follow-up/resolution path completed independently for every selected channel;
- for contact push, every selected device and explicit test has enough remaining validity for the maximum eight-day preflight window; provider acceptance alone was not counted;
- contact confirms receipt and correct interpretation;
- public link revoked/expired as expected;
- rollback and kill switch still available.
