# 0xMetaLabs Fleet research fork

This branch is for internal development, evaluation, and testing. It does not grant
production, distribution, subscription, or hosted-service rights. Upstream MIT and
EE license files remain authoritative and unchanged. Apple MDM vendor approval is
not a Fleet license or Google Android Management API approval.

## Baseline and activation

- Release branch: `v5.0.1` (maintenance ref `cherry` once deployed). `mod-project`
  keeps the original two-commit patch at `fleet-v4.94.1` for reference; do not
  replay from it.
- Upstream release: `fleet-v5.0.1`.
- Base commit: `defd63780853faebf39369e2238bdc41e62a0641`.
- Fork changes: every commit in `git log --reverse fleet-v5.0.1..refs/heads/v5.0.1`.
  Upstream also publishes a lightweight tag `vX.Y.Z` on the same commit as
  `fleet-vX.Y.Z`, and git prefers tags over branches, so a bare `v5.0.1` in a range
  names upstream's commit and the range comes out empty. Write `refs/heads/vX.Y.Z`.
- Run GitOps and every license-sensitive `fleetctl` command with the fork-built
  `fleetctl` of the same version. Fleet 5 refuses `fleetctl` 4 with HTTP 426.
  Upstream `fleetctl` treats tier `research` as Free in its own client-side checks and
  silently skips fleet files, software, patch deadline settings and Google conditional
  access. For the last one, `generate-gitops` drops the setting and `gitops` then sends
  it as null, which disconnects it. From 5.0.0 it also rejects `setup_experience` keys
  and skips the Unassigned policy sync.
- Enable local research features: `FLEET_LICENSE_LOCAL_RESEARCH=true`.
- Leave `FLEET_LICENSE_KEY` unset in research mode. No signed license is invented.
- Do not use `--dev` or `--dev_license` to activate this fork.

The research entitlement follows the server's central Premium checks and the UI's
shared feature helper. It has no trial expiry or licensed-host quota and reports
itself as research, not as a paid subscription. Authentication, role permissions,
enrollment trust, certificate validation, and integration configuration still apply.
Making a feature available never automatically locks/wipes devices, enforces disk
encryption, or schedules OS updates. Experimental safety switches remain opt-in.

## Analytics boundary

Fleet product-usage analytics collection and upload are disabled independently of
license tier. Configuration/API/UI must consistently show disabled, including old
installations with analytics previously enabled. No installation newsletter signup
is sent through that analytics path.

Preserved: device inventory and check-ins, osquery results, MDM commands/status,
audit history, Apple APNs, Android Management API and Pub/Sub, app downloads,
vulnerability feeds, and operator-selected metrics, traces, logs, and Sentry.
Default browser avatars, vendor image defaults, email presentation resources,
and agent dialog images no longer cause unsolicited vendor requests. Explicit
operator-selected images remain supported. Marketing-site analytics under
`website/` are not part of the self-hosted dashboard.
This branch does not deploy Fleet's marketing website.

## Apple without Fleet's CSR signer

After Apple issues the actual MDM vendor certificate (approval alone is not the
certificate), mount these files read-only into the Fleet process:

```yaml
mdm:
  apple_mdm_vendor_cert: /run/secrets/mdm-vendor.pem
  apple_mdm_vendor_key: /run/secrets/mdm-vendor.key
  apple_mdm_vendor_chain: /run/secrets/apple-vendor-chain.pem
```

Equivalent environment variables use `FLEET_MDM_` plus the uppercase key. The key
must be unencrypted PKCS1 or PKCS8 PEM protected by secret-file permissions. The
chain contains the issuing Apple intermediate(s) followed by the Apple root, in
order, without duplicating the vendor leaf. Use Apple's official certificate
sources and verify the actual issued certificate's chain; do not use test CAs.

The existing Download CSR UI/GET API signs locally and keeps the original database
APNs private key for renewals. Upload the downloaded request to Apple's Push
Certificates Portal, then upload the resulting APNs certificate through the normal
Fleet UI. If any local signing setting is supplied, signing errors fail closed:
there is no automatic fallback to Fleet's hosted signer. Fleet 5.0.0 removed the
POST/email CSR endpoint; use the GET flow.

