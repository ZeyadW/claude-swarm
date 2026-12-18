#!/bin/bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
INSTALL_DIR="$HOME/Library/Application Support/UniversalClipboardFix"
AGENT_DIR="$HOME/Library/LaunchAgents"
LOG_DIR="$HOME/Library/Logs"
# Keep an existing installation's label so upgrading never starts a second
# watcher against the same pasteboard.
LABEL="com.kalemna.uclipfix"
if [ -f "$AGENT_DIR/com.zeyad.uclipfix.plist" ]; then
  LABEL="com.zeyad.uclipfix"
fi

mkdir -p "$INSTALL_DIR" "$AGENT_DIR" "$LOG_DIR"
cp "$ROOT_DIR/uclipfix.swift" "$INSTALL_DIR/uclipfix.swift"
swiftc -O -o "$INSTALL_DIR/uclipfix" "$INSTALL_DIR/uclipfix.swift"

PLIST="$AGENT_DIR/$LABEL.plist"
cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$INSTALL_DIR/uclipfix</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$LOG_DIR/uclipfix.log</string>
  <key>StandardErrorPath</key><string>$LOG_DIR/uclipfix.log</string>
</dict></plist>
EOF
plutil -lint "$PLIST" >/dev/null

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "Installed $LABEL; log: $LOG_DIR/uclipfix.log"
