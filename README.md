# GTFS Garage

A local browser for GTFS feeds. Open a feed to see what it contains, when it
runs and how its routes are built, then drop down to the files themselves:
linked tables, filters without SQL and a map. Feeds of several gigabytes open in
seconds.

## What it does

- **Overview** of the feed: who runs it, what they run, its size and when it expires.
- **Service days and routes**: when the schedule changes, each route's patterns, and its timetable.
- **Files**: every table, with IDs that link across files and filters that need no SQL.
- **Map** of stops, shapes and flex zones, drawn from the feed itself.
- **Large feeds**: converted once to Parquet, so queries take milliseconds.
- **Validation reports**: load gtfs-validator's `report.json` and step through each finding.

The full list is in [docs/FEATURES.md](docs/FEATURES.md).

## Install

**Desktop app.** Download it from the
[latest release](https://github.com/MobilityData/gtfs-garage/releases/latest):
`.dmg` for macOS (Apple silicon), `.zip` for Windows and `.tar.gz` for Linux.
It needs nothing else installed. Until the apps are signed, open the macOS app
the first time from System Settings > Privacy & Security > Open Anyway.

**Python** 3.11 or newer:

```bash
pip install gtfs-garage
gtfs-garage path/to/feed.zip
```

This opens <http://127.0.0.1:8811>. Options are in [docs/USAGE.md](docs/USAGE.md).

**In another web app.** The viewer is on npm as `gtfs-garage-web`; see
[docs/INTEGRATION.md](docs/INTEGRATION.md).

## Releases

Every merge to `main` publishes what changed to
[PyPI](https://pypi.org/project/gtfs-garage/),
[npm](https://www.npmjs.com/package/gtfs-garage-web) and a
[GitHub Release](https://github.com/MobilityData/gtfs-garage/releases). A
release holds the desktop apps, the Python and npm packages, the API spec, the
GTFS schema and a `SHA256SUMS` file to check them with.

## Documentation

- [docs/USAGE.md](docs/USAGE.md): command-line options, the workdir, the Python API.
- [docs/FEATURES.md](docs/FEATURES.md): everything the interface does.
- [docs/QUALITY.md](docs/QUALITY.md): the Quality screen and writing guides for validator notices.
- [docs/INTEGRATION.md](docs/INTEGRATION.md): embedding the viewer in another application.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): how the pieces fit together.
- [docs/GtfsGarageAPI.yaml](docs/GtfsGarageAPI.yaml): the HTTP API, in OpenAPI.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, tests and releasing.

## License

Apache 2.0. See [LICENSE](LICENSE).
