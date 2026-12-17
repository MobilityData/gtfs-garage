# Usage

```bash
gtfs-garage [options] [feed]
```

`feed` is a `.zip` (its files may sit in a subfolder) or an extracted folder.
Leave it out to choose one in the browser: drop a zip, or give a path or URL.

## Options

| Option | What it does |
|---|---|
| `--port PORT`, `--host HOST` | Where to serve. Default `127.0.0.1:8811`. |
| `--no-browser` | Do not open a browser tab. |
| `--basemap NAME\|URL` | Map backdrop: `openfreemap` (default), `esri`, `osm`, `carto`, `none`, or a tile template or style URL. Only `carto` needs an API key. |
| `--workdir DIR` | Where everything the run writes goes. See below. |
| `--workdir-keep N` | How many feeds the workdir keeps. Default 3; `0` keeps all. |
| `--reopen [ID]` | Open a feed already in the workdir: the latest, or the one with this ID. |
| `--no-reopen` | Ignore the feed marked **At startup** for this run. |
| `--no-parquet` | Read the CSVs in place instead of converting. Opens a little faster, queries much slower. |
| `--quality` | Show the Quality screen, which can validate the open feed. See [QUALITY.md](QUALITY.md). |
| `--tour-studio` | Show the Tour Studio, for writing Quality tours. Implies `--quality`. |
| `--export DIR` | Convert the feed to Parquet in `DIR` and exit. |
| `--map` / `--no-map` | With `--export`, build the map tiles into `DIR/map` (default when tippecanoe is installed), or skip them. |
| `--version` | Print the version. |

Environment variables set the same things: `GTFS_GARAGE_BASEMAP`,
`GTFS_GARAGE_WORKDIR`, `GTFS_GARAGE_WORKDIR_KEEP`, `GTFS_GARAGE_NO_REOPEN`,
`GTFS_GARAGE_NO_PARQUET`, `GTFS_GARAGE_QUALITY`, `GTFS_GARAGE_TOUR_STUDIO`.

## The workdir

Everything a run writes (the extracted feed, its Parquet, uploads and
downloads) goes in one directory, printed on start. By default it is under the
platform cache and is kept between runs, so a feed loaded once reopens
instantly.

- `gtfs-garage` with no feed lists the kept feeds in the load dialog.
- `gtfs-garage --reopen` opens the latest one directly.
- The **Options** menu shows the workdir's size, reopens or deletes feeds, and
  marks one to open **At startup**. The feed on screen is never deleted.

## Python API

The query layer is published on its own as `gtfs-garage-core`, which needs only
DuckDB:

```python
from gtfs_garage_core import GtfsFeed, query_table

feed = GtfsFeed("path/to/feed.zip")
page = query_table(feed, "trips", [{"column": "route_id", "op": "eq", "value": "R1"}])
```

See [core/README.md](../core/README.md).
