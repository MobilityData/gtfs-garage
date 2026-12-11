"""Application factory."""

from __future__ import annotations

import os
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from importlib import resources
from pathlib import Path

from fastapi import FastAPI, Response
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, HTMLResponse
from fastapi.staticfiles import StaticFiles

from gtfs_garage import __version__
from gtfs_garage_core.feed import GtfsLoadError
from gtfs_garage_core.tools.validator.install import ValidatorInstall
from gtfs_garage_core.workspace import Workspace, cache_root
from gtfs_garage.server.demo_feeds import DemoFeeds
from gtfs_garage.server.routes import demo_router, router
from gtfs_garage.server.state import FeedRegistry
from gtfs_garage.server.validation import ValidationService

BUILD_COMMAND = "cd web && yarn install && yarn build"

# Released wheels carry the built frontend, but a source checkout does not: the
# build output is not in version control. Say so plainly instead of failing with
# a missing-directory error.
FRONTEND_MISSING_PAGE = f"""<!doctype html>
<html><head><meta charset="utf-8"><title>GTFS Garage</title></head>
<body style="font-family: system-ui, sans-serif; max-width: 40rem; margin: 4rem auto; line-height: 1.5">
<h1>The frontend has not been built</h1>
<p>The API is running, but there is no interface to serve. From a source checkout, build it:</p>
<pre style="background:#f4f4f5;padding:1rem;border-radius:6px">{BUILD_COMMAND}</pre>
<p>Then reload this page. Installed releases include the built interface already.</p>
</body></html>
"""


def _slot_to_reopen(workspace: Workspace, wanted: str) -> str:
    """Which stored feed `--reopen` meant.

    Raises `GtfsLoadError` rather than starting empty: someone who asked for a
    feed and silently got none would browse the wrong thing, or nothing, without
    being told why.
    """
    if wanted != REOPEN_LATEST:
        return wanted
    latest = workspace.latest()
    if latest is None:
        raise GtfsLoadError(f"No feed in {workspace.path} to reopen.")
    return latest.id


def _open_startup_feed(registry: FeedRegistry, slot_id: str) -> None:
    """Open the feed the workdir names, without making it a condition of starting.

    Unlike `--reopen`, nobody asked for this feed on this run: it is a stored
    preference. So a slot that turns out to be unreadable between being listed
    and being opened leaves the server up with no feed, where the interface
    offers the workdir like it does on any empty start - rather than refusing
    to start over a choice made some other day.
    """
    try:
        registry.reopen(slot_id)
    except GtfsLoadError:
        return
    finally:
        registry.finish_load()


def _keep_from_env() -> int | None:
    """GTFS_GARAGE_WORKDIR_KEEP, when it says something a count can be made of."""
    raw = os.environ.get(WORKDIR_KEEP_ENV_VAR)
    try:
        return int(raw) if raw else None
    except ValueError:
        return None


def web_root() -> Path:
    """Directory holding the built frontend, resolved from the installed package."""
    return Path(str(resources.files("gtfs_garage").joinpath("web")))


def frontend_is_built() -> bool:
    return (web_root() / "index.html").is_file()


DEFAULT_BASEMAP = "openfreemap"
BASEMAP_ENV_VAR = "GTFS_GARAGE_BASEMAP"
FEED_ENV_VAR = "GTFS_GARAGE_FEED"
NO_PARQUET_ENV_VAR = "GTFS_GARAGE_NO_PARQUET"
WORKDIR_ENV_VAR = "GTFS_GARAGE_WORKDIR"
WORKDIR_KEEP_ENV_VAR = "GTFS_GARAGE_WORKDIR_KEEP"
REOPEN_ENV_VAR = "GTFS_GARAGE_REOPEN"
NO_REOPEN_ENV_VAR = "GTFS_GARAGE_NO_REOPEN"
QUALITY_ENV_VAR = "GTFS_GARAGE_QUALITY"
TOUR_STUDIO_ENV_VAR = "GTFS_GARAGE_TOUR_STUDIO"

REOPEN_LATEST = "latest"


