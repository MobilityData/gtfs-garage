"""HTTP layer: validates input, delegates to gtfs_garage.core, translates the
core's errors into status codes. No SQL here.
"""

from __future__ import annotations

import json
from collections.abc import Callable, Iterator
from dataclasses import asdict
from datetime import date
from contextlib import contextmanager
from typing import Any, Optional

from fastapi import APIRouter, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.responses import FileResponse, Response, StreamingResponse

from gtfs_garage import __version__
from gtfs_garage.quality import demos as demo_store
from gtfs_garage.quality import saved_guides
from gtfs_garage.quality.guides import GuideError
from gtfs_garage_core import geojson as geojson_builders
from gtfs_garage_core.feed import GtfsFeed, GtfsLoadError
from gtfs_garage_core.network import (
    UnknownDirectionError,
    UnknownRouteError,
    route_detail,
    route_list,
    route_timetable,
)
from gtfs_garage_core.overview import feed_overview
from gtfs_garage_core.queries import (
    UnknownColumnError,
    UnknownTableError,
    distinct_values,
    query_table,
    missing_files,
    table_summaries,
)
from gtfs_garage_core.service import NoCalendarError, calendar_summary
from gtfs_garage_core.workspace import DEMO_KIND
from gtfs_garage_gen.models.calendar_response import CalendarResponse
from gtfs_garage_gen.models.config_response import ConfigResponse
from gtfs_garage_gen.models.demo import Demo
from gtfs_garage_gen.models.demo_list_response import DemoListResponse
from gtfs_garage_gen.models.demo_tables_response import DemoTablesResponse
from gtfs_garage_gen.models.distinct_response import DistinctResponse
from gtfs_garage_gen.models.save_guide_request import SaveGuideRequest
from gtfs_garage_gen.models.saved_guide import SavedGuide
from gtfs_garage_gen.models.saved_guide_list_response import SavedGuideListResponse
from gtfs_garage_gen.models.load_progress import LoadProgress
from gtfs_garage_gen.models.map_status import MapStatus
from gtfs_garage_gen.models.overview_response import OverviewResponse
from gtfs_garage_gen.models.page_response import PageResponse
from gtfs_garage_gen.models.route_detail_response import RouteDetailResponse
from gtfs_garage_gen.models.route_list_response import RouteListResponse
from gtfs_garage_gen.models.timetable_response import TimetableResponse
from gtfs_garage_gen.models.startup_feed_request import StartupFeedRequest
from gtfs_garage_gen.models.tables_response import TablesResponse
from gtfs_garage_gen.models.workspace_response import WorkspaceResponse
from gtfs_garage.server.demo_feeds import UnknownDemoError
from gtfs_garage.server.state import MAP_READY, FeedRecord, FeedRegistry, NoFeedLoadedError, map_dir
from gtfs_garage.server.validation import ValidationBusy, ValidationService, ValidationUnavailable
from gtfs_garage_gen.models.validation_job import ValidationJob
from gtfs_garage_gen.models.validation_run_list import ValidationRunList
from gtfs_garage_gen.models.validation_run_request import ValidationRunRequest
from gtfs_garage_gen.models.validation_status import ValidationStatus

router = APIRouter(prefix="/api")


def _registry(request: Request) -> FeedRegistry:
    """The registry this request reads: the server's own, or a demo's under /demos/{demo_id}/."""
    # By the prefix, not the parameter: /api/quality/demos/{demo_id} names a
    # demo too, and is about the demo, not served from its feed.
    demo_id = request.path_params.get("demo_id") if request.url.path.startswith("/demos/") else None
    if demo_id is None:
        return request.app.state.feeds
    try:
        return request.app.state.demo_feeds.registry(demo_id)
    except UnknownDemoError:
        raise HTTPException(status_code=404, detail="No such demo.")
    except GtfsLoadError as exc:
        raise HTTPException(status_code=404, detail=str(exc))


