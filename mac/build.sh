#!/bin/bash
# Makes dist/Ephoto.app and dist/Ephoto-mac.zip. Runs on a Mac with Apple's command line tools (GitHub does it, see mac-app.yml).
set -euo pipefail
cd "$(dirname "$0")/.."
version="$(sed -n 's/^__version__ = "\(.*\)"/\1/p' server/ephoto/__init__.py)"
app=dist/Ephoto.app
rm -rf dist
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources/program/server"
for arch in arm64 x86_64; do
  xcrun swiftc -O -target "$arch-apple-macos13.0" mac/Ephoto.swift -o "dist/$arch"
done
lipo -create dist/arm64 dist/x86_64 -output "$app/Contents/MacOS/Ephoto"
sed "s/VERSION/$version/" mac/Info.plist > "$app/Contents/Info.plist"
cp mac/Ephoto.icns "$app/Contents/Resources/"
cp start.sh requirements.txt "$app/Contents/Resources/program/"
rsync -a --exclude __pycache__ server/ephoto "$app/Contents/Resources/program/server/"
codesign --force --sign - "$app"
ditto -c -k --keepParent "$app" dist/Ephoto-mac.zip
cp mac/install.sh dist/