def create_app(
    feed_path: str | None = None,
    basemap: str | None = None,
    optimise: bool | None = None,
    workdir: str | None = None,
    workdir_keep: int | None = None,
    reopen: str | None = None,
    open_startup: bool | None = None,
    quality: bool | None = None,
    tour_studio: bool | None = None,
) -> FastAPI:
    """Build an app, optionally with a feed already loaded.

    A factory rather than a module-level instance so tests can create isolated
    apps, each with their own feed.

    `basemap` names a preset the interface knows ("openfreemap", "esri", "osm",
    "carto", "none"), or gives a raster tile template or vector style URL. It
    falls back to the GTFS_GARAGE_BASEMAP environment variable.

    `optimise` rewrites the feed as Parquet at load; see `GtfsFeed`. Falls back
    to GTFS_GARAGE_NO_PARQUET being unset.

    `workdir` is where every file this server writes goes, and naming one keeps
    it: feeds stay put between runs and can be reopened from it. Without one the
    server takes a directory of its own under the platform cache and removes it
    on the way out. `workdir_keep` is how many feeds such a directory holds
    before the oldest is dropped.

    `reopen` serves a feed the workdir already holds instead of opening one from
    source: a slot id, or `"latest"` for the most recent that can be reopened.
    Ignored when `feed_path` names a feed, which is the more specific request.

    `quality` turns on the Quality screen and validating the open feed. Off by
    default. Falls back to GTFS_GARAGE_QUALITY being set.

    `tour_studio` turns on the Tour Studio and saving or removing tours and
    demos, which writes to the workdir; it implies `quality`. Off by default,
    for whoever writes tours. Falls back to GTFS_GARAGE_TOUR_STUDIO being set.

    `open_startup` is whether to honour the feed the workdir itself names as the
    one to open at startup - what the options menu sets. True by default, and
    only consulted when neither `feed_path` nor `reopen` said what to open.

    Every argument falls back to an environment variable so this works as a
    uvicorn factory, which is what `--reload` needs and so what the dev loop
    uses - it calls this with no arguments at all.
    """
    if optimise is None:
        optimise = not os.environ.get(NO_PARQUET_ENV_VAR)
    workspace = Workspace.resolve(
        workdir or os.environ.get(WORKDIR_ENV_VAR) or None,
        workdir_keep if workdir_keep is not None else _keep_from_env(),
    )
    registry = FeedRegistry(optimise=optimise, workspace=workspace)
    demo_feeds = DemoFeeds(workspace, optimise=optimise)
    feed_path = feed_path or os.environ.get(FEED_ENV_VAR) or None

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        yield
        # Stop a running validator first: its java would outlive the server.
        app.state.validation.shutdown()
        registry.close()  # release the DuckDB connection and any uploaded files
        demo_feeds.close()

    app = FastAPI(title="GTFS Garage", version=__version__, lifespan=lifespan)
    # GeoJSON is repetitive text and compresses roughly sevenfold, which is the
    # difference between a large feed's map arriving and the tab dying.
    app.add_middleware(GZipMiddleware, minimum_size=1024)
    app.state.feeds = registry
    app.state.demo_feeds = demo_feeds
    app.state.workspace = workspace
    app.state.basemap = basemap or os.environ.get(BASEMAP_ENV_VAR) or DEFAULT_BASEMAP
    if quality is None:
        quality = bool(os.environ.get(QUALITY_ENV_VAR))
    if tour_studio is None:
        tour_studio = bool(os.environ.get(TOUR_STUDIO_ENV_VAR))
    app.state.tour_studio = tour_studio
    # The studio writes tours for the Quality screen, so it needs that too.
    app.state.quality = quality or tour_studio
    # Runs gtfs-validator on the open feed; its routes answer only with quality on.
    app.state.validation = ValidationService(registry, ValidatorInstall(cache_root() / "validator"))

    reopen = reopen or os.environ.get(REOPEN_ENV_VAR) or None
    if open_startup is None:
        open_startup = not os.environ.get(NO_REOPEN_ENV_VAR)
    if feed_path:
        registry.load(feed_path)
        # A feed named on the command line finishes before the server accepts a
        # request, so nothing is in progress by the time anyone can ask.
        registry.finish_load()
    elif reopen:
        registry.reopen(_slot_to_reopen(workspace, reopen))
        registry.finish_load()
    elif open_startup and (startup := workspace.startup_feed()):
        _open_startup_feed(registry, startup)

    app.include_router(router)
    # Demo feeds answer the same reading API beside the server's own feed; see server/demo_feeds.py.
    app.include_router(demo_router, prefix="/demos/{demo_id}", include_in_schema=False)

    static_root = web_root()
    if static_root.is_dir():
        app.mount("/static", StaticFiles(directory=static_root), name="static")

    # response_model=None: the return type is a union of Response subclasses,
    # which FastAPI would otherwise try to turn into a response model.
    # The Tour Studio is the same page, which reads its path to know it is the studio.
    @app.get("/", include_in_schema=False, response_model=None)
    def index() -> Response:
        if not frontend_is_built():
            return HTMLResponse(FRONTEND_MISSING_PAGE, status_code=503)
        # Asked for again on every visit: the page names the build's scripts,
        # and a browser that kept an old copy would run an old build.
        return FileResponse(static_root / "index.html", headers={"Cache-Control": "no-cache"})

    @app.get("/studio", include_in_schema=False, response_model=None)
    def studio() -> Response:
        if not app.state.tour_studio:
            return HTMLResponse("The Tour Studio is off: start the server with --tour-studio.", status_code=404)
        return index()

    return app