def _held(request: Request) -> set[str]:
    """Workdir slots open for the server's feed or a demo's, which must not be deleted."""
    return _registry(request).held_slots() | request.app.state.demo_feeds.held_slots()


def _feed(request: Request) -> GtfsFeed:
    try:
        return _registry(request).current()
    except NoFeedLoadedError:
        raise HTTPException(status_code=409, detail="No GTFS feed loaded yet.")


@contextmanager
def _reading(request: Request) -> Iterator[GtfsFeed]:
    """Borrow the loaded feed for one request, keeping it alive while in use."""
    try:
        with _registry(request).reading() as feed:
            yield feed
    except NoFeedLoadedError:
        raise HTTPException(status_code=409, detail="No GTFS feed loaded yet.")


def _load_metrics(record: FeedRecord) -> dict[str, Any]:
    """Sizes and timings for the load that produced the feed being served.

    Read after `table_summaries`, not before: the per-file counting times are
    filled in by that pass, which is the only point a CSV is really read.

    Takes the record rather than the registry, so it reports the load that
    produced the feed in hand even if another has landed since.
    """
    stats = record.feed_stats
    acquire = record.acquire
    return {
        "kind": record.kind,
        "acquire_ms": acquire.ms if acquire else None,
        "acquire_bytes": acquire.bytes if acquire else None,
        "extract_ms": stats.extract_ms,
        "register_ms": stats.register_ms,
        "convert_ms": stats.convert_ms,
        "count_ms": stats.count_ms,
        "total_ms": (acquire.ms if acquire else 0.0) + stats.total_ms,
        "total_bytes": stats.source_bytes,
        "stored_bytes": stats.stored_bytes,
        "files": [
            {
                "name": f.name,
                "table": f.table,
                "bytes": f.bytes,
                "compressed_bytes": f.compressed_bytes,
                "register_ms": f.register_ms,
                "convert_ms": f.convert_ms,
                "parquet_bytes": f.parquet_bytes,
                "count_ms": f.count_ms,
                "row_count": f.row_count,
                "columns": f.columns,
            }
            for f in stats.files
        ],
    }


def _tables_payload(registry: FeedRegistry) -> dict[str, Any]:
    # Under the reader guard, and from one snapshot: a load replacing the feed
    # midway would otherwise close the connection this is still reading, or
    # report one feed's tables beside another load's metrics.
    #
    # `tables` stays before `metrics` because dict values are evaluated in
    # order and `table_summaries` is the pass that fills the counting times in.
    with registry.serving() as served:
        return {
            "source": served.source,
            "tables": table_summaries(served.feed),
            "missing": missing_files(served.feed),
            "metrics": _load_metrics(served.load),
        }


@router.get("/config", response_model=ConfigResponse)
def get_config(request: Request) -> dict[str, Any]:
    """Settings the interface reads before it builds the map."""
    # `workspace` is how the viewer learns whether this server has a workdir to
    # show. A host implementing this contract on its own backend has none, so
    # the interface for it never appears there.
    return {
        "basemap": request.app.state.basemap,
        "version": __version__,
        "workspace": True,
        "quality": bool(getattr(request.app.state, "quality", False)),
        "tour_studio": bool(getattr(request.app.state, "tour_studio", False)),
        "validation": bool(getattr(request.app.state, "quality", False)),
    }


def _workspace_payload(registry: FeedRegistry) -> dict[str, Any]:
    """What is on disk, and which row is the feed being served."""
    workspace = registry.workspace
    current = registry.last_load.slot_id if registry.last_load else None
    startup = workspace.startup_feed()
    return {
        "path": str(workspace.path),
        "persistent": workspace.persistent,
        "keep": workspace.keep,
        "total_bytes": workspace.total_bytes(),
        "startup": startup,
        "feeds": [
            {
                "id": entry.id,
                "label": entry.label,
                "kind": entry.kind,
                "loaded_at": entry.loaded_at,
                "bytes": entry.bytes,
                "tables": entry.tables,
                "reloadable": entry.reloadable,
                "current": entry.id == current,
                "startup": entry.id == startup,
            }
            for entry in workspace.entries()
            # Demo feeds are opened to try tours, not by the reader: not part of their history.
            if entry.kind != DEMO_KIND
        ],
    }