Local cryptographic tests use explicitly synthetic CA chains; they do not prove
Apple portal acceptance. Renew the same APNs certificate using the same Apple
account/topic. Changing push identities can require device re-enrollment.

The vendor chain may end in Apple's SHA-1 self-signed Apple Root CA; the local signer
accepts that one self-signature while still verifying every other link. Local signing
is selected only when at least one vendor setting is non-empty, so check the variable
names exactly (`FLEET_MDM_APPLE_MDM_VENDOR_CERT`, `_KEY`, `_CHAIN`). With all three
empty, research mode refuses to sign rather than send the CSR, which names the org and
the admin, to fleetdm.com. Free and Premium use Fleet's hosted signer, as upstream.

## Own fleetd-base host and Platform SSO app IDs

```yaml
mdm:
  fleetd_base_url: https://download.example.com        # FLEET_MDM_FLEETD_BASE_URL
  apple_psso_app_ids: TEAMID.com.example.desktop,TEAMID.com.example.desktop.pssoextension  # FLEET_MDM_APPLE_PSSO_APP_IDS
```

- `fleetd_base_url` replaces `download.fleetdm.com` wherever MDM installs the fleetd
  base package (automatic and manual enrollment, setup experience). It must be an
  absolute `https` URL; a trailing slash is trimmed and invalid input aborts startup.
  The host must serve `/stable/meta.json` and `/stable/fleetd-base-manifest.plist`,
  with the manifest's package URL reachable over HTTPS. Bring the host up before the
  first enrollment. If `meta.json` has no MSI entry the mirror is macOS-only: do not
  turn on Windows MDM against it, because the Windows install command would carry an
  empty URL.
- `apple_psso_app_ids` lists the team-prefixed app IDs that Platform SSO trusts in the
  served apple-app-site-association file and in registration-token validation, so a
  Fleet Desktop built under your own Apple team works. Unset keeps Fleet's IDs.

## Apple app metadata

Upstream already supports direct Apple app metadata using:

```yaml
mdm:
  apple_vpp_app_metadata_api_bearer_token: "<valid Apps and Books developer JWT>"
```

Use Apps and Books for Organizations credentials from the MDM-enabled developer
team, not an arbitrary App Store Connect API key. Upload the organization's Apps
and Books content token normally. The supplied JWT is static: arrange secure
rotation and restart/reload before expiry. Do not commit JWTs, keys or content
tokens. Without direct credentials, upstream's Fleet metadata proxy remains the
default and independently requires legitimate remote service authorization.

## Android direct Google access or own proxy

Direct mode (requires an authorized Google Cloud project and service account):

```yaml
mdm:
  android_google_service_credentials: /run/secrets/android-service-account.json
```

Alternative, independently operated compatible proxy:

```yaml
mdm:
  android_proxy_url: https://mdm.example.com/api/android/
```

These settings are mutually exclusive and available without global developer mode.
Invalid explicit configuration aborts initialization rather than silently routing
back to Fleet. Direct configuration requires a service-account JSON with project
ID. Project APIs, quotas, IAM, Pub/Sub, organization binding, and Google's permissible
usage/approval are still required. Existing Android enterprises belong to their
original project/provider: switching a setting is not a migration. The profile,
device and command reconcilers use the selected configuration and isolated
authenticated clients, verifying the existing enterprise before any reconciliation.
The other AMAPI paths (the software worker, the default-policy migrations and Pub/Sub
checks) use the same routed client without that verification. An
unverified absence fails closed without deleting enrollment or resetting devices.
Automatic cleanup after external enterprise deletion is deliberately removed; an
authorized administrator must explicitly disconnect after verifying the original
provider/credentials.

From Fleet 5.0.0 the server also calls `enterprises.devices.get` (Pub/Sub
verification, the command reconciler and lock). A compatible proxy must implement it
along with `enterprises.list/create/delete`, `signupUrls.create`,
`devices.list/patch/delete/issueCommand`, `devices.operations.get`,
`policies.patch/modifyPolicyApplications/removePolicyApplications`,
`enrollmentTokens.create`, `applications.get` and `webApps.create`. It must answer 404
only for a resource that doesn't exist in the enterprise, never for an unknown route
or a foreign enterprise (use 403 or 501): Fleet reads a 404 from `devices.get` as the
device being gone and can unenroll the host.

