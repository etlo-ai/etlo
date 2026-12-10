# Releasing

## The app

Releases are signed with the Developer ID certificate, notarized, and update themselves through electron-updater
from the R2 bucket `etlo-updates` (public at `https://pub-61bfba5528d349be956d6008fad9f6b5.r2.dev`, macOS under
`mac/`). Installed apps check on launch and every ten minutes, and offer "Restart to update" above the user menu.

One-time setup on the release Mac:

1. A "Developer ID Application: …" certificate in the login keychain, with `ETLO_SIGNING_IDENTITY` set to its name (without the `"Developer ID Application: "` prefix).
2. A notarytool profile `etlo` in the login keychain file:
   `xcrun notarytool store-credentials etlo --key AuthKey_XXXX.p8 --key-id XXXX --issuer <issuer-id> --keychain ~/Library/Keychains/login.keychain-db`.
   Without `--keychain` it goes to a keychain that locks with the screen, and a release fails with "No Keychain
   password item found". Keep the login keychain's auto-lock off; the release checks both before it builds, since
   signing takes minutes and notarization would only fail after them.
3. `bunx wrangler login` with an account that can write to the bucket.
4. `claude` on the PATH and logged in, or `OPENAI_API_KEY` in the environment (optional `ETLO_RELEASE_NOTES_MODEL`, default `gpt-5.4`), for the release notes.
5. `gh auth login` with access to the repository, for its GitHub releases.

## Automated releases (GitHub Actions)

`.github/workflows/release.yml` polls `main` every 30 minutes (`8,38 * * * *`) on a single channel and cuts a patch release whenever all of these hold:

- Repository variable `PAUSE_RELEASES` is not `true`
- At least 6 hours have elapsed since the previous published GitHub release
- Shippable app or engine files changed since the previous tag (docs, `.github/`, and `deploy/` edits alone do not trigger a desktop release)
- The `CI` workflow on `HEAD` succeeded

You can also trigger a release manually from **Actions → Release → Run workflow** with a `patch`/`minor`/`major` bump, `force` (skip the gap/filter/CI gate), or `dry_run` (build, sign, and notarize without uploading or tagging).

Required GitHub Actions secrets on `etlo-ai/etlo`:

- `ETLO_SIGNING_IDENTITY` — Developer ID Application certificate name without the `"Developer ID Application: "` prefix
- `MAC_CERT_P12` — base64-encoded `.p12` export of that certificate and private key
- `MAC_CERT_PASSWORD` — password used when exporting the `.p12`
- `APPLE_API_KEY_P8` — base64-encoded App Store Connect API `.p8` key
- `APPLE_API_KEY_ID` — key ID for the `.p8` key
- `APPLE_API_ISSUER` — App Store Connect Issuer ID UUID
- `CLOUDFLARE_API_TOKEN` — API token with `Workers R2 Storage: Edit` on the updates bucket
- `CLOUDFLARE_ACCOUNT_ID` — Cloudflare account ID
- `RELEASE_DEPLOY_KEY` — private key matching a write-enabled repository deploy key (lets the release job push version-bump commits to `main` while `Require CI on main` is enforced on PRs)
- `OPENAI_API_KEY` *(optional)* — writes AI release notes in CI via OpenAI (`ETLO_RELEASE_NOTES_MODEL`, default `gpt-5.4`); if unset or unavailable, CI releases without AI notes (`--optional-notes`) and still includes the download link and change list.

From a clean tree:

```sh
bun run release                               # bump the patch version, build, notarize, upload, commit, tag, push the tag
bun run release --minor                       # or --major
bun run release --no-bump                     # release the current version again
bun run release --no-notes                    # release without notes
bun run --cwd apps/desktop release --dry-run  # build, then print the uploads
bun run package:release                       # signed and notarized build, no upload
```

Before it builds, the release writes its notes. When `OPENAI_API_KEY` is set it calls OpenAI (`gpt-5.4` by default, or `ETLO_RELEASE_NOTES_MODEL`); otherwise it runs `claude --print` (the `opus` alias on your login). It reads the subjects of the merges (or first-parent commits when there are no merge commits) into `main` since the previous tag and picks out the changes
users would notice: up to seven highlights, plus a count of the smaller fixes. It prints them and publishes them as written, with no confirmation;
if note generation fails, the release stops before anything changes (unless `--optional-notes` is passed, as in CI). A dry run prints the notes the next release would get.
The notes go into `latest-mac.yml` as `releaseNotes`, so installed apps get them as `UpdateInfo.releaseNotes`, and
at the top of `CHANGELOG.md`. Merge subjects are the notes' only source, so a subject that says what changed for
users gives better notes.

The build signs every executable in the bundle with the team ID: the app's own with `entitlements.mac.plist`, the
engine and the other nested ones with `entitlements.mac.inherit.plist`, which turns library validation off so the
engine can load DuckDB's httpfs extension (each plist says why). electron-builder notarizes and staples the .app. The
release then notarizes and staples the dmg as well, while the feed uploads: Apple asks for the outermost container
you distribute to be notarized, and the stapled ticket lets Gatekeeper pass it offline. `latest-mac.yml` lists only
the zip, which is all an update needs; a checksum of the dmg there would be wrong once the dmg is stapled.

