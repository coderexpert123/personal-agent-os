#!/bin/bash
# Builds "Live Mode.app" and puts it in ~/Applications. Run it again after a change here; the permissions stay,
# because the app is signed with the same certificate each time (macOS ties a permission to the signature).
#   [PA_HOME=~/.pa] [PORT=8787] mac/build.sh
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
home="${PA_HOME:-$HOME/.pa}"
port="${PORT:-8787}"
python="$(command -v python3.12 || command -v python || command -v python3)"
python="$("$python" -c 'import sys; print(sys.executable)')"
app="$HOME/Applications/Live Mode.app"
keep="$home/live-mode"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$keep" "$HOME/Applications"
chmod 700 "$keep"

new="$work/Live Mode.app/Contents"
mkdir -p "$new/MacOS" "$new/Resources"
swiftc -O -parse-as-library -target "$(uname -m)-apple-macos14.2" "$here/LiveMac.swift" -o "$new/MacOS/LiveMac"
"$python" - "$new" "$python" "$here/live_mac.py" "$home" "$port" <<'PY'
import json, plistlib, sys
new, python, script, home, port = sys.argv[1:]
json.dump({"python": python, "script": script, "home": home, "port": int(port)}, open(new + "/Resources/setup.json", "w"))
plistlib.dump({
    "CFBundleName": "Live Mode", "CFBundleDisplayName": "Live Mode", "CFBundleIdentifier": "app.pa.livemode", "CFBundleExecutable": "LiveMac",
    "CFBundlePackageType": "APPL", "CFBundleShortVersionString": "1.0", "CFBundleVersion": "1", "LSMinimumSystemVersion": "14.2", "LSUIElement": True,
    "NSMicrophoneUsageDescription": "Live mode hears what you ask while it is on.",
}, open(new + "/Info.plist", "wb"))
PY

# A certificate of its own, in a keychain of its own: nothing is added to the login keychain.
chain="$keep/signing.keychain-db"
if [ ! -f "$chain" ]; then
  (umask 077; openssl rand -hex 24 > "$keep/signing.pass")
  pass="$(cat "$keep/signing.pass")"
  /usr/bin/openssl req -x509 -newkey rsa:2048 -nodes -days 7300 -keyout "$work/key.pem" -out "$work/cert.pem" -subj "/CN=PA Live Mode" \
    -addext "keyUsage=critical,digitalSignature" -addext "extendedKeyUsage=critical,codeSigning" 2>/dev/null
  /usr/bin/openssl pkcs12 -export -inkey "$work/key.pem" -in "$work/cert.pem" -out "$work/id.p12" -passout "pass:$pass"
  security create-keychain -p "$pass" "$chain"
  security set-keychain-settings "$chain"
  security import "$work/id.p12" -k "$chain" -P "$pass" -T /usr/bin/codesign >/dev/null
  security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$pass" "$chain" >/dev/null
fi
security unlock-keychain -p "$(cat "$keep/signing.pass")" "$chain"
id="$(security find-identity -p codesigning "$chain" | awk '/PA Live Mode/ {print $2; exit}')"
# codesign finds a certificate only in the listed keychains: listed for the signing alone, then the list is put back.
listed=()
while IFS= read -r line; do listed+=("$line"); done < <(security list-keychains -d user | sed -E 's/^ *"(.*)"$/\1/')
trap 'security list-keychains -d user -s "${listed[@]}"; rm -rf "$work"' EXIT
security list-keychains -d user -s "${listed[@]}" "$chain"
codesign --force --keychain "$chain" --sign "$id" "$work/Live Mode.app"
codesign --verify --strict "$work/Live Mode.app"

pkill -x LiveMac 2>/dev/null && sleep 1 || true
rm -rf "$app"
mv "$work/Live Mode.app" "$app"
echo "Installed: $app"
