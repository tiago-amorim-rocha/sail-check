# Deployment and setup

> These are preparation instructions, not authorization to deploy, send SMS, or send Web Push. SailCheck is currently suitable only for local and controlled test-mode evaluation. Emergency-contact Web Push is implemented as a selectable alternative or companion to SMS, but neither channel has been verified end to end on a deployed Worker and real phones.

Commands below assume the repository root, Node.js 22.12+, npm, and a Cloudflare account. A Twilio account is needed only if `sms` is selected as an emergency-contact channel. The checked-in `wrangler.jsonc` is the configuration source of truth. Cloudflare documents that its Vite build copies `.dev.vars` only for local preview and does not deploy it; SailCheck's build scripts additionally inspect environment-specific binding inputs, scan the artifact for sensitive values, and delete every copied `.dev.vars*`/`.env*` file before any deploy step.

## 1. Install dependencies

Use the committed lockfile:

```sh
npm ci
```

For an initial local checkout where `node_modules` is absent, `npm install` is also supported, but review any lockfile change before committing it.

## 2. Configure safe local secrets

```sh
cp .dev.vars.example .dev.vars
```

Generate two different secrets without copying them into shell history:

```sh
openssl rand -base64 48
openssl rand -base64 48
```

Paste one into `OWNER_BOOTSTRAP_SECRET` and the other into `TOKEN_HASH_SECRET`. Set a non-real local contact placeholder. Never commit `.dev.vars`; Cloudflare also recommends `.dev.vars`/`.env` only for local secrets and Worker secrets for deployed values.

## 3. Initialize and migrate local D1

```sh
npm run db:migrate:local
```

Start the development Worker/PWA:

```sh
npm run dev
```

In a second terminal, run the minute scheduler once so its success heartbeat exists:

```sh
npm run cron:local
```

The underlying official local route is:

```sh
curl 'http://localhost:5173/cdn-cgi/handler/scheduled?cron=*+*+*+*+*&format=json'
```

To exercise retention locally without waiting for 02:15 UTC:

```sh
curl 'http://localhost:5173/cdn-cgi/handler/scheduled?cron=15+2+*+*+*&format=json'
```

Cloudflare documents the local scheduled-handler route and optional `cron`/`time` query parameters in [Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/).

## 4. Run all verification locally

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

`npm run test:e2e` is intentionally separate from both ordinary local development and the deployed `env.test` Worker. Playwright starts `scripts/start-e2e-server.mjs`, which selects `tests/e2e/wrangler.e2e.jsonc`, applies all migrations to a fresh temporary D1 persistence directory, and deletes that directory when the server exits. The nested config contains synthetic local-only identity values, console SMS, mock push, `ALERTS_LIVE=false`, `CONTACT_PUSH_LIVE=false`, and `TEST_ONLY_ENVIRONMENT=true`.

The launcher disables Cloudflare process-environment inclusion and `.dev.vars`/`.env` loading, removes any inherited `CLOUDFLARE_ENV` selection, and binds Vite to strict port 4173. Playwright has `reuseExistingServer=false`; if that port is occupied, the run fails rather than testing an existing process. Consequently `npm run test:e2e` never loads the normal local or live Twilio/VAPID/phone configuration and cannot send an external alert through its configured providers. Do not work around a port failure by changing Playwright to reuse a running `npm run dev` server.

Do not continue after a failure. `npm audit` should also be reviewed before any deployment:

```sh
npm audit
```

## 5. Authenticate Wrangler

Use the OS keychain-supported flow on a local workstation:

```sh
npx wrangler login --use-keyring
npx wrangler whoami
```

For a remote/headless shell, current Wrangler supports:

```sh
npx wrangler login --device --use-keyring
```

