#!/bin/bash
# Installs or updates Ephoto on a Mac. In Terminal:
#   curl -fsSL https://github.com/kbsmithpj-ai/Ephoto/releases/latest/download/install.sh | bash
# Downloaded this way, macOS opens the app without asking you to approve it in System Settings first.
set -euo pipefail
from="${EPHOTO_ZIP:-https://github.com/kbsmithpj-ai/Ephoto/releases/latest/download/Ephoto-mac.zip}"

main() {
  [ "$(uname -s)" = Darwin ] || { echo "This installs Ephoto on a Mac. For Windows and Linux see the README."; exit 1; }
  [ "$(sw_vers -productVersion | cut -d. -f1)" -ge 13 ] || { echo "Ephoto needs macOS 13 or newer."; exit 1; }
  local to=/Applications
  [ -w "$to" ] || { to="$HOME/Applications"; mkdir -p "$to"; }
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  echo "Downloading Ephoto…"
  curl -fL --progress-bar "$from" -o "$tmp/Ephoto.zip"
  ditto -x -k "$tmp/Ephoto.zip" "$tmp"
  [ -x "$tmp/Ephoto.app/Contents/MacOS/Ephoto" ] || { echo "The download is incomplete. Try again."; exit 1; }
  if pgrep -xq Ephoto; then
    echo "Closing the running Ephoto…"
    osascript -e 'quit app "Ephoto"' || true
    for _ in $(seq 40); do pgrep -xq Ephoto || break; sleep 0.5; done
  fi
  rm -rf "$to/Ephoto.app"
  mv "$tmp/Ephoto.app" "$to/"
  echo "Installed in $to. The first start downloads about 150 MB of parts, once."
  open "$to/Ephoto.app"
}
main