Configure the standard Android integration/enrollment UI after the backend is
ready. Google Pub/Sub notifications must reach the public HTTPS callback. Upstream's
direct client callback uses the existing token validation path; do not expose it
without that protection. This fork does not claim Google provider approval.
Google's permissible-usage rules also apply; owning a service account is not
proof that an exclusively first-party internal deployment is eligible.
If neither override is set, the normal Fleet Android proxy remains in use.

## Hosted-service limits

Local research entitlements do not authorize Fleet's remote Apple metadata or
other access-controlled APIs. Hosted AI endpoints differ: the self-hosted SQL
policy-description endpoint is publicly callable upstream, while the website's
query generator has its own account controls. Local research changes neither
remote policy; it is not a blanket subscription for hosted AI. Agent update/CDN downloads,
Fleet-maintained app catalogs, GeoIP provisioning, certificate authorities,
identity providers, and other integrations have their own service/credential
requirements. Their operational traffic is not analytics and is not blindly
blocked. This branch is not an air-gapped distribution or proof of zero Fleet-owned
network dependencies. Configure independent services and verify egress before
making that claim.

Fleet 4.95.0 added two surfaces that research mode turns on because they check
`IsPremium`:

- The built-in MCP server (`POST /api/v1/fleet/mcp`), on by default for API-only users.
  It runs no model of its own: the MCP client (an n8n agent, say) brings one. Set
  `server_settings.mcp_disabled: true` unless you use it.
- AI configuration-profile generation and SQL policy descriptions. Fleet 5.0.0 makes
  the AI profile builder the default Add profile view and registers the server with
  fleetdm.com on first use. This fork never sends these requests to fleetdm.com: see
  "Self-hosted AI generator".

Fleet 4.96.0 adds one more, Google conditional access for iOS, iPadOS and Android
(Settings > Integrations > Conditional access, `/api/v1/fleet/conditional_access/google`,
`integrations.google_conditional_access` in GitOps). Connecting it registers this
server's URL and the Google customer ID with a relay on fleetdm.com
(`google_conditional_access.proxy_uri`, default `https://fleetdm.com`), which keeps a
shared secret and calls back `POST /api/v1/fleet/google_conditional_access/register`.
iOS and iPadOS users then sign in through a fleetdm.com page that sees their Google
email and host UUID. `ai_features_disabled` does not affect it. Leave it unconnected
unless that is acceptable; its two background jobs do nothing while it is unset.
From 5.0.1, connecting also sends fleetdm.com a short-lived (120 s) token request
signed by your Google service account. fleetdm.com redeems it with Google for a
read-only token and lists the Workspace's devices once to prove the delegation, so
connecting needs the `https://www.googleapis.com/auth/cloud-identity.devices.readonly`
scope in the service account's domain-wide delegation.

4.96.0 also verifies Microsoft Entra conditional access on Macs with a device token:
when Entra is configured, fleetd fetches a token from `login.microsoftonline.com`
through Company Portal and the server fetches Microsoft's signing keys. Nothing
happens while Entra conditional access is unset. Agents built before 4.96.0 lack the
token runner, so rebuild them before turning Entra on.

Fleet 5.0.0 adds AI coding-agent session collection, which research mode turns on.
With Orbit 1.64.0 or later, hosts report Claude Code, Codex, Copilot CLI, Cursor and
Gemini CLI sessions from local transcript files (fleetd tables `ai_agent_sessions` and
`ai_agent_session_messages`), with up to `osquery.ai_session_max_tool_calls` (default
10000) tool calls per session, whose inputs can hold secrets. The server keeps them 30
days in `host_ai_sessions` and `host_ai_session_events`, admins and maintainers can
read them, and every MySQL dump includes them. Turn collection off with
`server_settings.ai_sessions_disabled: true`, or keep sessions without tool calls with
`osquery.ai_session_max_tool_calls: 0`.

## Self-hosted AI generator

Upstream sends configuration profile generation, profile names and descriptions, and
SQL policy descriptions to fleetdm.com. This fork sends them to a generator you run,
and refuses them when none is set:

```yaml
ai:
  generator_url: http://fleet-ai:8080   # FLEET_AI_GENERATOR_URL
  generator_timeout: 90s                # FLEET_AI_GENERATOR_TIMEOUT; keep it below the server's write timeout
```

`tools/mod-project/ai-generator` is that generator. It runs the fleetdm.com website's
own generator code from the same Fleet commit, so prompts, schemas and profile checks
match the release, and sends its model calls to an LLM gateway with an
Anthropic-compatible `/v1/messages` API (LiteLLM, for one). Fleet sends it no license
key and never registers. It answers only those three paths plus `/models` and
`/healthz`, so keep it on an internal network.

- `AI_GATEWAY_URL` and `AI_MODEL` (required): the gateway, and the model that routes
  and writes profiles unless the admin picks another.
- `AI_FAST_MODEL`: the model for names, descriptions, schema lookups and policy text,
  where upstream uses Haiku and some answers must arrive within 8 seconds.
- `AI_MODELS`: comma-separated models the dashboard offers. Empty offers every chat
  model the gateway lists, including any it can't currently reach.
- `AI_ROUTER_TIMEOUT_MS`: upstream gives the Apple request router 5 seconds, a budget
  sized for Anthropic's prompt cache. Gateway models often take longer, and a router
  that times out sends DDM-only requests (OS update deadlines, for one) down the
  .mobileconfig path, which declines them. 20000 suits most gateways.
- `AI_GATEWAY_METADATA_KEY`: the field in which the gateway's `/v1/models` entries nest
  `mode` and `provider`, if they do. Embedding and other non-chat models are left out.
- `AI_GATEWAY_API_KEY`, `AI_CALL_TIMEOUT_MS` (per model call) and `PORT`.

Fleet 5 refuses outbound requests to private and loopback addresses unless
`server.allow_private_network_integrations` is set, and its HTTP client gives up after
60 seconds. Neither applies to the generator: `ai.generator_url` is server
configuration, like the S3 or MySQL address, so Fleet calls it on any network and
`generator_timeout` alone bounds the wait. Webhooks and other URLs that Fleet users set
stay filtered.

With a generator set, the Add profile view has a Model dropdown fed by
`GET /api/v1/fleet/autofill/models` and waits as long as Fleet does. Without one, the AI
endpoints answer 400 naming `ai.generator_url`, which the AI view shows when Generate
is clicked. `server_settings.ai_features_disabled: true` still turns everything off.
`build-release.py` writes the generator's Docker build context to
`<output>/ai-generator`; build it as its own image.

## Verification and updates

Use the commands and results in `docs/mod-project/VERIFICATION.md`. The dedicated
CI workflow only tests/builds; it does not publish containers or deploy devices.

For future upstream updates:

1. Fetch an explicit stable upstream release and record its immutable commit.
2. Create the new version branch from the new release tag and replay every fork
   commit above the previous release's upstream tag, taken from the deployed version
   branch `origin/v<OLD>` (see the exact range command in `VERIFICATION.md`). `cherry`
   is moved by hand after a healthy deploy and can lag; use it only when
   `git rev-parse origin/cherry` equals `origin/v<OLD>`. Resolve conflicts by intent, never force-push
   `main`, and never cherry-pick only the branch tip.
3. Review changes to `LicenseInfo`, license loading/context middleware, frontend
   tier comparisons, telemetry configuration/collection/sending, new capability
   gates, and all Fleet-hosted API calls. New features must not silently fall out
   of the research entitlement or re-enable vendor analytics.
4. Run targeted tests with research unset, then end-to-end server smoke checks
   with research explicitly enabled. Check unauthorized routes still return
   authorization errors. Test old analytics=true config and zero uploader egress.
5. Build server/frontend and exercise disposable Mac/Android enrollment, profile,
   inventory and app workflows with legitimate platform credentials. Do not test
   wipe/lock on production devices. Check certificate and JWT renewal behavior.
6. Record untested external requirements, review the diff, push the new version
   branch and its `vX.Y.Z-mod` tag, publish the image, and move `cherry` only after
   the deployment is healthy. `mod-project` stays as the historical patch.

Do not copy `research` into a signed Fleet token, patch hosted authorization,
remove upstream license notices, or equate a local unit test with a real device
integration test.
