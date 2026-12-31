#!/bin/bash
# Installs dist/Ephoto-mac.zip the way a person does, opens it, lets it draw a RAF in its own window, quits it, and opens it again.
# Runs on GitHub's Macs (mac-app.yml). It uses the real ~/Ephoto library, so don't run it on a Mac you edit photos on.
set -euo pipefail
cd "$(dirname "$0")/.."
site=http://127.0.0.1:8720 pics="$HOME/Pictures/ephoto-test"
say() { echo "::notice::$*"; }
wait_for() { local what="$1" n="$2"; shift 2; for _ in $(seq "$n"); do "$@" >/dev/null 2>&1 && return 0; sleep 1; done; echo "::error::Gave up waiting: $what"; return 1; }
up() { curl -fs "$site/api/ping"; }
down() { ! up && ! pgrep -xq Ephoto; }
ask() { curl -fs "$site/api/$1" | python3 -c "import json,sys; d=json.load(sys.stdin); $2"; }
photos() { ask photos 'd=d if isinstance(d, list) else d["photos"]; print(*[p["id"] for p in d])'; }
seen() { [ "$(photos | wc -w)" -eq 2 ]; }
mono() { [ "$(for i in $(photos); do ask "photos/$i/edit" 'e=d.get("edit") or d; print((e.get("bw") or {}).get("enabled", False))'; done | grep -c True)" -eq "$1" ]; }
drawn() { [ -n "$(find "$HOME/Ephoto/thumbs" -type f)" ]; }
sized() { [ "$(defaults read io.github.kbsmithpj-ai.ephoto size)" = "$1" ]; }
key() { osascript -e 'tell application "Ephoto" to activate' -e "tell application \"System Events\" to $1"; sleep 1; }

codesign --verify --deep --strict dist/Ephoto.app
lipo -info dist/Ephoto.app/Contents/MacOS/Ephoto
xcrun swiftc mac/zoom-check.swift -o dist/zoom-check && dist/zoom-check
SECONDS=0
EPHOTO_ZIP="file://$PWD/dist/Ephoto-mac.zip" bash dist/install.sh
wait_for "the first start" 400 up
say "first start, with setup: $SECONDS s"
mkdir -p "$pics" && cp samples/*.RAF "$pics/"
shasum "$pics"/* > before.txt
curl -fsS -o /dev/null -X POST "$site/api/import" -H 'content-type: application/json' -H "origin: $site" -d "{\"paths\":[\"$pics\"],\"mode\":\"add\"}"
wait_for "both photos in the library" 60 seen
sleep 2
key 'key code 124' # right arrow: the first photo
# Develop, then black and white. Ephoto ignores V until the photo is open, which takes a slow Mac longer: ask again then
saved=
for try in 1 2 3 4 5 6; do
  key 'keystroke "d"'
  sleep 9
  screencapture -x develop.png || true
  key 'keystroke "v"'
  for _ in 1 2 3 4 5; do if mono 1; then saved=1; break 2; fi; sleep 1; done
done
[ -n "$saved" ] || { echo "::error::Gave up waiting: the edit to be saved"; exit 1; }
say "the edit was saved at try $try"
if [ "$(uname -m)" = arm64 ]; then wait_for "the app's own window to draw the edited photo" 30 drawn; say "drew the edited RAF in the app's own window"
else say "drawing not checked: GitHub's Intel Macs have no graphics chip"; fi
screencapture -x mono.png || true
key 'keystroke "=" using command down' # Command + without Shift
key 'keystroke "+" using command down'
key 'keystroke "=" using command down'
sleep 3
screencapture -x bigger.png || true
wait_for "Command + to make everything bigger" 5 sized 1.5
key 'keystroke "0" using command down'
wait_for "Command 0 to bring the normal size back" 5 sized 1
key 'keystroke "-" using command down'
wait_for "Command - to make everything smaller" 5 sized 0.9
key 'keystroke "=" using command down'
for _ in 1 2 3 4; do key 'keystroke "=" using command down'; done
wait_for "the size to go up again" 5 sized 1.75
osascript -e 'tell application "Ephoto" to activate' -e 'tell application "System Events" to keystroke "v"' -e 'tell application "Ephoto" to quit'
wait_for "Ephoto and its server to stop" 20 down
SECONDS=0
open -a Ephoto
wait_for "the second start" 60 up
say "second start: $SECONDS s"
wait_for "the library to come back" 10 seen
wait_for "the change made just before quitting" 1 mono 0
sleep 3
screencapture -x bigger-again.png || true # the size is remembered
pkill -KILL -x Ephoto
wait_for "the server to stop after a crash" 20 down
shasum -c before.txt
open -a Ephoto
wait_for "the third start" 60 up
mkdir -p "$PWD/From Finder" && sips -s format jpeg mac/Ephoto.icns --out "$PWD/From Finder/Dropped.jpg" >/dev/null
xcrun swiftc mac/drop-check.swift -o dist/drop-check && dist/drop-check "$site/" "$PWD/From Finder"
[ -f "$HOME/Ephoto/Uploads/From Finder/Dropped.jpg" ]
osascript -e 'tell application "Ephoto" to quit'
wait_for "Ephoto and its server to stop again" 20 down
codesign --verify --deep --strict /Applications/Ephoto.app
say "all checks passed"
