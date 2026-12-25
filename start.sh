#!/usr/bin/env bash
# Starts Ephoto. The first run sets up a private copy of what it needs in .venv, next to this file; nothing else on
# the computer is changed. (Ephoto.app sets EPHOTO_PARTS to keep that copy outside the app.) Options after the file
# name go to Ephoto, for example: ./start.sh --no-browser
set -o pipefail
ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
PARTS="${EPHOTO_PARTS:-$ROOT}"
VENV="$PARTS/.venv"
PY="$VENV/bin/python"
REQ="$ROOT/requirements.txt"
STAMP="$VENV/.ephoto-installed"
LOG="$VENV/install.log"
TOOLS="$PARTS/.tools"
unset PYTHONHOME PYTHONPATH

fail() {
  printf '\n%s\n' "$@" >&2
  exit 1
}

[ -f "$REQ" ] && [ -d "$ROOT/server/ephoto" ] || fail "Some of Ephoto's files are missing next to this one." \
  "Unpack the whole Ephoto folder, then start it from inside that folder."

is_mac() { [ "$(uname -s)" = Darwin ]; }

# Python 3.10 to 3.13, able to make environments, and native on Apple silicon
suits() {
  "$1" - "$2" >/dev/null 2>&1 <<'PYTHON'
import sys, platform
ok = (3, 10) <= sys.version_info[:2] <= (3, 13) and sys.implementation.name == "cpython"
if sys.argv[1] == "arm64":
    ok = ok and platform.machine() == "arm64"
import venv, ensurepip
sys.exit(0 if ok else 1)
PYTHON
}

find_python() {
  local arch="any" v name dir found
  if is_mac && [ "$(sysctl -n hw.optional.arm64 2>/dev/null)" = 1 ]; then arch=arm64; fi
  for v in 3.13 3.12 3.11 3.10; do
    for found in "$(command -v "python$v" 2>/dev/null)" "/opt/homebrew/bin/python$v" "/usr/local/bin/python$v" \
                 "/Library/Frameworks/Python.framework/Versions/$v/bin/python$v"; do
      if [ -n "$found" ] && [ -x "$found" ] && suits "$found" "$arch"; then printf '%s' "$found"; return 0; fi
    done
  done
  for name in python3 python; do
    found="$(command -v "$name" 2>/dev/null)" || continue
    # on a Mac without developer tools, /usr/bin/python3 only pops up an installer
    if is_mac && [ "$found" = "/usr/bin/$name" ]; then continue; fi
    if suits "$found" "$arch"; then printf '%s' "$found"; return 0; fi
  done
  return 1
}

get_uv() {
  local u
  for u in "$TOOLS/uv" "$(command -v uv 2>/dev/null)"; do
    if [ -n "$u" ] && [ -x "$u" ]; then UV="$u"; return 0; fi
  done
  echo "  Python isn't on this computer yet, so Ephoto is getting its own copy (astral.sh/uv)…"
  mkdir -p "$TOOLS" && echo '*' > "$TOOLS/.gitignore"
  local script="$TOOLS/uv-install.sh"
  if command -v curl >/dev/null 2>&1; then curl -LsSf https://astral.sh/uv/install.sh -o "$script"
  elif command -v wget >/dev/null 2>&1; then wget -q https://astral.sh/uv/install.sh -O "$script"
  else return 1; fi || return 1
  UV_UNMANAGED_INSTALL="$TOOLS" sh "$script" >/dev/null 2>&1 || return 1
  UV="$TOOLS/uv"
  [ -x "$UV" ]
}

no_python() {
  fail "Ephoto needs Python 3.13 and couldn't get it by itself. Is this computer online?" \
    "You can also install Python 3.13 from https://www.python.org/downloads/ and start Ephoto again."
}

works() { [ -x "$PY" ] && "$PY" -c 'import sys; sys.exit(not (3, 10) <= sys.version_info[:2] <= (3, 13))' >/dev/null 2>&1; }

if ! works || ! cmp -s "$REQ" "$STAMP"; then
  if [ -f "$STAMP" ] && works; then echo "Updating Ephoto's parts…"
  else echo "Setting up Ephoto. This happens once, downloads about 150 MB and takes a few minutes."; fi
  UV="" base=""
  mkdir -p "$PARTS"
  if ! works; then
    [ ! -e "$VENV" ] || rm -rf "$VENV" || fail "The folder $VENV can't be replaced. Delete it, then start Ephoto again."
    if base="$(find_python)"; then
      "$base" -m venv "$VENV" >/dev/null 2>&1 || { rm -rf "$VENV"; base=""; }
    fi
    if [ -z "$base" ]; then
      get_uv || no_python
      UV_PYTHON_PREFERENCE=only-managed UV_PYTHON_INSTALL_DIR="$TOOLS/python" "$UV" venv --quiet --seed --python 3.13 "$VENV" || no_python
    fi
    works || fail "Ephoto couldn't set itself up in $PARTS." "Check that you can save files there and that the disk isn't full."
  fi
  "$PY" -m pip install --disable-pip-version-check --no-input --only-binary :all: --prefer-binary -r "$REQ" 2>&1 \
    | tee "$LOG" | while IFS= read -r line; do
        case "$line" in
          *Downloading*.whl*"("*" MB)"*) f="${line#*Downloading }"; f="${f##*/}"; echo "  downloading ${f%%-*} (${line##*\(}" ;;
          "Installing collected"*) echo "  installing…" ;;
        esac
      done
  if [ "${PIPESTATUS[0]}" -ne 0 ]; then
    if grep -qiE 'connection|resolve|timed out|network|proxy|ssl|fastapi.*from versions: none' "$LOG"; then
      why="The download didn't finish. Check the internet connection, then start Ephoto again: it carries on from here."
    elif grep -qi 'no space left' "$LOG"; then why="The disk is full. Free about 1 GB, then start Ephoto again."
    elif grep -qiE 'no matching distribution|could not find a version' "$LOG"; then
      why="One of the parts Ephoto needs isn't made for this system ($(uname -sm)). macOS 13 or newer, or a 64-bit Linux from 2019 or newer, is needed."
    else why="Installing Ephoto's parts failed."; fi
    fail "$why" "Details: $LOG"
  fi
  cp "$REQ" "$STAMP" || fail "Ephoto couldn't finish setting up. Is the disk full?"
  echo "Ready."
fi

cd "$ROOT/server" || exit 1
exec "$PY" -m ephoto "$@"
