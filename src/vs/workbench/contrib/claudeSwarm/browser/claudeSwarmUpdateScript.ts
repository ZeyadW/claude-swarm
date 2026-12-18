/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * The shell script that installs a macOS update.
 *
 * It lives on its own, with no workbench imports, so it can be run against a fake Applications
 * folder with curl, hdiutil and codesign forced to fail — see scripts/test-mac-update-script.mts.
 *
 * WHY THIS IS WRITTEN SO DEFENSIVELY (2026-09-25): the previous version joined its steps with
 * `&&` while two of them ended in `|| true`. `&&` and `||` bind equally and group left to right,
 * so a failed download or mount skipped every step up to that `|| true`, which then succeeded and
 * let the chain continue with APPNAME empty — turning `rm -rf "/Applications/$APPNAME"` into
 * `rm -rf "/Applications/"`. It deleted Chrome, Xcode, Docker and a dozen other apps before macOS
 * stopped it at Safari. Nothing here may run after a failed step, and nothing destructive may run
 * on a path that was not checked first.
 */

export interface MacUpdateScriptOptions {
	/** The DMG to download. */
	readonly dmgUrl: string;
	/** CFBundleShortVersionString the new bundle must report, or the install is refused. */
	readonly expectedVersion: string;
	/** The version being replaced; names the folder the old bundle is kept in. */
	readonly currentVersion: string;
	/** Touched when the install succeeded. */
	readonly markerFile: string;
	/** Touched when it failed. */
	readonly failFile: string;
	/**
	 * One word written at each step, so the status bar can say what is actually happening.
	 * "Installing Update..." for the whole of a download, a verify and a swap is a lie for most
	 * of the time it is shown.
	 */
	readonly stageFile: string;
}

/**
 * The Apple Developer Team that signs official builds. The updater installs only a bundle signed by
 * this team, so even a compromised release channel cannot push an app signed by anyone else.
 * A fork that publishes its own signed builds must change this to its own Team ID (and point
 * UPDATE_MANIFEST_URL in claudeSwarmAutoUpdate.ts at its own releases).
 */
export const SIGNING_TEAM_ID = '64CV9H8LH6';

/** Single-quote a value for bash: the only safe way to put a URL or a version in a script. */
function quote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function macUpdateScript(options: MacUpdateScriptOptions): string {
	const { dmgUrl, expectedVersion, currentVersion, markerFile, failFile, stageFile } = options;
	return `#!/bin/bash
# Stop at the first failure. Never let a failed step fall through to a later one.
set -euo pipefail

URL=${quote(dmgUrl)}
EXPECTED_VERSION=${quote(expectedVersion)}
CURRENT_VERSION=${quote(currentVersion)}
MARKER=${quote(markerFile)}
FAILED=${quote(failFile)}
STAGE=${quote(stageFile)}
stage() { printf '%s' "$1" > "$STAGE" 2>/dev/null || true; }
# Overridable so the failure-injection test can run against a throwaway folder
APPS="\${CLAUDE_SWARM_APPS_DIR:-/Applications}"
DMG=/tmp/ClaudeSwarmIDE-update.dmg
MNT=/tmp/ClaudeSwarmIDE-mount
LOCK=/tmp/.claude-swarm-update.lock

rm -f "$MARKER" "$FAILED" "$STAGE"

# One installer at a time. Every window runs its own updater, and two installs racing each other
# is how a half-installed app ended up being "rolled back" over a folder that was still fine.
if ! mkdir "$LOCK" 2>/dev/null; then
  echo "Another window is already installing this update."
  exit 0
fi

TARGET=""
STAGED=""
PREVIOUS=""

cleanup() {
  status=$?
  # Put the old bundle back if we died between moving it away and moving the new one in
  if [ -n "$TARGET" ] && [ -n "$PREVIOUS" ] && [ ! -e "$TARGET" ] && [ -d "$PREVIOUS" ]; then
    mv "$PREVIOUS" "$TARGET" || true
  fi
  [ -n "$STAGED" ] && [ -d "$STAGED" ] && rm -rf "$STAGED" || true
  hdiutil detach "$MNT" -quiet >/dev/null 2>&1 || true
  rmdir "$LOCK" 2>/dev/null || true
  if [ "$status" -ne 0 ]; then
    touch "$FAILED"
    echo "Update failed; nothing was replaced."
  fi
  exit $status
}
trap cleanup EXIT

echo "Downloading: $URL (this may take several minutes on slow connections)"
stage downloading
hdiutil detach "$MNT" -quiet >/dev/null 2>&1 || true
curl -fL --progress-bar -o "$DMG" "$URL"
stage mounting
mkdir -p "$MNT"
hdiutil attach "$DMG" -mountpoint "$MNT" -nobrowse -quiet

APP="$(find "$MNT" -maxdepth 1 -name '*.app' -type d | head -1)"
if [ -z "$APP" ]; then
  echo "The disk image holds no application."
  exit 1
fi
APPNAME="$(basename "$APP")"
# Refuse anything that is not a plainly named bundle: everything below deletes by this name
case "$APPNAME" in
  *.app) ;;
  *) echo "Unexpected bundle name: $APPNAME"; exit 1 ;;
esac
case "$APPNAME" in
  */*|.|..|'') echo "Unsafe bundle name: $APPNAME"; exit 1 ;;
esac

TARGET="$APPS/\${APPNAME:?}"
STAGED="$APPS/\${APPNAME:?}.update-new"
PREVIOUS="$APPS/\${APPNAME:?}.update-old"
if [ ! -d "$TARGET" ]; then
  echo "Not installed in $APPS — nothing to update."
  exit 1
fi

# Build the new copy alongside the old one and check it BEFORE anything is moved, so a bad
# download can never leave the Mac without a working app.
stage copying
rm -rf "\${STAGED:?}" "\${PREVIOUS:?}"
ditto "$APP" "$STAGED"
xattr -d com.apple.quarantine "$STAGED" >/dev/null 2>&1 || true
stage verifying
codesign --verify --deep --strict "$STAGED"
# Valid is not enough: it must be OUR signature. Any Developer ID passes the check above.
if ! codesign --verify -R=${quote(`anchor apple generic and certificate leaf[subject.OU] = "${SIGNING_TEAM_ID}"`)} "$STAGED"; then
  echo "The download is not signed by the expected developer (team ${SIGNING_TEAM_ID})."
  exit 1
fi
VERSION="$(plutil -extract CFBundleShortVersionString raw -o - "$STAGED/Contents/Info.plist")"
if [ "$VERSION" != "$EXPECTED_VERSION" ]; then
  echo "The download says it is $VERSION, not $EXPECTED_VERSION."
  exit 1
fi

# Swap: the old bundle is moved aside, never deleted before the new one is in place.
stage installing
mv "$TARGET" "$PREVIOUS"
mv "$STAGED" "$TARGET"
STAGED=""

# Keep the replaced version, so a bad release can be put back by hand
BACKUP="$HOME/.claude-swarm/update-backup/$CURRENT_VERSION"
mkdir -p "$HOME/.claude-swarm/update-backup"
rm -rf "\${BACKUP:?}"
mv "$PREVIOUS" "$BACKUP" || { ditto "$PREVIOUS" "$BACKUP"; rm -rf "\${PREVIOUS:?}"; }
PREVIOUS=""

stage finishing
hdiutil detach "$MNT" -quiet >/dev/null 2>&1 || true
rm -f "$DMG"
echo "Install complete. Click Restart Now to apply."
touch "$MARKER"
`;
}
