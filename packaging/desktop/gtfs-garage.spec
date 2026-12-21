# PyInstaller recipe for the desktop app on macOS, Windows and Linux.
# Run through scripts/package-desktop.sh, which builds the interface first.
import shutil
import sys
import tempfile
from importlib import resources
from pathlib import Path

from PyInstaller.utils.hooks import collect_data_files, collect_submodules

from gtfs_garage import __version__

ICONS = Path(SPECPATH) / "icon"
MACOS = sys.platform == "darwin"
WINDOWS = sys.platform.startswith("win")

datas = collect_data_files("gtfs_garage") + collect_data_files("gtfs_garage_core")
if MACOS:
    # The standard macOS About panel shows a file named Credits.html at the top
    # of the app's Resources; the same text serves Help > About elsewhere.
    staging = Path(tempfile.mkdtemp())
    shutil.copy(resources.files("gtfs_garage.desktop").joinpath("credits.html"), staging / "Credits.html")
    datas.append((str(staging / "Credits.html"), "."))

# tippecanoe builds the map tiles. Its wheel carries the program as a file,
# not a module, so it is collected by hand, with the libraries auditwheel put
# beside it on Linux. There is no Windows build: the map draws from the feed.
binaries = []
if not WINDOWS:
    import tippecanoe

    package = Path(tippecanoe.__file__).parent
    binaries.append((str(package / "bin" / "tippecanoe"), "tippecanoe/bin"))
    libs = package.parent / "tippecanoe.libs"
    if libs.is_dir():
        binaries += [(str(lib), "tippecanoe.libs") for lib in libs.iterdir()]

hiddenimports = (
    collect_submodules("uvicorn")
    + collect_submodules("gtfs_garage_core")
    # gtfs_garage.core is an alias module that registers gtfs_garage_core's
    # submodules under the old name at import; it has no files of its own.
    + collect_submodules("gtfs_garage", filter=lambda name: not name.startswith("gtfs_garage.core"))
)
if not (MACOS or WINDOWS):
    hiddenimports += ["webview.platforms.qt", "qtpy"]

a = Analysis(
    ["launch.py"],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    excludes=["tkinter", "pytest", "playwright", "linkml"],
)
pyz = PYZ(a.pure)
exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    # A name with a space is awkward to run from a Linux shell.
    name="GTFS Garage" if (MACOS or WINDOWS) else "gtfs-garage",
    console=False,
    icon=str(ICONS / ("gtfs-garage.icns" if MACOS else "gtfs-garage.ico")),
)
coll = COLLECT(exe, a.binaries, a.datas, name="GTFS Garage" if (MACOS or WINDOWS) else "gtfs-garage")
if MACOS:
    app = BUNDLE(
        coll,
        name="GTFS Garage.app",
        icon=str(ICONS / "gtfs-garage.icns"),
        bundle_identifier="org.mobilitydata.gtfs-garage",
        version=__version__,
        info_plist={
            "NSHighResolutionCapable": True,
            "LSMinimumSystemVersion": "12.0",
            "NSHumanReadableCopyright": "Copyright 2026 MobilityData. Apache License 2.0.",
        },
    )
