#!/bin/bash

#
# Builds the desktop app for the computer it runs on, the same way CI does: the
# interface, a Python environment with the package and its 'desktop' extra, the
# PyInstaller bundle, the release file, and a self-test of the packaged app.
# CI runs this script on macOS, Windows and Linux, so a local run is the way to
# try a change to the app before pushing it.
#
# Usage:
#   package-desktop.sh [options]
#
# Options:
#   --skip-frontend   : Use the interface already in src/gtfs_garage/web. (optional)
#   --no-self-test    : Do not run the packaged app's self-test. (optional)
#   --ui-test         : Also open the packaged app's window, click through it,
#                       close it and fail if it crashes. Uses xvfb-run on Linux
#                       without a display. (optional)
#   --open            : Open the built app when done (macOS only). (optional)
#   --help            : Display this help content.
#
# Output:
#   build/desktop/release/GTFS-Garage-<version>-<os>-<arch>.<dmg|zip|tar.gz>
#
# On macOS the app is signed when APPLE_SIGNING_IDENTITY names a Developer ID
# in the keychain, and the disk image is notarized when APPLE_ID, APPLE_TEAM_ID
# and APPLE_APP_PASSWORD (an app-specific password) are set too. Without them it
# is unsigned. APPLE_SIGNING_KEYCHAIN names a keychain to sign from that is not
# in the search list.
#
# The environment lives in .venv-desktop, apart from .venv, so PyInstaller and
# the Linux Qt wheels stay out of the everyday development environment.
#

set -euo pipefail

REPO_ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." >/dev/null 2>&1 && pwd -P)"
cd "$REPO_ROOT"

YELLOW='\033[1;33m'
RED='\033[0;31m'
NC='\033[0m'
step() { printf "${YELLOW}==>${NC} %s\n" "$1" >&2; }
die() { printf "${RED}error:${NC} %s\n" "$1" >&2; exit 1; }

skip_frontend=false
self_test=true
ui_test=false
open_app=false
while [ $# -gt 0 ]; do
    case "$1" in
        --skip-frontend) skip_frontend=true ;;
        --no-self-test) self_test=false ;;
        --ui-test) ui_test=true ;;
        --open) open_app=true ;;
        --help) awk 'NR > 2 && /^#/ { sub(/^# ?/, ""); print; next } NR > 2 { exit }' "$0"; exit 0 ;;
        *) die "unknown option: $1 (see --help)" ;;
    esac
    shift
done

case "$(uname -s)" in
    Darwin) os=macos ;;
    MINGW* | MSYS* | CYGWIN*) os=windows ;;
    *) os=linux ;;
esac

VENV="$REPO_ROOT/.venv-desktop"
BUILD="$REPO_ROOT/build/desktop"
RELEASE="$BUILD/release"

if [ "$skip_frontend" = false ]; then
    command -v yarn >/dev/null 2>&1 || die "yarn is required to build the interface"
    step "Building the interface"
    (cd web && yarn install --frozen-lockfile && yarn build) >&2
fi
[ -f src/gtfs_garage/web/index.html ] || die "the interface is not built; run without --skip-frontend"

if [ ! -d "$VENV" ]; then
    step "Creating .venv-desktop"
    python3 -m venv "$VENV" 2>/dev/null || python -m venv "$VENV" || die "could not create $VENV"
fi
if [ "$os" = windows ]; then PY="$VENV/Scripts/python.exe"; else PY="$VENV/bin/python"; fi

# Installed, not editable, so the bundle gets exactly the files the wheel ships.
# The core comes from core/ in the same command, so the exact version
# gtfs-garage pins is met from this checkout rather than looked up on PyPI.
step "Installing the package with its 'desktop' dependencies"
"$PY" -m pip install --quiet --upgrade pip
"$PY" -m pip install --quiet --force-reinstall --no-deps ./core .
"$PY" -m pip install --quiet ./core ".[desktop]"

