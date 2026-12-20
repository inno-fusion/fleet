# Fleet v5.0.1 mod release

## Release layout

- Upstream: `fleet-v5.0.1` at `defd63780853faebf39369e2238bdc41e62a0641`.
- Fork version branch: `v5.0.1`. Maintenance ref: `cherry`. Upstream also tags
  `vX.Y.Z`, so in git commands always write the branch as `refs/heads/vX.Y.Z`.
- Fork source tag: `v5.0.1-mod`. Do not move upstream tags or earlier `-mod` tags.
- Server image: `ghcr.io/inno-fusion/fleet:v5.0.1-<sha7>` (immutable, what deploys
  use), plus `:v5.0.1` and `:latest`, for Linux ARM64 and AMD64. Use the verified
  manifest digest for deployment.
- AI generator image: `ghcr.io/inno-fusion/fleet-ai:v5.0.1-<sha7>`, built from the same
  commit's `<output>/ai-generator` context (see README, "Self-hosted AI generator").
- Server/CLI version: `5.0.1-mod`, with the exact version-branch commit embedded.
- The server binary embeds the dashboard. There is no separate frontend container.
- MySQL and Redis are dependencies, not modified applications: use maintained,
  pinned official images and persistent MySQL storage.
- Archives contain matching Linux servers and Linux/macOS/Windows `fleetctl`.
  macOS CLI archives contain a universal binary with ad-hoc signing, not an Apple
  notarization claim. Other OS binaries are cross-built, not native-OS tested.
- Include upstream MIT and EE license texts with binaries/images. The research
  opt-in does not change their terms or grant production/distribution rights.

Publication scope is private GHCR only. Do not attach binary archives or Mac
apps to releases in the public source repository. Local archives remain available
for internal evaluation. License texts are files, not UI banners or runtime gates.
The image deliberately uses the OCI `url` label rather than `source` so first
publication does not automatically inherit access from the public source repo.
Read back package visibility and confirm unauthenticated manifest access is denied
after publication. Never change this package to public as part of an update.

The image opts into the local research tier by default. Set
`FLEET_LICENSE_LOCAL_RESEARCH=false` to exercise normal signed-license/free
behavior. Do not set a signed license key simultaneously with research mode.
Device inventory, MDM operational traffic and configured integrations remain
available. This is not an air-gapped build.

## Reproduce server and CLI assets

On a clean macOS checkout with repository-supported Go/Node, Yarn, Zig, Xcode
command-line tools:

```bash
V=5.0.1; OUT="$HOME/fleet-release-output-$V"
python3 tools/mod-project/build-release.py --version "$V" --output "$OUT"
# Tag and label from the commit the binaries were built from, not from the current checkout.
REV=$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["revision"])' "$OUT/build-provenance.json")
docker buildx build --platform linux/arm64,linux/amd64 \
  --build-arg RELEASE_VERSION="$V-mod" \
  --build-arg SOURCE_REVISION="$REV" \
  -t "ghcr.io/inno-fusion/fleet:v$V-${REV:0:7}" \
  -t "ghcr.io/inno-fusion/fleet:v$V" \
  -t ghcr.io/inno-fusion/fleet:latest \
  --push "$OUT"
docker buildx build --platform linux/arm64,linux/amd64 \
  --build-arg RELEASE_VERSION="$V-mod" \
  --build-arg SOURCE_REVISION="$REV" \
  -t "ghcr.io/inno-fusion/fleet-ai:v$V-${REV:0:7}" \
  --push "$OUT/ai-generator"
```

Builders that can't do both platforms in one run build each architecture, push it
under an `-<arch>` suffix and join the two into the same three tags.

Server cross-builds require CGO and static musl linking for SQLite/FTS5; do not
substitute `CGO_ENABLED=0` just because that binary compiles. Fleet's vulnerability
queries use SQLite at runtime. Zig supplies architecture-matched C toolchains.
The native client components have their own upstream versions, separate from
Fleet server's 5.0.1. Do not stamp Orbit/Desktop with the server version.

The builder creates a fresh detached worktree at the committed source revision,
installs locked dependencies there, and regenerates all dashboard/bindata assets.
It never embeds caller-side untracked/ignored files or resumes arbitrary existing
generated assets. Every binary must report the exact clean VCS revision and target
build flags before packaging. The temporary source worktree is removed afterward.

## Apple components and installation boundary

`fleetctl` is the administrator CLI, not the endpoint agent. Apple MDM is native:
manual enrollment uses a server-generated configuration profile. iPhone/iPad do
not need a custom forked desktop application. On a Mac, fleetd consists of
Orbit plus osquery, with optional Fleet Desktop for end-user UI. A generic Orbit
or Desktop archive is not an enrollment installer and must not be installed
alone in place of a configured fleetd package.