@router.get("/workspace", response_model=WorkspaceResponse, tags=["workspace"])
def get_workspace(request: Request) -> dict[str, Any]:
    """Where this server writes, what it has written, and what that weighs."""
    return _workspace_payload(_registry(request))


@router.put("/workspace/startup", response_model=WorkspaceResponse, tags=["workspace"])
def set_startup_feed(request: Request, body: StartupFeedRequest) -> dict[str, Any]:
    """Choose which feed a new server on this workdir opens, or clear the choice.

    Refused for a feed with no Parquet behind it: it could not be reopened at
    startup either, so storing it would only produce an empty start later with
    nothing to explain it.
    """
    registry = _registry(request)
    feed_id = body.feed_id
    if feed_id is not None:
        entry = next((e for e in registry.workspace.entries() if e.id == feed_id), None)
        if entry is None:
            raise HTTPException(status_code=404, detail="No such feed in the workdir.")
        if not entry.reloadable:
            raise HTTPException(
                status_code=404,
                detail="No Parquet to open this from - it was loaded with --no-parquet.",
            )
    registry.workspace.set_startup_feed(feed_id)
    return _workspace_payload(registry)


@router.post("/workspace/feeds/{feed_id}/reload", response_model=TablesResponse, tags=["workspace"])
def reload_workspace_feed(request: Request, feed_id: str) -> dict[str, Any]:
    """Serve a feed the workdir already holds, from the Parquet it became."""
    registry = _registry(request)
    registry.begin_load()
    try:
        registry.reopen(feed_id)
    except GtfsLoadError as exc:
        registry.finish_load()
        raise HTTPException(status_code=404, detail=str(exc))

    payload = _tables_payload(registry)
    registry.finish_load()
    return payload


@router.delete("/workspace/feeds/{feed_id}", response_model=WorkspaceResponse, tags=["workspace"])
def remove_workspace_feed(request: Request, feed_id: str) -> dict[str, Any]:
    """Delete one feed's files.

    Refused for a feed still being served: its Parquet is what every query
    reads, and removing it would break the page rather than tidy it.
    """
    registry = _registry(request)
    if feed_id in _held(request):
        raise HTTPException(status_code=409, detail="That feed is open. Load another one first.")
    if registry.workspace.existing(feed_id) is None:
        raise HTTPException(status_code=404, detail="No such feed in the workdir.")
    registry.workspace.remove(feed_id)
    return _workspace_payload(registry)


@router.delete("/workspace", response_model=WorkspaceResponse, tags=["workspace"])
def clear_workspace(request: Request) -> dict[str, Any]:
    """Empty the workdir of everything that is not open.

    There is no option to take the served feed with it: its Parquet is what
    every query reads, so deleting it would break the page rather than tidy it.
    Load another feed first, then this removes it like any other.
    """
    registry = _registry(request)
    registry.workspace.clear(_held(request))
    return _workspace_payload(registry)


def _demo_payload(registry: FeedRegistry, demo: demo_store.Demo) -> dict[str, Any]:
    try:
        notices = demo_store.notice_counts(demo_store.read_report(demo))
    except (OSError, ValueError):
        notices = {}
    return {
        "id": demo.id,
        "title": demo.title,
        "description": demo.description,
        "builtin": demo.builtin,
        "available": demo_store.available(registry.workspace, demo),
        "feed_id": demo.feed_id,
        "notices": notices,
    }


def _demos_payload(registry: FeedRegistry) -> dict[str, Any]:
    return {"demos": [_demo_payload(registry, demo) for demo in demo_store.all_demos(registry.workspace)]}


