# Verification and maintenance

## Scope

Baseline: Fleet `fleet-v5.0.1`, commit
`defd63780853faebf39369e2238bdc41e62a0641`. This is an opt-in local
research entitlement, selective product-analytics removal, and independently
configurable platform integration patch. It is not a signed Fleet subscription
or a replacement for Apple/Google approval and credentials.

The central backend entitlement and frontend helper include research. Ordinary
signed-license loading remains unchanged when research is off. Invalid research
booleans and simultaneous configured keys fail rather than silently selecting a
tier. Research has no subscription expiry and no licensed-host quota. Security,
roles, enrollment trust, validation, destructive-action safeguards, and integration
prerequisites are not disabled.

## Reproduce

Use Go and Node versions from `go.mod` and `package.json`, Yarn from
`packageManager`, Docker Compose, and Python 3. Install dependencies with
`go mod download` and `yarn install --frozen-lockfile --non-interactive`.

Start the upstream disposable database and a standalone Redis. Ports default to
3307 and 6379; `FLEET_MYSQL_TEST_PORT` can select another MySQL test port. Use a
separate Compose project if these names/ports belong to another workload.

```bash
# Keep COMPOSE_PROJECT_NAME exported for every test command: the MySQL test helpers
# call docker compose themselves and otherwise report "mysql_test is not running".
export COMPOSE_PROJECT_NAME=fleet-mod-ci
export REDIS_TEST_SKIP_CLUSTER=1   # cluster tests need upstream's six-node Redis setup
export TMPDIR="${TMPDIR:-$PWD/build}"
mkdir -p "$TMPDIR"
docker compose up -d mysql_test redis
# Wait for mysqladmin -uroot -ptoor ping inside mysql_test before tests.

MYSQL_TEST=1 REDIS_TEST=1 go test ./ee/server/licensing ./server/contexts/license ./server/fleet \
  ./server/config ./server/mdm/apple/... ./server/mdm/android/service/... \
  ./server/platform/endpointer ./server/authz ./server/service/middleware/auth ./pkg/spec \
  ./pkg/fleetdbase
go test ./ee/server/service -run 'TestPSSO|TestGetHostRecoveryLockPassword' -count=1
# SCEP issues and renews every Mac's MDM identity; 5.0.1 rewrote its envelope decryption.
go test ./server/mdm/scep/... -count=1
for suite in 'TestIntegrationsMDM$/TestAppleMDMDeviceEnrollment$' 'TestIntegrationsMDM$/TestEnrollOrbitAfterDEPSync$' \
  'TestIntegrationsMDM$/TestAppleEnrollmentProfilesCarryBoundSCEPChallenges$'; do
  MYSQL_TEST=1 REDIS_TEST=1 go test ./server/service -count=1 -run "$suite"
done
# Everything in server/service except the long TestIntegrations* suites (CI's "service" bundle).
MYSQL_TEST=1 REDIS_TEST=1 go test ./server/service -count=1 -skip '^TestIntegrations'
go test ./server/service -count=1 \
  -run 'Test(SelfHostedAIGenerator|AutofillModels|AIRequestsNeverGoToFleetDM|AIGeneratorDoesNotFollowRedirects|ResearchNeverSendsCSRToFleetDM|AutofillConfigProfile|AutofillLimit)'
# One suite per run: go test splits -run on "/", so an alternation across suites matches none.
for suite in 'TestIntegrations$/TestAutofillPolicies$' 'TestIntegrationsEnterprise$/TestAutofillPoliciesAuthTeamUser$' \
  'TestIntegrationsMDM$/TestAutofillConfigProfiles$'; do
  MYSQL_TEST=1 REDIS_TEST=1 go test ./server/service -count=1 -run "$suite"
done
(cd tools/mod-project/ai-generator && npm ci && node --test)
go test ./cmd/fleet -run 'TestAndroid(CronsUseConfiguredProvider|ProviderSwitchPreservesEnterprise)' -count=1

go test -race ./ee/server/licensing ./server/contexts/license ./server/fleet \
  ./server/platform/endpointer ./server/authz ./server/service/middleware/auth

MYSQL_TEST=1 REDIS_TEST=1 go test ./cmd/fleet ./server/service ./server/datastore/mysql \
  -run 'Test.*(Analytics|Statistics|LocalVendorSigning|ModifyAppConfig|MDMAppleAuthorization|GetMDMApple|Features|HistoricalData|PSSO)' \
  -count=1 -v

yarn test --runInBand --watch=false \
  --testPathPattern='Statistics|permissions|utilities/license|MainContent|DeviceUserPage|AccountSidePanel|context/app|AuthenticatedRoutes|LoginPage|Avatar|utilities/helpers|components/App|ProfileFormPage|PolicyForm'
yarn tsc --noEmit
bash tools/mod-project/build.sh
python3 tools/mod-project/test_smoke_env.py -v
yarn playwright install chromium
FLEET_MOD_BROWSER_SMOKE=1 bash tools/mod-project/run-smoke.sh research
bash tools/mod-project/run-smoke.sh free
go test -tags full ./server/mail -count=1
go test ./server/service -run 'Test.*(Email|Asset|Subpath|WriteBrowserSecurityHeaders|LocalVendorSigning)' -count=1
go test -race ./orbit/pkg/dialogassets ./orbit/pkg/setup_experience ./orbit/pkg/useraction ./orbit/pkg/swiftdialog -count=1
python3 tools/mod-project/test_build_release.py -v
git diff --check
```