Generate a real Mac installer only after the final HTTPS URL, server certificate
trust, and the chosen fleet's enrollment secret are known. Keep that installer
private: it contains enrollment configuration/secrets. Never upload a personalized
installer to a public GitHub release. Custom Orbit/Desktop distribution also
requires correctly configured signed TUF metadata/update paths or updates may
replace local components; a GitHub asset alone does not configure that channel.
Apple Developer ID signing, installer signing and notarization are distinct.
An unsigned/ad-hoc artifact must not be described as notarized.

## First deployment, then first Apple device

No deployment or enrollment is performed by publishing this release.

1. Choose a host and permanent public HTTPS name; preserve that URL and the
   server private key across restarts/upgrades. Confirm whether the first device
   is a Mac, iPhone or iPad and whether it already has another MDM profile.
2. Provision isolated MySQL/Redis and a persistent Fleet server private key.
   Run `fleet prepare db --no-prompt` using the exact image and config, then
   `fleet serve`. Mount keys/config read-only; do not place secrets in an image.
3. Complete initial admin setup, set the public Fleet URL, verify authentication,
   backups, and HTTPS certificate trust before enabling Apple MDM.
4. Use the approved Apple MDM vendor capability to issue the actual vendor
   signing certificate and its key/chain. Mount them using the documented
   `FLEET_MDM_APPLE_MDM_VENDOR_CERT`, `_KEY`, and `_CHAIN` settings.
5. Download the locally signed CSR, submit it to Apple's Push Certificates
   Portal, then upload the APNs certificate. Preserve that Apple account/topic
   and renew the same identity annually. Approval alone is not the certificate.
6. If using Apple Business (formerly Apple Business Manager) automated enrollment,
   add its server token and assign the device; manual enrollment does not require ADE.
7. Enroll one disposable/pilot device. On Mac generate a fleetd package privately
   with matching `fleetctl`; inspect its URL/certificate/enrollment settings first.
   Verify MDM profile, APNs command delivery and inventory before adding policies.
   Do not test lock, wipe, disk encryption or enforced updates on the first pass.

Actual Apple portal acceptance, APNs traffic and hardware enrollment require
real credentials and a pilot device; synthetic CSR tests do not establish them.

## Fleet 5 upgrade prerequisites

- Fleet 5 refuses to start if a removed setting is set: `mdm.apple_bm_*` (now
  `mdm.apple_business_*`), `osquery.enable_async_host_processing` and
  `osquery.async_host_*`, `osquery.min_software_last_opened_at_diff` and
  `upgrades.allow_missing_migrations`. Check the deployment's env and config for their
  `FLEET_` names before deploying.
- The static SCEP challenge for manually downloaded enrollment profiles is off by
  default (`mdm.apple_scep_static_challenge_enabled`). Profiles downloaded before the
  upgrade stop working for new enrollments unless it is turned back on.
- `/version` is gone. Health checks use `/healthz`; the authenticated version is
  `GET /api/latest/fleet/version`.
- `fleetctl` 4 gets HTTP 426. Replace every `fleetctl` that ops scripts and scheduled
  jobs use with the 5.0.0-mod build in the same change window.
- The 4.96 to 5.0 migrations rewrite settings and drop tables and have no down
  steps. `fleet serve` won't start until they have run, so rehearse `fleet prepare db`
  on a copy of production data first, and roll back with the previous image plus the
  pre-deploy dump, never the image alone.
- A policy has one automation. Migrations keep a policy's script or software
  automation and drop its failing-policy webhook, so a check that ran a script and
  alerted needs a second, alert-only policy.

## Future updates

Start from an explicit upstream tag and replay every fork commit by intent:
`git cherry-pick fleet-v<OLD>..refs/remotes/origin/v<OLD>` on a new branch made from
`fleet-v<NEW>`, where `v<OLD>` is the deployed version branch. `cherry` is moved by
hand after a healthy deploy and can lag behind it. Never cherry-pick
only the latest commit. `build-release.py` refuses a `--version` that is not the
upstream tag the commit is built on, and records that tag and commit in
`build-provenance.json`. Keep raw license checks, privacy defaults, Android
API/background routing and non-destructive provider guards in the audit. Compare
`tools/mod-project/Dockerfile`'s base image with upstream's `tools/fleet-docker/Dockerfile`.
Rebuild/test the actual container and verify all remote branch, image and asset hashes
before moving the `cherry` ref.

Orbit and Fleet Desktop for Macs are built, signed, notarized and published to the
private TUF server separately (operator scripts outside this repository), from an
`agents-vX.Y.Z` branch made from upstream's `orbit-vX.Y.Z` tag plus the fork's agent
presentation commit. A Fleet release's `orbit/` tree can carry unreleased changes
beyond the Orbit version its changelog names, so never build agents from the server's
version branch under that label.
