# Contributing

## Scope

Improve the smallest necessary companion boundary. Ordinary repository, PR and CI
commands belong to official gh; standard API defects belong to AGS. Do not add a
second `pr` command tree, hidden gh/git shim, private host registry, grant control
plane or provider credential fallback.

The independent project does not reorganize the AGS Fork or couple its upstream
sync to a JavaScript monorepo. Changes to the server live in that repository; this
project consumes its published protocol and tests explicitly selected source pairs.

## Development

```bash
bun install --frozen-lockfile
node scripts/task.mjs check
node scripts/task.mjs format-check
```

Node.js 22.18+ runs build, tests and runtime. Bun is dependency-installation only.
All versions belong to the package catalog and bun.lock. Keep Effect beta packages
aligned. `node scripts/task.mjs format` formats source; no unrelated lockfile.

## Boundary tests

Tests should demonstrate outcomes: host configuration isolation, actual Git
credential protocol, ordinary official gh behavior, association vs permission,
unknown setup cleanup, revoked identity, preserved other accounts and single-slot
installation. Do not restore tests whose only purpose is preserving retired PR or
grant command shapes. Fixtures use example.test/loopback and synthetic identities.

For joint acceptance, build the candidate and run:

```bash
node scripts/compat.mjs --server-checkout /absolute/path/to/agent-git-service
```

The selected Fork must contain `scripts/gh-native-acceptance.mjs`. It builds that
source and downloads a hash-pinned official gh; worker effects run in a new Linux
user+network namespace with loopback only. Missing namespace support is a hard
failure, not permission to test against production. This is opt-in because it
requires Go, Git, OpenSSL, curl, tar, ip and Linux namespace support. No signed
release or actual cloud-provider workload is implied by synthetic backend tests.

## Contribution and publication

Keep linear, reviewable commits. Source provenance and actual runtime version are
separate facts. Do not copy private rollout transcripts, source tokens or machine
coordinates into the repository. A local branch is not a remote release; source
changes do not imply installing a new client for the team.

The public repository is https://github.com/yoyooyooo/agsx. Issues go there.
`0.2.0` was published from a maintainer machine so the npm name could exist.
Normal releases use the tag-driven Trusted Publishing workflow below.

The published [0.3.1](https://www.npmjs.com/package/@yoyooyoooyoooo/agsx/v/0.3.1)
was a maintainer-approved web-authorized exception on 2026-11-29, after npm
rejected the OIDC exchange (see [diagnostic run 46265124752](https://github.com/yoyooyooo/agsx/actions/runs/46265124752) and [npm/cli#9969](https://github.com/npm/cli/issues/9969)).
The exact tested standalone tarball was published; the registry latest,
SHA-256 cdd8742e292c0051e619a35a8ec0403b8f5e915bb2e86f9f4ce60bb90f6f2b7f
and isolated installation were verified. Its source manifest identifies the
locally generated release commit 00b1c34bd0aaaf03e77a3dbbf31e4ab486f94f9d,
with public parent 525a747ac6b64a92b505f3faf3928ca52e7bdba8. The immutable
local release tag and source bundle are retained by the maintainer. This
release has no CI provenance and is not a successful tag-driven release.
Do not push its local release tag merely to trigger publication or pretend
that a CI attestation exists. For any further web-authorized exception,
require explicit maintainer approval, verify that the version is absent,
publish only the tested standalone tarball, then read back the registry and
verify its contents. Do not introduce a persistent npm token or a second
automatic release lane. This does not change the normal release procedure.

From a clean `main` that matches `origin/main`:

```bash
bun run release:precheck -- 0.2.1
bun run release -- 0.2.1
```

`release` pushes only the annotated tag `v0.2.1`. It does not push `main` and
does not run `npm publish`. GitHub Actions `publish.yml` builds the standalone
package, rejects a tarball that still contains `catalog:`, and publishes it
with Trusted Publishing. The GitHub environment name is `npm-publish`. A pushed
tag is immutable. If that attempt fails and `npm view` still returns 404 for
the version, choose a new version. Do not move the tag. A GitHub Release is
created only after the registry readback succeeds. If publish succeeded and
only the Release failed, rerun the workflow on that same tag.

### Diagnose Trusted Publishing

If publishing fails before authentication completes, run the diagnostic on
`main` without creating another release tag:

```bash
gh workflow run publish.yml --repo yoyooyooo/agsx --ref main -f diagnose_oidc=true
```

Leave the `tag` input empty. This uses the same `publish.yml` and
`npm-publish` environment as releases. It requests a GitHub identity token,
then exchanges it at npm for this package only. It discards the returned
credential without publishing, staging, changing a dist-tag or saving a token.
Each request has a 15-second deadline and a 64 KiB response limit; redirects
and retries are disabled. The job has a two-minute deadline.

The JSON result separates GitHub identity acquisition from npm exchange.
It includes only expected public claims, numeric repository identities, HTTP
status and allowlisted error labels. A message-derived hint records what npm
reported; a generic rejection does not prove a missing or expired configuration.
Unexpected claims, response messages and credentials are not logged.

An accepted exchange is an authentication diagnostic, not evidence of a
published package, provenance or successful installation. Continue to use
the release procedure and registry readback above. This mode cannot publish
and does not change the immutable-tag or repair-only rules.