`run-smoke.sh` drops/recreates ONLY `fleet_mod_smoke_research` or
`fleet_mod_smoke_free` in the selected Compose test MySQL service. Never point it
at production. It runs the built server on loopback, generates disposable local
users, removes the temporary secret config and browser credentials, terminates
the server on exit, and prints the retained diagnostic log directory. It refuses
an occupied HTTP port. `FLEET_MOD_SMOKE_PORT` overrides the loopback HTTP port.
Both migration and server subprocesses discard inherited `FLEET_*` configuration
and explicitly set only the selected tier and an empty signed-license key. They
also replace stdin with `/dev/null`: Fleet otherwise interprets piped input as
additional CLI flags, which outrank YAML and can retarget database migrations. The
wrapper retains the parent shell's smoke/Compose settings for orchestration;
they cannot override Fleet's generated database, Redis, or listener settings.
External server HTTP fetches are refused during this credential-free test; this
is not an integration test of those services. Browser smoke records and rejects
all attempted external HTTP requests on the exercised default app routes.

The broad Apple unit command deliberately does not enable Redis integration
tests: some upstream tests require a six-node cluster. Run those separately with
the upstream `docker-compose-redis-cluster.yml` environment. Do not equate a
skipped integration test with a pass. On macOS, upstream supports
`REDIS_TEST_SKIP_CLUSTER=1` for suites that intentionally omit cluster tests.

## Recorded evidence: fleet-v5.0.1 replay (2026-12-20)

Branch `v5.0.1` = `fleet-v5.0.1` (`defd637808`) plus the 27 fork commits of
`fleet-v5.0.0..refs/heads/v5.0.0`, replayed in order without a conflict
(`git range-diff` shows all 27 patches identical), then three fork changes and this
docs commit. `cherry` still pointed at the 4.96.0 branch, so the replay took the
deployed `v5.0.0` branch instead; the replay instructions now name it.

- Upstream: 10 commits, no migrations, no changes under `frontend/`, `orbit/`,
  `package.json`, `go.mod` or the Docker files. Most of the diff is Google conditional
  access's new connect flow, SCEP envelope decryption, Recovery Lock and ACME.
- Gates: reading a host's Recovery Lock password moved to the EE service (core answers
  402). Research gets the EE service, so it passes; Free keeps upstream's answer. No
  other tier, expiry, quota or license-key code changed. Smoke tests cover the gate in
  both tiers.
- SCEP: 5.0.1 replaces `DecryptPKIEnvelope` with `server/mdm/scep/envelope` in all
  four SCEP services, including the Apple MDM enrollment SCEP that issues and renews
  every Mac's MDM identity. `go test ./server/mdm/scep/...` and the three Apple
  enrollment integration suites, whose test client does a real SCEP exchange, pass.
  After a deploy, `docker logs fleet-app` must show no `decrypt PKI envelope` errors.