def _demo(request: Request, demo_id: str) -> demo_store.Demo:
    demo = demo_store.find(_registry(request).workspace, demo_id)
    if demo is None:
        raise HTTPException(status_code=404, detail="No such demo.")
    return demo


def _require_quality(request: Request) -> None:
    if not getattr(request.app.state, "quality", False):
        raise HTTPException(status_code=403, detail="Quality is off on this server: start it with --quality.")


def _require_tour_studio(request: Request) -> None:
    """Writing tours and demos to the workdir is the Tour Studio's alone."""
    if not getattr(request.app.state, "tour_studio", False):
        raise HTTPException(
            status_code=403, detail="The Tour Studio is off on this server: start it with --tour-studio."
        )


@router.get("/quality/demos", response_model=DemoListResponse, tags=["quality"])
def list_demos(request: Request) -> dict[str, Any]:
    """The demo feeds, with how often each notice occurs in each."""
    return _demos_payload(_registry(request))


@router.post("/quality/demos", response_model=Demo, tags=["quality"])
def add_demo(
    request: Request,
    feed_id: str = Form(...),
    report: UploadFile = File(...),
    title: str = Form(""),
    description: str = Form(""),
) -> dict[str, Any]:
    """Keep a workdir feed and its validation report as a demo."""
    _require_tour_studio(request)
    registry = _registry(request)
    try:
        text = report.file.read().decode("utf-8-sig")
        demo = demo_store.add_own(registry.workspace, feed_id, title.strip(), text, description.strip())
    except UnicodeDecodeError:
        raise HTTPException(status_code=400, detail="The report is not UTF-8 text.")
    except demo_store.DemoError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return _demo_payload(registry, demo)


@router.delete("/quality/demos/{demo_id}", response_model=DemoListResponse, tags=["quality"])
def remove_demo(request: Request, demo_id: str) -> dict[str, Any]:
    """Forget a demo of your own; its feed stays in the workdir."""
    _require_tour_studio(request)
    registry = _registry(request)
    if not demo_store.remove_own(registry.workspace, demo_id):
        raise HTTPException(status_code=404, detail="No such demo of your own.")
    request.app.state.demo_feeds.forget(demo_id)
    return _demos_payload(registry)


@router.get("/quality/demos/{demo_id}/report", tags=["quality"])
def get_demo_report(request: Request, demo_id: str) -> dict[str, Any]:
    """The report gtfs-validator wrote for the demo's feed."""
    try:
        return demo_store.read_report(_demo(request, demo_id))
    except (OSError, ValueError):
        raise HTTPException(status_code=404, detail="The demo's report cannot be read.")


@router.get("/quality/demos/{demo_id}/tables", response_model=DemoTablesResponse, tags=["quality"])
def get_demo_tables(request: Request, demo_id: str) -> dict[str, Any]:
    """The demo's files and their columns, without opening its feed."""
    demo = _demo(request, demo_id)
    return {"tables": demo_store.tables(_registry(request).workspace, demo)}


@router.get("/quality/guides", response_model=SavedGuideListResponse, tags=["quality"])
def list_saved_guides(request: Request) -> dict[str, Any]:
    """Every tour saved in the workdir, which wins over the built-in one for its notice."""
    return {"guides": saved_guides.list_saved(_registry(request).workspace)}


@router.get("/quality/guides/{code}", response_model=SavedGuide, tags=["quality"])
def get_saved_guide(request: Request, code: str) -> dict[str, Any]:
    saved = saved_guides.get(_registry(request).workspace, code)
    if saved is None:
        raise HTTPException(status_code=404, detail="No tour is saved for that notice.")
    return saved


