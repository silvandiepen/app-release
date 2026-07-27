---
title: CLI Modes
description: Commands exposed by app-release and app-release-all.
order: 4
---

# CLI Modes

Run one app:

```sh
npx @sil/app-release --config apps/chess/release/ios.json --mode preflight
```

Run all apps from `release.config.json`:

```sh
npx -p @sil/app-release app-release-all --mode screenshots
```

## Modes

- `preflight`: report paths, config status, upload readiness, and module requirements.
- `validate` / `verify`: run the configured validation command or script.
- `screenshots`: build the simulator app and capture screenshots.
- `site-screenshots`: capture screenshots into `site/public/screenshots/apps/<app>`.
- `promo-video` / `promo-videos` / `videos`: record or compose promo videos.
- `archive`: create an Xcode archive and optional export (`.ipa` on iOS, `.pkg` or `.app` on macOS).
- `package`: macOS only. Wrap the exported `.app` in a `.pkg` (`productbuild`) or `.dmg` (`hdiutil`).
- `notarize`: macOS only. Submit with `xcrun notarytool submit --wait` and staple with `xcrun stapler`.
- `upload-build`: upload an IPA (iOS) or PKG (macOS) with `xcrun altool`.
- `prepare-metadata`: convert metadata JSON into Fastlane Deliver text files.
- `upload-metadata`: upload metadata with Fastlane Deliver.
- `prepare-screenshots`: copy screenshots into Fastlane Deliver layout.
- `upload-screenshots`: upload screenshots with Fastlane Deliver.
- `distribute`: upload build, metadata, and screenshots. On macOS with `archive.method` `developer-id` it runs `package` and `notarize` instead.
- `all`: validate, screenshots, archive, prepare metadata, and prepare screenshots.

## macOS Distribution

`platform: "macos"` changes what `archive`, `distribute`, and `upload-build` do:

| `archive.method` | `archive` exports | `distribute` runs |
| --- | --- | --- |
| `app-store-connect` (default) | `<productName>.pkg` | `upload-build`, `upload-metadata`, `upload-screenshots` |
| `developer-id` | `<productName>.app` | `package`, `notarize` |

```sh
app-release --config apps/founder/release/macos.json --mode archive
app-release --config apps/founder/release/macos.json --mode distribute
```

`upload-build` uses `xcrun altool --upload-app -t macos` with the same App Store Connect API key environment
variables as iOS, and refuses to run when `archive.method` is `developer-id`.

`notarize` submits `archive.package` output when packaging is configured, otherwise the exported artifact. A bare
`.app` is zipped with `ditto` first because `notarytool` only accepts `.zip`, `.pkg`, and `.dmg`; the ticket is
still stapled onto the `.app`.

## Common Flags

- `--config <path>`: app release config path.
- `--mode <mode>`: mode to run. Defaults to `all`.
- `--output <path>`: override screenshot or video output root.
- `--skip-validate`: skip validation in `all`.
- `--upload`: in `all`, also upload build, metadata, and screenshots.
- `--dry-run`: print commands and check config without running side-effect commands.

## Multi-App Flags

- `--app chess`: run one app from the manifest.
- `--apps chess,reversi`: run a subset of apps.
- `--manifest release.config.json`: use a custom manifest.
- `--output-root artifacts/release`: place per-app output under a shared root.