- Google conditional access: connecting now hands fleetdm.com a short-lived signed
  token request (README). Still unconnected here.
- Recovery Lock: in research the EE read returns the last stored password even while
  a new one is pending after re-enrollment, logs `read_host_recovery_lock_password`
  each time, and 5.0.1 logs `set_host_recovery_lock_password` when it sets one.
- AI (change 7): no new AI call in 5.0.1. Fixed: `ai.generator_url` on fleetdm.com now
  counts as unset, the generator client doesn't follow redirects, and
  `GET autofill/models` honours `ai_features_disabled`. `fleet-ai` is based on Node
  22.24.0 (security release of 2026-12-07); its build context is otherwise unchanged.
- Tests: the whole Reproduce block passes, including 20 unit packages, the
  `server/service` bundle, 15 AI unit tests, the three AI integration suites (38
  subtests), 18 Android routing subtests, 359 MySQL intent subtests, 508 frontend
  tests, `tsc`, `build.sh`, 28 research and 15 free smoke checks, mail, presentation,
  orbit race and release-tooling tests. `TestGetAssetMetadata` (live gdmf.apple.com)
  timed out once on the build Mac and passed on rerun.
- Orbit: 5.0.1's `orbit/` tree is unchanged from 5.0.0. Upstream released Orbit
  1.65.0 separately (`orbit-v1.65.0`, on Fleet's stable channel). Agents are built from
  `agents-v1.65.0`: that tag, the fork's orbit presentation commit, and a test fix for
  the deprecated logo fields 1.65.0 removed. 1.65.0 renames fleetd's `sshd_config`
  table to `fleetd_sshd_config`.
- Follow-ups found and left open: an own Android proxy (`mdm.android_proxy_url`) on a
  private network meets 5.0's private-network blocking like `fleet-ai` did; the PSSO
  registration check still trusts any `com.fleetdm*` extension when
  `apple_psso_app_ids` is set; the fork's CI runs fewer checks than this block (AI
  routing, the CSR refusal, the generator's node tests).

## Recorded evidence: fleet-v5.0.0 replay (2026-12-09)

Branch `v5.0.0` = `fleet-v5.0.0` plus the thirteen fork commits from `cherry`
(`fleet-v4.96.0..refs/heads/v4.96.0`), replayed in order, then four adaptation
commits, five fork changes for Fleet 5 and two docs commits (the `v5.0.0-mod` tag
stops at the first). Two fixes after the tag give the AI generator its own HTTP client
and drop a redundant app config copy; build and deploy from the branch tip.

- Replay: only the research/routing commit conflicted, in 13 files. Kept both sides
  in `cmd/fleet/cron.go`, `server/config/config.go` and the Android
  `ReconcileProfiles` signature (upstream's reconcile options plus our MDM config).
  Took upstream's deletions in `server/service/mdm.go` (the email CSR flow is gone)
  and `appconfig.go` (legacy logo normalization) and kept our analytics override.
  `statistics.go` stays stubbed, `amountLabelsDB` goes with it, and upstream's new
  statistics tests stay deleted as before. In the six frontend files, upstream's
  rewrites stay and the fork's changes are reapplied: no gravatar requests
  (`getAvatarUrl`), the analytics-off config mock and statistics page, and the
  research tier on the device user page. The other twelve commits applied cleanly.
- Adaptations: tests for 5.0.0's removed logo fields, email CSR helper and
  `LoadConfig` error, the new Android one-time secret flag, the frontend renames,
  the reports API in the smoke report setup, and a research role test that uses
  `observer_plus` now that Free may assign the API-only GitOps role.
- AI: 5.0.0 makes the AI profile builder the default Add-profile view, and its first
  use registers the server with fleetdm.com. The fork's build-time hide stopped
  working, so it is removed. The server now sends AI requests only to
  `ai.generator_url` and refuses them (400) when that is unset. The README's
  "Self-hosted AI generator" section has the design. AI agent session collection
  (`host_ai_sessions`, Orbit 1.64.0) passes the Premium gate in research and is on
  by default (`server_settings.ai_sessions_disabled`).
- AI network (fixed after the tag): 5.0.0's `fleethttp` refuses private and loopback
  destinations in production and its default client stops after 60 seconds, so Fleet
  could not reach a generator on a container network and would have cut off
  generations that `generator_timeout` allows. `aiGeneratorClient` keeps fleethttp's
  transport with an unfiltered dialer and no client timeout, for the generator only.
  `TestSelfHostedAIGeneratorBypassesNetworkBlocking` runs with blocking on and fails
  without the fix.
- App config (fixed after the tag): `TestMDMConfig` had failed on every fork version
  since 4.94.1-mod, outside the selected tests this block used to run. The research
  commit copied the app config before forcing analytics off, and `AppConfig.Copy`
  turns empty optjson lists from null into `[]`. The cached datastore already returns
  copies, which upstream's own in-place changes rely on, so the extra copies went.
  Production was unaffected: its reads already came through that cache. The block
  above now runs the whole `server/service` package.
- Apple: research mode signed APNs CSRs locally only when the vendor settings were
  set and otherwise still used fleetdm.com. It now refuses instead. The image picks up
  upstream's zlib fix made after the release cut.
- New 5.0.0 gates reviewed: the unified policies endpoint, policy automations, host
  AI sessions, host name templates and MCP all use `IsPremium`, so research passes
  and Free keeps upstream's answer. Smoke tests cover policies and AI sessions in
  both tiers and the AI refusal in both.
- Storage: `server/datastore/s3` only reports misconfiguration errors (credentials,
  bucket, endpoint) more clearly in 5.0.0. The `s3.*` settings and the store choice
  in `serve.go` are unchanged, so S3 installer, icon, org logo and bootstrap package
  stores behave as in 4.96.0.
- Migrations: forward-only, as before. A rehearsal on a copy of a 4.96.0 production
  database (3 hosts, 42 policies) applied all of them with `fleet prepare db` (last
  `20261119181608`). `KeepOnePolicyAutomation` turned off the failing-policy webhook
  on the three script-backed policies that had both and kept it on the other 36. The
  Unassigned webhook kept its destination, `macos_settings` became `apple_settings`
  with disk encryption and key escrow intact, and escrowed keys and scripts were
  unchanged. Roll back with the pre-upgrade dump and the old image together.
- Results: Go unit, Apple, Android, license, AI generator routing and CSR tests,
  `-race` licensing and authz suites, MySQL regressions (359 subtests, 0 skipped),
  the core, enterprise and MDM autofill integration suites, Platform SSO,
  fleetd-base, mail and agent presentation tests all pass. Frontend: 32 suites, 508
  tests; `tsc` clean. AI generator service: 7 node tests. Research HTTP + browser
  smoke (26 checks, seven routes, no external browser requests) and free smoke (15
  checks) pass. `test_smoke_env.py` 5/5 and `test_build_release.py` 9/9 pass.
  `TestGetAssetMetadata` (`server/mdm/apple/gdmf/integrationtest`) timed out because
  the test machine's outbound firewall blocked the new test binary; it reaches
  Apple's public gdmf endpoint only and has no fork code. Redis cluster tests were
  skipped as documented.

Known follow-ups, recorded rather than changed:

- Apple: the Platform SSO registration-token check from 4.96.0 is unchanged.
- Android (the deployment is Mac-only): `send_android_fleet_agent_config`, new in
  5.0.0, uses the routed client without re-verifying the enterprise and mints a
  one-time secret on each retry. The Pub/Sub checks read a `devices.get` 404 as the
  device being gone; the README's proxy contract covers this.
- `tools/hangar` (developer tool, not shipped) compares `tier == "premium"` and
  treats research as Free. Stock 5.0.0 `fleetctl` adds client-side Premium checks;
  use the fork's build.
- Orbit: `orbit/CHANGELOG.md` on this branch tops at 1.64.0, but its `orbit/` tree
  has unreleased changes beyond upstream's `orbit-v1.64.0` tag (82 files). Agents are
  built from `agents-v1.64.0` (that tag plus the fork's orbit presentation changes),
  not from this branch.

## Recorded evidence: fleet-v4.96.0 replay (2026-11-24)

Branch `v4.96.0` = `fleet-v4.96.0` plus the ten fork commits from `cherry`
(`fleet-v4.95.0..refs/heads/v4.95.0`), replayed in order, then one test adaptation
commit, one smoke-test commit and this docs commit.

- Replay: only the research/routing commit conflicted, in three files. Upstream added
  stats-only helpers and a Google conditional access statistics field to
  `server/datastore/mysql/statistics.go`; the fork's stub stays and those helpers are
  dropped with it. Upstream's new statistics tests in `statistics_test.go` and
  `serve_test.go` stay deleted, as in 4.95.0. The other nine commits applied cleanly.
- Adaptation: the Android provider-routing test stubs three datastore reads of
  4.96.0's fleet default policy reconciler, which otherwise hit nil mock functions.
- New 4.96.0 gates reviewed: Google conditional access connect, update, get and
  delete, `integrations.google_conditional_access` in `PATCH /config` and GitOps, the
  device sign-in and fleetdm.com register routes, `PUT /hosts/:id/google_device_id`
  (now needs an active integration) and the two new Google conditional access crons
  all go through `IsPremium`, so research passes and free keeps upstream's answer.
  The new statistics gate is gone with the stubbed `statistics.go`. No new expiry,
  quota or license-key consumers; frontend license helpers, banners and routing are
  unchanged upstream. Smoke tests now cover the Google conditional access gate in
  both tiers and its settings page in the research browser run.
- Outbound calls added upstream: the fleetdm.com Google conditional access relay,
  Google OAuth and Cloud Identity, and Microsoft's Entra endpoints. All are idle until
  their integration is configured (see the README's hosted-service limits). Mail
  templates and agent dialog assets are unchanged upstream.
- Storage: `server/datastore/s3` is unchanged; the only `server/config` changes are
  two optional conditional access keys, so S3 installer, icon, org logo and bootstrap
  package stores behave as in 4.95.0.
- Migrations: four, all forward-only. `20261110121303` copies
  `host_google_device_ids` into the new Google conditional access table and drops it.
  The 4.95.0 code still deletes from that table when a host is deleted, so rolling
  back to a 4.95.0 image without restoring the pre-upgrade database breaks host
  deletion. Restore the database together with the image.
- Results: Go unit, Apple, Android and license packages, `-race` licensing and authz
  suites, MySQL regressions (344 subtests, 0 skipped), Android routing, Platform SSO
  and fleetd-base tests, mail and agent presentation tests all pass. Frontend: 23
  suites, 305 tests; `tsc` clean. `build.sh` produced `4.96.0-mod-project` at the
  clean smoke-test commit (the docs commit changes no code). Research HTTP + browser
  smoke (22 checks, eight routes including the Google conditional access settings
  page, no external browser requests) and free smoke (9 checks) pass. Android routing
  18 subtests; `test_smoke_env.py` 5/5 and `test_build_release.py` 8/8 pass. Redis
  cluster tests were skipped as documented.

Known follow-ups, recorded rather than changed (the deployment is Mac-only):

- Apple: registration-token validation for Platform SSO adds the configured app IDs
  to Fleet's `com.fleetdm` prefix instead of replacing it, and compares bundle IDs
  without the team ID; the served apple-app-site-association does replace Fleet's IDs.
- Orbit: upstream cuts Orbit releases on separate branches (`orbit-v1.63.0`,
  `orbit-v1.64.0`) that are not ancestors of `fleet-v4.96.0`, whose
  `orbit/CHANGELOG.md` still tops at 1.62.1. Do not rebuild agents from this branch
  under the 1.62.1 label.
- Fleet 4.96 is the last 4.x minor. Fleet 5 renames teams, `/mdm/*` endpoints and
  several config keys and removes `failing_policies_webhook.policy_ids`, so its
  replay needs a full audit.
- The 4.95.0 follow-ups below still apply.

## Recorded evidence: fleet-v4.95.0 replay (2026-11-17)

Branch `v4.95.0` = `fleet-v4.95.0` plus the seven fork commits from `cherry`
(`fleet-v4.94.1..refs/heads/v4.94.1`), replayed in order, then one adaptation commit and one
hardening commit for 4.95.0.

- Replay: the research/routing commit conflicted in ten files (Android reconcile
  signatures, which now carry upstream's retry counter; statistics payload; Pendo
  removal next to upstream's new session-expiry handler; four test files both sides
  added). Each was resolved keeping upstream's change and the fork's intent. The other
  six commits applied cleanly.
- Adaptation: upstream moved bundled images to `frontend/assets/images`, so the local
  default avatar import moved with them; the Android provider-routing test stubs the
  datastore reads of 4.95.0's new app reconciler.
- Hardening: upstream's new AI-generated-profile counter records nothing (it only fed
  usage statistics); the image base matches upstream's Alpine 3.23.8 security bump;
  `build-release.py` refuses a `--version` that is not the branch's upstream tag and
  records the tag, commit and frontend feature flags; smoke tests detect license
  banners by element and cover 4.95.0's patch-deadline Premium gate in both tiers.
- New 4.95.0 gates reviewed: the licensed-host-limit banner (research omits
  `device_count`, so it never shows; frontend test added), patch deadline settings,
  AI tool software, MCP, EJBCA, Okta Windows conditional access and Google device IDs
  all go through `IsPremium`.
- Results: Go unit/Apple/Android packages, `-race` licensing/authz suites, MySQL
  regressions (316 subtests, 0 skipped), Android routing, Platform SSO and fleetd-base
  tests, mail and agent presentation tests all pass. Frontend: 23 suites, 299 tests;
  `tsc` clean. `build.sh` produced `4.95.0-mod-project` at a clean revision. Research
  HTTP + browser smoke (19 checks, no external browser requests, new patch-deadline
  page without a license gate) and free smoke pass. `test_smoke_env.py` 5/5 and
  `test_build_release.py` 8/8 pass. Redis cluster tests were skipped as documented.

Known follow-ups, recorded rather than changed (the deployment is Mac-only):

- Android: an admin disconnect under a mismatched provider treats "not visible" as
  deleted; the default-policy app-report and per-host-policy migration jobs and the
  software worker use the routed client without re-verifying the enterprise;
  `android_service.NewService` and a nil client in `ReconcileProfilesWithClient` still
  fall back to default routing if a future replay calls them; no test drives a real
  app-list request through the configured provider.
- Windows: a macOS-only fleetd-base mirror publishes an empty MSI entry.
- Apple: local CSR signing is chosen only when a vendor setting is non-empty (see the
  README note on exact variable names); the research license still reports a zero
  expiration date to API consumers; the frontend counts signed trial licenses as
  Premium, which matches the server.

## Recorded evidence: fleet-v4.94.1 (historical)

The re-audit verified the following against the working patch:

- Targeted initial MySQL/service/server regression run: 278 passing tests, no failures or
  skips. A first shell wrapper failed after Go completed because zsh reserves
  `status`; re-running with `result` returned exit 0 and the same 278 passes.
- Full licensing, license context, Fleet types, configuration, endpoint, authz,
  auth middleware, and spec suites returned exit 0.
- Six core licensing/type/endpoint/authorization suites passed with `-race`.
- Apple MDM package subtree returned exit 0, including app metadata, manifests,
  VPP, mobileconfig, and local vendor cryptographic signing tests.
- Real research HTTP smoke: expected tier, no expiry response header, analytics
  false on fresh config and after attempted opt-in, Premium fleet create/delete
  and scoped query creation, anonymous denial, and observer mutation denial.
- Real free HTTP smoke: expected tier, analytics remains false, and Premium fleet
  creation is still rejected without the explicit research opt-in.
- A pre-correction built-browser smoke rendered login and five settings/control
  routes but FAILED its privacy assertion on a Gravatar capability probe. This
  is a regression reproduction, not a passing privacy result.
- The dedicated workflow validates with `actionlint` after fixing an invalid
  job-level `runner.temp` expression and separating cluster-dependent tests.

Post-correction verification:

- Final integrated MySQL/service/server regression run including Android provider
  tests: 296 passes, no failures or skips.
- 1,288 selected entitlement/authorization tests across EE services, core services,
  and fleetctl passed with MySQL/Redis enabled; no failures or skips.
- 267 frontend tests across 22 suites passed, no failures or pending tests.
- Full server-command and Android service/client package suites passed. Local TLS
  tests exercised all three background jobs against direct Google, custom proxy,
  default proxy, and legacy dev routing; no real provider credentials were used.
- Provider-switch tests cover verification and all three reconciliation entry
  points: missing/mismatched enterprise aborts without enrollment mutations.
- Focused Android routing/client-isolation/provider guards passed with `-race`.
- Versioned production dashboard/server build completed as `4.94.1-mod-project`.
- Built dashboard browser smoke passed login and five routes with no external
  HTTP requests and no uncaught runtime errors; research HTTP smoke passed.
- Free HTTP smoke passed after fixing macOS Bash empty-array expansion and
  allowing socket reuse for recently closed ports; occupied ports still fail.
- Embedded transactional-mail tests passed AFTER regenerating bindata. Running
  them against stale generated assets correctly reproduced the old fonts/images.
- Email/subpath/CSP/local-signing service regressions passed; four agent
  presentation packages passed with `-race`. Native SwiftDialog GUI and actual
  mail delivery were not exercised.
- TypeScript, shell syntax, JavaScript syntax, actionlint, `go vet` on affected
  backend/agent packages, and diff hygiene passed. Scoped frontend ESLint passed
  with no errors and ten existing warnings.
- Late independent audit reproduced an inherited-environment override of the
  smoke database with `config_dump` (no non-disposable database was migrated).
  A follow-up fix isolates Fleet subprocess environments and stdin. Five new
  regression tests pass, including the real built binary's resolved database/
  listeners, injected CLI flags, open input pipes, and closed stdin. The piped
  argument regression failed before stdin isolation and passed after the fix.
  Research/free HTTP and research browser smoke then passed with deliberately
  invalid inherited MySQL, Redis, server, license, and Android proxy settings.

Test counts include subtests and selected overlapping coverage; do not add them
into a unique-test total. Build metadata correctly reports dirty until the
custom commit is created. Publication and remote CI are checked separately.
The dedicated workflow only tests/builds: it does not publish images or deploy
to devices. Repository Actions were disabled at publication preflight
(`enabled: false`); no hosted CI success is claimed. Enabling Actions is a
separate repository-policy decision, not silently changed by this patch.

## External acceptance boundary

Synthetic certificates prove CSR format/signature and local fail-closed behavior,
not Apple portal acceptance. Actual vendor certificates, Apple portal upload,
APNs renewal, MDM enrollment, app installation, and Android enrollment/Pub/Sub
require legitimate platform credentials and disposable test devices. These are
not proven by local entitlement or browser tests. Keep the same Apple push
identity when renewing; changing identities can require re-enrollment.

Default operational dependencies remain intentionally available (including
Fleet-maintained app catalogs and agent updates). Operator-configured external
branding and observability are not product analytics. The standalone Apple OTA
enrollment template retains an SRI-pinned functional QR-code library from cdnjs;
its third-party dependency is not covered by the default-dashboard no-egress
smoke and is not Fleet product analytics. The fork is not air-gapped.

## Reapply to upstream

Replay the full ordered range of fork commits from the deployed version branch
`origin/v$OLD` (`cherry` once it has been moved there), not just the branch tip and not the historical `mod-project` branch, which
holds only the original two commits.

```bash
git fetch upstream --tags && git fetch origin
OLD=5.0.1 NEW=<verified stable upstream version>
git rev-list --count "fleet-v$OLD..refs/remotes/origin/v$OLD"   # the fork commits to replay
git switch -c "v$NEW" "refs/tags/fleet-v$NEW"
git cherry-pick "fleet-v$OLD..refs/remotes/origin/v$OLD"
```

A clean cherry-pick is not proof of compatibility. Resolve conflicts by intent,
then repeat the complete tests/build/smoke. Inspect new raw tier/expiry/quota gates,
all AMAPI client constructors and background workers, license-key consumers,
analytics collection/upload/config coercion, new Fleet-hosted calls, moved assets,
and unsolicited browser defaults. Preserve genuine remote authorization,
user-configured integrations, and RBAC. Review security/dependency changes in the
new release independently, including the Docker base image.

Push the new version branch and `v$NEW-mod` tag, publish the image, deploy, and only
then move `cherry` with `--force-with-lease`. Never reset the user's worktree or
force-push `main`.
