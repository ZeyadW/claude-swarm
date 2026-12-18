# Code signing & notarization

Official Claude Swarm IDE builds are signed with a Developer ID certificate and
notarized by Apple on every CI build.

## Why this exists

Builds used to be signed ad-hoc (`codesign --force --deep --sign -`). An ad-hoc
signature carries no identity, so macOS keys TCC permissions to the binary's
cdhash — which changes on *every* build. The result:

* Gatekeeper warned on every DMG ("unidentified developer").
* Accessibility / Screen Recording / Microphone grants were wiped by every
  auto-update, and the user had to re-approve them each time.
* Notarization was impossible.

A Developer ID identity is stable for the life of the certificate, so those
grants persist across every future update. **The one exception is the first
update onto a Developer ID build** — the identity genuinely changed there, so
macOS asks once more. After that it never asks again.

## Signing identity

Builds are signed with an Apple **Developer ID Application** certificate and
notarized with an App Store Connect API key. Keep the certificate's private key
and the `.p8` API key backed up somewhere safe and **never commit them**:

* Losing the private key means issuing a new certificate, which is a new
  identity and therefore one more round of permission re-grants for every user.
* `.p8` files are a one-time download from App Store Connect; a lost one has to
  be revoked and replaced.

## CI secrets

| Secret | Contents |
|---|---|
| `MACOS_CERT_P12` | base64 of the `.p12` (leaf + G2 intermediate + private key) |
| `MACOS_CERT_PASSWORD` | the `.p12` export password |
| `APPLE_API_KEY_P8` | base64 of the App Store Connect `.p8` |
| `APPLE_API_KEY_ID` | the key ID |
| `APPLE_API_ISSUER_ID` | the team's issuer ID |

Without these secrets, use `build-local.sh`, which falls back to an ad-hoc
signature.

## What the build does

1. Imports the `.p12` into a throwaway keychain on the runner.
2. `release/sign-macos.mjs` signs the app inside-out with `@electron/osx-sign`
   (the same pass upstream VS Code uses), applying hardened runtime and the
   per-helper entitlements from `vscode/build/azure-pipelines/darwin/`. The
   embedded `Swarm Notch.app` is signed first, as its own bundle.
   `codesign --deep` is deliberately **not** used — Apple deprecated it and it
   applies the wrong entitlements to Electron's helper apps.
3. Notarizes the app, staples the ticket, and verifies with `spctl`.
4. Builds the DMG, signs it, notarizes and staples that too.

Both the app and the DMG are stapled so the copy the auto-updater pulls out of
the DMG is itself notarized and launches without a network check.

## Verifying a build by hand

```sh
codesign -dv --verbose=4 "/Applications/Claude Swarm IDE.app"   # shows the signing TeamIdentifier
codesign --verify --deep --strict "/Applications/Claude Swarm IDE.app"
xcrun stapler validate "/Applications/Claude Swarm IDE.app"
spctl -a -vvv -t exec "/Applications/Claude Swarm IDE.app"      # expect "accepted / Notarized Developer ID"
```