@router.put("/quality/guides/{code}", response_model=SavedGuide, tags=["quality"])
def save_guide(request: Request, code: str, body: SaveGuideRequest) -> dict[str, Any]:
    """Check a tour and keep it; refused, saving nothing, when the check fails."""
    _require_tour_studio(request)
    try:
        return saved_guides.save(_registry(request).workspace, code, body.yaml)
    except GuideError as exc:
        raise HTTPException(status_code=422, detail=str(exc))


@router.delete("/quality/guides/{code}", response_model=SavedGuideListResponse, tags=["quality"])
def remove_saved_guide(request: Request, code: str) -> dict[str, Any]:
    """Forget a saved tour, so the built-in one, or the automatic one, explains the notice again."""
    _require_tour_studio(request)
    workspace = _registry(request).workspace
    if not saved_guides.remove(workspace, code):
        raise HTTPException(status_code=404, detail="No tour is saved for that notice.")
    return {"guides": saved_guides.list_saved(workspace)}


# ---------------------------------------------------------------- validation


def _validation(request: Request) -> ValidationService:
    _require_quality(request)
    return request.app.state.validation


@router.get(
    "/validation/status", response_model=ValidationStatus, response_model_exclude_none=True, tags=["validation"]
)
def get_validation_status(request: Request) -> dict[str, Any]:
    """Whether the open feed can be validated, and what is needed first."""
    return _validation(request).status()


@router.post("/validation/install", response_model=ValidationJob, status_code=202, tags=["validation"])
def install_validator(request: Request) -> dict[str, Any]:
    """Download the latest validator, and a Java runtime if there is none."""
    service = _validation(request)
    try:
        return service.job_payload(service.start_install())
    except ValidationBusy as exc:
        raise HTTPException(status_code=409, detail=str(exc))


@router.delete("/validation/install", status_code=204, tags=["validation"])
def remove_validator(request: Request) -> Response:
    """Delete the downloaded validator and runtime."""
    service = _validation(request)
    if service.busy:
        raise HTTPException(status_code=409, detail="A validation or a download is under way.")
    service.install.remove()
    return Response(status_code=204)


@router.get("/validation/runs", response_model=ValidationRunList, tags=["validation"])
def list_validation_runs(request: Request) -> dict[str, Any]:
    """The open feed's validation runs, newest first."""
    return {"runs": _validation(request).runs()}


@router.post("/validation/runs", response_model=ValidationJob, status_code=202, tags=["validation"])
def start_validation_run(request: Request, body: Optional[ValidationRunRequest] = None) -> dict[str, Any]:
    """Validate the open feed."""
    service = _validation(request)
    country = (body.country_code or "").strip() if body else ""
    if country and (len(country) != 2 or not country.isalpha()):
        raise HTTPException(status_code=400, detail="country_code must be two letters, such as CA.")
    try:
        return service.job_payload(service.start_run(country or None))
    except (ValidationBusy, ValidationUnavailable) as exc:
        raise HTTPException(status_code=409, detail=str(exc))


@router.get("/validation/runs/{run_id}/{artifact}", tags=["validation"])
def get_validation_artifact(request: Request, run_id: str, artifact: str) -> FileResponse:
    """A file a run wrote: report.json, report.html or system_errors.json."""
    path = _validation(request).artifact(run_id, artifact)
    if path is None:
        raise HTTPException(status_code=404, detail="No such run or file for the open feed.")
    media = "text/html" if path.suffix == ".html" else "application/json"
    return FileResponse(path, media_type=media)


@router.get("/validation/jobs/{job_id}", response_model=ValidationJob, tags=["validation"])
def get_validation_job(request: Request, job_id: str) -> dict[str, Any]:
    """Where a download or a run has got to."""
    service = _validation(request)
    job = service.job(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="No such job.")
    return service.job_payload(job)


@router.delete("/validation/jobs/{job_id}", response_model=ValidationJob, tags=["validation"])
def cancel_validation_job(request: Request, job_id: str) -> dict[str, Any]:
    """Cancel a download or a run."""
    service = _validation(request)
    job = service.cancel(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="No such job.")
    return service.job_payload(job)


