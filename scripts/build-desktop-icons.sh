#!/bin/bash

#
# Regenerates the desktop app's icons from packaging/desktop/icon/gtfs-garage.svg.
# The outputs are committed, so building the app never needs this; run it after
# editing the SVG.
#
# Writes:
#   packaging/desktop/icon/gtfs-garage.icns   macOS app icon
#   packaging/desktop/icon/gtfs-garage.ico    Windows executable icon
#   src/gtfs_garage/desktop/gtfs-garage.png   window icon on Windows and Linux
#
# Needs the cairo library (macOS: brew install cairo; Debian/Ubuntu: libcairo2).
#
# Usage:
#   build-desktop-icons.sh
#

source "$(dirname -- "$0")/_common.sh"
ensure_python dev

step "Installing the icon renderers"
pip install --quiet cairosvg pillow || die "could not install cairosvg and pillow"

# Homebrew's cairo is not on the default library path on Apple silicon.
if [ -d /opt/homebrew/lib ]; then
    export DYLD_FALLBACK_LIBRARY_PATH="/opt/homebrew/lib${DYLD_FALLBACK_LIBRARY_PATH:+:$DYLD_FALLBACK_LIBRARY_PATH}"
fi

step "Rendering the icons"
python - <<'PY'
import io

import cairosvg
from PIL import Image

source = "packaging/desktop/icon/gtfs-garage.svg"


def render(size: int) -> Image.Image:
    png = cairosvg.svg2png(url=source, output_width=size, output_height=size)
    return Image.open(io.BytesIO(png)).convert("RGBA")


largest = render(1024)
largest.save("packaging/desktop/icon/gtfs-garage.icns")
largest.save("packaging/desktop/icon/gtfs-garage.ico", sizes=[(s, s) for s in (16, 24, 32, 48, 64, 128, 256)])
render(256).save("src/gtfs_garage/desktop/gtfs-garage.png")
PY
step "Done"
