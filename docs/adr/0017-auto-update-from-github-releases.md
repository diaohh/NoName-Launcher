# 0017. Update the launcher from GitHub Releases, unsigned, behind a draft

- **Status**: Accepted
- **Date**: 2026-12-14
- **Commit**: (pending)

## Context

Until 0.4.0 a new version reached players as an installer passed around by hand. The first
pilot with friends turned up two bugs on its first afternoon (a 429 from the pack bucket and an
EPERM on a file a mod hides), and every fix meant asking each player to download and run an
installer again. A launcher that cannot update itself also cannot be trusted to carry a fix
that matters: whoever does not reinstall keeps the bug.

The item had been on stand-by in `TODO.md` since 2026-11-08, pending three questions: where the
releases live, what keeping the channel costs, and how it fits an installer with no code
signature. On 2026-12-14 the repository became public, which settled the first.

## Decision

- **electron-updater with the `github` provider** (`publish` in `electron-builder.yml`). It
  reads `latest.yml` from the repository's latest release, downloads the installer in the
  background and installs it on quit (`autoInstallOnAppQuit`), or at once from the title bar's
  "Actualizar a vX" button (`update:install`). `UpdateManager` checks on start and every 4
  hours, only in a packaged build.
- **Installing is refused while a launch is being prepared** (`UPDATE_BLOCKED_BY_LAUNCH`), for
  the same reason closing asks first ([ADR-0013](0013-the-game-outlives-the-launcher.md)). A
  running game is no obstacle: it is detached and survives the restart.
- **Releases are built by CI from a version tag** (`.github/workflows/release.yml`): `v*` runs
  lint, typecheck and tests, checks that the tag matches `package.json`, and uploads the
  installer, its blockmap and `latest.yml` to a **draft**. A draft is invisible to
  electron-updater; a release reaches players only when it is published by hand on GitHub. The
  build-time variables come from the repository's Actions secrets.
- **No code signature, for now.** electron-updater skips the signature check when the build
  declares no `publisherName`, and checks the sha512 in `latest.yml` instead.
- **The installer is the only Windows target.** electron-updater does not update a portable
  build, and the portable one kept its data in `%APPDATA%` like the installer, so it gave
  nothing in return.

## Consequences

- A fix reaches every player who opens the launcher, without them doing anything. Shipping one
  is: bump `version`, merge, push the tag, publish the draft.
- **Whoever can publish a release on the repository can run code on every player's machine.**
  The sha512 only proves the download is the published file, not who published it; a signature
  would. Keeping write access to the repository (and its Actions) small is now a security
  matter, not only a code-review one.
- SmartScreen still warns on the **first** install, which is downloaded by a browser. Updates are
  downloaded by the launcher itself, not a browser, and run silently; whether SmartScreen ever
  steps in there has not been observed yet.
- The four build-time variables live twice: in `.env` for local builds and in the Actions
  secrets for releases. A new `define` in `electron.vite.config.mjs` has to be added to the
  workflow too, or the release builds without it.
- A version already published cannot be reused: electron-updater compares versions, so a
  re-release under the same number is never offered to anyone who installed the first one.
- Rolling back is publishing a **higher** version with the old code. electron-updater does not
  downgrade by default.

## Alternatives considered

- **The `generic` provider on the R2 bucket that serves the packs.** It was the first proposal,
  while the repository was private: GitHub Releases on a private repository need a token inside
  the launcher. Once the repository was public it lost: it needs an upload script and its own
  ordering rule (`latest.yml` last), and the bucket's public `r2.dev` URL is rate-limited.
- **Publishing straight from a developer machine** (`electron-builder --publish always` with a
  personal token). Fewer moving parts, but the release would be whatever was in that working
  tree, and the token would sit in a shell. CI builds exactly the tagged commit.
- **Publishing the release directly instead of a draft.** One click fewer, but with no signature
  the draft is the only point where a person looks at what is about to run on every player's
  machine.
- **Signing the installer.** Needs a paid certificate (or Azure Trusted Signing); it stays as its
  own item in `TODO.md`. Adding it later only means setting `publisherName` and the signing
  configuration; players need not reinstall.