See [Wrangler login](https://developers.cloudflare.com/workers/wrangler/commands/general/).

## 6. Create or upgrade the remote D1 database

### First installation

For a brand-new deployment, create an empty dedicated database:

```sh
npx wrangler d1 create sailcheck --jurisdiction=eu
```

The explicit EU jurisdiction is a privacy/data-location choice for this Helsinki-focused personal application. It must be selected when creating this new database; do not silently reuse a non-EU database. Copy the returned database UUID into `d1_databases[0].database_id` in `wrangler.jsonc`, replacing `00000000-0000-0000-0000-000000000000`. Confirm the binding remains `DB`, the database name remains `sailcheck`, and migrations remain in `migrations`.

Do not reuse a database belonging to another project. See [D1 getting started](https://developers.cloudflare.com/d1/get-started/), [D1 data location](https://developers.cloudflare.com/d1/configuration/data-location/), and [D1 migrations](https://developers.cloudflare.com/d1/reference/migrations/).

Apply all reviewed migrations to the empty database:

```sh
npm run db:migrate:remote
```

Confirm schema version without exposing private rows:

```sh
npx wrangler d1 execute sailcheck --remote --command "SELECT key, value, updated_at FROM system_health WHERE key = 'schema_version'"
```

The required value for this revision is `8`. Migration 5 creates the contact identity/subscription tables; migration 6 adds immutable provider/VAPID provenance so an old mock or different-key test cannot satisfy live push preflight; migration 7 adds the private per-session SMS-recipient snapshot; and migration 8 adds the per-session contact-push subscription/provider/VAPID snapshots. A new empty database has no legacy work, so both safety guards pass. Stop if the value differs; do not deploy code against an unknown schema. The guarded deploy command repeats this check as a read-only query through the selected `DB` binding and refuses to deploy any other version.

### Existing SailCheck database upgrade

Do not treat an existing database like a first install. Migrations 7 and 8 intentionally cannot infer who should receive alerts for a session created under an older schema:

- migration 7 refuses to run while any legacy `sms`/`sms,push` session is active, any emergency-contact SMS delivery is `pending`, `claimed`, `retry`, or `ambiguous`, or any provider-accepted SMS incident still lacks an accepted resolution for the same cycle and recipient;
- migration 8 applies the same rule to legacy `push`/`sms,push` sessions and emergency-contact push deliveries.

For an existing schema 6 or 7 database, use this maintenance sequence:

1. Announce a maintenance window and stop using SailCheck for new sails. Do not end an active session merely to upgrade; first establish directly that the sailor is safe.
2. Keep the old compatible Worker and scheduler running until every affected session is safely ended and all expected resolution/provider work has settled. Investigate `ambiguous` work through the provider/callback path. Never delete a delivery, rewrite its status, or invent a recipient merely to pass a migration.
3. Record the current D1 Time Travel bookmark before applying anything:

   ```sh
   npx wrangler d1 time-travel info sailcheck
   ```

4. Run this read-only guard audit against the production database:

   ```sh
   npx wrangler d1 execute sailcheck --remote --command "SELECT (SELECT COUNT(*) FROM sailing_sessions WHERE status = 'active' AND contact_channels IN ('sms','sms,push')) AS active_sms_sessions, (SELECT COUNT(*) FROM alert_deliveries WHERE channel = 'sms' AND recipient_kind = 'emergency_contact' AND status IN ('pending','claimed','retry','ambiguous')) AS unsettled_sms_deliveries, (SELECT COUNT(*) FROM sailing_sessions WHERE status = 'active' AND contact_channels IN ('push','sms,push')) AS active_push_sessions, (SELECT COUNT(*) FROM alert_deliveries WHERE channel = 'push' AND recipient_kind = 'emergency_contact' AND status IN ('pending','claimed','retry','ambiguous')) AS unsettled_push_deliveries"
   npx wrangler d1 execute sailcheck --remote --command "SELECT COALESCE(SUM(CASE WHEN incident.channel = 'sms' THEN 1 ELSE 0 END),0) AS unresolved_accepted_sms_incidents, COALESCE(SUM(CASE WHEN incident.channel = 'push' THEN 1 ELSE 0 END),0) AS unresolved_accepted_push_incidents FROM alert_deliveries incident WHERE incident.recipient_kind = 'emergency_contact' AND incident.alert_type IN ('missed','followup','sos','start_link') AND incident.status = 'accepted' AND NOT EXISTS (SELECT 1 FROM alert_deliveries resolution WHERE resolution.sailing_session_id = incident.sailing_session_id AND resolution.checkin_cycle = incident.checkin_cycle AND resolution.alert_type = 'resolution' AND resolution.channel = incident.channel AND resolution.recipient_kind = incident.recipient_kind AND resolution.recipient_key = incident.recipient_key AND resolution.status = 'accepted')"
   ```

   All six values across the two results must be zero. For the named test database, run the same SQL with this exact target instead:

   ```sh
   npx wrangler d1 execute sailcheck-test --remote --env test --command "SELECT (SELECT COUNT(*) FROM sailing_sessions WHERE status = 'active' AND contact_channels IN ('sms','sms,push')) AS active_sms_sessions, (SELECT COUNT(*) FROM alert_deliveries WHERE channel = 'sms' AND recipient_kind = 'emergency_contact' AND status IN ('pending','claimed','retry','ambiguous')) AS unsettled_sms_deliveries, (SELECT COUNT(*) FROM sailing_sessions WHERE status = 'active' AND contact_channels IN ('push','sms,push')) AS active_push_sessions, (SELECT COUNT(*) FROM alert_deliveries WHERE channel = 'push' AND recipient_kind = 'emergency_contact' AND status IN ('pending','claimed','retry','ambiguous')) AS unsettled_push_deliveries"
   npx wrangler d1 execute sailcheck-test --remote --env test --command "SELECT COALESCE(SUM(CASE WHEN incident.channel = 'sms' THEN 1 ELSE 0 END),0) AS unresolved_accepted_sms_incidents, COALESCE(SUM(CASE WHEN incident.channel = 'push' THEN 1 ELSE 0 END),0) AS unresolved_accepted_push_incidents FROM alert_deliveries incident WHERE incident.recipient_kind = 'emergency_contact' AND incident.alert_type IN ('missed','followup','sos','start_link') AND incident.status = 'accepted' AND NOT EXISTS (SELECT 1 FROM alert_deliveries resolution WHERE resolution.sailing_session_id = incident.sailing_session_id AND resolution.checkin_cycle = incident.checkin_cycle AND resolution.alert_type = 'resolution' AND resolution.channel = incident.channel AND resolution.recipient_kind = incident.recipient_kind AND resolution.recipient_key = incident.recipient_key AND resolution.status = 'accepted')"
   ```

5. Only with all counts zero, run `npm run db:migrate:remote` for production or `npm run db:migrate:test:remote` for the named test database. If a guard refuses the migration, stop: keep the last schema-compatible Worker in place and reconcile the reported legacy work. Do not bypass the guard table or manually backfill an unknowable destination.
6. Verify `schema_version` is exactly `8` with the command above, then confirm the new snapshot table exists without reading private rows:

   ```sh
   npx wrangler d1 execute sailcheck --remote --command "SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'sailing_session_contact_push_recipients'"
   ```

   For the named test database, use `sailcheck-test --remote --env test` instead.
7. Deploy the matching schema-8 Worker only after migration succeeds. Wait for a fresh successful scheduler heartbeat, inspect Diagnostics, and complete a mock Test Mode chain before opening a later live-provider test window.

If the database predates schema 6 or its history is unclear, stop and rehearse the complete migration on a private restored copy first. Do not guess around a guard or deploy schema-8 code against a partially understood database.

### Dedicated deployed Test Mode environment

Provisioned on 2026-08-25 for controlled mock-only testing:

- Worker: `sailcheck-test`
- Origin: `https://sailcheck-test.tiagoamorimrocha.workers.dev`
- D1: separate EU `sailcheck-test` database, schema version 8
- Providers: console SMS and mock push
- Safety locks: `TEST_ONLY_ENVIRONMENT=true`, `ALERTS_LIVE=false`, and `CONTACT_PUSH_LIVE=false`

The production target remains unconfigured. The instructions below remain the recovery/re-provisioning procedure; never reuse the test D1 binding for production.

Do not rehearse against the future real-use database. The checked-in `env.test` configuration creates a distinct `sailcheck-test` Worker and requires its own D1 binding, origin, and secrets. Cloudflare `vars`, D1 bindings, and secrets are intentionally non-inheritable between environments.

Create its EU database:

```sh
npx wrangler d1 create sailcheck-test --jurisdiction=eu
```

Copy only that returned UUID into `env.test.d1_databases[0].database_id`. Replace `env.test.vars.APP_ORIGIN` with the exact test origin, for example `https://sailcheck-test.YOUR-WORKERS-DEV-SUBDOMAIN.workers.dev`, with no trailing slash. Then apply the test migrations:

```sh
npm run db:migrate:test:remote
npx wrangler d1 execute sailcheck-test --remote --env test --command "SELECT key, value, updated_at FROM system_health WHERE key = 'schema_version'"
```

The new test database must also report schema version `8` before deployment. Because it is a first install, applying all migrations to the empty database is expected to pass the migration 7 and 8 legacy-work guards. If this is instead an upgrade of an existing test database, use the maintenance audit above before `npm run db:migrate:test:remote`.

Do not set deployed secrets yet: `wrangler secret put` itself creates and deploys a Worker version. First create the empty, inaccessible mock-only Worker through the guarded deployment in section 12, and then add the environment-scoped secrets only with explicit approval for each external mutation.

Keep `env.test.vars.TEST_ONLY_ENVIRONMENT=true`, `EMERGENCY_CONTACT_CHANNELS=sms`, `ALERTS_LIVE=false`, `CONTACT_PUSH_LIVE=false`, `SMS_PROVIDER=console`, `PUSH_PROVIDER=mock`, `CONTACT_PUSH_TEST_MAX_AGE_DAYS=30`, and `ALLOW_SCHEDULED_TIME_OVERRIDE=false`. The server-enforced test-only flag prevents real-mode session start during later external-provider tests. Continue to the single first-deployment step in section 12; do not use `npm run deploy`, which targets the top-level Worker and production D1 binding.

Cloudflare environments are selected at Vite build time. The Vite plugin writes a flattened output configuration, which the subsequent plain `wrangler deploy` locates automatically. Do not add `--env test` to that deploy step; Cloudflare documents that `--env` is not applicable after a Vite-plugin build.

## 7. Set non-secret production configuration

The named test configuration above is the first deployment target. Before a later, separately approved top-level production deployment, update the top-level `wrangler.jsonc` values deliberately:

- keep `ALERTS_LIVE` as `false`;
- keep `CONTACT_PUSH_LIVE` as `false`;
- keep `SMS_PROVIDER` as `console`;
- keep `PUSH_PROVIDER` as `mock`;
- choose exactly `sms`, `push`, or `sms,push` for `EMERGENCY_CONTACT_CHANNELS`; retain checked-in `sms` until the contact-push setup and test drill is ready;
- retain `CONTACT_PUSH_TEST_MAX_AGE_DAYS=30` unless a shorter, deliberately reviewed test-validity window is desired; real preflight requires each confirmation to remain inside this age throughout the maximum eight-day sailing/alert window, not merely at the instant Start is pressed;
- use `APP_ENV: "production"` on every deployed HTTPS environment so secure cookies are enabled;
- set `APP_ORIGIN` to the exact final origin, without a trailing slash;
- retain a new, independent Worker name and D1 database;
- review the Finnish emergency numbers.

`APP_ORIGIN` is security-critical: it controls Origin validation plus responder/setup links embedded in external messages. A workers.dev preview and a future custom domain are different origins, so update and redeploy when switching.

## 8. Create Worker secrets

Cloudflare notes that `wrangler secret put` creates and deploys a new Worker version. This section is a reference for the future top-level Worker: do not run it until that Worker has first been created through a separately approved guarded mock-only deployment in section 12. Verify the exact Worker name and obtain approval for every secret mutation.

Minimum deployed secrets for every selected policy:

```sh
npx wrangler secret put OWNER_BOOTSTRAP_SECRET
npx wrangler secret put TOKEN_HASH_SECRET
npx wrangler secret put EMERGENCY_CONTACT_NAME
npx wrangler secret put OWNER_PHONE_E164
```

If `EMERGENCY_CONTACT_CHANNELS` contains `sms`, also set these secrets:

```sh
npx wrangler secret put EMERGENCY_CONTACT_PHONE_E164
npx wrangler secret put TEST_SMS_ALLOWLIST
```

Enter values interactively. Phone numbers must be E.164, for example `+358...`; do not put real numbers in source or command arguments. `TEST_SMS_ALLOWLIST` is needed only for controlled Twilio test traffic. `OWNER_BOOTSTRAP_SECRET` and `TOKEN_HASH_SECRET` must be independent and at least 32 random bytes. Back them up in a password manager.

See [Cloudflare Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/).

## 9. Generate VAPID keys

These are reference commands. `wrangler secret put` creates a new Worker version: for either target, first create the inaccessible mock-only Worker in section 12, confirm its exact name, and obtain explicit approval for each secret mutation.

Generate one VAPID pair once on a trusted workstation:

```sh
npx --yes web-push generate-vapid-keys --json
```

The command returns URL-safe Base64 `publicKey` and `privateKey` values. Store them in a password manager, then enter them interactively:

```sh
npx wrangler secret put VAPID_PUBLIC_KEY
npx wrangler secret put VAPID_PRIVATE_KEY
npx wrangler secret put VAPID_SUBJECT
```

For the separate test Worker, scope the same secrets to that environment instead:

```sh
npx wrangler secret put VAPID_PUBLIC_KEY --env test
npx wrangler secret put VAPID_PRIVATE_KEY --env test
npx wrangler secret put VAPID_SUBJECT --env test
```

Use a controlled `mailto:` URI for `VAPID_SUBJECT`. Never rotate keys casually: existing subscriptions are tied to the application-server key, schema 6 prevents confirmations recorded under an older public key from satisfying a new live preflight, and schema 8 deliberately refuses to reroute an active session to a new key. A provider or VAPID change during an active push-selected session makes its snapshotted path fail closed. Make changes only with no session active, then re-subscribe and explicitly confirm a new test.

`PUSH_PROVIDER=webpush` selects the implemented standards-based sender for owner reminders and emergency-contact pushes. It uses VAPID, `aes128gcm`, a ten-minute TTL, high urgency, stable topics, bounded retry for transient errors, and revokes subscriptions after 404/410 responses. Contact delivery additionally requires `push` in `EMERGENCY_CONTACT_CHANNELS` and `CONTACT_PUSH_LIVE=true`. Leave `PUSH_PROVIDER=mock` and `CONTACT_PUSH_LIVE=false` through the initial deployment; switch only during the controlled real-iPhone stages in [testing-real-alerts.md](testing-real-alerts.md).

Important: generating keys and obtaining a subscription do not prove reminders work. No live push was sent during this implementation pass, and push-service acceptance does not prove a user-visible iPhone notification. The generator is documented by [web-push](https://github.com/web-push-libs/web-push#command-line); iPhone behavior is documented by [WebKit](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/).

## 10. Optionally prepare Twilio without enabling it

Skip this section when the intended emergency-contact policy is push-only. Twilio credentials, sender, allowlist, and spend budget are required only when `EMERGENCY_CONTACT_CHANNELS` contains `sms`; omitting SMS leaves Web Push as the sole contact-alert path and therefore removes an independent delivery channel.

As with VAPID, the commands below create Worker versions. Do not run them before the correct mock-only target exists or outside an explicitly approved credential-configuration window.

Follow the [Twilio Messaging quickstart](https://www.twilio.com/docs/messaging/quickstart) and [Messaging API documentation](https://www.twilio.com/docs/messaging/api):

1. Create a dedicated Twilio project/subaccount where possible.
2. Enable MFA and create a restricted or standard API key suitable for message creation; production Twilio guidance prefers API keys over the Account Auth Token.
3. Obtain an SMS-capable sender able to send to Finland and verify current Finnish/EU sender, consent, and trial-account restrictions.
4. Configure Twilio usage/spend alerts and a conservative budget.
5. Put only the intended test recipient in `TEST_SMS_ALLOWLIST`.

Set credentials interactively:

```sh
npx wrangler secret put TWILIO_ACCOUNT_SID
npx wrangler secret put TWILIO_AUTH_TOKEN
npx wrangler secret put TWILIO_API_KEY_SID
npx wrangler secret put TWILIO_API_KEY_SECRET
npx wrangler secret put TWILIO_FROM_NUMBER
```

For the controlled test Worker, use the environment-scoped forms:

```sh
npx wrangler secret put TWILIO_ACCOUNT_SID --env test
npx wrangler secret put TWILIO_AUTH_TOKEN --env test
npx wrangler secret put TWILIO_API_KEY_SID --env test
npx wrangler secret put TWILIO_API_KEY_SECRET --env test
npx wrangler secret put TWILIO_FROM_NUMBER --env test
```

API-key credentials are preferred for sending. `TWILIO_AUTH_TOKEN` remains mandatory even with an API key because SailCheck uses the primary Auth Token to validate signed delivery-status callbacks, and production preflight fails closed without it. Leave `SMS_PROVIDER=console` and `ALERTS_LIVE=false`. Credential presence is not permission to send.

## 11. Verify Cron configuration

The checked-in configuration declares:

```json
"triggers": {
  "crons": ["* * * * *", "15 2 * * *"]
}
```

Wrangler manages configured triggers when deploying. Cron uses UTC. After a safe mock deployment, check Cloudflare Dashboard → Workers & Pages → SailCheck → Settings → Triggers and wait for the first successful minute sweep. `/readyz` should remain `503` until then and return `200` only when D1 and the scheduler heartbeat are healthy.

## 12. Build and deploy the mock-only test Worker

Reconfirm `ALERTS_LIVE=false`, `CONTACT_PUSH_LIVE=false`, `SMS_PROVIDER=console`, and `PUSH_PROVIDER=mock`. The project deploy script deliberately refuses to continue unless:

- `SAILCHECK_DEPLOY_APPROVED=yes` is present for that one invocation;
- `APP_ENV` is `production`;
- `APP_ORIGIN` is an exact, non-placeholder HTTPS origin with no path, query, fragment, credentials, or trailing slash;
- the placeholder D1 database ID has been replaced;
- `MARITIME_RESCUE_PHONE` is E.164 and `GENERAL_EMERGENCY_PHONE` is E.164 or a 3–6 digit short code;
- deployed environments disable the local-only scheduled-time override;
- the named test environment retains its server-enforced Test Mode lock;
- both live switches are exactly `true` or `false` rather than misspelled truthy-looking values;
- `EMERGENCY_CONTACT_CHANNELS` is exactly `sms`, `push`, or `sms,push`;
- provider names are exactly one of the implemented console/mock/Twilio or mock/Web Push choices;
- live SMS, if enabled later, selects `sms` and uses Twilio;
- live contact push, if enabled later, selects `push` and uses the Web Push provider;
- the contact-push test-validity setting is a whole number from 1 to 365 days;
- completed-location retention is 1–365 days, alert-audit retention is 1–3650 days and no shorter than location retention, and public-link retention is 1–720 hours.

The local configuration guard cannot inspect Worker-secret values, validate Twilio/VAPID accounts, or prevent direct Wrangler/Dashboard deployments. After it passes, the deploy script performs exactly one read-only `SELECT` through the selected remote D1 `DB` binding and requires schema version `8`; for `deploy:test` it also supplies `--env test`, so the production and test databases cannot be confused. An authentication, query, missing-row, duplicate-row, or version mismatch fails closed before `wrangler deploy`. Server preflight performs the runtime provider-configuration gate; the operating procedure supplies the remaining human approval.

Deploy the named test environment deliberately:

```sh
SAILCHECK_DEPLOY_APPROVED=yes npm run deploy:test
```

The environment value is intentionally not persistent. Never use direct `npx wrangler deploy` to bypass this project guard. This first deployment intentionally has no owner credentials and should remain unusable beyond health checks.

After that deployment, obtain explicit approval for the secret-version deployments, verify the target says `sailcheck-test`, and enter every value interactively:

```sh
npx wrangler secret put OWNER_BOOTSTRAP_SECRET --env test
npx wrangler secret put TOKEN_HASH_SECRET --env test
npx wrangler secret put EMERGENCY_CONTACT_NAME --env test
npx wrangler secret put OWNER_PHONE_E164 --env test
```

If the test policy contains SMS, also run the environment-scoped contact phone and allowlist commands from section 8 with `--env test`. Each command deploys a new version.

Each command deploys a new version and is not protected by the project guard. After all secrets are present, run the guarded test deployment again and verify `/readyz`, authentication, and Diagnostics. Dashboard changes have the same external-state implications.

Wrangler prints the workers.dev URL. The isolated mock-only test deployment was completed on 2026-08-25; `/healthz` and `/readyz` both returned `200`, with D1 ready and a fresh scheduler heartbeat. Bootstrap a test device and inspect Diagnostics before running any accelerated session. The UI must say live alerts are disabled/mock.

Only after the named test environment passes the production-readiness gates and the owner separately approves creating the real Worker, configure the top-level origin and distinct production D1 binding, apply its migrations, and create the first inaccessible mock-only Worker with:

```sh
SAILCHECK_DEPLOY_APPROVED=yes npm run deploy
```

That first version intentionally has no owner secrets and cannot bootstrap or start a session. After verifying the printed target is the new top-level `sailcheck` Worker, obtain explicit approval for each applicable unscoped `wrangler secret put` command in sections 8–10, enter the production secrets interactively, then run the same guarded deploy command again. Verify `/readyz`, schema version `8`, Diagnostics, and the mock/test path before considering any later provider change. This ordering avoids relying on `wrangler secret put` to create the Worker implicitly.

## 13. Add a new custom domain

Use a new hostname that is not the Raspberry Pi, Immich, tunnel, or any existing route. A Cloudflare Custom Domain makes the Worker the origin and lets Cloudflare create the DNS record and certificate.

Either use Dashboard → Workers & Pages → SailCheck → Settings → Domains & Routes → Add → Custom Domain, or add this to `wrangler.jsonc`:

```json
"routes": [
  {
    "pattern": "sailcheck.example.com",
    "custom_domain": true
  }
]
```

The hostname must not already have a conflicting CNAME. Replace the example hostname with the real dedicated hostname, update `APP_ORIGIN` to that exact origin, and deploy again with `SAILCHECK_DEPLOY_APPROVED=yes npm run deploy`. Never make an origin change during an active session: both role cookies, installed-PWA scope, and push subscriptions are origin-bound. On the new origin, reinstall/relaunch the owner's PWA, bootstrap again, and explicitly enable owner notifications. Create a new contact invitation, have the wife install/relaunch from the new origin, pair again, enable contact notifications, and complete a newly confirmed test push. Revoke the old owner and contact devices/subscriptions on the old origin before retiring it. Keep workers.dev available until the custom domain, secure cookies for both roles, responder link, contact-push confirmation, and Cron health are verified; then decide whether to set `workers_dev` false.

Do not place Cloudflare Access in front of the whole hostname without a tested bypass for `/s/*` and `/api/public/s/*`, because the emergency contact must be able to open the bearer link. See [Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/).

## 14. Install on iPhone

On a supported iPhone, using the exact deployed HTTPS origin currently under test:

1. Open the final HTTPS origin in Safari.
2. Tap Share.
3. Tap **Add to Home Screen**, confirm the name, and tap Add.
4. Launch SailCheck from the new Home Screen icon—not the browser tab.
5. Enter the bootstrap code and a recognizable device label.
6. Read and accept the disclaimer.
7. During the explicitly approved owner-push stage, after VAPID secrets exist and `PUSH_PROVIDER=webpush` is deployed, tap the visible **Enable notifications** button; do not trigger permission on page load. Under the initial `PUSH_PROVIDER=mock` deployment, the UI must report Web Push unavailable rather than pretend to subscribe.
8. Tap the visible location-permission action and choose an appropriate permission.
9. Optionally enable Keep screen awake for an active test.

WebKit requires an installed Home Screen web app for the intended iPhone Web Push experience and requires notification permission to follow a direct user interaction. The server sender exists, but subscription success or push-service acceptance is not end-to-end push success until a real installed iPhone visibly receives and opens the reminder.

## 15. Pair and prove the emergency-contact PWA

Complete this on the exact deployed HTTPS origin currently under test, with no sailing session active. Repeat pairing and confirmation on the eventual custom-domain/production origin because cookies and subscriptions do not transfer. The wife's contact role is separate from owner login and cannot control a sail.

1. On the owner's authenticated device, open Settings and press **Create one-time setup URL**. Copy the 15-minute emergency-contact invitation and share it directly with the wife. Do not paste the token into chat, email archives, logs, screenshots, or support tickets.
2. On the wife's iPhone, open that exact origin in Safari, use **Add to Home Screen**, and launch SailCheck from its icon.
3. Open the pairing link in the installed app, or open **Emergency-contact setup** and enter the one-time code. Enter a recognizable label such as “Wife iPhone” and tap **Pair emergency-contact device**. The client immediately removes pairing material from the address bar; the token expires and can be redeemed only once.
4. Configure VAPID, set `PUSH_PROVIDER=webpush` while retaining `CONTACT_PUSH_LIVE=false`, and deploy the exact target with its guarded command. This makes the public application-server key available but does not authorize contact notification sends. On the paired contact device, tap **Enable contact notifications**. iOS permission must be requested from this user gesture. Verify the page reports **Contact notifications verified** after the server stores and re-reads the subscription.
5. For push-only, set `EMERGENCY_CONTACT_CHANNELS=push`. During an explicitly approved contact-push test window, set `CONTACT_PUSH_LIVE=true`, deploy the exact target with its guarded command, and press **Send TEST push** in owner Settings once. The request is idempotent by its generated UUID.
6. Do not count the provider's `accepted` result as receipt. The wife must visibly receive and open the notification. It navigates to `/contact-setup#test=<delivery-id>`; the app scrubs the fragment and requires her to tap the explicit confirmation action. Preflight counts only a server-recorded `confirmed_at` from real Web Push under the current VAPID key on a currently active contact device/subscription.
7. Back on the owner device, refresh preflight/Diagnostics and verify that every active contact subscription remains authenticated for at least the maximum eight-day sailing/alert window and that every explicit confirmation remains within `CONTACT_PUSH_TEST_MAX_AGE_DAYS` through the end of that window. With the default 30 days, a confirmation older than 22 days fails the maximum-window preflight. Session start then snapshots those subscription IDs and their provider/VAPID provenance. A confirmation proves only this test, not future alert delivery.
8. Return `CONTACT_PUSH_LIVE=false` after the window and restore `PUSH_PROVIDER=mock` unless continued owner-push testing was separately approved. If the eventual policy is push-only, do not set `ALERTS_LIVE=true` or create Twilio credentials. If it is `sms,push`, prove each channel independently.

The relevant role-separated API routes are documented for client interoperability in [architecture.md](architecture.md#authentication-and-public-access). Pairing is never owner bootstrap: do not give the wife `OWNER_BOOTSTRAP_SECRET`.

## 16. Run the first controlled alert test

Do not start with a real-mode sail. Follow [testing-real-alerts.md](testing-real-alerts.md) with the emergency contact physically present, the checked-in named `test` environment and separate `sailcheck-test` database, and explicit approval for every external push/SMS window. Start with console/mock, verify owner Web Push, pair and confirm the wife's contact PWA, and then exercise the selected contact channel through the accelerated Test Mode chain. SMS tests and an allowlisted destination are conditional on selecting `sms`.

Immediately return both `ALERTS_LIVE` and `CONTACT_PUSH_LIVE` to `false` after the authorized window.

## 17. Roll back a broken deployment

If the broken code could send SMS, first revoke the active Twilio API key as its independent kill switch. Before any rollback, also coordinate directly with the wife and disable contact push through a guarded forward deployment when possible. A rollback can restore the selected version's variables and bindings, including `ALERTS_LIVE=true` or `CONTACT_PUSH_LIVE=true`; do not assume a disabled current setting survives it. Select the exact affected Worker. For the named test Worker use:

```sh
npx wrangler rollback --env test
```

For the separately approved top-level Worker use `npx wrangler rollback` with no environment. Confirm the target printed by Wrangler before accepting the interactive rollback.

Or select a known version under Dashboard → Worker → Deployments → ⋯ → Rollback. Immediately inspect the effective variables after rollback and, if necessary, make a guarded forward deployment restoring `ALERTS_LIVE=false`, `CONTACT_PUSH_LIVE=false`, and the deliberately chosen providers. Keep the Twilio key revoked when SMS is affected. Rollback changes the Worker version, not D1 data or migrations. Do not roll back from schema `8` to code that has not been explicitly verified against the recipient-snapshot schema and semantics; deploy a forward-compatible fix instead. See [Cloudflare rollbacks](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/).

## 18. Revoke a lost device

For a lost owner device, bootstrap another trusted device, open Settings, confirm the exact owner-device label and last-seen time, and select Revoke. Revoking the current device signs it out. If the bootstrap secret may also be exposed, rotate `OWNER_BOOTSTRAP_SECRET` after regaining access. Existing device tokens are independent, so revoke them explicitly.

For a lost emergency-contact phone, use the owner contact-device list to revoke the exact label. This invalidates its restricted contact session and associated subscription; it does not end an active sail. If a push-selected session is active, assume its contact path is unavailable, coordinate directly, and return/end safely rather than treating revocation as recovery. Create a new one-time invitation, re-pair the replacement installed PWA, enable notifications again, and complete a new confirmed contact-push test before push can pass a later real-session preflight.

## 19. Disable live alerts immediately

1. Change both `ALERTS_LIVE` and `CONTACT_PUSH_LIVE` to `false` in the affected configuration. For `sailcheck-test`, change `env.test.vars` and use `SAILCHECK_DEPLOY_APPROVED=yes npm run deploy:test`; for the top-level Worker, change the top-level vars and use `SAILCHECK_DEPLOY_APPROVED=yes npm run deploy`.
2. Verify Diagnostics reports both live contact paths disabled.
3. If SMS compromise or repeated sends are suspected, revoke the Twilio API key in Twilio Console as the independent SMS kill switch. For contact push, revoke the affected contact device/subscription; changing the live flag requires a Worker deployment and cannot recall a notification already accepted by the push service.
4. Contact the emergency contact directly and explain the system is disabled.
5. Inspect active sessions and ambiguous/claimed deliveries before re-enabling.

Do not switch an active production system to console/mock providers and assume it is healthy: they accept jobs without contacting anyone. Leaving the real providers selected but setting their respective live flags false makes attempted real-session contact work fail closed and visible. Neither an SMS accepted by Twilio nor a push accepted by a push service can be recalled.

## 20. Verify D1 recovery before real use

Review and rehearse the non-destructive bookmark lookup against `sailcheck-test`:

```sh
npx wrangler d1 info sailcheck-test --env test
npx wrangler d1 time-travel info sailcheck-test --env test
```

The destructive restore command, required approvals, validation, and undo bookmark are documented in [operating-runbook.md](operating-runbook.md#d1-recovery-and-time-travel). Do not perform a production restore merely as a test.

## Production-readiness gate

Do not classify SailCheck as ready for real sailing until all of the following are true:

- owner Web Push delivery, 404/410 cleanup, and real iPhone receipt/open behavior are verified;
- if contact push is selected, pairing, revocation, a coverage-valid explicitly confirmed test, and missed/follow-up/resolution/SOS receipt/open behavior are verified on the wife's installed PWA;
- if SMS is selected, Twilio test receipt and missed/follow-up/resolution/SOS chain are verified with the contact;
- if SMS is selected, signed Twilio delivery-status callbacks are observed in D1 and tested against the exact production callback origin;
- each channel in `sms,push` is proven independently; one channel's acceptance never substitutes for the other;
- ambiguous-provider reconciliation and delivery-status semantics are accepted;
- Cron delay and resolution delay are measured;
- public-link revoke UI and responder map/CSP behavior are tested;
- incident, rollback, D1 backup/restore, lost-phone, and kill-switch drills are completed;
- a real session is run alongside—not instead of—an established float plan and maritime safety equipment.