@router.post("/load", response_model=TablesResponse)
def load_feed(
    request: Request,
    file: Optional[UploadFile] = File(None),
    files: list[UploadFile] = File([]),
    path: Optional[str] = None,
    url: Optional[str] = None,
    name: Optional[str] = None,
) -> dict[str, Any]:
    """Open a feed from an upload, a chosen folder, a local path, or a URL.

    `files` carries a folder the browser has split into its individual files;
    `name` is the folder's own name, for display.
    """
    registry = _registry(request)
    registry.begin_load()

    try:
        if files:
            label = name or "chosen folder"
            source = str(registry.store_upload_folder(((f.filename or "", f.file) for f in files), label))
        elif file is not None:
            filename = file.filename or "feed.zip"
            source, label = str(registry.store_upload(filename, file.file)), filename
        elif url:
            source, label = str(registry.store_download(url)), url
        elif path:
            source = label = path
        else:
            raise HTTPException(status_code=400, detail="Provide a file upload, a local path, or a URL.")

        registry.load(source, label)
    except GtfsLoadError as exc:
        registry.finish_load()
        raise HTTPException(status_code=400, detail=str(exc))
    except HTTPException:
        registry.finish_load()
        raise

    payload = _tables_payload(registry)
    registry.finish_load()
    return payload


# The files a slot's map folder may serve, and what each is served as.
MAP_FILES = {
    "routes.pmtiles": "application/octet-stream",
    "stops.pmtiles": "application/octet-stream",
    "routes.json": "application/json",
}


@router.get("/map", response_model=MapStatus)
def map_status(request: Request) -> dict[str, Any]:
    """Whether the open feed's tiles are built, and where to read them."""
    try:
        job = _registry(request).map_status()
    except NoFeedLoadedError:
        raise HTTPException(status_code=409, detail="No GTFS feed loaded yet.")
    ready = job.state == MAP_READY and job.tiles is not None
    # Beside this path, so a demo's status points at the demo's files.
    base = f"{request.url.path.rstrip('/')}/{job.slot_id}"
    return {
        "state": job.state,
        "routes": f"{base}/{job.tiles.routes}" if ready else None,
        "stops": f"{base}/{job.tiles.stops}" if ready else None,
        "detail": job.detail,
        "spread": asdict(job.spread) if job.spread is not None else None,
    }


@router.get("/map/{slot_id}/{file}")
def map_file(request: Request, slot_id: str, file: str) -> FileResponse:
    """One of a feed's map files. FileResponse answers byte ranges, which PMTiles reads by."""
    media_type = MAP_FILES.get(file)
    slot = _registry(request).workspace.existing(slot_id) if media_type else None
    path = map_dir(slot) / file if slot is not None else None
    if path is None or not path.is_file():
        raise HTTPException(status_code=404, detail="No such map file.")
    return FileResponse(path, media_type=media_type)


@router.get("/load/progress", response_model=LoadProgress)
def load_progress(request: Request) -> dict[str, Any]:
    """Where a running load has got to.

    Only answerable while a load is in flight because `load_feed` above is a
    plain `def` and so runs in a worker thread. As an `async def` it held the
    event loop for the whole load and nothing else could be served at all.
    """
    progress = _registry(request).progress
    return {
        "phase": progress.phase,
        "done": progress.done,
        "total": progress.total,
        "detail": progress.detail,
        "running": progress.running,
    }


@router.get("/tables", response_model=TablesResponse)
def list_tables(request: Request) -> dict[str, Any]:
    registry = _registry(request)
    _feed(request)  # 409 when nothing is loaded
    return _tables_payload(registry)


