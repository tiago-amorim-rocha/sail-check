# Controlled full-chain alert testing

## Status and authorization

No real SMS or Web Push was sent during implementation. These procedures describe a future, explicitly approved test window. They are not permission to deploy, select the live push provider, enable `ALERTS_LIVE` or `CONTACT_PUSH_LIVE`, or incur Twilio charges.

Use two people: the owner and emergency contact. Keep both phones together for the first tests. Use the checked-in named `test` environment, which deploys a separate `sailcheck-test` Worker and requires its own EU-jurisdiction D1 database. Every external SMS in this procedure must start `TEST ONLY — NO EMERGENCY`.

A standards-based VAPID Web Push sender using `web-push` and `aes128gcm` is implemented for owner reminders and paired-contact alerts. It handles bounded transient retry and 404/410 subscription revocation, but it has not been exercised from Cloudflare to an installed iPhone. Record either push role as **not passed** until the intended device visibly receives and opens the notification. A contact test additionally requires the wife to press the in-app confirmation after opening it; push-service acceptance alone is insufficient. Test-mode titles and bodies begin with `TEST ONLY — NO EMERGENCY`.

Automated Playwright coverage is not an external-alert stage. `npm run test:e2e` uses its own nested Wrangler config, disposable local D1, console/mock providers, live switches off, and a server-enforced Test Mode lock. It disables local `.dev.vars`/`.env` and process-environment bindings and refuses to reuse an existing process on strict port 4173, so it never uses local live credentials. Passing it does not prove deployed Cron, Twilio, Web Push, or iPhone behavior.

## Entry gate

Do not start until all are true:

- both participants understand no emergency exists and know the exact test window;
- a real lifejacket/VHF/PLB/float-plan discussion has occurred so the tool is not mistaken for a replacement;
- `env.test` has its own `sailcheck-test` D1 UUID, exact `APP_ORIGIN`, and environment-scoped secrets as documented in [deployment.md](deployment.md#dedicated-deployed-test-mode-environment);
- automated tests, typecheck, lint, and build pass;
- scheduler heartbeat is fresh;
- the selected contact policy is written down as exactly `push`, `sms`, or `sms,push` and matches `env.test.vars.EMERGENCY_CONTACT_CHANNELS`;
- if SMS is selected, Twilio destination is the contact's exact E.164 number and is the only `TEST_SMS_ALLOWLIST` entry;
- if SMS is selected, Twilio spend alerts/budget are set;
- if push is selected, the wife has installed the test origin as a Home Screen PWA and is ready to pair in person;
- contact confirms that `TEST ONLY — NO EMERGENCY` means never call rescue services;
- a rollback and `ALERTS_LIVE=false`, `CONTACT_PUSH_LIVE=false`, `PUSH_PROVIDER=mock` deployment are ready;
- every test-environment deployment command will use the deliberate `SAILCHECK_DEPLOY_APPROVED=yes npm run deploy:test` guard;
- there is no real sailing session active.

## Stage 1: local console vertical slice

Keep `SMS_PROVIDER=console`, `ALERTS_LIVE=false`, `PUSH_PROVIDER=mock`, and `CONTACT_PUSH_LIVE=false`.

1. Apply local migrations and start development:

   ```sh
   npm run db:migrate:local
   npm run dev
   ```

2. In another terminal, run:

   ```sh
   npm run cron:local
   ```

3. Bootstrap, confirm the disclaimer/contact mask, and open Diagnostics.
4. Start **Test Mode** only with an initial location.
5. Confirm the UI shows a server-created deadline and TEST MODE banner.
6. Press **I'M OK**; confirm the UI remains pending through GPS/network work and changes to success only after the API reply.
7. Turn off network, press **I'M OK**, and confirm the old deadline remains with a red “timer not reset” warning.
8. Restore network and retry with the same request. Confirm one cycle advancement.
9. With foreground tracking enabled, queue a point while offline and reconnect. Confirm the Worker returns `accepted: true` before the client removes it. Verify replaying its UUID with the same payload is idempotent, while a changed payload, a disabled foreground option, or an ended session is rejected and does not refresh last contact. Verify local points at least 24 hours old or belonging to a non-current session are pruned.
10. Let the test deadline plus grace pass, invoking the local scheduler around boundaries. Confirm one missed alert row and one redacted console acceptance.
11. Open the responder link. Confirm read-only state, last-position capture time and age, separate server-received time, accuracy, and map warning.
12. Check in late, invoke Cron again, and confirm one resolution row.
13. End deliberately and confirm the server acknowledges it.

Minute Cron cannot honor 20-second boundaries exactly. An eligible action can wait until the next sweep; pre-reminders can be skipped if no sweep occurs within their short window.

## Stage 2: deployed mock chain

Deploy only the named `test` environment with `ALERTS_LIVE=false`, `CONTACT_PUSH_LIVE=false`, `SMS_PROVIDER=console`, and `PUSH_PROVIDER=mock`.

Use the guarded command:

```sh
SAILCHECK_DEPLOY_APPROVED=yes npm run deploy:test
```

1. Wait for `/readyz` to return 200 naturally; do not forge the heartbeat.
2. Repeat Stage 1 on the final HTTPS origin.
3. Close the PWA after starting Test Mode. Confirm D1/Cron still creates the missed alert without the browser open.
4. Confirm no phone receives SMS and Diagnostics says mock/console.
5. Confirm responder data is `no-store` and the old URL fails after explicit revocation.

This stage proves Worker, Cron, D1, public page, and provider abstraction—not real delivery.

## Stage 3: controlled real-iPhone Web Push

This stage sends external push traffic and requires explicit approval immediately beforehand. It does not enable live SMS.

1. Use the installed Home Screen PWA on the owner's iPhone, not a Safari tab.
2. Confirm VAPID public/private keys and subject are configured, then set `PUSH_PROVIDER=webpush` while retaining `CONTACT_PUSH_LIVE=false`, `SMS_PROVIDER=console`, and `ALERTS_LIVE=false`.
3. Deploy with:

   ```sh
   SAILCHECK_DEPLOY_APPROVED=yes npm run deploy:test
   ```

4. In the Home Screen app, tap **Enable notifications** directly and confirm the server reports one active push subscription and configured Web Push.
5. Start Test Mode immediately after observing a fresh minute heartbeat, leave the PWA closed, and wait through the pre-reminder/due windows. Because Cron is minute-granularity and Test Mode windows are short, a pre-reminder may be skipped; repeat with a new acknowledged cycle rather than changing D1 timestamps.
6. Confirm the iPhone visibly receives the reminder. Tap it and verify it opens/focuses the active session.
7. Confirm Diagnostics records `last_successful_owner_push_at` and an accepted push delivery, while remembering these server values alone would not prove display.
8. Inspect only sanitized error codes if it fails. A 404/410 should revoke the dead subscription; 429/5xx should retry boundedly; an ambiguous network outcome must not be claimed as delivered.
9. Set `env.test.vars.PUSH_PROVIDER=mock` and deploy with the guarded test command after the approved window unless continued push testing was explicitly approved.

Do not mark this stage passed based solely on notification permission, subscription creation, or provider acceptance. Verify that test-mode notifications visibly retain the `TEST ONLY — NO EMERGENCY` prefix on the lock screen and in Notification Center.

## Stage 4: pair and explicitly confirm the wife's contact push

This stage prepares the contact subscription first and sends external push traffic only after explicit approval immediately beforehand. It does not enable SMS.

1. With no session active, set `env.test.vars.EMERGENCY_CONTACT_CHANNELS=push`, `PUSH_PROVIDER=webpush`, `CONTACT_PUSH_LIVE=false`, `SMS_PROVIDER=console`, and `ALERTS_LIVE=false`; then run `SAILCHECK_DEPLOY_APPROVED=yes npm run deploy:test`. This exposes the VAPID public key for subscription but does not authorize a contact push.
2. On the wife's iPhone, open the exact test origin in Safari, add it to the Home Screen, and launch the installed PWA. Web Push is not represented as available in a normal Safari tab.
3. On the owner's Settings page, create a 15-minute pairing invitation and share the validated URL directly while both people are present. Settings copies the canonical `#pair` form. Open it in the installed contact PWA, label the device, and pair it once. Confirm the address bar no longer contains the fragment.
4. On the contact page, tap the visible notification action and grant permission. Verify both the browser subscription and server verification succeed. Do not give the contact the owner bootstrap code.
5. Obtain explicit approval for this external notification, set `env.test.vars.CONTACT_PUSH_LIVE=true`, and run the guarded test deployment. From owner Settings, send one contact push test. Record its delivery ID and server state without copying endpoints or keys. An `accepted` state proves only push-service acceptance.
6. The wife must visibly receive and open the notification. It opens `/contact-setup#test=<delivery-id>`; confirm the fragment is scrubbed, read the `TEST ONLY — NO EMERGENCY` explanation, and tap the explicit confirmation action.
7. Refresh owner Settings/preflight. Pass this stage only when D1 reports the same test delivery `confirmed`, its recorded provider is real Web Push under the current VAPID public key, every active contact device has at least eight days before expiry, and every confirmation remains inside `CONTACT_PUSH_TEST_MAX_AGE_DAYS` through that full window. With the default 30-day age, a confirmation older than 22 days must fail the maximum-window gate. Confirm the label is correct.
8. Revoke the contact device and verify preflight fails, then create a fresh invitation, re-pair, re-subscribe, and explicitly confirm a new test. This proves the lost-device/revocation path before trust.
9. Return `CONTACT_PUSH_LIVE=false` and `PUSH_PROVIDER=mock` with a guarded test deployment unless continuing directly into an approved contact-push chain.

Confirmation proves only this one test reached and was understood. Focus mode, power loss, connectivity, iOS, or the push service can still suppress a later alert; push-only has no independent second channel.

## Stage 5: optional unmistakable Twilio test message

Skip this stage for a push-only policy. It sends a chargeable SMS and requires explicit approval immediately beforehand.

1. Reconfirm the emergency contact is physically present and the allowlist contains only their number.
2. Configure Twilio credentials as `--env test` Worker secrets, including the primary Auth Token required to validate delivery callbacks.
3. Set `env.test.vars.EMERGENCY_CONTACT_CHANNELS=sms` (or `sms,push` when both are deliberately being tested), `SMS_PROVIDER=twilio`, and `ALERTS_LIVE=true` for the approved test Worker only; deploy with `SAILCHECK_DEPLOY_APPROVED=yes npm run deploy:test`.
4. Do not start a session. Use the app's **Send test alert** action once.
5. On the recipient phone, verify:
   - the first line is exactly `TEST ONLY — NO EMERGENCY`;
   - sender/number is expected;
   - no language resembles an unlabelled real emergency;
   - receipt time is recorded manually.
6. Compare app Diagnostics with Twilio Message Logs. The app's initial acceptance time is not proof of handset delivery.
7. Set `env.test.vars.ALERTS_LIVE=false` and deploy immediately with `SAILCHECK_DEPLOY_APPROVED=yes npm run deploy:test` if anything is unexpected.

Rate limiting permits only a small number of test requests. Do not manually retry after a timeout: inspect Twilio first because the result may be ambiguous, and remember that the scheduler itself waits for callback reconciliation before its bounded retries.

## Stage 6: accelerated selected-channel missed-check-in chain

This stage sends external alerts and requires explicit approval. Keep the contact present and do not go sailing. Configure exactly one of these policies in `env.test.vars` and use the guarded test deployment:

- push-only: `EMERGENCY_CONTACT_CHANNELS=push`, `PUSH_PROVIDER=webpush`, `CONTACT_PUSH_LIVE=true`, `SMS_PROVIDER=console`, `ALERTS_LIVE=false`;
- SMS-only: `EMERGENCY_CONTACT_CHANNELS=sms`, `PUSH_PROVIDER=mock`, `CONTACT_PUSH_LIVE=false`, `SMS_PROVIDER=twilio`, `ALERTS_LIVE=true`;
- both: `EMERGENCY_CONTACT_CHANNELS=sms,push`, `PUSH_PROVIDER=webpush`, `CONTACT_PUSH_LIVE=true`, `SMS_PROVIDER=twilio`, `ALERTS_LIVE=true`.

For push or both, Stage 4 must already show a recent explicit confirmation. For SMS or both, Stage 5 must have passed and the allowlist must contain only the contact.

1. Reconfirm Test Mode, test Worker/database, TEST banner, and—when SMS is selected—the one-number allowlist.
2. Start a Test Mode session with a harmless test location and route note stating it is a drill.
3. Record the session's snapshotted contact subscription IDs and provider/VAPID provenance without copying endpoints or keys. Confirm a new pairing after start is not silently added to this session.
4. Share the responder link directly with the contact.
5. Leave the PWA closed and wait through interval plus grace. Cloudflare's minute Cron may add nearly a minute.
6. Contact verifies exactly one prefixed missed-check-in notification per selected channel and opens its private responder link. For push, record visible receipt/open—not only provider acceptance. For SMS, confirm Diagnostics records the signed Twilio delivery-status callback as well as initial acceptance.
7. Together verify boat, test label, last location time/age/accuracy, and read-only behavior. Do not interpret the map as live.
8. Wait for the follow-up relative to the earliest accepted first-contact delivery. Verify one prefixed follow-up on every selected channel. One channel's acceptance must not suppress the other.
9. Reopen the PWA and check in. Confirm server acceptance and a new deadline.
10. Wait through the next Cron. Verify exactly one prefixed resolution notification per selected channel. Record the check-in-to-resolution delay; it is currently Cron-bound.
11. End that session safely and verify no later missed/follow-up notification appears. Revoke its public link and verify it fails.
12. Start a fresh Test Mode session, confirm SOS, and verify one immediate prefixed SOS notification per selected channel plus the read-only status link. Never place an automatic emergency-services call.
13. End the SOS session safely, wait for any selected resolution delivery, then revoke its public link.
14. Set `env.test.vars.ALERTS_LIVE=false`, `CONTACT_PUSH_LIVE=false`, and `PUSH_PROVIDER=mock`, then deploy with `SAILCHECK_DEPLOY_APPROVED=yes npm run deploy:test` before leaving the test window.

## Stage 7: failure drills

Repeat in test mode, one condition at a time:

- Deny GPS: timestamp check-in succeeds, prior location remains, UI states position not updated.
- Disable network: tap produces no success, prior server deadline remains.
- Duplicate request: one cycle and one receipt only.
- Repeated Cron: one logical missed/follow-up/resolution delivery per cycle.
- Stale scheduler: new start is rejected after heartbeat age reaches three minutes.
- Revoke link: old responder URL fails without affecting the active timer.
- Lost device: bootstrap a second device and revoke the first.
- Ambiguous Twilio response: use controlled mock/fault injection, not a real network interruption; confirm no retry before two minutes, at most two delayed retries, callback reconciliation, one fallback follow-up after exhaustion, and one resolution if the sailor becomes safe while delivery is still ambiguous.
- Owner push denied: owner-reminder warning appears while a separately healthy selected contact path remains testable.
- Contact push missing, revoked, or without a coverage-valid confirmed test: a real-session start selecting push is blocked; there is no owner override.
- Push service accepts but the wife's phone never displays the test: status remains accepted/unconfirmed and push preflight does not pass.
- Contact confirmation/device validity covers today but not the full eight-day maximum window: real preflight remains blocked.
- Contact device revoked after a push-selected session starts: no newly paired device is substituted into the session, and the next applicable push creates an auditable unavailable/permanent-failure result. Do this only in a coordinated Test Mode drill because it deliberately breaks the selected path.
- Provider or VAPID key changed after start: the snapshotted push path fails closed rather than sending through new provenance. Do not induce this during a live sailing session.
- Accepted/possibly accepted contact delivery with deferred session side effects: a later scheduler sweep applies the side effects before retention can delete the audit row or ended session.

## Evidence sheet

Record without copying precise coordinates, full numbers, tokens, or message bodies:

- date/time and app version;
- Worker deployment version;
- schema version 8;
- participants;
- test session ID and cycle numbers;
- scheduler started/success timestamps and observed delays;
- alert types, D1 statuses, sanitized provider IDs/error codes;
- recipient-confirmed receipt times;
- check-in response and idempotent replay result;
- public link expiry/revocation result;
- failures and corrective actions.

## Exit gate

End the test and leave the system disabled if any item fails. Even a fully passing drill does not make the current build ready for real sailing while repeated owner/contact Web Push field testing, any selected Twilio delivery-status handling, broader iPhone field testing, incident drills, and residual-risk acceptance remain incomplete.

For a normal, controlled exit from a passing test window:

1. End every active test session and wait for the server acknowledgement.
2. If the contact received a start, missed, or SOS message, invoke/wait for Cron and confirm one prefixed resolution per selected channel is accepted and visibly received.
3. Revoke public links.
4. Set `env.test.vars.ALERTS_LIVE=false`, `CONTACT_PUSH_LIVE=false`, and `PUSH_PROVIDER=mock`, then deploy with `SAILCHECK_DEPLOY_APPROVED=yes npm run deploy:test`.
5. Confirm Diagnostics shows live SMS and live contact push disabled.
6. Confirm the contact knows the drill is over, then preserve sanitized audit evidence and file defects.

For an emergency stop or broken delivery path, disable external messaging immediately before cleanup. Contact the recipient directly and state that no automated resolution is guaranteed. End/revoke the session only when safe, inspect unsettled delivery rows, and do not re-enable merely to flush old work.