step "Packaging with PyInstaller"
rm -rf "$BUILD/dist"
"$PY" -m PyInstaller --noconfirm --log-level WARN \
    --distpath "$BUILD/dist" --workpath "$BUILD/work" packaging/desktop/gtfs-garage.spec

case "$os" in
    macos) app="$BUILD/dist/GTFS Garage.app"; binary="$app/Contents/MacOS/GTFS Garage" ;;
    windows) app="$BUILD/dist/GTFS Garage"; binary="$app/GTFS Garage.exe" ;;
    linux) app="$BUILD/dist/gtfs-garage"; binary="$app/gtfs-garage" ;;
esac
[ -x "$binary" ] || [ -f "$binary" ] || die "PyInstaller did not produce $binary"

# Signed before the self-test, so the test runs the app as users will get it.
# Inside out: each library PyInstaller bundled, then the app. `codesign --deep`
# leaves those libraries without the hardened runtime, and notarization rejects
# any binary that lacks it.
sign() {
    codesign --force --timestamp --options runtime ${keychain_args[@]+"${keychain_args[@]}"} --sign "$APPLE_SIGNING_IDENTITY" "$@"
}
keychain_args=()
if [ -n "${APPLE_SIGNING_KEYCHAIN:-}" ]; then keychain_args=(--keychain "$APPLE_SIGNING_KEYCHAIN"); fi
if [ "$os" = macos ] && [ -n "${APPLE_SIGNING_IDENTITY:-}" ]; then
    step "Signing with $APPLE_SIGNING_IDENTITY"
    find "$app/Contents" -type f ! -path "$binary" -print0 | while IFS= read -r -d '' file; do
        if file -b "$file" | grep -q "^Mach-O"; then sign "$file"; fi
    done
    sign --entitlements packaging/desktop/entitlements.plist "$app"
    codesign --verify --deep --strict "$app"
fi

if [ "$self_test" = true ]; then
    step "Self-testing the packaged app"
    "$binary" --self-test "$REPO_ROOT/tests/data/mini-gtfs" || die "the packaged app failed its self-test"
fi