@router.get("/table/{table}", response_model=PageResponse)
def get_table(
    request: Request,
    table: str,
    page: int = Query(1, ge=1),
    page_size: int = Query(100, ge=1, le=500),
    filters: str = "[]",
    lines: bool = False,
) -> dict[str, Any]:
    try:
        parsed_filters = json.loads(filters)
    except json.JSONDecodeError:
        raise HTTPException(status_code=400, detail="filters must be valid JSON")
    if not isinstance(parsed_filters, list):
        raise HTTPException(status_code=400, detail="filters must be a JSON array")

    try:
        with _reading(request) as feed:
            return query_table(feed, table, parsed_filters, page, page_size, lines)
    except UnknownTableError:
        raise HTTPException(status_code=404, detail=f"Unknown table '{table}'")


@router.get("/table/{table}/distinct/{column}", response_model=DistinctResponse)
def get_distinct_values(
    request: Request, table: str, column: str, limit: int = Query(200, ge=1, le=2000)
) -> dict[str, Any]:
    try:
        with _reading(request) as feed:
            return {"values": distinct_values(feed, table, column, limit)}
    except (UnknownTableError, UnknownColumnError):
        raise HTTPException(status_code=404, detail="Unknown table or column")


# ---------------------------------------------------------------------------
# The derived views.
#
# Each of these is a reading of rows the table endpoints already serve, so
# every one of them is also reachable the long way round - which is the point.
# The interface links each figure back to the rows behind it, and a reader who
# distrusts a number can go and count it.
# ---------------------------------------------------------------------------


@router.get("/overview", response_model=OverviewResponse, tags=["explore"])
def get_overview(request: Request) -> dict[str, Any]:
    """Who runs this feed, what they run, and when it runs."""
    with _reading(request) as feed:
        return feed_overview(feed)


@router.get("/calendar", response_model=CalendarResponse, tags=["explore"])
def get_calendar(request: Request) -> dict[str, Any]:
    """The feed's calendar, expanded to dates and grouped into patterns."""
    try:
        with _reading(request) as feed:
            return calendar_summary(feed)
    except NoCalendarError as exc:
        raise HTTPException(status_code=404, detail=str(exc))


@router.get("/routes", response_model=RouteListResponse, tags=["explore"])
def get_routes(request: Request, service_date: Optional[str] = None) -> dict[str, Any]:
    """Every route, or only the ones running on one day."""
    on_date = _service_date(service_date) if service_date else None
    with _reading(request) as feed:
        return {"routes": route_list(feed, on_date)}


def _service_date(value: str) -> date:
    try:
        return date.fromisoformat(value)
    except ValueError:
        raise HTTPException(status_code=400, detail="service_date must be an ISO date, YYYY-MM-DD.")


@router.get(
    "/routes/{route_id:path}/timetable",
    response_model=TimetableResponse,
    tags=["explore"],
)
def get_route_timetable(
    request: Request,
    route_id: str,
    service_date: str,
    direction_id: Optional[str] = None,
) -> dict[str, Any]:
    """One route's departures on one day, as stops by trips.

    Declared before the route-detail path below: `{route_id:path}` is greedy and
    would otherwise swallow `/timetable` as part of the id.
    """
    on_date = _service_date(service_date)
    try:
        with _reading(request) as feed:
            return route_timetable(feed, route_id, on_date, direction_id)
    except UnknownRouteError:
        raise HTTPException(status_code=404, detail=f"Unknown route '{route_id}'")
    except UnknownDirectionError:
        raise HTTPException(
            status_code=404,
            detail=f"Route '{route_id}' has no trips in direction '{direction_id}' on {service_date}.",
        )


@router.get("/routes/{route_id:path}", response_model=RouteDetailResponse, tags=["explore"])
def get_route(request: Request, route_id: str, service_date: Optional[str] = None) -> dict[str, Any]:
    """One route, gathered back together from the four files that describe it.

    `:path` because a GTFS id is any UTF-8 string and real feeds contain ids
    with slashes in them; without it such a route is a 404 that looks like a
    missing feature rather than a routing rule.
    """
    on_date = _service_date(service_date) if service_date else None
    try:
        with _reading(request) as feed:
            return route_detail(feed, route_id, on_date)
    except UnknownRouteError:
        raise HTTPException(status_code=404, detail=f"Unknown route '{route_id}'")