Every Mac build, `bun run package` included, then starts the packaged engine, signed as it ships, on a throwaway
encrypted workspace, and stops unless the engine comes up and runs the demo connector in a process of its own. 0.1.7
shipped an engine the hardened runtime wouldn't let load httpfs, which only a release-signed binary shows. The check
waits up to two minutes, since the first start may download that extension. When it fails, the engine's output is
printed and nothing is published.

The release commits `package.json`, `bun.lock` and `CHANGELOG.md` as "Release x.y.z", tags it `vx.y.z` and pushes
the tag to `origin`: only the tag, since pushing the branch would push whatever else is unpushed on it, and a tag
left to push by hand was forgotten for two releases. `--no-bump` and `--skip-build` don't commit, so they add no
CHANGELOG.md entry; `--skip-build` uploads the notes the build already has. The commit goes up with the next push of `main`; a failed tag push prints the command to run.

Once the tag is pushed, `gh release create` gives it a GitHub release, "Etlo x.y.z": the notes, a download link to
the dmg on R2 (the dmg isn't uploaded to GitHub again), and every merge since the previous tag folded under
"Every merge since" (listed with `--no-notes` too). Its text is in `apps/desktop/release/github-release.md`. The update is live by then, so if `gh`
fails the release prints the command that makes it from that file. A release whose dmg failed gets no link; add it
with `gh release edit` once `--skip-build --no-bump` has uploaded the dmg.

The update feed goes up first (zip, blockmap, then `latest-mac.yml`), then the dmg. The manifest goes last, so an
installed app never sees one that points at files not there yet. The zip, blockmap and dmg carry the version in their
names and are cached for a year; `latest-mac.yml` isn't cached, or apps would keep seeing the old version. Each upload
is tried three times, and an attempt is stopped once it has run as long as 0.3 MB/s would need, three minutes at
least: a put once stalled nine minutes before wrangler gave up, and its retry took 19 seconds, while a flat three
minutes stopped healthy uploads on a 0.7 MB/s upstream.

A failure before the feed is live puts the version back; a failed feed upload also stops the dmg's notarization
rather than leave notarytool polling Apple. If only the dmg fails, the release is still committed; finish it with
`bun run --cwd apps/desktop release --skip-build --no-bump`, which doesn't submit the dmg again when it is already
notarized and stapled.

Builds cover only the Mac's own architecture. `ETLO_UPDATE_URL`, `ETLO_R2_BUCKET`, `ETLO_R2_PREFIX`,
`ETLO_SIGNING_IDENTITY`, `ETLO_NOTARY_PROFILE` and `ETLO_NOTARY_KEYCHAIN` (the keychain file that holds the profile)
override the defaults in `apps/desktop/scripts/`. `bun run package:release` takes its notes from
`ETLO_RELEASE_NOTES`; the release always sets it, empty when there are no notes, so a value left in your shell never
reaches the feed.

## The community

The community is a second R2 bucket, `etlo-community`, under a `connectors/` prefix: `index.json`, and per connector
`connector.json`, `community.json`, `tables.json` and `versions/<version>/connector.json`. The formats are in
`packages/connector-sdk/src/community/formats.ts`. Apps read the bucket's public URL and cache what they fetch in the
app's data folder, so the Community page works offline. A Worker (`apps/community`) is the only writer: it runs the
same checks as `bun run check`, rate-limits handle claims (5/min per IP) and writes (30/min per IP) via Cloudflare's
`ratelimits` bindings (maintainers authenticating with `COMMUNITY_TOKEN` bypass rate limits), and refuses a version
that isn't higher, or a removed table without a major version.

One-time setup:

1. `bunx wrangler r2 bucket create etlo-community`, and allow public access in the Cloudflare dashboard.
2. Put its public URL in `DEFAULT_COMMUNITY_URL` (`packages/engine/src/community/community-client.ts`).
   `ETLO_COMMUNITY_BUCKET_URL` overrides it for one engine.
3. `bun run --cwd apps/community deploy`, then `bunx wrangler secret put COMMUNITY_TOKEN` from that folder (any
   long random string, e.g. `openssl rand -hex 32`).
4. Put the Worker's URL in `DEFAULT_COMMUNITY_WORKER_URL` (`packages/engine/src/community/community-publisher.ts`).
   `ETLO_COMMUNITY_URL` overrides it.

To publish from the CLI, set `ETLO_COMMUNITY_URL` (the Worker), `ETLO_COMMUNITY_TOKEN` and `ETLO_COMMUNITY_BUCKET_URL` (so the
version checks run here too):

```sh
bun run publish stripe --connectors <dir>  # <dir>/stripe/ to the community
bun run publish --all --connectors <dir>   # every folder in <dir>/
bun run unpublish stripe                   # remove it; projects keep their copies
```

A refusal prints the path to fix (`stripe: spec.version: ...`). Raise the spec's version before publishing again.
In the app, with the token entered in Settings > General, each project connector has a Publish button that does the
same.