# A crash while closing shows only in the exit status, so a run whose steps all
# passed still fails if the app does not exit cleanly.
if [ "$ui_test" = true ]; then
    step "UI-testing the packaged app"
    runner=()
    if [ "$os" = linux ] && [ -z "${DISPLAY:-}" ]; then
        command -v xvfb-run >/dev/null 2>&1 || die "the UI test needs a display or xvfb-run"
        runner=(xvfb-run -a -s "-screen 0 1600x1000x24")
        # Chromium blocklists the software renderer a virtual display has, which
        # leaves the map without WebGL.
        export QTWEBENGINE_CHROMIUM_FLAGS="${QTWEBENGINE_CHROMIUM_FLAGS:-} --ignore-gpu-blocklist"
    fi
    # The app writes its own output to app_log, since on Windows it has no
    # console; log holds what is printed around it. Two files, because Windows
    # does not append two writers to one file.
    log="$BUILD/ui-test.log"
    app_log="$BUILD/ui-test-app.log"
    rm -f "$log" "$app_log"
    export GTFS_GARAGE_UI_TEST_LOG="$app_log"
    [ "$os" = windows ] && GTFS_GARAGE_UI_TEST_LOG=$(cygpath -w "$app_log")
    status=0
    if [ "$os" = windows ]; then
        # Git Bash shortens a Windows exit status to one byte, which hides the
        # reason a native failure gives; PowerShell reports all of it.
        UI_TEST_EXE=$(cygpath -w "$binary") UI_TEST_FEED=$(cygpath -w "$REPO_ROOT/tests/data/explore-gtfs") \
            powershell.exe -NoProfile -NonInteractive -Command '
                $p = Start-Process -FilePath $env:UI_TEST_EXE -ArgumentList "--ui-test", $env:UI_TEST_FEED -Wait -PassThru
                if ($p.ExitCode -eq 0) { exit 0 }
                "exit code 0x{0:X8}" -f $p.ExitCode
                Get-WinEvent -FilterHashtable @{LogName = "Application"; Level = 1, 2; StartTime = $p.StartTime} `
                    -ErrorAction SilentlyContinue | Format-List TimeCreated, ProviderName, Message
                exit 1' >>"$log" 2>&1 || status=$?
    else
        ${runner[@]+"${runner[@]}"} "$binary" --ui-test "$REPO_ROOT/tests/data/explore-gtfs" >>"$log" 2>&1 || status=$?
    fi
    unset GTFS_GARAGE_UI_TEST_LOG
    for file in "$app_log" "$log"; do
        [ -f "$file" ] && cat "$file" >&2
    done
    [ "$status" = 0 ] || die "the packaged app failed its UI test or did not exit cleanly (exit status $status)"
fi

# The updater picks its download by this suffix, so both come from one place.
version=$("$PY" -c "import gtfs_garage; print(gtfs_garage.__version__)")
suffix=$("$PY" -c "from gtfs_garage.desktop.updates import asset_suffix; print(asset_suffix())")
out="$RELEASE/GTFS-Garage-$version-$suffix"
rm -rf "$RELEASE"
mkdir -p "$RELEASE"

step "Writing $(basename "$out")"
case "$os" in
    macos)
        staging="$BUILD/dmg"
        rm -rf "$staging" && mkdir -p "$staging"
        cp -R "$app" "$staging/"
        ln -s /Applications "$staging/Applications"
        # hdiutil fails now and then with "Resource busy"; a retry clears it.
        for attempt in 1 2 3; do
            hdiutil create -volname "GTFS Garage" -srcfolder "$staging" -ov -format UDZO "$out" >/dev/null && break
            [ "$attempt" = 3 ] && die "could not create the disk image"
            sleep 5
        done
        if [ -n "${APPLE_SIGNING_IDENTITY:-}" ]; then
            codesign --timestamp ${keychain_args[@]+"${keychain_args[@]}"} --sign "$APPLE_SIGNING_IDENTITY" "$out"
            if [ -n "${APPLE_ID:-}" ] && [ -n "${APPLE_TEAM_ID:-}" ] && [ -n "${APPLE_APP_PASSWORD:-}" ]; then
                step "Notarizing (this can take several minutes)"
                result=$(xcrun notarytool submit "$out" --wait --output-format json \
                    --apple-id "$APPLE_ID" --team-id "$APPLE_TEAM_ID" --password "$APPLE_APP_PASSWORD") || true
                status=$(printf '%s' "$result" | plutil -extract status raw -o - - 2>/dev/null || true)
                if [ "$status" != "Accepted" ]; then
                    id=$(printf '%s' "$result" | plutil -extract id raw -o - - 2>/dev/null || true)
                    [ -n "$id" ] && xcrun notarytool log "$id" \
                        --apple-id "$APPLE_ID" --team-id "$APPLE_TEAM_ID" --password "$APPLE_APP_PASSWORD" >&2 || true
                    die "notarization ended with status '${status:-unknown}'"
                fi
                xcrun stapler staple "$out"
            else
                step "Signed but not notarized: APPLE_ID, APPLE_TEAM_ID or APPLE_APP_PASSWORD is missing"
            fi
        fi
        ;;
    windows)
        "$PY" -c "import shutil, sys; shutil.make_archive(sys.argv[1], 'zip', sys.argv[2], 'GTFS Garage')" \
            "${out%.zip}" "$BUILD/dist"
        ;;
    linux)
        tar -czf "$out" -C "$BUILD/dist" gtfs-garage
        ;;
esac

echo "$out"
if [ "$open_app" = true ] && [ "$os" = macos ]; then
    open "$app"
fi