def _ndjson(
    registry: FeedRegistry, count: Callable, batches: Callable, step: Callable | None = None
) -> StreamingResponse:
    """Stream a layer as newline-delimited JSON: a header, then feature batches.

    A whole-feed layer is far too large to build, hold and parse in one piece -
    a large feed runs to hundreds of MB - so it goes out as it is read. The
    header carries the total up front so the interface can show real progress,
    and DuckDB still scans the file only once, which paging with offsets would
    not have managed.

    The reader guard is held for the life of the generator, not just until this
    function returns: the cursor is still in use while the body streams, and a
    load arriving meanwhile would otherwise close the connection under it.
    """

    def stream() -> Iterator[bytes]:
        with registry.reading() as feed:
            cursor = feed.cursor()
            header = {"type": "header", "total": count(cursor), "step": step(cursor) if step else 1}
            yield (json.dumps(header) + "\n").encode()
            for batch in batches(cursor):
                yield (json.dumps({"type": "batch", "features": batch}, separators=(",", ":")) + "\n").encode()

    try:
        # Surfaces "no feed loaded" as a status code rather than mid-stream,
        # where the client would only see a truncated body.
        registry.current()
    except NoFeedLoadedError:
        raise HTTPException(status_code=409, detail="No GTFS feed loaded yet.")

    return StreamingResponse(stream(), media_type="application/x-ndjson")


@router.get("/geojson/stops")
def stops_geojson(request: Request, stop_ids: Optional[list[str]] = Query(None)):
    registry = _registry(request)
    if stop_ids:
        # A highlight asks for a handful of ids; small enough to answer whole.
        with registry.reading() as feed:
            return geojson_builders.stops_geojson(feed.cursor(), stop_ids)
    return _ndjson(registry, geojson_builders.count_stops, geojson_builders.iter_stops)


@router.get("/geojson/shapes")
def shapes_geojson(request: Request, shape_ids: Optional[list[str]] = Query(None)):
    registry = _registry(request)
    if shape_ids:
        with registry.reading() as feed:
            return geojson_builders.shapes_geojson(feed.cursor(), shape_ids)
    return _ndjson(
        registry,
        geojson_builders.count_shapes,
        geojson_builders.iter_shapes,
        geojson_builders.shape_step,
    )


@router.get("/geojson/locations")
def locations_geojson(request: Request, location_ids: Optional[list[str]] = Query(None)):
    registry = _registry(request)
    if location_ids:
        with registry.reading() as feed:
            return geojson_builders.locations_geojson(feed.cursor(), location_ids)
    # No step: zones are never thinned.
    return _ndjson(registry, geojson_builders.count_locations, geojson_builders.iter_locations)


@router.get("/geojson/routes")
def routes_geojson(request: Request):
    registry = _registry(request)
    return _ndjson(
        registry,
        geojson_builders.count_routes,
        geojson_builders.iter_routes,
        geojson_builders.shape_step,
    )


def _readable_by_a_demo(route: object) -> bool:
    """A route a demo feed answers too: the reading ones, not loading, the workdir or Quality."""
    path = getattr(route, "path", "")
    methods = getattr(route, "methods", set()) or set()
    return methods <= {"GET", "HEAD"} and not path.startswith(("/api/workspace", "/api/quality", "/api/load"))


# The same reading API, for a demo feed, under /demos/{demo_id}: `_registry`
# picks the demo's registry from the path. Not in the OpenAPI document, which
# describes the paths once; these are those paths again, for another feed.
demo_router = APIRouter()
demo_router.routes.extend(route for route in router.routes if _readable_by_a_demo(route))
